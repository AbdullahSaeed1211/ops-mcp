# Security policy

## Reporting a vulnerability

Report vulnerabilities privately through the GitHub Security tab of this repository ("Report a vulnerability"). Do not open a public issue for a security problem. Include the affected version, the steps to reproduce, and the impact you see. Do not include working tokens.

## Scope

In scope: the code in this repository, that is the gateway's routes, token handling, profile enforcement, confirmation gating, tool generation and the connect page.

Out of scope: the CRM the gateway fronts, including its OAuth server, roles and record scope (report those to the CRM project), and the security of the host you deploy on.

## Security model in brief

- **The CRM is the authority.** The gateway forwards the caller's bearer token to the CRM, and the CRM decides what that person may do. A profile limits what a connection sees and may call; it is not a permission boundary.
- **No credentials of its own.** The gateway issues no tokens and keeps nothing on disk. Tokens are held in memory only as keys of the token-check and member-list caches, which are bounded and cleared on restart.
- **Authentication.** A request needs a bearer token that starts with `ops_`, otherwise it gets a 401 challenge with RFC 9728 resource metadata that points at the tenant's CRM as the authorization server. A valid check is cached for 30 s, then served stale while revalidated (up to 10 minutes). A token the CRM rejects with 401 is refused.
- **Tenant isolation.** Each request resolves one tenant from the URL slug and talks only to that tenant's CRM origin. Slugs are restricted to `[a-z0-9-]`.
- **Confirmed actions.** Generated tools for `DELETE` operations, `email_send` and `sms_send` refuse to run unless `confirmed` is `true`. `invoice_send` returns a preview unless `confirmed` is `true`.
- **Blocked tools.** File upload and download, demo status and purge, and voice number, settings, session and call operations are never exposed (`BLOCKED` in `src/tools.mjs`).
- **Writes are not retried.** A failed write is reported, not repeated.
- **Connect page.** Tenant text is HTML-escaped; `logoUrl` must be `https://` and `accent` a `#rrggbb` value.
- **Known limit.** After a token is revoked, the gateway's own check can keep accepting it for up to 30 s, plus one more request served from the stale entry. The CRM rejects the actual API call immediately.
