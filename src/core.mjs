// Runtime-neutral gateway core: tool list, MCP server per request, cached token check. No Node-only APIs.
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/cfworker-provider.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { buildTools, callTool } from './tools.mjs'
import { AGENT_TOOLS, callAgentTool, isAgentTool } from './agent.mjs'
import { ADMIN_TOOLS, callAdminTool, isAdminTool } from './admin.mjs'
import { AGENCY_TOOLS, callAgencyTool, isAgencyTool } from './agency.mjs'
import { DIALER_TOOLS, callDialerTool, isDialerTool } from './dialer.mjs'
import { BILLING_TOOLS, callBillingTool, isBillingTool } from './billing.mjs'
import { STAFF_TOOLS, callStaffTool, isStaffTool } from './staff.mjs'
import { APPROVAL_TOOLS, callApprovalTool, isApprovalTool } from './approvals.mjs'
import { annotate } from './annotations.mjs'
import { defaultInstructions } from './tenants.mjs'

const TOOLS_TTL_MS = 5 * 60_000
const FRESH_MS = 30_000
const STALE_MS = 10 * 60_000
const AGENT_GENERATED = /^(guides_(list|get|create|update|match)|comments_list|email_(log|list)|records_(match|activity)|search_records|tasks_(get|create)|(leads|deals|contacts|organizations|projects)_get)$/u
const STAFF_GENERATED = /^(tasks_(list|get|update|move)|leads_(list|get)|contacts_(list|get)|organizations_(list|get)|projects_(list|get)|deals_(list|get)|comments_(list|create)|time_add|search_records|guides_(list|get|match)|notifications_list)$/u
const ADMIN_GENERATED = /^(members_|attendance_list|invitations_|billing_list|projects_|tasks_|leads_list|deals_list)/u

// Composite tools by name, and the tool sets a connection can choose. A profile decides what a connection sees and may call.
// It is not a permission boundary: the CRM decides what the signed-in person may do, whatever the profile.
const [A_AGENT, A_ADMIN, A_AGENCY, A_DIALER, A_BILLING, A_STAFF, A_APPROVAL] = [AGENT_TOOLS, ADMIN_TOOLS, AGENCY_TOOLS, DIALER_TOOLS, BILLING_TOOLS, STAFF_TOOLS, APPROVAL_TOOLS].map((list) => list.map(annotate))
const COMPOSITES = new Map([...A_AGENT, ...A_ADMIN, ...A_AGENCY, ...A_DIALER, ...A_BILLING, ...A_STAFF, ...A_APPROVAL].map((t) => [t.name, t]))
const named = (names) => names.map((n) => COMPOSITES.get(n)).filter(Boolean)
// the small, stable set for daily use; changes here are breaking changes
const DAILY = ['my_day', 'client_status', 'agent_queue_peek', 'agent_claim_task', 'agent_heartbeat', 'agent_progress', 'agent_complete_task', 'agent_release_task', 'review_handoff', 'whats_due', 'create_task', 'record_context', 'setup_overview', 'what_can_i_do']
const AGENT_ONLY = new Set(['review_handoff'])
const STAFF = ['what_can_i_do', 'my_day', 'client_status', 'create_task', 'record_context', 'routine_create', 'call_list', 'request_call', 'setup_overview']
export const DEFAULT_PROFILE = 'daily'
export const PROFILE_NAMES = ['daily', 'staff', 'agent', 'admin', 'full', 'all']

const toolCaches = new Map()
const tokenSeen = new Map()

const textError = (text) => ({ isError: true, content: [{ type: 'text', text }] })

/** `fetchFor(baseUrl)` returns the fetch to use for that upstream (a service binding or the global one); `defer(promise)` keeps background work alive after the response. */
export function createCore({ fetchFor, defer, log = () => {} }) {
  async function refreshTools(baseUrl) {
    const res = await fetchFor(baseUrl)(`${baseUrl}/api/v1/openapi.json`, { signal: AbortSignal.timeout(15_000) })
    if (!res.ok) throw new Error(`openapi ${res.status}`)
    const tools = buildTools(await res.json())
    toolCaches.set(baseUrl, { at: Date.now(), tools })
    return tools
  }

  // an expired list is served at once and refreshed in the background
  async function loadTools(baseUrl) {
    const hit = toolCaches.get(baseUrl)
    if (hit === undefined) return refreshTools(baseUrl)
    if (Date.now() - hit.at >= TOOLS_TTL_MS) defer(refreshTools(baseUrl))
    return hit.tools
  }

  function profileTools(profile, generated) {
    const gen = [...generated.values()].map(({ meta, ...tool }) => tool)
    if (profile === 'daily') return named(DAILY)
    if (profile === 'staff') return [...named(STAFF), ...gen.filter((t) => STAFF_GENERATED.test(t.name))]
    if (profile === 'agent') return [...A_AGENT, ...named(['what_can_i_do', 'review_handoff', 'my_day', 'call_list', 'request_call']), ...gen.filter((t) => AGENT_GENERATED.test(t.name))]
    if (profile === 'admin') return [...A_ADMIN, ...[...A_AGENCY, ...A_DIALER, ...A_BILLING, ...A_STAFF, ...A_APPROVAL].filter((t) => !AGENT_ONLY.has(t.name)), ...gen.filter((t) => ADMIN_GENERATED.test(t.name))]
    return [...COMPOSITES.values(), ...gen]
  }

  async function checkUpstream(baseUrl, token, key) {
    const res = await fetchFor(baseUrl)(`${baseUrl}/api/v1/me`, { headers: { authorization: `Bearer ${token}`, origin: baseUrl }, signal: AbortSignal.timeout(10_000) })
    if (res.status === 401) { tokenSeen.delete(key); return false }
    tokenSeen.set(key, Date.now())
    if (tokenSeen.size > 5000) tokenSeen.clear()
    return true
  }

  // a known-good token never waits: a stale entry answers now and refreshes in the background
  async function tokenValid(baseUrl, token) {
    const key = `${baseUrl}|${token}`
    const seen = tokenSeen.get(key)
    const age = seen === undefined ? Infinity : Date.now() - seen
    if (age < FRESH_MS) return true
    if (age < STALE_MS) { defer(checkUpstream(baseUrl, token, key)); return true }
    return checkUpstream(baseUrl, token, key)
  }

  // the signed-in person's role, cached briefly so a default tool set costs one /me read per window
  const roleSeen = new Map()
  async function roleOf(baseUrl, token) {
    const key = `${baseUrl}|${token}`
    const hit = roleSeen.get(key)
    if (hit !== undefined && Date.now() - hit.at < FRESH_MS) return hit.role
    const res = await fetchFor(baseUrl)(`${baseUrl}/api/v1/me`, { headers: { authorization: `Bearer ${token}`, origin: baseUrl }, signal: AbortSignal.timeout(10_000) })
    if (!res.ok) return undefined
    const body = await res.json().catch(() => ({}))
    const role = body?.data?.role
    roleSeen.set(key, { role, at: Date.now() })
    if (roleSeen.size > 5000) roleSeen.clear()
    return role
  }

  // counts upstream round trips per tool call, reported in _meta and the log line
  function traced(baseUrl) {
    const trace = { calls: 0, upstreamMs: 0 }
    const upstream = fetchFor(baseUrl)
    const fetchImpl = async (...args) => {
      const started = performance.now()
      trace.calls++
      try { return await upstream(...args) } finally { trace.upstreamMs += performance.now() - started }
    }
    return { trace, fetchImpl }
  }

  async function dispatch(name, args, ctx, baseUrl) {
    if (isAdminTool(name)) return callAdminTool(name, args, ctx)
    if (isAgencyTool(name)) {
      // bulk create is repeat-safe only when the CRM accepts a request key on task creation
      const create = name === 'tasks_bulk_create' ? (await loadTools(baseUrl)).get('tasks_create') : undefined
      return callAgencyTool(name, args, { ...ctx, requestKeys: create?.inputSchema?.properties?.body?.properties?.requestKey !== undefined })
    }
    if (isDialerTool(name)) return callDialerTool(name, args, ctx)
    if (isBillingTool(name)) return callBillingTool(name, args, ctx)
    if (isStaffTool(name)) return callStaffTool(name, args, ctx)
    if (isApprovalTool(name)) return callApprovalTool(name, args, ctx)
    if (isAgentTool(name)) return callAgentTool(name, args, ctx)
    const tool = (await loadTools(baseUrl)).get(name)
    return tool ? callTool(tool, args, ctx) : textError('Unknown tool.')
  }

  function mcpFor(token, brand, profile) {
    const baseUrl = brand.origin
    const server = new Server(
      { name: 'ops-crm', title: brand.name, version: '0.4.0' },
      { capabilities: { tools: {} }, instructions: brand.instructions ?? defaultInstructions(brand), jsonSchemaValidator: new CfWorkerJsonSchemaValidator() },
    )
    // the daily set is composites only: listing and calling it never waits on the CRM's OpenAPI document
    const generatedFor = async () => (profile === 'daily' ? new Map() : loadTools(baseUrl))
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: profileTools(profile, await generatedFor()) }))
    server.setRequestHandler(CallToolRequestSchema, async (req) => {
      const { name } = req.params
      const { trace, fetchImpl } = traced(baseUrl)
      const started = performance.now()
      let result
      try {
        const visible = new Set(profileTools(profile, await generatedFor()).map((t) => t.name))
        result = visible.has(name)
          ? await dispatch(name, req.params.arguments ?? {}, { baseUrl, token, fetchImpl, profile, toolNames: [...visible] }, baseUrl)
          : textError(`"${name}" is not in the "${profile}" tool set of this connection. Connect with profile=full to use every tool. What the signed-in person may do is decided by the CRM, whatever the tool set.`)
      } catch (e) {
        result = textError(`Request failed: ${e.message}`)
      }
      const ms = Math.round(performance.now() - started)
      log({ tool: name, ms, upstreamCalls: trace.calls, upstreamMs: Math.round(trace.upstreamMs), err: result.isError === true })
      return { ...result, _meta: { crmCalls: trace.calls, ms } }
    })
    return server
  }

  return { mcpFor, tokenValid, loadTools, roleOf }
}
