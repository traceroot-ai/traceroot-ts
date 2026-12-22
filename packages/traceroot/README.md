# traceroot TypeScript SDK

[![Y Combinator][y-combinator-image]][y-combinator-url]
[![License][license-image]][license-url]
[![npm][npm-image]][npm-url]
[![X (Twitter)][twitter-image]][twitter-url]
[![Discord][discord-image]][discord-url]
[![Documentation][docs-image]][docs-url]

# Documentation

Please see the [TypeScript SDK Docs](https://traceroot.ai/docs/tracing/get-started) for details.

- [TypeScript SDK reference](https://traceroot.ai/docs/tracing/typescript-sdk)
- [Cost tracking](https://traceroot.ai/docs/tracing/cost-tracking)
- [Integrations](https://traceroot.ai/docs/integrations/overview)
- [MCP server](https://traceroot.ai/docs/mcp/get-started)
- [CLI](https://traceroot.ai/docs/cli/get-started)

## Large telemetry exports

Public OTLP exports are automatically split using a conservative 15 MiB
uncompressed size estimate to stay below the default 16 MiB transmitted /
32 MiB decoded ingest limits. A rejected multi-span HTTP 413 response triggers
smaller exports for that request. Successful requests are not resent by this
splitter. A single span that still exceeds the receiver's limit is reported
as a failed export; other spans in the batch are still attempted within the
configured export timeout. The usual `flush()` / `shutdown()` error handling
applies.

This does not change internal export mode or truncate captured attributes.

<!-- Links -->

[discord-image]: https://img.shields.io/discord/1395844148568920114?logo=discord&labelColor=%235462eb&logoColor=%23f5f5f5&color=%235462eb
[discord-url]: https://discord.gg/tPyffEZvvJ
[docs-image]: https://img.shields.io/badge/docs-traceroot.ai-0dbf43
[docs-url]: https://traceroot.ai/docs/tracing/get-started
[license-image]: https://img.shields.io/badge/License-Apache%202.0-blue.svg
[license-url]: https://opensource.org/licenses/Apache-2.0
[npm-image]: https://img.shields.io/npm/v/%40traceroot-ai%2Ftraceroot?label=traceroot&labelColor=CB3837&color=555555
[npm-url]: https://www.npmjs.com/package/@traceroot-ai/traceroot
[twitter-image]: https://img.shields.io/twitter/follow/TracerootAI
[twitter-url]: https://x.com/TracerootAI
[y-combinator-image]: https://img.shields.io/badge/Combinator-S25-orange?logo=ycombinator&labelColor=white
[y-combinator-url]: https://www.ycombinator.com/companies/traceroot-ai
