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

  it('never exceeds the byte budget when the cut falls inside a multibyte character', () => {
    // Each emoji is a 4-byte UTF-8 surrogate pair; a non-fatal decode of a slice that
    // splits one mid-character would insert a U+FFFD replacement (3 bytes), which can
    // itself push the result past the limit unless the cut backs off to a clean
    // character boundary first.
    const text = '😀'.repeat(10_000);
    for (const limit of [1, 2, 3, 5, 7, 10, 1000, 10_000]) {
      const result = clampToByteBudget(text, limit);
      assert.ok(new TextEncoder().encode(result).length <= limit, `limit=${limit}`);
    }
  });

  it('aborts a huge flat object early instead of fully serializing it first', () => {
    const huge: Record<string, string> = {};
    for (let i = 0; i < 1_000_000; i += 1) {
      huge[`k${i}`] = 'x';
    }
    const result = JSON.parse(trySerialize(huge)!);
    assert.equal(result.truncated, true);
  });

  it('aborts deep nesting early instead of fully serializing it first', () => {
    // A filler scalar at each level spends the serialization budget well before
    // 100,000 levels reaches JSON.stringify's own native recursion limit -- without
    // it, a RangeError would fire first and this would stop testing the budget path.
    let nested: Record<string, unknown> = {};
    const root = nested;
    for (let i = 0; i < 100_000; i += 1) {
      nested.filler = 'x';
      nested.n = {};
      nested = nested.n as Record<string, unknown>;
    }
    const result = JSON.parse(trySerialize(root)!);
    assert.equal(result.truncated, true);
  });

  it('leaves a small value untouched', () => {
    assert.equal(trySerialize({ a: 1 }), '{"a":1}');
  });

  it('does not spend budget on properties JSON.stringify omits entirely', () => {
    // undefined, function, and symbol property values are dropped from the output
    // by JSON.stringify itself -- charging them the generic object cost would spend
    // budget on output that was never produced, truncating a value that fits.
    const value: Record<string, unknown> = { kept: 'small' };
    for (let i = 0; i < 10_000; i += 1) {
      value[`fn${i}`] = () => {};
      value[`undef${i}`] = undefined;
      value[`sym${i}`] = Symbol(`s${i}`);
    }
    assert.equal(trySerialize(value), '{"kept":"small"}');
  });

  it('charges an array element JSON.stringify turns into null, unlike an object property', () => {
    // Inside an array, undefined/function/symbol become the literal null instead of
    // being dropped -- they must cost real bytes there, not the 0 an object property
    // with the same value costs.
    const value = Array.from({ length: 10 }, () => undefined);
    assert.equal(trySerialize(value), '[null,null,null,null,null,null,null,null,null,null]');
  });

  it('still bounds total work even when every value costs 0 output bytes', () => {
    // A huge number of omitted (0-byte) members can't spend the byte budget, so a
    // separate step count has to be what stops the walk -- otherwise this call would
    // have to visit every one of a million omitted members before finishing.
    const value: Record<string, unknown> = {};
    for (let i = 0; i < 1_000_000; i += 1) {
      value[`k${i}`] = undefined;
    }
    const start = Date.now();
    const result = JSON.parse(trySerialize(value)!);
    assert.ok(Date.now() - start < 1000);
    assert.equal(result.truncated, true);
  });

  it('does not mistake an unrelated RangeError from user code for a recursion limit', () => {
    const value = {
      toJSON() {
        // A plausible bug in the caller's own code, unrelated to recursion depth.
        (-1).toString(37);
      },
    };
    assert.equal(trySerialize(value), undefined);
  });
});
