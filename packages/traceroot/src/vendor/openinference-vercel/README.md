Copied from `@arizeai/openinference-vercel` 2.8.1, part of the OpenInference project by Arize AI
(https://github.com/Arize-ai/openinference), under the Apache License 2.0. See `LICENSE`.

2.x is the last line that supports AI SDK v6. It requires `@opentelemetry/core` ^1.30.1, and it loads
`@opentelemetry/sdk-trace-base` without declaring it.

Changes: all files are formatted with this repository's Prettier settings. `TraceAggregateManager.ts` and
`reparenting.ts` read `parentSpanContext` (OpenTelemetry 2.x) instead of `parentSpanId`, and `index.ts`
exports `SpanFilter` as a type.
