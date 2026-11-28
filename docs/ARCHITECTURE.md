# Architecture

ops-mcp is a stateless gateway: every request is authenticated against the tenant's CRM, answered by a freshly built MCP server, and forwarded to the CRM with the caller's own token. It stores nothing, so any Worker isolate or Node process can serve any request. This document describes the code as it is; the tool list is in [TOOLS.md](TOOLS.md) and deployment in [DEPLOYMENT.md](DEPLOYMENT.md).

**Contents:** [Request lifecycle](#request-lifecycle) · [Module map](#module-map) · [Caching](#caching) · [Statelessness](#statelessness) · [How tools are generated](#how-tools-are-generated) · [Profiles and dispatch](#profiles-and-dispatch) · [Tracing](#tracing) · [Trade-offs](#trade-offs) · [What the gateway does not do](#what-the-gateway-does-not-do)

## Request lifecycle

```mermaid
sequenceDiagram
  participant C as MCP client
  participant G as Gateway (app.mjs, core.mjs)
  participant R as CRM (tenant origin)
  C->>G: POST /t/acme/mcp (no token)
  G-->>C: 401 + WWW-Authenticate resource_metadata
  C->>G: GET /.well-known/oauth-protected-resource/t/acme/mcp
  G-->>C: resource, authorization_servers = [CRM origin]
  C->>R: OAuth sign-in (discovery, registration, PKCE)
  R-->>C: access token (ops_...)
  C->>G: POST /t/acme/mcp + Bearer token, tools/call
  G->>G: token check (cache: fresh 30 s, stale to 10 min)
  G->>R: GET /api/v1/me (only when the cache cannot answer)
  G->>R: composite or generated tool calls (caller's token)
  R-->>G: JSON
  G-->>C: result + _meta {crmCalls, ms}
```

The steps for `POST /t/<slug>/mcp` (and `/mcp` for the tenant with slug `default`), in the order `src/app.mjs` runs them:

1. Look the slug up in the registry. It must match `[a-z0-9-]+` and exist, otherwise 404 `unknown tenant`.
2. Read the bearer token. A token that is missing or does not start with `ops_` gets 401 with `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource<request path>"`.
3. Check the token (see [caching](#caching)). A 401 from the CRM gets 401 with `error="invalid_token"`. Any other outcome, including a network error, lets the request continue; the CRM then rejects the real call itself.
4. A method other than `POST` gets 405.
5. Validate `?profile=` (default `daily`). An unknown name gets 400 with the list of valid names.
6. Build an MCP `Server` and a `WebStandardStreamableHTTPServerTransport` in JSON-response mode, hand the request to it, then close both without waiting.

Other routes: `GET /health` (status and tenant count), `GET /.well-known/oauth-protected-resource` and `.../mcp` (the `default` tenant), `GET /.well-known/oauth-protected-resource/t/<slug>/mcp`, and `GET /t/<slug>` (the connect page). Anything else is 404 JSON.

The resource metadata document follows RFC 9728: `resource` (gateway URL of the MCP endpoint), `resource_name` (tenant name), `resource_documentation` (when `docsUrl` is set), `authorization_servers` (the tenant's CRM origin), `bearer_methods_supported: ["header"]` and `scopes_supported: ["full_access", "read_only"]`. The gateway is not an authorization server: the CRM is, which is why sign-in happens at the CRM and the gateway never sees a password.

## Module map

| Module | Responsibility |
| --- | --- |
| `src/worker.mjs` | Cloudflare entry. Parses `TENANTS` and `OPS_API_URL`, finds `CRM_<SLUG>` service bindings, builds the app, and rebuilds it only when `OPS_API_URL`, `TENANTS` or `PUBLIC_URL` change |
| `src/server.mjs` | Node entry. Same app, global `fetch`, `PORT` (default 8080) |
| `src/app.mjs` | Hono routes, 401 challenge, resource metadata, the per-request transport, background-work hook (`waitUntil` on Workers, a detached promise on Node) |
| `src/core.mjs` | Profiles, the MCP server per request, tool dispatch, token check cache, tool list cache, tracing |
| `src/tools.mjs` | Turns the CRM's OpenAPI document into MCP tools; confirmation gating; the blocked list; the generic call path |
| `src/tenants.mjs` | Parses the registry, validates branding fields, builds the default instructions |
| `src/connect-page.mjs` | The HTML page at `/t/<slug>`, with escaped tenant text |
| `src/crm.mjs` | Shared client for composite tools: request wrapper with read retry, member list cache, paging, name lookups |
| `src/agent.mjs` | Agent queue and `record_context` tools (built on the shared client) |
| `src/admin.mjs`, `agency.mjs`, `dialer.mjs`, `billing.mjs`, `staff.mjs` | Composite tools by area, built on `crm.mjs` |

`core.mjs` is runtime-neutral: it uses no Node-only APIs and receives `fetchFor(baseUrl)` and `defer(promise)` from the entry, which is how one codebase runs on both runtimes.

## Caching

All caches live in module memory, so each Worker isolate or Node process has its own copy and none survives a restart. Each is bounded.

| Cache | Key | Lifetime | Behaviour |
| --- | --- | --- | --- |
| Token check | `origin` and token | Fresh 30 s; stale-while-revalidate until 10 min | Fresh: accept. Stale: accept now, re-check in the background. Older or unknown: wait for `GET /api/v1/me`. A 401 deletes the entry. Cleared whole at 5000 entries |
| Tool list | `origin` | 5 minutes | The first load waits for the OpenAPI document (15 s timeout). After 5 minutes the old list is served and a refresh runs in the background |
| Member list | `origin` and token | 60 s | Used by composite tools to turn names into ids and back. Only active members; only a successful response is stored. Cleared whole at 200 entries |

The token cache exists so that a known-good token never waits on an extra round trip. The cost is that the gateway can keep accepting a revoked token for up to 30 s after its last successful check, plus one more request answered from the stale entry before the background check removes it. The CRM rejects the actual API call as soon as the token is revoked, so what lags is the gateway's own answer, not access to CRM data. A failed background refresh is swallowed and the previous entry stays.

## Statelessness

Each request builds a new MCP server and transport (`sessionIdGenerator: undefined`, `enableJsonResponse: true`) and closes them after the reply. There are no MCP sessions, no SSE streams to resume and no `GET` stream. Why:

- Two requests from one client are not guaranteed to reach the same Worker isolate, so session state would need a shared store; a stateless gateway needs none.
- With nothing to route or drain, adding or losing an isolate or process changes nothing for clients.

The consequence: server-initiated messages are not possible, and `GET` and `DELETE` on the MCP endpoint answer 405 for authenticated callers.

## How tools are generated

`buildTools(doc)` in `src/tools.mjs` walks the OpenAPI document's `paths`. For each operation with an `operationId` that is not in `BLOCKED`:

- The tool name is the `operationId` with every character outside `A-Za-z0-9_-` replaced by `_` (`email.send` becomes `email_send`).
- The description is the operation summary followed by `[METHOD path]`.
- The input schema has one property per path or query parameter (required when the parameter is), plus `body` (the `application/json` request schema) when the operation has one.
- `readOnlyHint` is true for `GET`; `destructiveHint` is true for `DELETE`.
- A `DELETE`, or `email.send` or `sms.send`, gets a required boolean `confirmed`. The call is refused unless it is exactly `true`.

At call time the generic path substitutes path parameters (URL-encoded), sends query parameters, forwards the caller's token, and gives each call a 30 s timeout. A non-2xx answer becomes an error result `HTTP <status>: <body>`. Header and cookie parameters are not forwarded. Because the tools come from the document, a CRM that adds an operation exposes it in the `full` profile on the next tool list refresh, with no gateway change.

Composite tools are different: they are written by hand in `src/*.mjs`, call the CRM's REST API directly, and return compact JSON with names instead of ids. They exist to turn a chain of calls into one answer.

## Profiles and dispatch

`profileTools(profile, generated)` in `src/core.mjs` is the single definition of what a profile contains:

| Profile | Composite part | Generated part |
| --- | --- | --- |
| `daily` | the 14 names in `DAILY` | none |
| `staff` | the names in `STAFF` | generated tools whose name matches `STAFF_GENERATED` |
| `agent` | all agent tools, plus `review_handoff`, `my_day`, `call_list`, `request_call` | names matching `AGENT_GENERATED` |
| `admin` | admin tools, plus agency, dialer, billing and staff tools except `review_handoff` | names matching `ADMIN_GENERATED` |
| `full` (and `all`) | every composite tool | every generated tool |

`tools/list` returns the profile's tools. `tools/call` recomputes the same set and calls the tool only if its name is in it; otherwise it returns an error that names the profile and says that `profile=full` shows every tool. Enforcement therefore does not depend on the client hiding anything. Dispatch tries the composite tools first, then the generated ones. `review_handoff` is excluded from `admin` (it is a worker's hand-off) but is part of `daily`, `agent` and `full`.

A profile limits the surface, not the authority. The token decides what the CRM allows, so `profile=full` with a read-only token still cannot write, and `profile=daily` does not stop a manager token from doing what a manager may do through those 13 tools.

The `daily` set is a contract: adding or removing a name there changes what every default connection can do, so it is treated as a breaking change.

## Tracing

Each tool call wraps the upstream `fetch` in a counter. The result carries `_meta: { crmCalls, ms }` and the gateway writes one JSON line per call: `tool`, `ms`, `upstreamCalls`, `upstreamMs` and `err`. `TRACE_CALLS=0` silences the log. The count includes only calls made while running the tool: the token check and the OpenAPI refresh are not counted. `ms` is the wall time of the whole call.

This is what the call-count work in [BENCHMARKS.md](BENCHMARKS.md) was measured with.

## Trade-offs

- **Stateless over streaming.** Simple scaling and no session store, at the price of no server push.
- **Cached token check over a check on every call.** Faster, with a bounded window in which the gateway's own answer lags a revocation (see [caching](#caching)).
- **Process-local caches over a shared store.** No extra service to run; each isolate warms its own caches, so the first request on a new isolate is slower.
- **Generated profiles depend on the OpenAPI document.** `staff`, `agent`, `admin` and `full` load it to compute the visible set, so a CRM outage on a cold isolate breaks listing and calling there. `daily` is composites only and never loads it; only `tasks_bulk_create` reads it, to check request-key support.
- **Composite tools call the REST API directly.** They are tied to the CRM's response shapes; that is why they are few and why the `daily` contract is guarded.
- **Retries are conservative.** Reads retry once, after 150 ms, on a network error or a 5xx: composite tools through `crm.mjs` and generated tools alike. Writes are never retried. The CSV exports behind `team_report` are not retried.
- **Paging is capped.** The shared list helper reads up to five pages of 100 rows (fewer where a caller asks for fewer), so summary tools on very large workspaces see the first rows only.
- **The member list is cached for 60 s.** A renamed person can appear under the old name for up to a minute.

## What the gateway does not do

- It does not issue, store or revoke tokens; the CRM is the authorization server.
- It does not decide permissions; the CRM enforces role and scope on every call.
- It does not keep sessions, queues or a database.
- It does not place phone calls, upload or download files, purge demo data, or manage voice numbers and settings (`BLOCKED` in `src/tools.mjs`).
- It does not translate or merge tenants: one request talks to one tenant's CRM.
- It does not convert currencies: the billing summaries add amounts as written.
