// src/vercel-span-processors.ts
import { createRequire } from 'node:module';
import {
  BatchSpanProcessor,
  SimpleSpanProcessor,
  type BufferConfig,
  type ReadableSpan,
  type Span,
  type SpanExporter,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace-base';

export function createVercelSpanProcessor(
  exporter: SpanExporter,
  config?: BufferConfig,
): SpanProcessor {
  let upstream: typeof import('@arizeai/openinference-vercel');
  try {
    // Loading at initialization keeps the SDK import independent of module hoisting.
    // A literal require also lets consumer bundlers include the installed processors.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    upstream = require('@arizeai/openinference-vercel');
  } catch (error) {
    // OpenInference 2.x imports sdk-trace-base without declaring it for runtime use.
    if (
      error instanceof Error &&
      (error as NodeJS.ErrnoException).code === 'MODULE_NOT_FOUND' &&
      error.message.split('\n')[0] === "Cannot find module '@opentelemetry/sdk-trace-base'"
    ) {
      return createUnhoistedVercelSpanProcessor(exporter, config);
    }
    throw error;
  }
  return config
    ? new upstream.OpenInferenceBatchSpanProcessor({ exporter, config })
    : new upstream.OpenInferenceSimpleSpanProcessor({ exporter });
}

/** @internal Use TraceRoot's OpenTelemetry dependency when OpenInference cannot resolve its own. */
export function createUnhoistedVercelSpanProcessor(
  exporter: SpanExporter,
  config?: BufferConfig,
): SpanProcessor {
  // In the published 2.x package the span aggregation module sits beside the public utils
  // entry and has no runtime dependency on sdk-trace-base. Use that installed version's
  // naming, attribute and status rules with TraceRoot's own OpenTelemetry processor.
  const requireFromVercel = createRequire(require.resolve('@arizeai/openinference-vercel/utils'));
  const { TraceAggregateManager } = requireFromVercel('./TraceAggregateManager') as {
    TraceAggregateManager: new () => {
      onStart(span: Span): void;
      onEnd(span: ReadableSpan): void;
      clear(): void;
    };
  };
  const aggregates = new TraceAggregateManager();
  const processor = config
    ? new BatchSpanProcessor(exporter, config)
    : new SimpleSpanProcessor(exporter);
  return {
    onStart(span, parentContext) {
      aggregates.onStart(span);
      processor.onStart(span, parentContext);
    },
    onEnd(span) {
      aggregates.onEnd(span);
      processor.onEnd(span);
    },
    forceFlush() {
      aggregates.clear();
      return processor.forceFlush();
    },
    shutdown() {
      aggregates.clear();
      return processor.shutdown();
    },
  };
}
