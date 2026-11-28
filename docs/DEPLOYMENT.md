# Deployment

ops-mcp deploys as a Cloudflare Worker (`src/worker.mjs`) or as a Node process (`src/server.mjs`); both serve the same Hono app. This document covers both, adding a tenant, connecting clients, a verification checklist and rollback. Variable meanings are in the [README](../README.md#configuration).

**Contents:** [Cloudflare Workers](#cloudflare-workers) · [Node](#node) · [Adding a tenant](#adding-a-tenant) · [Connecting clients](#connecting-clients) · [Verification checklist](#verification-checklist) · [Rollback](#rollback)

## Cloudflare Workers

1. Install dependencies and sign in:

   ```sh
   npm install
   npx wrangler login
   ```

2. Copy the example config. `wrangler.jsonc` is git-ignored, so each deployment keeps its own:

   ```sh
   cp wrangler.example.jsonc wrangler.jsonc
   ```

3. Edit `wrangler.jsonc`:

   | Key | Meaning |
   | --- | --- |
   | `name` | Worker name (`ops-mcp` in the example) |
   | `main` | `src/worker.mjs` |
   | `compatibility_date`, `compatibility_flags` | The example sets `nodejs_compat` |
   | `workers_dev` | `true` serves the Worker on your workers.dev subdomain |
   | `routes` | Optional. `[{ "pattern": "mcp.example.com", "custom_domain": true }]` serves from your own hostname; the DNS zone must be on the same Cloudflare account |
   | `observability` | `{ "enabled": true }` keeps the per-call log lines |
   | `vars.TENANTS` | JSON string, see below |
   | `services` | Optional service bindings, see below |

   Other variables go under `vars` too: `PUBLIC_URL`, `OPS_API_URL`, `TRACE_CALLS`.

4. Deploy:

   ```sh
   npm run deploy      # wrangler deploy
   ```

   Use `npm run dev` (`wrangler dev`) to run the Worker locally first.

### TENANTS formats

`TENANTS` is a JSON object keyed by slug. A value is either the CRM origin as a string, or an object:

```json
{
  "acme": {
    "origin": "https://crm.example.com",
    "name": "Acme",
    "instructions": "Optional text the model receives on connect.",
    "logoUrl": "https://crm.example.com/logo.png",
    "accent": "#2563eb",
    "docsUrl": "https://docs.example.com/crm"
  }
}
```

Inside `wrangler.jsonc` the value is a string, so quotes are escaped: `"TENANTS": "{\"acme\":\"https://crm.example.com\"}"`. `origin` is required; a trailing slash is removed. `logoUrl` must start with `https://` and `accent` must be `#rrggbb`, or the field is ignored. Slugs must match `[a-z0-9-]+` to be reachable. `OPS_API_URL` adds a tenant named `default` served at `/mcp`. The gateway does not start with no tenants or with invalid JSON.

### Service bindings

A service binding lets the gateway call a tenant's CRM Worker directly, skipping DNS, TLS and the public edge. Name it `CRM_<SLUG>`: the slug upper-cased with dashes turned into underscores (`acme` gives `CRM_ACME`, `acme-co` gives `CRM_ACME_CO`).

```jsonc
"services": [{ "binding": "CRM_ACME", "service": "<the CRM Worker's name>" }]
```

The binding is matched to the tenant by origin. Without a binding the gateway uses a public `fetch` to the origin. The CRM Worker must be on the same Cloudflare account.

## Node

Requires Node.js 22 or newer.

```sh
npm install
TENANTS='{"acme":"https://crm.example.com"}' \
PUBLIC_URL=https://mcp.example.com \
PORT=8080 \
npm start            # node src/server.mjs
```

| Variable | Notes |
| --- | --- |
| `TENANTS`, `OPS_API_URL` | Tenant registry, as above. At least one is required |
| `PUBLIC_URL` | Set it when the gateway is behind a proxy or TLS terminator, so the 401 challenge and the metadata carry the public origin. Without it the incoming request's origin is used |
| `PORT` | Defaults to `8080` |
| `TRACE_CALLS` | `0` silences the JSON log line per tool call |

The process logs one line on start and one JSON line per tool call on stdout. The repository has no Dockerfile; to run in a container, use a Node 22 image, install production dependencies, and start `node src/server.mjs`. `GET /health` is suitable as a health check. The `railway.json` file in the repository sets the start command and the health check for one container host; any other host needs the same two settings.

## Adding a tenant

1. Add the slug and CRM origin to `TENANTS` (Worker `vars` or the Node environment). Add branding fields if wanted.
2. On Workers, add a `CRM_<SLUG>` service binding if the CRM is a Worker on the same account.
3. Redeploy (Workers) or restart (Node). The Worker rebuilds its app when `TENANTS` changes.
4. The tenant's addresses are `<gateway>/t/<slug>/mcp` (MCP endpoint) and `<gateway>/t/<slug>` (connect page). Run the [verification checklist](#verification-checklist) with that slug.

## Connecting clients

**OAuth sign-in (recommended).** A client that supports MCP authorization needs only the address:

1. The client calls the endpoint without a token and gets 401 with `resource_metadata`.
2. It reads the resource metadata, whose `authorization_servers` entry is the tenant's CRM.
3. It signs the person in at the CRM (discovery, dynamic client registration, PKCE) and receives a token that starts with `ops_`. The CRM issues and refreshes tokens; the gateway does not. `test/oauth-flow.mjs` exercises this flow end to end.
4. It sends the token on every request. When the CRM revokes it, the gateway answers 401 with `error="invalid_token"` and the client signs in again.

For Claude Code:

```sh
claude mcp add --transport http crm https://mcp.example.com/t/acme/mcp
```

then run `/mcp` and choose Authenticate. Other clients: add a custom connector (Streamable HTTP) with the same address and no headers. The connect page at `/t/<slug>` shows these instructions with the tenant's own address.

**Token alternative.** Send a CRM-issued token (it must start with `ops_`) as a header, for agents and scripts:

```sh
claude mcp add --transport http crm https://mcp.example.com/t/acme/mcp --header "Authorization: Bearer ops_..."
```

**Choosing a profile.** Append `?profile=<name>` to the address: `daily` (default), `staff`, `agent`, `admin`, `full` (alias `all`). See [TOOLS.md](TOOLS.md).

## Verification checklist

Replace `GATEWAY` and `acme`.

| Check | Command | Expect |
| --- | --- | --- |
| Health | `curl -s GATEWAY/health` | `{"status":"ok","tenants":N}` |
| Challenge | `curl -si -X POST GATEWAY/t/acme/mcp` | 401 and a `www-authenticate` header containing `resource_metadata="GATEWAY/.well-known/oauth-protected-resource/t/acme/mcp"` |
| Metadata | `curl -s GATEWAY/.well-known/oauth-protected-resource/t/acme/mcp` | JSON with `resource`, `resource_name` (the tenant name) and `authorization_servers` (the CRM origin) |
| Connect page | `curl -s GATEWAY/t/acme` | HTML titled "Connect to" and the tenant name |
| Unknown tenant | `curl -si GATEWAY/t/nope/mcp` | 404 `unknown tenant` |
| Bad profile | an authenticated request with `?profile=x` | 400 listing the valid profiles |
| Tool list per profile | `tools/list` with a valid token, once per profile | `daily` returns 13 tools; each wider profile returns more; `full` returns the most |

For the last check, a quick way is the MCP SDK client (`client.listTools()`) with a token, as `test/sweep.mjs` does, or a raw JSON-RPC request:

```sh
curl -s -X POST "GATEWAY/t/acme/mcp?profile=daily" \
  -H "authorization: Bearer $TOKEN" \
  -H "content-type: application/json" \
  -H "accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

Each tool result also carries `_meta.crmCalls` and `_meta.ms`, which confirms the upstream is reachable and shows its cost.

## Rollback

The gateway keeps no state, so rolling back means running the previous code again.

- **Workers:** redeploy the previous commit with `wrangler deploy`, or use `wrangler rollback` to return to an earlier deployed version.
- **Node:** start the previous commit or container image.
- **Configuration only:** restore the previous `TENANTS`, binding or `PUBLIC_URL` value and redeploy; the Worker rebuilds its app when those values change.
- **A bad tenant entry:** remove or correct that slug; other tenants are unaffected because each request resolves one tenant.

After a rollback, run the verification checklist.
