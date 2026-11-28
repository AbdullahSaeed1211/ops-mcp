// Runtime-neutral gateway core: tool list, MCP server per request, cached token check. No Node-only APIs.
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/cfworker-provider.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { buildTools, callTool } from './tools.mjs'
import { AGENT_TOOLS, callAgentTool, isAgentTool } from './agent.mjs'
import { ADMIN_TOOLS, callAdminTool, isAdminTool } from './admin.mjs'
import { AGENCY_TOOLS, callAgencyTool, isAgencyTool } from './agency.mjs'

const TOOLS_TTL_MS = 5 * 60_000
const FRESH_MS = 30_000
const STALE_MS = 10 * 60_000
const AGENT_GENERATED = /^(guides_(list|get|create|update|match)|comments_list|email_(log|list)|records_(match|activity)|search_records|tasks_(get|create)|(leads|deals|contacts|organizations|projects)_get)$/u
// agency tools by audience: agents hand work to review; the rest are for owners and managers
const AGENT_AGENCY = new Set(['review_handoff'])
const ADMIN_GENERATED = /^(members_|attendance_list|invitations_|billing_list|projects_|tasks_|leads_list|deals_list)/u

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
    if (profile === 'agent') return [...AGENT_TOOLS, ...AGENCY_TOOLS.filter((t) => AGENT_AGENCY.has(t.name)), ...gen.filter((t) => AGENT_GENERATED.test(t.name))]
    if (profile === 'admin') return [...ADMIN_TOOLS, ...AGENCY_TOOLS.filter((t) => !AGENT_AGENCY.has(t.name)), ...gen.filter((t) => ADMIN_GENERATED.test(t.name))]
    return [...AGENT_TOOLS, ...ADMIN_TOOLS, ...AGENCY_TOOLS, ...gen]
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
    if (isAgencyTool(name)) return callAgencyTool(name, args, ctx)
    if (isAgentTool(name)) return callAgentTool(name, args, ctx)
    const tool = (await loadTools(baseUrl)).get(name)
    return tool ? callTool(tool, args, ctx) : textError('Unknown tool.')
  }

  function mcpFor(token, baseUrl, profile) {
    const server = new Server(
      { name: 'ops-crm', version: '0.2.0' },
      { capabilities: { tools: {} }, jsonSchemaValidator: new CfWorkerJsonSchemaValidator() },
    )
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: profileTools(profile, await loadTools(baseUrl)) }))
    server.setRequestHandler(CallToolRequestSchema, async (req) => {
      const { name } = req.params
      const { trace, fetchImpl } = traced(baseUrl)
      const started = performance.now()
      let result
      try {
        result = await dispatch(name, req.params.arguments ?? {}, { baseUrl, token, fetchImpl }, baseUrl)
      } catch (e) {
        result = textError(`Request failed: ${e.message}`)
      }
      const ms = Math.round(performance.now() - started)
      log({ tool: name, ms, upstreamCalls: trace.calls, upstreamMs: Math.round(trace.upstreamMs), err: result.isError === true })
      return { ...result, _meta: { crmCalls: trace.calls, ms } }
    })
    return server
  }

  return { mcpFor, tokenValid, loadTools }
}
