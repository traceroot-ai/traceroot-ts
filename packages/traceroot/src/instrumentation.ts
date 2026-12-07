// src/instrumentation.ts
import { createRequire } from 'node:module';
import { registerInstrumentations, type Instrumentation } from '@opentelemetry/instrumentation';
import type { InitializeOptions } from './types';
import { wireOpenAIAgentsProcessor } from './openai-agents';
import { wireClaudeAgentSDKInstrumentation } from './claude-agent-sdk';
import { wirePiCodingAgentInstrumentation } from './pi';
import { instrumentPiAgentCore } from './pi-agent-core';
import { withAnthropicFallback } from './anthropic';
import { isWorkerd } from './fetch-exporter';
import type { OpenInferenceInstrumentation } from './types';

type InstrumentationWithManualPatch = Instrumentation & {
  manuallyInstrument(moduleRef: unknown): void;
};

type InstrumentationCtor = new (options?: {
  instrumentationConfig?: { enabled?: boolean };
}) => InstrumentationWithManualPatch;

const OPENINFERENCE_PACKAGES = {
  openAI: ['@arizeai/openinference-instrumentation-openai', 'OpenAIInstrumentation'],
  anthropic: ['@arizeai/openinference-instrumentation-anthropic', 'AnthropicInstrumentation'],
  langchain: ['@arizeai/openinference-instrumentation-langchain', 'LangChainInstrumentation'],
  bedrock: ['@arizeai/openinference-instrumentation-bedrock', 'BedrockInstrumentation'],
  typeSafe: ['@arizeai/openinference-instrumentation-typesafe', 'TypeSafeInstrumentation'],
} as const;

// Provider keys (from OPENINFERENCE_PACKAGES) whose OpenInference instrumentation is actually
// registered. llmJudge reads this to avoid emitting its own LLM span when the provider call is
// already traced (which would nest an LLM span inside an LLM span).
const _instrumentedProviders = new Set<string>();

/** Whether the given provider key (e.g. 'anthropic', 'openAI') is currently instrumented. */
export function isProviderInstrumented(provider: string): boolean {
  return _instrumentedProviders.has(provider);
}

/** Test-only: seed the instrumented-provider set (mirrors what wireInstrumentations records). */
export function __setInstrumentedProvidersForTest(providers: string[]): void {
  _instrumentedProviders.clear();
  for (const p of providers) _instrumentedProviders.add(p);
}

// One static require per supported package. Keeping the module names literal (rather than
// passing them through require(pkg)) means bundlers and security scanners can see the full set,
// while the packages stay optional: each require only runs when its provider is wired.
// The SDK ships as plain CommonJS, so a consumer's bundler (esbuild, webpack, Rollup) that
// bundles node_modules reads this file. Anything passed to the `require` identifier gets
// resolved at build time: with the module names spelled out that means every
// instrumentation and its peers (for example @langchain/core) are pulled in, or fail to
// resolve, even though only the configured provider ever loads. A require obtained from
// createRequire is opaque to bundlers, so these stay runtime requires, while the names stay
// literal so static analysis can see the full set of loadable modules.
// Resolved per call, not at module load: an ES module bundle (Cloudflare Workers) has no
// __filename, and only a configured instrumentation needs it.
const requireOptional = (id: string): Record<string, unknown> => createRequire(__filename)(id);

const OPENINFERENCE_LOADERS: Record<string, () => Record<string, unknown>> = {
  '@arizeai/openinference-instrumentation-openai': () =>
    requireOptional('@arizeai/openinference-instrumentation-openai'),
  '@arizeai/openinference-instrumentation-anthropic': () =>
    requireOptional('@arizeai/openinference-instrumentation-anthropic'),
  '@arizeai/openinference-instrumentation-langchain': () =>
    requireOptional('@arizeai/openinference-instrumentation-langchain'),
  '@arizeai/openinference-instrumentation-bedrock': () =>
    requireOptional('@arizeai/openinference-instrumentation-bedrock'),
  '@arizeai/openinference-instrumentation-typesafe': () =>
    requireOptional('@arizeai/openinference-instrumentation-typesafe'),
};

function loadInstrumentation(pkg: string, exportName: string): InstrumentationCtor | null {
  const load = OPENINFERENCE_LOADERS[pkg];
  if (!load) return null;
  try {
    const ctor = load()[exportName];
    return typeof ctor === 'function' ? asInstrumentationCtor(pkg, ctor) : null;
  } catch {
    return null;
  }
}

function asInstrumentationCtor(pkg: string, ctor: unknown): InstrumentationCtor {
  return pkg === '@arizeai/openinference-instrumentation-anthropic'
    ? withAnthropicFallback(ctor as Parameters<typeof withAnthropicFallback>[0])
    : (ctor as InstrumentationCtor);
}

function isPassedInstrumentation(entry: unknown): entry is OpenInferenceInstrumentation {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    'module' in entry &&
    isConstructor((entry as { instrumentation?: unknown }).instrumentation)
  );
}

/** Classes have a prototype; arrow functions do not and cannot be called with `new`. */
function isConstructor(value: unknown): boolean {
  return typeof value === 'function' && value.prototype !== undefined;
}

/**
 * Wires OpenInference instrumentations based on the instrumentModules option:
 *
 * - undefined  -> RITM auto-instrumentation for all supported modules (CJS only)
 * - {}         -> no instrumentation
 * - { openAI } -> manual patch only the provided module refs
 *
 * Called once by TraceRoot.initialize().
 *
 * All OpenInference instrumentations are lazy-loaded via require() so that
 * missing peer dependencies don't crash initialization.
 */
export function wireInstrumentations(
  instrumentModules: InitializeOptions['instrumentModules'],
): void {
  if (instrumentModules === undefined) {
    // Auto-instrumentation via require-in-the-middle (CJS only).
    // ESM users must pass explicit module refs.
    const instrs: Instrumentation[] = [];
    for (const [key, [pkg, exportName]] of Object.entries(OPENINFERENCE_PACKAGES)) {
      const Ctor = loadInstrumentation(pkg, exportName);
      if (Ctor) {
        instrs.push(new Ctor());
        _instrumentedProviders.add(key);
      }
    }
    if (instrs.length > 0) {
      registerInstrumentations({ instrumentations: instrs });
    }
    return;
  }

  const instrs: Instrumentation[] = [];

  for (const [key, [pkg, exportName]] of Object.entries(OPENINFERENCE_PACKAGES)) {
    const entry = instrumentModules[key as keyof typeof OPENINFERENCE_PACKAGES];
    if (!entry) continue;
    if (key === 'typeSafe' && isWorkerd()) {
      // Its manuallyInstrument() calls isEnabled(), which only the Node build of
      // @opentelemetry/instrumentation defines.
      throw new Error('[traceroot] typeSafe is not supported on Cloudflare Workers.');
    }
    const passed = isPassedInstrumentation(entry);
    if (!passed && typeof entry === 'object' && 'instrumentation' in entry) {
      throw new Error(
        `[traceroot] instrumentModules.${key}.instrumentation must be the class ${exportName}.`,
      );
    }
    const moduleRef = passed ? entry.module : entry;
    const Ctor = passed
      ? asInstrumentationCtor(pkg, entry.instrumentation)
      : loadInstrumentation(pkg, exportName);
    if (!Ctor) {
      throw new Error(
        isWorkerd()
          ? `[traceroot] ${pkg} cannot be loaded at runtime on Cloudflare Workers. Import ` +
              `${exportName} from it and pass { module, instrumentation } for ${key}.`
          : `[traceroot] Failed to load ${pkg}. Install it: npm install ${pkg}`,
      );
    }
    // On workerd the instrumentation resolves to its browser build, whose constructor calls
    // this.enable() when enabled; OpenInference instrumentations do not define it there.
    // Manual patching below does not need it enabled.
    const instr = new Ctor(isWorkerd() ? { instrumentationConfig: { enabled: false } } : undefined);
    instrs.push(instr);
    instr.manuallyInstrument(moduleRef);
    _instrumentedProviders.add(key);
  }

  if (instrumentModules.claudeAgentSDK) {
    wireClaudeAgentSDKInstrumentation(instrumentModules.claudeAgentSDK);
  }
  if (instrumentModules.openaiAgents) {
    wireOpenAIAgentsProcessor(instrumentModules.openaiAgents);
  }
  if (instrumentModules.piCodingAgent) {
    wirePiCodingAgentInstrumentation(instrumentModules.piCodingAgent);
  }
  if (instrumentModules.piAgentCore) {
    instrumentPiAgentCore(instrumentModules.piAgentCore);
  }

  // Not on workerd: registerInstrumentations() enables a disabled instrumentation, which is the
  // same missing enable() as above. The manual patch is already applied, and the
  // instrumentation traces through the global provider TraceRoot registered.
  if (instrs.length > 0 && !isWorkerd()) {
    registerInstrumentations({ instrumentations: instrs });
  }
}
