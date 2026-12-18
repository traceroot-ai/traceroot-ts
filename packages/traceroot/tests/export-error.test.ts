// TraceRootExportError: the OTel batch processor rejects flush() with an
// *array* of exporter errors whose message is non-enumerable, so the raw
// rejection stringifies with no message at all. These tests pin the readable
// Error that replaces it (issue #3856 in traceroot-ai/traceroot).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { TraceRootExportError } from '../src/traceroot';

/** An OTLP-exporter-style failure: Error with enumerable code/data, like the real one. */
function otlpLike(message: string, code: number, data: string): Error {
  return Object.assign(new Error(message), { name: 'OTLPExporterError', code, data });
}

describe('TraceRootExportError', () => {
  it('renders status, message and response detail from an OTLP exporter error', () => {
    const raw = otlpLike('Unauthorized', 401, '{"detail":"Invalid API key"}');
    // The provider rejects with an array; settleExportFailures receives [array].
    const err = new TraceRootExportError([[raw]]);
    assert.ok(err instanceof Error);
    assert.equal(err.name, 'TraceRootExportError');
    assert.equal(
      err.message,
      'TraceRoot export failed: 401 Unauthorized: {"detail":"Invalid API key"}',
    );
    assert.equal(err.statusCode, 401);
    assert.deepEqual(err.errors, [raw]);
    assert.equal(err.cause, raw);
  });

  it('reads code/data off plain-object failures too', () => {
    const err = new TraceRootExportError([
      { name: 'OTLPExporterError', code: 413, data: 'request entity too large' },
    ]);
    assert.equal(err.message, 'TraceRoot export failed: 413: request entity too large');
    assert.equal(err.statusCode, 413);
  });

  it('joins multiple failures and exposes them all', () => {
    const err = new TraceRootExportError([new Error('socket hang up'), 'plain string failure']);
    assert.equal(
      err.message,
      'TraceRoot export failed (2 errors): socket hang up; plain string failure',
    );
    assert.equal(err.statusCode, undefined);
    assert.equal(err.errors.length, 2);
    assert.deepEqual(err.cause, err.errors);
  });

  it('does not double-wrap or double-prefix an already-wrapped error', () => {
    const raw = otlpLike('Unauthorized', 401, '{"detail":"Invalid API key"}');
    const inner = new TraceRootExportError([raw]);
    const outer = new TraceRootExportError([inner]);
    assert.deepEqual(outer.errors, [raw]);
    assert.equal(outer.message, inner.message);
    assert.equal(outer.statusCode, 401);
  });

  it('degrades gracefully on odd rejection values', () => {
    assert.match(new TraceRootExportError([undefined]).message, /unknown error/);
    assert.match(new TraceRootExportError([{ name: 'WeirdFailure' }]).message, /WeirdFailure/);
    assert.match(new TraceRootExportError(['']).message, /TraceRoot export failed: $/);
  });

  it('bounds long response bodies in the message', () => {
    const err = new TraceRootExportError([otlpLike('Payload Too Large', 413, 'x'.repeat(600))]);
    assert.match(err.message, /413 Payload Too Large: x+…$/);
    assert.equal(err.message.includes('x'.repeat(501)), false);
  });
});
