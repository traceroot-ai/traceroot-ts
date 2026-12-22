import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { trySerialize, clampToByteBudget, MAX_SPAN_ATTRIBUTE_BYTES } from '../src/attributes';

describe('trySerialize', () => {
  it('keeps a Map as its entries instead of dropping them as {}', () => {
    assert.equal(trySerialize(new Map([['a', 1]])), '{"a":1}');
  });

  it('coerces a non-string Map key the way a plain object would', () => {
    // An integer-like key is placed before string keys regardless of insertion
    // order, matching a plain object literal with the same keys — not a
    // trySerialize quirk, so the assertion goes through JSON.parse rather than
    // an exact string.
    const map = new Map<unknown, unknown>([
      ['a', 1],
      [2, 'b'],
    ]);
    assert.deepEqual(JSON.parse(trySerialize(map)!), { 2: 'b', a: 1 });
  });

  it('keeps a Set as an array instead of dropping it as {}', () => {
    assert.equal(trySerialize(new Set([1, 2, 2, 3])), '[1,2,3]');
  });

  it('keeps a Map or Set nested inside a plain value', () => {
    const value = { tags: new Set(['x', 'y']), counts: new Map([['hits', 3]]) };
    assert.equal(trySerialize(value), '{"tags":["x","y"],"counts":{"hits":3}}');
  });

  it('still serializes an ordinary value exactly as before', () => {
    assert.equal(trySerialize({ a: 1, b: [1, 2] }), '{"a":1,"b":[1,2]}');
  });

  it('still returns undefined for a value JSON.stringify cannot represent', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    assert.equal(trySerialize(circular), undefined);
  });

  it('keeps both entries when coerced keys collide, instead of dropping one', () => {
    // The number key 1 and the string key '1' both stringify to "1" -- coercing
    // them into the same object property would silently keep only the later value.
    const map = new Map<unknown, unknown>([
      [1, 'number-key'],
      ['1', 'string-key'],
    ]);
    assert.deepEqual(JSON.parse(trySerialize(map)!), [
      [1, 'number-key'],
      ['1', 'string-key'],
    ]);
  });

  it('clamps an oversized value instead of returning the full payload', () => {
    const huge = { text: 'x'.repeat(MAX_SPAN_ATTRIBUTE_BYTES * 4) };
    const result = trySerialize(huge)!;
    assert.ok(new TextEncoder().encode(result).length <= MAX_SPAN_ATTRIBUTE_BYTES);
    assert.match(result, /truncated/);
  });

  it('never exceeds the byte budget regardless of limit size', () => {
    const text = 'x'.repeat(10_000);
    for (const limit of [1, 5, 10, 1000, 10_000]) {
      const result = clampToByteBudget(text, limit);
      assert.ok(new TextEncoder().encode(result).length <= limit, `limit=${limit}`);
    }
  });

  it('leaves a small value untouched', () => {
    assert.equal(trySerialize({ a: 1 }), '{"a":1}');
  });
});
