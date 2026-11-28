import { createServer } from 'node:http'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { buildTools, callTool } from './tools.mjs'
import { AGENT_TOOLS, callAgentTool, isAgentTool } from './agent.mjs'
import { ADMIN_TOOLS, callAdminTool, isAdminTool } from './admin.mjs'
import { AGENCY_TOOLS, callAgencyTool, isAgencyTool } from './agency.mjs'

const DEFAULT_URL = (process.env.OPS_API_URL ?? 'https://crm.example.com').replace(/\/$/u, '')
// slug -> CRM origin; one entry per tenant, from TENANTS='{"slug":"https://crm.example.com"}'
const TENANTS = { default: DEFAULT_URL, ...JSON.parse(process.env.TENANTS ?? '{}') }
const PORT = Number(process.env.PORT ?? 8080)
const TTL_MS = 5 * 60_000

const caches = new Map()
async function loadTools(baseUrl) {
  const hit = caches.get(baseUrl)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.tools
  if (hit) { void refreshTools(baseUrl).catch(() => {}); return hit.tools }
  return refreshTools(baseUrl)
}
async function refreshTools(baseUrl) {
  const res = await fetch(`${baseUrl}/api/v1/openapi.json`, { signal: AbortSignal.timeout(15_000) })
  if (!res.ok) throw new Error(`openapi ${res.status}`)
  const tools = buildTools(await res.json())
  caches.set(baseUrl, { at: Date.now(), tools })
  return tools
}

const AGENT_GENERATED = /^(guides_(list|get|create|update|match)|comments_list|email_(log|list)|records_(match|activity)|search_records|tasks_(get|create)|(leads|deals|contacts|organizations|projects)_get)$/u
const profileTools = (profile, generated) => {
  const gen = [...generated.values()].map(({ meta, ...t }) => t)
  if (profile === 'agent') return [...AGENT_TOOLS, AGENCY_TOOLS[0], ...gen.filter((t) => AGENT_GENERATED.test(t.name))]
  if (profile === 'admin') return [...ADMIN_TOOLS, ...AGENCY_TOOLS.slice(1), ...gen.filter((t) => /^(members_|attendance_list|invitations_|billing_list|projects_|tasks_|leads_list|deals_list)/u.test(t.name))]
  return [...AGENT_TOOLS, ...ADMIN_TOOLS, ...AGENCY_TOOLS, ...gen]
}

function mcpFor(token, BASE_URL, profile) {
  const server = new Server(
    { name: 'ops-crm', version: '0.1.0' },
    { capabilities: { tools: {} } },
  )
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: profileTools(profile, await loadTools(BASE_URL)),
  }))
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name } = req.params
    const args = req.params.arguments ?? {}
    // count CRM round trips per tool call; reported in _meta and the log line
    const trace = { calls: 0, crmMs: 0 }
    const fetchImpl = async (...a) => {
      const t = performance.now()
      trace.calls++
      try { return await fetch(...a) } finally { trace.crmMs += performance.now() - t }
    }
    const ctx = { baseUrl: BASE_URL, token, fetchImpl }
    const t0 = performance.now()
    let result
    try {
      if (isAdminTool(name)) result = await callAdminTool(name, args, ctx)
      else if (isAgencyTool(name)) result = await callAgencyTool(name, args, ctx)
      else if (isAgentTool(name)) result = await callAgentTool(name, args, ctx)
      else {
        const tool = (await loadTools(BASE_URL)).get(name)
        result = tool ? await callTool(tool, args, ctx) : { isError: true, content: [{ type: 'text', text: 'Unknown tool.' }] }
      }
    } catch (e) {
      result = { isError: true, content: [{ type: 'text', text: `Request failed: ${e.message}` }] }
    }
    const ms = Math.round(performance.now() - t0)
    const crmMs = Math.round(trace.crmMs)
    if (process.env.TRACE_CALLS !== '0') console.log(JSON.stringify({ tool: name, ms, crmCalls: trace.calls, crmMs, err: result.isError === true }))
    return { ...result, _meta: { crmCalls: trace.calls, ms } }
  })
  return server
}

const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
}

// RFC 9728 resource metadata; the tenant CRM is the authorization server
const publicOrigin = (req) => process.env.PUBLIC_URL ?? `${req.headers['x-forwarded-proto'] ?? 'http'}://${req.headers.host}`
const challenge = (req, res, path, error) => {
  const meta = `${publicOrigin(req)}/.well-known/oauth-protected-resource${path}`
  res.setHeader('www-authenticate', `Bearer resource_metadata="${meta}"${error ? `, error="invalid_token"` : ''}`)
}

// cheap upstream check so an expired OAuth token gets a real HTTP 401 and the client refreshes
const OK = new Map()
const FRESH_MS = 30_000
const STALE_MS = 10 * 60_000
async function checkUpstream(baseUrl, token, key) {
  const res = await fetch(`${baseUrl}/api/v1/me`, { headers: { authorization: `Bearer ${token}`, origin: baseUrl }, signal: AbortSignal.timeout(10_000) })
  if (res.status === 401) { OK.delete(key); return false }
  OK.set(key, Date.now())
  if (OK.size > 5000) OK.clear()
  return true
}
// known-good tokens never wait: a stale entry answers now and refreshes in the background
async function tokenValid(baseUrl, token) {
  const key = `${baseUrl}|${token}`
  const seen = OK.get(key)
  if (seen !== undefined && Date.now() - seen < FRESH_MS) return true
  if (seen !== undefined && Date.now() - seen < STALE_MS) { void checkUpstream(baseUrl, token, key).catch(() => {}); return true }
  return checkUpstream(baseUrl, token, key)
}

createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://x')
  const wk = /^\/\.well-known\/oauth-protected-resource(\/(?:t\/([a-z0-9-]+)\/)?mcp)?$/u.exec(pathname)
  if (wk) {
    const tenant = wk[2] ?? 'default'
    if (!TENANTS[tenant]) return json(res, 404, { error: 'unknown tenant' })
    return json(res, 200, { resource: `${publicOrigin(req)}${wk[1] ?? '/mcp'}`, authorization_servers: [TENANTS[tenant]], bearer_methods_supported: ['header'], scopes_supported: ['full_access', 'read_only'] })
  }
  if (pathname === '/health') return json(res, 200, { status: 'ok', tenants: Object.keys(TENANTS).length })
  const m = /^\/(?:t\/([a-z0-9-]+)\/)?mcp$/u.exec(pathname)
  if (!m) return json(res, 404, { error: 'not found' })
  const baseUrl = TENANTS[m[1] ?? 'default']
  if (!baseUrl) return json(res, 404, { error: 'unknown tenant' })
  const auth = req.headers.authorization ?? ''
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
  if (!token.startsWith('ops_')) {
    challenge(req, res, pathname)
    return json(res, 401, { error: 'Authorize through OAuth, or send Authorization: Bearer <CRM API token>.' })
  }
  if (!(await tokenValid(baseUrl, token).catch(() => true))) {
    challenge(req, res, pathname, true)
    return json(res, 401, { error: 'invalid_token' })
  }
  if (req.method !== 'POST') return json(res, 405, { error: 'POST only (stateless)' })
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
  const server = mcpFor(token, baseUrl, new URL(req.url, 'http://x').searchParams.get('profile') ?? 'all')
  res.on('close', () => { void transport.close(); void server.close() })
  await server.connect(transport)
  await transport.handleRequest(req, res)
}).listen(PORT, () => console.log(`ops-mcp on :${PORT}, tenants: ${Object.keys(TENANTS).join(',')}`))
