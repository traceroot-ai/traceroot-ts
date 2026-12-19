/* global require, console */
/* eslint-disable @typescript-eslint/no-require-imports */
// Started by untrusted-cwd.test.ts from a folder with planted packages.
const { TraceRoot, startSpan } = require('../../src/index.ts');

console.warn = console.error = () => {};
TraceRoot.initialize({ apiKey: 'offline', baseUrl: 'http://127.0.0.1:9' });
startSpan({ name: 'span' }).end();
const active = TraceRoot.isTracingActive();
void TraceRoot.flush()
  .catch(() => {})
  .then(() => TraceRoot.shutdown())
  .catch(() => {})
  .then(() => console.log(`tracing active: ${active}`));
