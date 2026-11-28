// Before/after: node test/compare.mjs <oldDir> <newDir> <crmUrl> <token> [warmRuns]
// Starts each gateway fresh (cold = first call), then times warm calls; counts CRM requests per tool call.
import { spawn } from 'node:child_process'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const [oldDir, newDir, crm, token, runs = '7'] = process.argv.slice(2)
const med = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]
const CASES = JSON.parse(process.env.CASES ?? '[["agent_whoami",{}],["tasks_get","$TASK"],["tasks_list",{"limit":20}],["nav_counts",{}],["team_status",{}],["whats_due",{}],["whats_pending",{}],["list_recurring",{}],["record_context",{"recordType":"task","recordId":"$TASK"}]]')
const NEW_ONLY = [['triage_inbox', {}], ['client_status', { client: '$ORG' }]]

async function run(dir, port, cases) {
  const child = spawn('node', ['--import', new URL('./count-fetch.mjs', import.meta.url).pathname, 'src/server.mjs'], { cwd: dir, env: { ...process.env, PORT: String(port), OPS_API_URL: crm, TENANTS: '{}', TRACE_CALLS: '0' }, stdio: ['ignore', 'ignore', 'pipe'] })
  const log = []
  child.stderr.on('data', (d) => String(d).split('\n').filter(Boolean).forEach((l) => { try { log.push(JSON.parse(l)) } catch {} }))
  await new Promise((r) => setTimeout(r, 1500))
  const client = new Client({ name: 'cmp', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://localhost:${port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }))
  const rows = []
  for (const [name, args] of cases) {
    const one = async () => {
      const before = log.length
      const t = performance.now()
      const r = await client.callTool({ name, arguments: args })
      const ms = performance.now() - t
      await new Promise((x) => setTimeout(x, 30))
      return { ms, calls: log.length - before, err: r.isError ? r.content[0].text.slice(0, 80) : null }
    }
    const cold = await one()
    const warm = []
    for (let i = 0; i < Number(runs); i++) warm.push(await one())
    rows.push({ name, calls: warm[0].calls, coldMs: Math.round(cold.ms), warmMs: Math.round(med(warm.map((w) => w.ms))), err: cold.err })
  }
  await client.close(); child.kill()
  return rows
}

const j = async (path) => (await (await fetch(`${crm}/api/v1${path}`, { headers: { authorization: `Bearer ${token}` } })).json()).data
const TASK = (await j('/tasks?limit=1')).records[0].id
const ORG = (await j('/organizations?limit=1')).records[0].name
const fill = (c) => c.map(([n, a]) => [n, JSON.parse(JSON.stringify(a).replaceAll('$TASK', TASK).replaceAll('$ORG', ORG))])
const base = CASES.map(([n, a]) => [n, a === '$TASK' ? { id: '$TASK' } : a])
const cases = fill(base)
const before = await run(oldDir, 18081, cases)
const after = await run(newDir, 18082, [...cases, ...fill(NEW_ONLY)])
console.log('tool                  calls     cold ms      warm ms')
for (const a of after) {
  const b = before.find((x) => x.name === a.name)
  const f = (x, y) => (x === undefined ? '       -' : `${String(x).padStart(4)} → ${String(y).padStart(4)}`)
  console.log(`${a.name.padEnd(20)} ${b ? `${String(b.calls).padStart(2)} → ${String(a.calls).padStart(2)}` : `   → ${String(a.calls).padStart(2)}`}   ${b ? f(b.coldMs, a.coldMs) : `     → ${String(a.coldMs).padStart(4)}`}   ${b ? f(b.warmMs, a.warmMs) : `     → ${String(a.warmMs).padStart(4)}`} ${a.err ? ` ERR ${a.err}` : ''}`)
}
