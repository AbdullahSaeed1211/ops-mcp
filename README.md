# ops-mcp

MCP server for the ops-platform CRM. Stateless Streamable HTTP at `/mcp`; tools are generated from the CRM's `/api/v1/openapi.json`, so new endpoints appear without code changes.

- Auth: client sends `Authorization: Bearer ops_...` (personal API token, Settings, Profile). The token is forwarded to the CRM, so role and record scope apply.
- Safety: every DELETE plus `email_send` and `sms_send` need `confirmed: true`. Uploads, demo purge, voice number purchase/release and voice settings are not exposed.
- Env: `OPS_API_URL` (default `https://crm.example.com`), `PORT`.
- Deployed at https://mcp.example.com (Railway).

Connect: `claude mcp add --transport http crm https://mcp.example.com/mcp --header "Authorization: Bearer ops_..."`
