// Read-only sweep of every tool that only reads: node test/sweep.mjs <mcpUrl> [warmRuns]  (token in env MCP_TOKEN)
// Calls only tools annotated readOnlyHint; anything that writes, sends or deletes is skipped and listed. Output: JSON lines.
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const [mcpUrl, warmRuns = '4'] = process.argv.slice(2)
const withFull = (u) => (u.includes('profile=') ? u : `${u}${u.includes('?') ? '&' : '?'}profile=full`)
const token = process.env.MCP_TOKEN
if (!token) throw new Error('set MCP_TOKEN')
const client = new Client({ name: 'sweep', version: '1' })
await client.connect(new StreamableHTTPClientTransport(new URL(withFull(mcpUrl)), { requestInit: { headers: { authorization: `Bearer ${token}` } } }))

const call = async (name, args) => {
  const t = performance.now()
  const r = await client.callTool({ name, arguments: args })
  return { ms: performance.now() - t, error: r.isError === true, text: r.content?.[0]?.text ?? '', crmCalls: r._meta?.crmCalls }
}
const first = async (name, args, pick) => {
  try { const r = await call(name, args); return pick(JSON.parse(r.text)) } catch { return undefined }
}
// fixtures: one real id per record type, found with read-only list calls
const fx = {
  task: await first('tasks_list', { limit: 1 }, (j) => j.data.records[0]?.id),
  lead: await first('leads_list', { limit: 1 }, (j) => j.data.records[0]?.id),
  deal: await first('deals_list', { limit: 1 }, (j) => j.data.records[0]?.id),
  contact: await first('contacts_list', { limit: 1 }, (j) => j.data.records[0]?.id),
  organization: await first('organizations_list', { limit: 1 }, (j) => j.data.records[0]?.id),
  project: await first('projects_list', { limit: 1 }, (j) => j.data.records[0]?.id),
  guide: await first('guides_list', { limit: 1 }, (j) => j.data.records?.[0]?.id ?? j.data.guides?.[0]?.id),
}
const org = await first('organizations_list', { limit: 1 }, (j) => j.data.records[0]?.name)
const day = (n) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10)
const KNOWN = { q: 'ad', email: 'a@b.co', recordType: 'task', recordId: fx.task, taskId: fx.task, client: org, from: day(7), to: day(0), days: 7, limit: 20 }
const prefix = (name) => name.split('_')[0].replace(/s$/u, '').replace('organization', 'organization')
const argsFor = (tool) => {
  const args = {}
  for (const need of tool.inputSchema.required ?? []) {
    if (need === 'id') { const id = fx[prefix(tool.name)]; if (id === undefined) return { skip: `no ${prefix(tool.name)} fixture` }; args.id = id }
    else if (KNOWN[need] !== undefined) args[need] = KNOWN[need]
    else return { skip: `no value for ${need}` }
  }
  return { args }
}

const { tools } = await client.listTools()
const q = (a, p) => a[Math.min(a.length - 1, Math.floor(a.length * p))]
for (const tool of tools) {
  if (tool.annotations?.readOnlyHint !== true) { console.log(JSON.stringify({ tool: tool.name, skipped: 'writes or sends' })); continue }
  const { args, skip } = argsFor(tool)
  if (skip) { console.log(JSON.stringify({ tool: tool.name, skipped: skip })); continue }
  const cold = await call(tool.name, args)
  const warm = []
  for (let i = 0; i < Number(warmRuns); i++) warm.push(await call(tool.name, args))
  const ms = warm.map((w) => w.ms).sort((a, b) => a - b)
  console.log(JSON.stringify({ tool: tool.name, ok: !cold.error, status: cold.error ? cold.text.slice(0, 70) : 'ok', crmCalls: warm[0].crmCalls, kb: +(cold.text.length / 1024).toFixed(1), coldMs: Math.round(cold.ms), p50: Math.round(q(ms, 0.5)), min: Math.round(ms[0]), max: Math.round(ms.at(-1)) }))
}
await client.close()
