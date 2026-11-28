# Benchmarks

On the reference deployment, a Worker with a service binding has a p50 about 2.8 times lower on `/health` and on a 401, and 4.6 times lower with one upstream call, than the same code on a container host, and the read-only tool sweep has a median of medians of 135 ms. The gains came from the platform and from fewer CRM calls per tool, not from the web framework.

These are measurements from one reference deployment in one region. Numbers vary with region, CRM size and load; use them for proportions, not as guarantees.

## Gateway only: container host versus Worker

Each cell is p50 and p95 in milliseconds, from 40 interleaved requests over a kept-alive connection. The Worker reaches the CRM through a service binding.

| Request | Container host (p50 / p95) | Worker with service binding (p50 / p95) |
| --- | --- | --- |
| `GET /health` | 249 / 357 | 88 / 111 |
| `POST` without a token (401) | 246 / 268 | 88 / 97 |
| Gateway plus one upstream call | 492 / 865 | 106 / 410 |

`/health` and the 401 do no upstream work, so they show the cost of reaching the gateway itself. The third row adds one CRM call. Reproduce it with `node test/gateway-ab.mjs <baseUrlA> <baseUrlB> <tenantSlug> 40`, which alternates requests between the two deployments over kept-alive connections and needs no real token.

## Read-only tool sweep through the Worker

`test/sweep.mjs` called every read-only tool (39 tools) through the Worker, 5 warm runs each.

| Measure | Value |
| --- | --- |
| Median of the per-tool medians | 135 ms |
| 90th percentile of the per-tool medians | 318 ms |
| Tools with p50 under 200 ms | 31 of 39 |

The slowest tools (p50, ms):

| Tool | p50 |
| --- | --- |
| `export_activity` | 514 |
| `whats_due` | 337 |
| `whats_pending` | 323 |
| `team_report` | 318 |
| `triage_inbox` | 317 |
| `record_context` | 300 |
| `list_recurring` | 282 |
| `client_status` | 207 |

## CRM calls per tool

The number of CRM requests behind one tool call, before and after reducing round trips. It is reported by the gateway as `_meta.crmCalls` and measured with `test/compare.mjs`.

| Tool | Before | After |
| --- | --- | --- |
| `whats_due` | 5 | 1 (2 when the member list is cold) |
| `whats_pending` | 5 | 2 |
| `list_recurring` | 5 | 2 |
| `team_status` | 2 | 1 |

The member list is cached for 60 s, which is why a cold list adds a call. The shared list helper loads the first page and then the remaining pages together, so a tool that lists more than 100 rows adds one parallel step, not one call per row.

## Framework comparison

Hono against plain `node:http` on the same Node process differs by under 1 ms per request. The framework is not a factor in the figures above.

## Methodology

- **One reference deployment, one region.** Absolute numbers will differ elsewhere.
- **Interleaved requests.** For the host comparison, requests alternated between the two hosts so network drift affects both equally.
- **Kept-alive connection.** Connection setup is excluded from the per-request figures.
- **Percentiles.** p50 and p95 are taken over the samples of each case; the sweep reports the p50 of the warm runs per tool (the first call, which is cold, is reported separately as `coldMs`).
- **Read-only.** The sweep calls only tools annotated `readOnlyHint` and lists what it skips.

## How to re-run

Each file's header comment has the usage.

| Harness | Usage | Reports |
| --- | --- | --- |
| `test/sweep.mjs` | `MCP_TOKEN=... node test/sweep.mjs <mcpUrl> [warmRuns]` | One JSON line per read-only tool: cold ms, p50, min, max, response size, CRM calls |
| `test/compare.mjs` | `node test/compare.mjs <oldDir> <newDir> <crmUrl> <token> [warmRuns]` | Starts each checkout as a Node gateway, counts CRM requests per tool call and prints cold and warm milliseconds before and after |
| `test/pages.sh` | `sh test/pages.sh <token> <crm-origin>` | Time to first byte, total time, size and status for the CRM's web pages, four requests each (the CRM itself, not the gateway; needs `python3` and `curl`) |
| `test/bench.mjs` | `node test/bench.mjs <mcpUrl> <token> [n]` | p50, p95 and max for chosen tools; flags any tool whose p95 is over 200 ms |
| `test/bench-writes.mjs` | `node test/bench-writes.mjs <mcpUrl> <tokens.json> [n]` | Latency of the agent write loop |

Use the Worker URL as `<mcpUrl>` to measure the Worker, and a Node gateway URL to measure the container host.
