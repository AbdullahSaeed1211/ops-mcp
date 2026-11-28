// Races two agents over MCP against a CRM: node test/poc-agents.mjs <mcpUrl> <tokens.json>  (tokens: owner, atlas, nova)
import { readFileSync } from 'node:fs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const [mcpUrl, tokensFile] = process.argv.slice(2)
const t = JSON.parse(readFileSync(tokensFile, 'utf8'))
const connect = async (token, profile = 'all') => {
  const c = new Client({ name: 'poc', version: '1' })
  await c.connect(new StreamableHTTPClientTransport(new URL(`${mcpUrl}?profile=${profile}`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }))
  return c
}
const call = async (c, name, args = {}) => {
  const r = await c.callTool({ name, arguments: args })
  if (r.isError) throw new Error(`${name}: ${r.content[0].text}`)
  return JSON.parse(r.content[0].text)
}

const owner = await connect(t.owner)
const stamp = Date.now()
const guide = await call(owner, 'guides_create', { body: { title: 'Status note SOP', body: '1. State the goal.\n2. Give 3 bullets.\n3. End with the next action.', status: 'active', appliesTo: { keywords: [`job${stamp}`] } } })
const made = []
for (const [i, p] of ['low', 'urgent', 'medium', 'high', 'urgent', 'none'].entries()) {
  const r = await call(owner, 'create_task', { title: `Queue job${stamp} #${i + 1} (${p})`, priority: p, description: `Write a status note for job ${i + 1}` })
  made.push(r.id)
}
console.log('seeded', made.length, 'tasks, guide', guide.data?.id ?? guide.id)

const log = []
async function work(name, token) {
  const c = await connect(token, 'agent')
  let lost = 0, withGuide = 0
  for (let turns = 0; turns < 60; turns++) {
    // a deep queue can hide low-priority jobs from a 20-row peek, so fall back to the jobs not yet claimed
    const { tasks } = await call(c, 'agent_queue_peek', { limit: 20 })
    const open = made.filter((id) => !log.some((l) => l.id === id))
    if (!open.length) break
    const mine = tasks.filter((x) => open.includes(x.id))
    const res = await call(c, 'agent_claim_task', { taskId: (mine[0]?.id ?? open[0]) })
    if (!res.claimed) { lost++; continue }
    if (res.guides?.status === "ok" && res.guides.items.length) withGuide++
    log.push({ name, title: res.task.title, id: res.task.id })
    await call(c, 'agent_progress', { taskId: res.task.id, note: `${name}: working` })
    await call(c, 'agent_complete_task', { taskId: res.task.id, summary: `${name} finished`, minutes: 5 })
  }
  await c.close()
  return { name, lost, withGuide, tools: 0 }
}
const t0 = Date.now()
const res = await Promise.all([work('Atlas', t.atlas), work('Nova', t.nova)])
console.log(`done in ${Date.now() - t0}ms`, JSON.stringify(res))
console.log(log.map((l) => `${l.name} -> ${l.title}`).join('\n'))
const ids = log.map((l) => l.id)
console.log('each task claimed exactly once:', ids.length === made.length && new Set(ids).size === made.length)
const agentTools = (await (await connect(t.atlas, 'agent')).listTools()).tools.length
console.log('agent profile tool count:', agentTools)
process.exit(0)
