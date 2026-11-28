// Races agents over real MCP against a CRM: node test/poc-agents.mjs <mcpUrl> <crmUrl> <tokensJson>
import { readFileSync } from 'node:fs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const [mcpUrl, crmUrl, tokensFile] = process.argv.slice(2)
const tokens = JSON.parse(readFileSync(tokensFile, 'utf8'))
const agents = [['agent-A', tokens['manager@example.test']], ['agent-B', tokens['owner@example.test']]]

const connect = async (token) => {
  const client = new Client({ name: 'poc', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), { requestInit: { headers: { authorization: `Bearer ${token}` } } }))
  return client
}
const call = async (c, name, args = {}) => {
  const r = await c.callTool({ name, arguments: args })
  if (r.isError) throw new Error(`${name}: ${r.content[0].text}`)
  return JSON.parse(r.content[0].text)
}

// seed the queue as agent-A (a manager)
const seeder = await connect(agents[0][1])
const made = []
for (const [i, p] of ['low', 'urgent', 'medium', 'high', 'urgent', 'none'].entries()) {
  const r = await seeder.callTool({ name: 'tasks_create', arguments: { body: { title: `Queue job ${i + 1} (${p})`, priority: p, primaryAssigneeId: null, assigneeIds: [], description: `Write a status note for job ${i + 1}` } } })
  made.push(JSON.parse(r.content[0].text).data.id)
}
console.log('seeded', made.length, 'tasks; tools visible:', (await seeder.listTools()).tools.length)

const log = []
async function work(name, token) {
  const c = await connect(token)
  let lostRaces = 0
  for (;;) {
    const { tasks } = await call(c, 'agent_queue_peek', { limit: 3 })
    const mineQ = tasks.filter((t) => made.includes(t.id))
    if (!mineQ.length) break
    const res = await call(c, 'agent_claim_task', { taskId: mineQ[0].id })
    if (!res.claimed) { lostRaces++; continue }
    log.push({ name, id: res.task.id, title: res.task.title })
    await call(c, 'agent_progress', { taskId: res.task.id, note: `${name}: working` })
    await call(c, 'agent_complete_task', { taskId: res.task.id, summary: `${name} finished ${res.task.title}` })
  }
  await c.close()
  return lostRaces
}
const t0 = Date.now()
const lost = await Promise.all(agents.map(([n, t]) => work(n, t)))
console.log(`done in ${Date.now() - t0}ms; lost races:`, lost)
console.log(log.map((l) => `${l.name} -> ${l.title}`).join('\n'))
const ids = log.map((l) => l.id)
console.log('all claimed exactly once:', ids.length === made.length && new Set(ids).size === made.length)
