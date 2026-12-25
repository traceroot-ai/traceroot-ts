// src/integration-tracer.ts — where the SDK's own integrations get their tracers: the global
// provider, except in a local evaluation run that records LLM usage. There they write to the
// recording provider, which exports nothing, so an app that registers a provider of its own after
// TraceRoot.initialize() never receives their spans. A leaf module: the integrations all read it.
import { trace, type Tracer, type TracerProvider } from '@opentelemetry/api';

let _provider: TracerProvider | undefined;

/** Send the integrations' spans to `provider`, or back to the global one. */
export function setIntegrationProvider(provider: TracerProvider | undefined): void {
  _provider = provider;
}

export function getIntegrationTracer(name: string, version?: string): Tracer {
  return (_provider ?? trace).getTracer(name, version);
}
