// Minimal OTLP/protobuf trace decoder for wire-level tests. Since 0.2xx the exporter packages no
// longer ship generated protobuf classes that tests could borrow. Field numbers come from
// opentelemetry/proto/trace/v1/trace.proto.
type Fields = Map<number, (Buffer | bigint)[]>;

function readFields(buf: Buffer): Fields {
  const fields: Fields = new Map();
  let pos = 0;
  const varint = (): bigint => {
    let result = 0n;
    for (let shift = 0n; ; shift += 7n) {
      const byte = buf[pos++];
      result |= BigInt(byte & 0x7f) << shift;
      if (byte < 0x80) return result;
    }
  };
  while (pos < buf.length) {
    const tag = Number(varint());
    let value: Buffer | bigint;
    switch (tag & 7) {
      case 0:
        value = varint();
        break;
      case 1:
        value = buf.subarray(pos, (pos += 8));
        break;
      case 2: {
        const length = Number(varint());
        value = buf.subarray(pos, (pos += length));
        break;
      }
      case 5:
        value = buf.subarray(pos, (pos += 4));
        break;
      default:
        throw new Error(`unsupported wire type ${tag & 7}`);
    }
    fields.set(tag >> 3, [...(fields.get(tag >> 3) ?? []), value]);
  }
  return fields;
}

const messages = (fields: Fields, field: number) => (fields.get(field) ?? []) as Buffer[];
const text = (fields: Fields, field: number) => messages(fields, field)[0]?.toString('utf8');

function decodeSpan(buf: Buffer) {
  const span = readFields(buf);
  return {
    traceId: messages(span, 1)[0],
    spanId: messages(span, 2)[0],
    parentSpanId: messages(span, 4)[0],
    name: text(span, 5) ?? '',
    attributes: messages(span, 9).map((attribute) => {
      const kv = readFields(attribute);
      const value = messages(kv, 2)[0];
      return {
        key: text(kv, 1) ?? '',
        value: { stringValue: value && text(readFields(value), 1) },
      };
    }),
  };
}

export const ExportTraceServiceRequest = {
  decode: (buf: Buffer) => ({
    resourceSpans: messages(readFields(buf), 1).map((resourceSpans) => ({
      scopeSpans: messages(readFields(resourceSpans), 2).map((scopeSpans) => ({
        spans: messages(readFields(scopeSpans), 2).map(decodeSpan),
      })),
    })),
  }),
};
