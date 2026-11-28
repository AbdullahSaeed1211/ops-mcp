# ops-mcp

MCP gateway for the ops-platform CRM. One Hono app serves stateless Streamable HTTP from a Cloudflare Worker (and from Node); each tenant has its own URL and its own CRM as upstream.

- **Live:** `https://mcp.example.com/t/<slug>/mcp` (also `https://ops-mcp.example.workers.dev`). Connect with OAuth (add the URL with no header and sign in at the CRM) or with a personal token.
- **Tools:** generated from the CRM's `/api/v1/openapi.json` plus composites: agent queue (`agent_*`), team and admin (`team_status`, `whats_due`, `whats_pending`, `list_recurring`, `team_report`, `assign_task`, `create_task`), and agency (`review_handoff`, `triage_inbox`, `client_status`, `tasks_bulk_*`). Profiles by query string: `?profile=agent` (27), `admin` (54), `all` (149, default).
- **Auth:** the caller's bearer token is forwarded to the CRM, so role and scope apply there. The gateway stores no credentials. Unauthenticated calls get a 401 with RFC 9728 resource metadata; each tenant CRM is its own OAuth authorization server.
- **Safety:** every DELETE plus `email_send` and `sms_send` need `confirmed: true`. Uploads, demo purge, voice number purchase and release, and voice settings are not exposed.
- **Observability:** every tool result carries `_meta.crmCalls` and `_meta.ms`; each call logs one JSON line.

## Run

```sh
npm install
OPS_API_URL=http://localhost:3000 TENANTS='{"demo":"http://localhost:3000"}' node src/server.mjs   # Node
npx wrangler dev                                                                                    # Workers runtime
CLOUDFLARE_ACCOUNT_ID=<account> npx wrangler deploy                                                 # deploy the Worker
```

Config: `OPS_API_URL` (default tenant), `TENANTS` (JSON slug to CRM origin), `PUBLIC_URL` (optional override for the metadata origin), `TRACE_CALLS=0` to silence call logs. On the Worker a tenant is reached through a service binding named `CRM_<SLUG>` in `wrangler.jsonc` when present, otherwise a public fetch. A push does not deploy.

## Layout

`src/core.mjs` tool list, per-request MCP server, cached token check, tracing · `src/app.mjs` Hono routes · `src/worker.mjs` and `src/server.mjs` runtime entries · `src/tools.mjs` OpenAPI to tools · `src/agent.mjs`, `admin.mjs`, `agency.mjs` composites · `src/crm.mjs` shared request wrapper, member cache, paging · `test/` race, OAuth, latency and before/after harnesses · `docs/HANDOFF.md` the full handoff.

Connect Claude Code: `claude mcp add --transport http crm https://mcp.example.com/t/acme/mcp`, then `/mcp` to sign in.
