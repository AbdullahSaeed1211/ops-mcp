# AI-first CRM: MCP gateway and agent queue

Status: proof of concept built and tested locally; Railway service redeployed; CRM changes not yet committed or deployed.

## 1. Verdict

It works, and it is small. A real Claude agent connected to the MCP server, took tasks from the queue, posted notes and completed them. Two agents raced for six tasks and each task was claimed exactly once. The CRM already has what makes this cheap: an OpenAPI document that describes itself, personal API tokens that act with the owner's role and scope, and compare-and-set task writes.

What stands between the PoC and "every tenant brings agents": four CRM changes (section 5), a proper agent identity (section 4), and one shared gateway with a tenant registry (section 3).

## 2. What the PoC proved

Run on a local CRM (`pnpm dev`, seeded) with the MCP server in `crm/ops-mcp`. Rerun: `node test/poc-agents.mjs <mcpUrl> <crmUrl> <tokens.json>`.

| Check | Result |
| --- | --- |
| MCP tools generated from `/api/v1/openapi.json` | 109 tools (about 68 KB listing); new endpoints appear within 5 minutes, no code change |
| Atomic claim (two raw `PATCH` with the same `expectedUpdatedAt`) | one 200, one 409 `CONFLICT` |
| Two agents over MCP, six queue tasks | each claimed once; urgent first; each loser re-peeked and took the next task; 3.7 s total with comments |
| Real Claude (`claude -p`, Sonnet) with only `agent_*` tools | claimed two tasks, wrote deliverables, completed both, stopped on an empty queue |
| Token from tenant A against tenant B's URL | 401 from tenant B's CRM, surfaced as an error |
| Latency, local, median of 5 | `agent_whoami` 18 ms, `agent_queue_peek` 26 ms, `tasks_list` 18 ms, `report_team` 339 ms (N+1 reads) |

Findings the PoC exposed, all verified by running them:

1. **Bearer tokens fail on collaboration routes.** Comments, search, notifications, email and files return 401 with an `ops_` token because `server/collaboration/auth.ts` only reads the session cookie. An 8-line patch fixes it (`docs/crm-bearer-collaboration.patch`, applied to the local checkout only).
2. **The task list has no queue filters.** Only `q`, `stageId`, `assigneeId`, `projectId`. "Unassigned" and "open" are computed by the gateway, and `stageCategory` and `completedAt` appear only on the single-task read, so peek costs one read per candidate.
3. **A new task defaults to its creator as assignee.** A queue task must be created with `primaryAssigneeId: null, assigneeIds: []`.
4. **Task changes write no activity rows.** After about 40 API writes the `activity` table held 0 rows. Only `changeStage` (leads and deals) emits `stage.changed`. `comment.added` and `assignment.changed` are declared but nothing emits them. Reports cannot rely on the activity log for tasks.
5. **No way to read comments or email over the API.** Only create and delete exist for comments; there is no list for comments, record activity, time entries or email messages.
6. **Claim leaves the task in its stage.** Moving to an active stage needs a stage id, and there is no workflows endpoint.

Not tested: the production CRM in the browser (no writes to production were made), staff-role visibility of an unassigned queue, Gmail, OAuth.

## 3. Architecture

```
agent (Claude, any MCP client)  ──Bearer ops_…──▶  mcp.example.com/t/<slug>/mcp
                                                      │  tenant registry: slug → CRM origin
                                                      │  tools = OpenAPI-generated + agent_* + report_*
                                                      ▼
                                              <tenant CRM>/api/v1/…   (the CRM enforces role, scope, tenant)
```

- **One server, many tenants.** The URL carries the tenant (`/t/<slug>/mcp`); `/mcp` is the default tenant. Built and tested. Tools take no tenant argument. A distinct URL per tenant also stops clients that dedupe connectors by URL (a reference product hit this).
- **No credentials in the gateway.** The caller's token is forwarded; the CRM checks it. A token minted by tenant A is rejected by tenant B because token validation runs in the tenant's own database. This is the same trust model as a reference product's gateway, without a central auth service.
- **Tenant registry.** Now: the `TENANTS` env var. Next: a registry the provisioning script writes (`tenant:provision` adds the slug and origin). It must be the same source as the shared-domain registry in [shared-domain-tenancy](../../ops-platform/docs/plans/shared-domain-tenancy.md), step 1: exact hostname to tenant, unknown hosts rejected, tenant never taken from a client header.
- **Fit with the two-Worker plan.** The MCP gateway is a third, independent edge component. It needs only the registry and each tenant's public API, so it ships before any shared backend and keeps working unchanged if the proxy stage is the furthest that plan goes. When the shared backend lands, the registry entry changes from a tenant origin to a tenant id on the shared origin; agents' URLs do not change.
- **Platform.** Keep TypeScript, not Laravel: the MCP SDK is TypeScript, the CRM is TypeScript, and the gateway holds no state. Railway Node is fine now. Move it to a Worker once the registry exists, using a service binding to each tenant Worker (no public hop, no cold network path). Do not move it earlier; the Worker move adds nothing the PoC needs.
- **Tool profiles.** 109 tools is too many for a worker agent. Add `?profile=agent` (about 10 tools: queue, claim, progress, complete, release, comments, record read, email) and `?profile=admin` (reports and management). a reference product's 339 KB listing is the cautionary case.
- **Auth later.** Static tokens now. For clients that only speak OAuth, copy a reference product's resource-server shape: `/.well-known/oauth-protected-resource`, a 401 with `WWW-Authenticate: Bearer resource_metadata=…`, dynamic client registration with PKCE S256, and an owner consent screen. The CRM becomes the authorization server. That is a separate phase.
- **Safety.** Done: every DELETE, `email_send` and `sms_send` need `confirmed: true`; uploads, demo purge, number purchase/release and voice settings are blocked. Add: per-token rate limit, an audit row per tool call (a reference product has none), and a separate "agent may not delete" rule enforced in the CRM, since the confirm flag cannot prove a human approved.

## 4. The agent model

**Identity.** Add `kind: human | agent` to members. An agent is a member with role `staff` that needs no invitation email, plus an owner-only `POST /members/:id/tokens` (name, `expiresAt`, `readOnly`). Today only owners and managers can mint tokens, and only for themselves, so every agent would act as a person. Reports need the human/agent split, and revoking an agent must not touch a person.

**Queue.** A task is claimable when it is unassigned, in a `backlog` or `open` stage, and not blocked. Order: priority, due date, rank.

- `claim`: the existing compare-and-set write sets `primaryAssigneeId`, `claimedAt`, `leaseExpiresAt` and moves the task to the first `active` stage. A loser gets 409 and peeks again. An expired lease can be taken over.
- `heartbeat`: extends the lease. `release`: clears the claim with a reason note. `complete`: existing endpoint.
- A cron job (`/api/v1/internal/cron` already exists) returns expired leases to the queue and emits `task.lease_expired`.
- Staff scope may hide unassigned tasks from an agent. Decide whether the queue is visible to staff by project membership or by a per-agent "queue" group. Unverified.

**Work protocol.** The agent reads the task, its record (lead, deal, project) and comments, does the work with its own tools, posts progress notes, and completes with the deliverable in the summary or releases with a reason. Everything lands on the task, so humans see agent work in the same place as their own.

**Email.** Agents keep their own Gmail through their own connector; the CRM does not read Gmail. Two CRM endpoints close the loop: `POST /email/log` (record an external message on a record without sending, so threads stay complete) and `GET /email?recordType&recordId` (read what the CRM holds, including inbound mail to `r-<token>@` addresses). The CRM's own `email/send` stays for sends that should come from the tenant domain, behind `confirmed`.

**Wake-up.** Polling works today (`agent_queue_peek` is 26 ms). Webhooks exist (HMAC-signed, retried twice, best-effort); add `task.available`, `task.claimed`, `task.released`, `task.lease_expired` activity verbs so they fire for free. No realtime channel exists; skip SSE until polling proves too slow.

## 5. CRM changes, in order

Each follows the `add-api-endpoint` skill: a registry entry in `server/api/contracts.ts`, a thin route, a module command, and curl gates. Tasks write through the module so rules stay out of `apps/web`.

| # | Change | Why | Files |
| --- | --- | --- | --- |
| 1 | Bearer auth on collaboration routes | unblocks comments, search, email, notifications, files | `server/collaboration/auth.ts` (patch ready) |
| 2 | Queue filters on `tasks.list`: `unassigned`, `stageCategory`, `priority`, `dueBefore`, `sort`; add `stageCategory` and `completedAt` to list rows | one request replaces N+1 peek | `server/api/work-lists.ts`, `contracts-extra.ts` |
| 3 | Reads: `GET /comments`, `GET /records/:type/:id/activity`, `GET /email`, `GET /workflows` (stages with category) | agents and reports need to read what they write | new routes under `app/api/v1` |
| 4 | Emit activity for task create, assign, claim, complete, comment; add `actorKind` | reports and webhooks depend on it (finding 4) | `packages/modules/work/src/commands/tasks.ts`, activity values |
| 5 | `claim`, `heartbeat`, `release` plus `claimedAt`, `leaseExpiresAt` and a migration; lease-expiry cron | real queue semantics | `packages/modules/work`, `apps/web/src/migrations/`, Payload tasks collection |
| 6 | Agent members and owner-minted tokens with expiry and read-only | identity and revocation | `packages/modules/identity`, `server/auth/api-tokens.ts` |
| 7 | `POST /time`, `POST /email/log` | time and external mail on the record | `server/time/entries.ts`, mail-inbound repository |
| 8 | `GET /reports/agents`, `GET /reports/figures` | admin reporting | `server/queries/reports.ts`, `server/time/report.ts` |

Items 1 and 2 plus the registry make the product usable by agents. 4 and 8 make it manageable by admins.

## 6. Reporting

Admins need, per agent and per period: tasks claimed, completed, released, expired; time from claim to done; notes, emails and minutes logged; open leases older than a threshold; and a human-versus-agent split. Today `Figures` is a server-rendered page with no JSON, and the activity log has no task rows. Build order: item 4 (events), then item 8 (JSON endpoint), then expose it as an MCP `report_*` tool and a Figures panel. The PoC `report_team` tool is a stopgap computed from task rows; it cannot show released or expired work.

## 7. Phases and gates

1. **Ship what exists (days).** Commit the bearer fix, deploy the CRM, add DNS, point `mcp.example.com` at the service. Gate: a real agent on the production CRM completes a test task and posts a note.
2. **Queue and identity (1 to 2 weeks).** Items 2, 4, 5, 6, 3. Gate: the race test passes on the real endpoint; a revoked or expired agent token gets 401; lease expiry returns a task to the queue.
3. **Reporting and email (1 week).** Items 7, 8; tool profiles; per-token rate limit; audit row per call. Gate: an owner reads agent throughput from one tool call.
4. **Second tenant.** Registry from provisioning, second tenant on its own origin. Gate: tenant A's agent cannot read or claim tenant B's tasks (tested with both tokens against both URLs).
5. **OAuth and Worker move.** Consent screen, DCR, `resource_metadata` challenge; gateway as a Worker with service bindings. Gate: a client that supports only OAuth connects without a pasted token.

## 8. Risks and decisions for you

- **Tokens act as a person.** Until item 6, an agent token is a manager's token. Do not hand one to a client's agent before that.
- **The confirm flag is advisory.** A misbehaving agent can set it. The real control is the CRM refusing deletes for agent members.
- **Staff queue visibility** is unverified and may force a role or group decision.
- **Lease length.** Short leases return stuck work fast but duplicate effort on slow tasks; pick a default (suggest 30 minutes with heartbeat) per workflow.
- **Pricing and terms** for "bring your own agent" are open: who pays for model use, and what an agent may do in a client's tenant.
- **Licence.** The CRM code licence is still open (ADR-0003); a buyer's agents will call a proprietary API.
- **Decision needed:** commit and deploy item 1 now? It changes production auth behavior for four route families.
