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

type AggregateModule = {
  TraceAggregateManager: new () => {
    onStart(span: Span): void;
    onEnd(span: ReadableSpan): void;
    clear(): void;
  };
};

function missingModule(error: unknown, request: string): boolean {
  return (
    error instanceof Error &&
    (error as NodeJS.ErrnoException).code === 'MODULE_NOT_FOUND' &&
    error.message.split('\n')[0] === `Cannot find module '${request}'`
  );
}

// The published OpenInference 2.x processors delegate names, status and attributes
// to this module. Its main entry also loads an undeclared OpenTelemetry dependency.
// Use the aggregation module directly so each install retains its own span semantics.
function loadAggregation(): AggregateModule {
  // Literal paths let Node bundlers include the implementation even if the final bundle
  // runs without node_modules. Dependencies can be nested in the SDK or installed beside
  // its scope (including pnpm's virtual store).
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('../node_modules/@arizeai/openinference-vercel/dist/src/TraceAggregateManager');
  } catch (error) {
    if (
      !missingModule(
        error,
        '../node_modules/@arizeai/openinference-vercel/dist/src/TraceAggregateManager',
      )
    )
      throw error;
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('../../../@arizeai/openinference-vercel/dist/src/TraceAggregateManager');
  } catch (error) {
    if (
      !missingModule(error, '../../../@arizeai/openinference-vercel/dist/src/TraceAggregateManager')
    )
      throw error;
  }

  // In other hoisting layouts, anchor Node's resolution at the installed public utils entry.
  return createRequire(require.resolve('@arizeai/openinference-vercel/utils'))(
    './TraceAggregateManager',
  );
}

export function createVercelSpanProcessor(
  exporter: SpanExporter,
  config?: BufferConfig,
): SpanProcessor {
  const { TraceAggregateManager } = loadAggregation();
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
