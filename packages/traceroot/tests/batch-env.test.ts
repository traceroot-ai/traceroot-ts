// TRACEROOT_FLUSH_AT, TRACEROOT_FLUSH_INTERVAL and TRACEROOT_TIMEOUT tune the batch processor,
// which takes whatever number it is given. TRACEROOT_FLUSH_AT=0 makes flush() loop until the
// process runs out of memory and "abc", -1 or 0.5 exports nothing; a delay that is not a number or
// does not fit a timer fires after 1 ms, so a timeout fails every flush() and an interval turns
// batching off. Such values must fall back to the default before they reach the processor. These
// tests read the processor's own settings; no span is exported and nothing leaves the process.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { trace } from '@opentelemetry/api';
import { TraceRoot } from '../src/traceroot';
import { TraceRootSpanProcessor } from '../src/processor';
import {
  DEFAULT_FLUSH_AT,
  DEFAULT_FLUSH_INTERVAL_SEC,
  DEFAULT_TIMEOUT_SEC,
} from '../src/constants';

const NAMES = ['TRACEROOT_FLUSH_AT', 'TRACEROOT_FLUSH_INTERVAL', 'TRACEROOT_TIMEOUT'] as const;
type Name = (typeof NAMES)[number];

/** The batch processor setting each variable feeds, read off the processor initialize() built. */
function processorSetting(name: Name): number {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const gp = trace.getTracerProvider() as any;
  const delegate = typeof gp.getDelegate === 'function' ? gp.getDelegate() : gp;
  const proc = (delegate._registeredSpanProcessors as unknown[]).find(
    (p) => p instanceof TraceRootSpanProcessor,
  );
  assert.ok(proc, 'a TraceRootSpanProcessor should be registered after initialize()');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const batch = (proc as any).inner;
  if (name === 'TRACEROOT_FLUSH_AT') return batch._maxExportBatchSize;
  if (name === 'TRACEROOT_FLUSH_INTERVAL') return batch._scheduledDelayMillis;
  return batch._exportTimeoutMillis;
}

const DEFAULT_SETTING: Record<Name, number> = {
  TRACEROOT_FLUSH_AT: DEFAULT_FLUSH_AT,
  TRACEROOT_FLUSH_INTERVAL: DEFAULT_FLUSH_INTERVAL_SEC * 1000,
  TRACEROOT_TIMEOUT: DEFAULT_TIMEOUT_SEC * 1000,
};

const UNUSABLE: [Name, string][] = [
  ['TRACEROOT_FLUSH_AT', 'abc'],
  ['TRACEROOT_FLUSH_AT', '-1'],
  ['TRACEROOT_FLUSH_AT', '0'],
  ['TRACEROOT_FLUSH_AT', '0.5'],
  ['TRACEROOT_FLUSH_AT', '1.5'],
  ['TRACEROOT_FLUSH_AT', 'Infinity'],
  ['TRACEROOT_FLUSH_INTERVAL', 'abc'],
  ['TRACEROOT_FLUSH_INTERVAL', '-1'],
  ['TRACEROOT_FLUSH_INTERVAL', 'Infinity'],
  ['TRACEROOT_FLUSH_INTERVAL', '2147484'],
  ['TRACEROOT_TIMEOUT', 'abc'],
  ['TRACEROOT_TIMEOUT', '-1'],
  ['TRACEROOT_TIMEOUT', '0'],
  ['TRACEROOT_TIMEOUT', '0.0001'],
  ['TRACEROOT_TIMEOUT', 'Infinity'],
  ['TRACEROOT_TIMEOUT', '2147484'],
];

// [variable, value, the processor setting it must produce]
const USABLE: [Name, string, number][] = [
  ['TRACEROOT_FLUSH_AT', '1', 1],
  ['TRACEROOT_FLUSH_AT', '250', 250],
  ['TRACEROOT_FLUSH_INTERVAL', '0', 0],
  ['TRACEROOT_FLUSH_INTERVAL', '0.5', 500],
  ['TRACEROOT_FLUSH_INTERVAL', '2147483', 2_147_483_000],
  ['TRACEROOT_TIMEOUT', '0.001', 1],
  ['TRACEROOT_TIMEOUT', '10', 10_000],
  ['TRACEROOT_TIMEOUT', '2147483', 2_147_483_000],
];

describe('batch tuning env vars', () => {
  const warn = console.warn;
  const warnings: string[] = [];

  afterEach(async () => {
    await TraceRoot.shutdown().catch(() => {});
    for (const name of NAMES) delete process.env[name];
    console.warn = warn;
    warnings.length = 0;
  });

  function initializeWith(name: Name, value: string): void {
    process.env[name] = value;
    console.warn = (...args: unknown[]) => void warnings.push(args.join(' '));
    TraceRoot.initialize({ apiKey: 'test-key', instrumentModules: {} });
  }

  for (const [name, value] of UNUSABLE) {
    it(`${name}=${value} falls back to the default, with a warning`, () => {
      initializeWith(name, value);
      assert.equal(processorSetting(name), DEFAULT_SETTING[name]);
      assert.equal(
        warnings.filter((w) => w.includes(`${name}=${JSON.stringify(value)}`)).length,
        1,
      );
    });
  }

  for (const [name, value, setting] of USABLE) {
    it(`${name}=${value} is used as given, without a warning`, () => {
      initializeWith(name, value);
      assert.equal(processorSetting(name), setting);
      assert.deepEqual(
        warnings.filter((w) => w.includes(name)),
        [],
      );
    });
  }

  it('a blank value counts as unset: the default, without a warning', () => {
    initializeWith('TRACEROOT_FLUSH_AT', '  ');
    for (const name of NAMES) assert.equal(processorSetting(name), DEFAULT_SETTING[name]);
    assert.deepEqual(
      warnings.filter((w) => NAMES.some((name) => w.includes(name))),
      [],
    );
  });
});
