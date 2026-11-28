// Per-call latency of the agent write loop through MCP: node test/bench-writes.mjs <mcpUrl> <tokens.json> [n]
import { readFileSync } from 'node:fs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const [mcpUrl, file, n = '20'] = process.argv.slice(2)
const t = JSON.parse(readFileSync(file, 'utf8'))
const mk = async (token, profile) => {
  const c = new Client({ name: 'bench', version: '1' })
  await c.connect(new StreamableHTTPClientTransport(new URL(`${mcpUrl}?profile=${profile}`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }))
  return c
}
const owner = await mk(t.owner, 'all')
const agent = await mk(t.atlas, 'agent')
const times = {}
const call = async (c, name, args) => {
  const s = performance.now()
  const r = await c.callTool({ name, arguments: args })
  ;(times[name] ??= []).push(performance.now() - s)
  if (r.isError) throw new Error(`${name}: ${r.content[0].text}`)
  return JSON.parse(r.content[0].text)
}
const tag = `bw${Date.now()}`
for (let i = 0; i < Number(n); i++) await call(owner, 'create_task', { title: `${tag} ${i}`, priority: 'medium' })
for (let i = 0; i < Number(n); i++) {
  const { tasks } = await call(agent, 'agent_queue_peek', { limit: 1 })
  const task = tasks.find((x) => x.title.startsWith(tag))
  if (!task) break
  const c = await call(agent, 'agent_claim_task', { taskId: task.id })
  await call(agent, 'agent_heartbeat', { taskId: task.id })
  await call(agent, 'agent_progress', { taskId: task.id, note: 'working' })
  if (i % 2) await call(agent, 'agent_release_task', { taskId: task.id, reason: 'bench' })
  else await call(agent, 'agent_complete_task', { taskId: task.id, summary: 'ok', minutes: 1 })
}
const q = (a, p) => a[Math.min(a.length - 1, Math.floor(a.length * p))]
let slow = 0
for (const [k, v] of Object.entries(times)) {
  v.sort((a, b) => a - b)
  const p95 = q(v, 0.95)
  if (p95 > 200) slow++
  console.log(`${p95 > 200 ? 'SLOW' : 'ok  '} ${k.padEnd(22)} n=${String(v.length).padStart(2)} p50 ${q(v, 0.5).toFixed(0)}ms p95 ${p95.toFixed(0)}ms max ${v.at(-1).toFixed(0)}ms`)
}
process.exit(slow ? 1 : 0)
