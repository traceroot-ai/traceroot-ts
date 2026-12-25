// src/instrumentation.ts
import { createRequire } from 'node:module';
import { trace, type ProxyTracerProvider, type TracerProvider } from '@opentelemetry/api';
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

/** The integrations one initialize() wired. Each makes model calls readable. */
export interface WiredIntegrations {
  /** How many were wired. */
  count: number;
  /** Whether one has patched a module yet. A module passed in `instrumentModules` is patched as it
   *  is wired; an auto-wired require hook patches only once it fires, which it never does for a
   *  module loaded as an ES module import. */
  patched(): boolean;
  /** Whether the app had already patched one of those modules and its calls don't reach `provider`.
   *  Patching a module again does nothing, so its spans keep going where the app's instrumentation
   *  sends them. */
  missesCalls(provider: TracerProvider): boolean;
}

interface PatchableDefinition {
  patch?: (this: unknown, exports: unknown, version?: string) => unknown;
  files?: Array<{ patch: (this: unknown, exports: unknown, version?: string) => unknown }>;
}

// The modules TraceRoot patched, to tell its own patch from one the app made.
const _patchedHere = new WeakSet<object>();

const isObject = (value: unknown): value is object =>
  (typeof value === 'object' || typeof value === 'function') && value !== null;

/** Notes that TraceRoot is patching `module`, and returns whether the app already had. */
function claimPatch(module: unknown): boolean {
  if (!isObject(module) || _patchedHere.has(module)) return false;
  _patchedHere.add(module);
  return (module as { openInferencePatched?: unknown }).openInferencePatched === true;
}

// The instrumentation that patched a module of each package first, once watchInstrumentations() ran.
const _firstPatcher = new Map<string, { tracerProvider?: TracerProvider }>();
let _watching = false;

/** Called before an eval run imports its modules: notes from now on which instrumentation patches a
 *  library first. When that is the app's own, it is what says where the library's spans go. */
export function watchInstrumentations(): void {
  if (_watching) return;
  _watching = true;
  for (const [pkg, exportName] of Object.values(OPENINFERENCE_PACKAGES)) {
    try {
      const { prototype } = OPENINFERENCE_LOADERS[pkg]()[exportName] as {
        prototype: { patch(...args: unknown[]): unknown };
      };
      const patch = prototype.patch;
      prototype.patch = function (this: object, ...args) {
        if (!_firstPatcher.has(pkg)) _firstPatcher.set(pkg, this);
        return patch.apply(this as typeof prototype, args);
      };
    } catch {
      // Not installed.
    }
  }
}

/** Whether the app's instrumentation of a package writes to `provider`. False when that isn't known:
 *  the app patched it before anything watched, or with another copy of the package. */
function appWritesTo(pkg: string, provider: TracerProvider): boolean {
  const instrumentation = _firstPatcher.get(pkg);
  if (instrumentation === undefined) return false;
  const target = instrumentation.tracerProvider ?? trace.getTracerProvider();
  const delegate = 'getDelegate' in target ? (target as ProxyTracerProvider).getDelegate() : target;
  return delegate === provider;
}

/** Whether a package has patched any module. An ES module namespace can't carry the mark
 *  {@link claimPatch} reads, so this is what tells that one was patched. */
function packagePatched(pkg: string): boolean {
  try {
    const isPatched = OPENINFERENCE_LOADERS[pkg]?.().isPatched;
    return typeof isPatched === 'function' && isPatched() === true;
  } catch {
    return false;
  }
}

/** Subclass an instrumentation so `onPatch` runs with the module whenever one of its module hooks
 *  patches one. Same seam as the Anthropic fallback: the definitions returned by init(). */
function withPatchSignal(
  Base: InstrumentationCtor,
  onPatch: (module: unknown) => void,
): InstrumentationCtor {
  const Initializing = Base as unknown as new () => InstrumentationWithManualPatch & {
    init(): unknown;
  };
  return class extends Initializing {
    init(): unknown {
      const definitions = super.init();
      const list = (Array.isArray(definitions) ? definitions : [definitions]) as Array<
        PatchableDefinition | undefined
      >;
      for (const definition of list) {
        const patch = definition?.patch;
        if (definition && patch) {
          definition.patch = function (exports, version) {
            onPatch(exports);
            return patch.call(this, exports, version);
          };
        }
        for (const file of definition?.files ?? []) {
          const filePatch = file.patch;
          file.patch = function (exports, version) {
            onPatch(exports);
            return filePatch.call(this, exports, version);
          };
        }
      }
      return definitions;
    }
  };
}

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

// Keys wired by hand in wireInstrumentations rather than through OPENINFERENCE_PACKAGES.
const CUSTOM_MODULE_KEYS = ['claudeAgentSDK', 'openaiAgents', 'piCodingAgent', 'piAgentCore'];

const SUPPORTED_MODULE_KEYS = new Set<string>([
  ...Object.keys(OPENINFERENCE_PACKAGES),
  ...CUSTOM_MODULE_KEYS,
]);

/**
 * instrumentModules is only type-checked in TypeScript. From plain JavaScript (or with a cast),
 * a misspelled or unsupported key such as `openai` or `gemini` is otherwise ignored without a
 * word, and the user sees no spans and no error. Warn once per unknown key instead.
 */
function warnUnknownModuleKeys(instrumentModules: object): void {
  const unknown = Object.keys(instrumentModules).filter((key) => !SUPPORTED_MODULE_KEYS.has(key));
  if (unknown.length === 0) return;
  console.warn(
    `[traceroot] Ignoring unknown instrumentModules ${unknown.length === 1 ? 'key' : 'keys'}: ` +
      `${unknown.join(', ')}. Supported keys: ${[...SUPPORTED_MODULE_KEYS].join(', ')}.`,
  );
}

/**
 * Wires OpenInference instrumentations based on the instrumentModules option:
 *
 * - undefined  -> RITM auto-instrumentation for all supported modules (CJS only)
 * - {}         -> no instrumentation
 * - { openAI } -> manual patch only the provided module refs
 *
 * Called once by TraceRoot.initialize(). The OpenInference instrumentations write to
 * `tracerProvider`, or to the global provider without one.
 *
 * All OpenInference instrumentations are lazy-loaded via require() so that
 * missing peer dependencies don't crash initialization.
 *
 * Returns the integrations it wired.
 */
export function wireInstrumentations(
  instrumentModules: InitializeOptions['instrumentModules'],
  tracerProvider?: TracerProvider,
): WiredIntegrations {
  const patchedByApp = new Set<string>();
  const missesCalls = (provider: TracerProvider): boolean =>
    [...patchedByApp].some((pkg) => !appWritesTo(pkg, provider));
  if (instrumentModules === undefined) {
    // Auto-instrumentation via require-in-the-middle (CJS only).
    // ESM users must pass explicit module refs.
    const instrs: Instrumentation[] = [];
    let count = 0;
    let patched = false;
    for (const [key, [pkg, exportName]] of Object.entries(OPENINFERENCE_PACKAGES)) {
      const Ctor = loadInstrumentation(pkg, exportName);
      const onPatch = (module: unknown): void => {
        patched = true;
        if (claimPatch(module)) patchedByApp.add(pkg);
      };
      if (Ctor) {
        instrs.push(new (withPatchSignal(Ctor, onPatch))());
        count += 1;
        _instrumentedProviders.add(key);
      }
    }
    if (instrs.length > 0) {
      registerInstrumentations({ instrumentations: instrs, tracerProvider });
    }
    return { count, patched: () => patched, missesCalls };
  }

  warnUnknownModuleKeys(instrumentModules);

  const instrs: Instrumentation[] = [];

  for (const [key, [pkg, exportName]] of Object.entries(OPENINFERENCE_PACKAGES)) {
    const moduleRef = instrumentModules[key as keyof typeof OPENINFERENCE_PACKAGES];
    if (!moduleRef) continue;
    const Ctor = loadInstrumentation(pkg, exportName);
    if (!Ctor) {
      throw new Error(`[traceroot] Failed to load ${pkg}. Install it: npm install ${pkg}`);
    }
    const instr = new Ctor();
    instrs.push(instr);
    const byTheApp =
      claimPatch(moduleRef) || (!_instrumentedProviders.has(key) && packagePatched(pkg));
    if (byTheApp) patchedByApp.add(pkg);
    instr.manuallyInstrument(moduleRef);
    _instrumentedProviders.add(key);
  }

  let wired = instrs.length;
  if (instrumentModules.claudeAgentSDK) {
    wireClaudeAgentSDKInstrumentation(instrumentModules.claudeAgentSDK);
    wired += 1;
  }
  if (instrumentModules.openaiAgents) {
    wireOpenAIAgentsProcessor(instrumentModules.openaiAgents);
    wired += 1;
  }
  if (instrumentModules.piCodingAgent) {
    wirePiCodingAgentInstrumentation(instrumentModules.piCodingAgent);
    wired += 1;
  }
  if (instrumentModules.piAgentCore) {
    instrumentPiAgentCore(instrumentModules.piAgentCore);
    wired += 1;
  }

  if (instrs.length > 0) {
    registerInstrumentations({ instrumentations: instrs, tracerProvider });
  }
  // Each module was patched as it was wired above.
  return { count: wired, patched: () => wired > 0, missesCalls };
}
