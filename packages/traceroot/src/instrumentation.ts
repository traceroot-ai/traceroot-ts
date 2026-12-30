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
  unpatch?(moduleRef: unknown): void;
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

type PatchFn = (this: unknown, exports: unknown, version?: string) => unknown;

interface PatchableDefinition {
  patch?: PatchFn;
  unpatch?: PatchFn;
  files?: Array<{ patch: PatchFn; unpatch?: PatchFn }>;
}

// The modules TraceRoot patched, each with whether the app had patched it first. The answer is
// kept, so a later initialize() that wires the module again gets the same one.
const _patchedHere = new WeakMap<object, boolean>();

const isObject = (value: unknown): value is object =>
  (typeof value === 'object' || typeof value === 'function') && value !== null;

/** Notes that TraceRoot is patching `module`, and returns whether the app already had.
 *  `appPatched` is asked the first time, when the module carries no mark of its own. */
function claimPatch(module: unknown, appPatched: () => boolean = () => false): boolean {
  if (!isObject(module)) return appPatched();
  let byTheApp = _patchedHere.get(module);
  if (byTheApp === undefined) {
    byTheApp =
      (module as { openInferencePatched?: unknown }).openInferencePatched === true || appPatched();
    _patchedHere.set(module, byTheApp);
  }
  return byTheApp;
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
 *  patches one, and so disable() leaves alone a module the app had patched first, whose wrappers
 *  are the app's. Same seam as the Anthropic fallback: the definitions returned by init(). */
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
      const signal = (patch: PatchFn): PatchFn =>
        function (exports, version) {
          onPatch(exports);
          return patch.call(this, exports, version);
        };
      const guard = (unpatch: PatchFn): PatchFn =>
        function (exports, version) {
          if (isObject(exports) && _patchedHere.get(exports) === true) return exports;
          return unpatch.call(this, exports, version);
        };
      for (const definition of list) {
        if (definition?.patch) definition.patch = signal(definition.patch);
        if (definition?.unpatch) definition.unpatch = guard(definition.unpatch);
        for (const file of definition?.files ?? []) {
          file.patch = signal(file.patch);
          if (file.unpatch) file.unpatch = guard(file.unpatch);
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

interface KeptInstrumentation {
  instrumentation: InstrumentationWithManualPatch;
  pkg: string;
  /** Whether the instrumentation is enabled. Built enabled; disabled while an initialize() omits it. */
  enabled: boolean;
  /** The modules it patched through manuallyInstrument(), keyed by moduleKey(), each with whether
   *  the app had patched it first. Cleared when it is disabled, which unpatches them. */
  manual: Map<object, { moduleRef: unknown; byTheApp: boolean }>;
  /** Whether one of its require hooks has patched a module since it was last enabled. */
  hookPatched: boolean;
  /** Whether a module one of its require hooks patched had been patched by the app first. */
  appPatched: boolean;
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

/** The instrumentation for a provider key, built on first use and reused after that. Enabled. */
function getInstrumentation(
  key: string,
  pkg: string,
  exportName: string,
): KeptInstrumentation | undefined {
  let entry = _instrumentations.get(key);
  if (!entry) {
    const Ctor = loadInstrumentation(pkg, exportName);
    if (!Ctor) return undefined;
    const kept: KeptInstrumentation = {
      instrumentation: undefined as unknown as InstrumentationWithManualPatch,
      pkg,
      enabled: true,
      manual: new Map(),
      hookPatched: false,
      appPatched: false,
    };
    kept.instrumentation = new (withPatchSignal(Ctor, (module) => {
      kept.hookPatched = true;
      if (claimPatch(module)) kept.appPatched = true;
    }))();
    entry = kept;
    _instrumentations.set(key, entry);
  }
  if (!entry.enabled) {
    // registerInstrumentations() enables only an instrumentation whose config says disabled, and
    // disable() leaves the config as it was, so enable it here. enable() patches again what its
    // require hooks had patched; disable() unpatched those, so each is wrapped once.
    entry.enabled = true;
    entry.instrumentation.enable();
  }
  return entry;
}

/**
 * Disables an instrumentation the current initialize() does not wire, so the wrappers it installed
 * come off instead of starting spans on the provider it last wrote to. A module the app had
 * patched first keeps its patch: those wrappers are the app's.
 */
function disableInstrumentation(entry: KeptInstrumentation): void {
  if (!entry.enabled) return;
  // disable() unpatches what the require hooks patched, but only the OpenAI, Anthropic and
  // TypeSafe instrumentations also unpatch modules passed to manuallyInstrument(). unpatch() drops
  // a module from what those track, so disable() does not unpatch it a second time.
  for (const { moduleRef, byTheApp } of entry.manual.values()) {
    if (!byTheApp) entry.instrumentation.unpatch?.(moduleRef);
  }
  entry.manual.clear();
  entry.instrumentation.disable();
  entry.enabled = false;
  entry.hookPatched = false;
}

/**
 * Wires OpenInference instrumentations based on the instrumentModules option:
 *
 * - undefined  -> RITM auto-instrumentation for all supported modules (CJS only)
 * - {}         -> no instrumentation
 * - { openAI } -> manual patch only the provided module refs
 *
 * Called by every TraceRoot.initialize(), including one after shutdown(). The OpenInference
 * instrumentations write to `tracerProvider`, or to the global provider without one. Each is built
 * once and registered again on later calls, so it writes to the current provider; one a later call
 * omits is disabled, and enabled again by a call that wires it.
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
  // Rebuilt on every call, so it names only what this initialize() wired.
  _instrumentedProviders.clear();
  const wiredKeys = new Set<string>();
  const disableOmitted = (): void => {
    for (const [key, entry] of _instrumentations) {
      if (!wiredKeys.has(key)) disableInstrumentation(entry);
    }
  };

  if (instrumentModules === undefined) {
    // Auto-instrumentation via require-in-the-middle (CJS only).
    // ESM users must pass explicit module refs.
    const instrs: Instrumentation[] = [];
    const entries: KeptInstrumentation[] = [];
    for (const [key, [pkg, exportName]] of Object.entries(OPENINFERENCE_PACKAGES)) {
      const entry = getInstrumentation(key, pkg, exportName);
      if (entry) {
        instrs.push(entry.instrumentation);
        entries.push(entry);
        wiredKeys.add(key);
        _instrumentedProviders.add(key);
      }
    }
    disableOmitted();
    if (instrs.length > 0) {
      registerInstrumentations({ instrumentations: instrs, tracerProvider });
    }
    return {
      count: entries.length,
      patched: () => entries.some((e) => e.hookPatched || e.manual.size > 0),
      missesCalls: (provider) => entries.some((e) => e.appPatched && !appWritesTo(e.pkg, provider)),
    };
  }

  const patchedByApp = new Set<string>();
  const missesCalls = (provider: TracerProvider): boolean =>
    [...patchedByApp].some((pkg) => !appWritesTo(pkg, provider));
  const instrs: Instrumentation[] = [];

  for (const [key, [pkg, exportName]] of Object.entries(OPENINFERENCE_PACKAGES)) {
    const moduleRef = instrumentModules[key as keyof typeof OPENINFERENCE_PACKAGES];
    if (!moduleRef) continue;
    // Whether an earlier call, auto or manual, already built this package's instrumentation.
    const wiredBefore = _instrumentations.has(key);
    const entry = getInstrumentation(key, pkg, exportName);
    if (!entry) {
      throw new Error(`[traceroot] Failed to load ${pkg}. Install it: npm install ${pkg}`);
    }
    instrs.push(entry.instrumentation);
    const byTheApp = claimPatch(moduleRef, () => !wiredBefore && packagePatched(pkg));
    if (byTheApp) patchedByApp.add(pkg);
    // A module this instance already patched is not patched again: the Bedrock instrumentation
    // has no patch-once guard and would wrap the client a second time.
    const id = moduleKey(key, moduleRef);
    if (!id || !entry.manual.has(id)) {
      entry.instrumentation.manuallyInstrument(moduleRef);
      if (id) entry.manual.set(id, { moduleRef, byTheApp });
    }
    wiredKeys.add(key);
    _instrumentedProviders.add(key);
  }
  disableOmitted();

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
