// src/instrumentation.ts
import { createRequire } from 'node:module';
import { registerInstrumentations, type Instrumentation } from '@opentelemetry/instrumentation';
import type { InitializeOptions } from './types';
import { wireOpenAIAgentsProcessor } from './openai-agents';
import { wireClaudeAgentSDKInstrumentation } from './claude-agent-sdk';
import { wirePiCodingAgentInstrumentation } from './pi';
import { instrumentPiAgentCore } from './pi-agent-core';
import { withAnthropicFallback } from './anthropic';

type InstrumentationWithManualPatch = Instrumentation & {
  manuallyInstrument(moduleRef: unknown): void;
};

type InstrumentationCtor = new () => InstrumentationWithManualPatch;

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
const requireOptional = createRequire(__filename);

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
    const mod = load();
    const ctor = mod[exportName];
    if (typeof ctor !== 'function') return null;
    return pkg === '@arizeai/openinference-instrumentation-anthropic'
      ? withAnthropicFallback(ctor as Parameters<typeof withAnthropicFallback>[0])
      : (ctor as InstrumentationCtor);
  } catch {
    return null;
  }
}

const isObject = (value: unknown): value is object =>
  (typeof value === 'object' && value !== null) || typeof value === 'function';

interface KeptInstrumentation {
  instrumentation: InstrumentationWithManualPatch;
  /** The modules this instance has patched through manuallyInstrument(), keyed by moduleKey(). */
  patched: WeakSet<object>;
}

/**
 * What identifies a module passed in instrumentModules: the object itself, except for Bedrock.
 * Its instrumentation patches BedrockRuntimeClient and has no patch-once guard, and a handler
 * that calls initialize() on every invocation may pass a new `{ BedrockRuntimeClient }` object
 * each time, so Bedrock is identified by that class.
 */
function moduleKey(key: string, moduleRef: unknown): object | undefined {
  const client =
    key === 'bedrock' && isObject(moduleRef)
      ? (moduleRef as { BedrockRuntimeClient?: unknown }).BedrockRuntimeClient
      : undefined;
  const id = isObject(client) ? client : moduleRef;
  return isObject(id) ? id : undefined;
}

// One instrumentation per provider key for the life of the process, reused by every initialize().
// The wrappers an instrumentation installs start their spans on that instance's tracer, and a
// module is patched once: the require hook does not fire again for a module that is already
// loaded, and the OpenAI, Anthropic and TypeSafe instrumentations skip a module that is already
// patched. An instance built after shutdown() would never take over, so the wrappers would keep
// starting spans on the shut-down provider, which drops them. registerInstrumentations() on the
// kept instance points it at the current provider instead.
const _instrumentations = new Map<string, KeptInstrumentation>();

/** The instrumentation for a provider key, built on first use and reused after that. */
function getInstrumentation(
  key: string,
  pkg: string,
  exportName: string,
): KeptInstrumentation | undefined {
  let entry = _instrumentations.get(key);
  if (!entry) {
    const Ctor = loadInstrumentation(pkg, exportName);
    if (!Ctor) return undefined;
    entry = { instrumentation: new Ctor(), patched: new WeakSet<object>() };
    _instrumentations.set(key, entry);
  }
  return entry;
}

/**
 * Wires OpenInference instrumentations based on the instrumentModules option:
 *
 * - undefined  -> RITM auto-instrumentation for all supported modules (CJS only)
 * - {}         -> no instrumentation
 * - { openAI } -> manual patch only the provided module refs
 *
 * Called by every TraceRoot.initialize(), including one after shutdown(). Each instrumentation
 * is built once and registered again on later calls, so it writes to the current provider.
 *
 * All OpenInference instrumentations are lazy-loaded via require() so that
 * missing peer dependencies don't crash initialization.
 */
export function wireInstrumentations(
  instrumentModules: InitializeOptions['instrumentModules'],
): void {
  // Rebuilt on every call, so it names only what this initialize() wired.
  _instrumentedProviders.clear();
  if (instrumentModules === undefined) {
    // Auto-instrumentation via require-in-the-middle (CJS only).
    // ESM users must pass explicit module refs.
    const instrs: Instrumentation[] = [];
    for (const [key, [pkg, exportName]] of Object.entries(OPENINFERENCE_PACKAGES)) {
      const entry = getInstrumentation(key, pkg, exportName);
      if (entry) {
        instrs.push(entry.instrumentation);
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
    const moduleRef = instrumentModules[key as keyof typeof OPENINFERENCE_PACKAGES];
    if (!moduleRef) continue;
    const entry = getInstrumentation(key, pkg, exportName);
    if (!entry) {
      throw new Error(`[traceroot] Failed to load ${pkg}. Install it: npm install ${pkg}`);
    }
    instrs.push(entry.instrumentation);
    // A module this instance already patched is not patched again: the Bedrock instrumentation
    // has no patch-once guard and would wrap the client a second time.
    const id = moduleKey(key, moduleRef);
    if (!id || !entry.patched.has(id)) {
      entry.instrumentation.manuallyInstrument(moduleRef);
      if (id) entry.patched.add(id);
    }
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

  if (instrs.length > 0) {
    registerInstrumentations({ instrumentations: instrs });
  }
}
