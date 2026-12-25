/* global console */
// Started by untrusted-cwd.test.ts from a folder with planted packages.
import * as sdk from '../../src/index.ts';
const { TraceRoot, startSpan } = sdk.TraceRoot ? sdk : sdk.default;

console.warn = console.error = () => {};
TraceRoot.initialize({ apiKey: 'offline', baseUrl: 'http://127.0.0.1:9' });
startSpan({ name: 'span' }).end();
const active = TraceRoot.isTracingActive();
void TraceRoot.flush()
  .catch(() => {})
  .then(() => TraceRoot.shutdown())
  .catch(() => {})
  .then(() => console.log(`tracing active: ${active}`));
