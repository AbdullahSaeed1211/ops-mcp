import { createServer } from 'node:http'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { buildTools, callTool } from './tools.mjs'
import { AGENT_TOOLS, callAgentTool, isAgentTool } from './agent.mjs'

const DEFAULT_URL = (process.env.OPS_API_URL ?? 'https://crm.example.com').replace(/\/$/u, '')
// slug -> CRM origin; one entry per tenant, from TENANTS='{"slug":"https://crm.example.com"}'
const TENANTS = { default: DEFAULT_URL, ...JSON.parse(process.env.TENANTS ?? '{}') }
const PORT = Number(process.env.PORT ?? 8080)
const TTL_MS = 5 * 60_000

const caches = new Map()
async function loadTools(baseUrl) {
  const hit = caches.get(baseUrl)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.tools
  const res = await fetch(`${baseUrl}/api/v1/openapi.json`, { signal: AbortSignal.timeout(15_000) })
  if (!res.ok) throw new Error(`openapi ${res.status}`)
  const tools = buildTools(await res.json())
  caches.set(baseUrl, { at: Date.now(), tools })
  return tools
}

function mcpFor(token, BASE_URL) {
  const server = new Server(
    { name: 'ops-crm', version: '0.1.0' },
    { capabilities: { tools: {} } },
  )
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [...AGENT_TOOLS, ...[...(await loadTools(BASE_URL)).values()].map(({ meta, ...t }) => t)],
  }))
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const ctx = { baseUrl: BASE_URL, token }
    if (isAgentTool(req.params.name)) {
      try {
        return await callAgentTool(req.params.name, req.params.arguments ?? {}, ctx)
      } catch (e) {
        return { isError: true, content: [{ type: 'text', text: `Request failed: ${e.message}` }] }
      }
    }
    const tool = (await loadTools(BASE_URL)).get(req.params.name)
    if (!tool) return { isError: true, content: [{ type: 'text', text: 'Unknown tool.' }] }
    try {
      return await callTool(tool, req.params.arguments ?? {}, { baseUrl: BASE_URL, token })
    } catch (e) {
      return { isError: true, content: [{ type: 'text', text: `Request failed: ${e.message}` }] }
    }
  })
  return server
}

const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
}

createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://x')
  if (pathname === '/health') return json(res, 200, { status: 'ok', tenants: Object.keys(TENANTS).length })
  const m = /^\/(?:t\/([a-z0-9-]+)\/)?mcp$/u.exec(pathname)
  if (!m) return json(res, 404, { error: 'not found' })
  const baseUrl = TENANTS[m[1] ?? 'default']
  if (!baseUrl) return json(res, 404, { error: 'unknown tenant' })
  const auth = req.headers.authorization ?? ''
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
  if (!token.startsWith('ops_')) {
    res.setHeader('www-authenticate', 'Bearer')
    return json(res, 401, { error: 'Send Authorization: Bearer <CRM API token> (Settings, Profile).' })
  }
  if (req.method !== 'POST') return json(res, 405, { error: 'POST only (stateless)' })
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
  const server = mcpFor(token, baseUrl)
  res.on('close', () => { void transport.close(); void server.close() })
  await server.connect(transport)
  await transport.handleRequest(req, res)
}).listen(PORT, () => console.log(`ops-mcp on :${PORT}, tenants: ${Object.keys(TENANTS).join(',')}`))
