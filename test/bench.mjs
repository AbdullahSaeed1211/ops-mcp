// Latency check through MCP: node test/bench.mjs <mcpUrl> <token> [n]; flags any tool p95 over 200 ms.
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const [mcpUrl, token, n = '30'] = process.argv.slice(2)
const withFull = (u) => (u.includes('profile=') ? u : `${u}${u.includes('?') ? '&' : '?'}profile=full`)
const client = new Client({ name: 'bench', version: '1' })
await client.connect(new StreamableHTTPClientTransport(new URL(withFull(mcpUrl)), { requestInit: { headers: { authorization: `Bearer ${token}` } } }))
const cases = JSON.parse(process.env.CASES ?? '[["agent_whoami",{}],["tasks_list",{"limit":20}]]')
const q = (a, p) => a[Math.min(a.length - 1, Math.floor(a.length * p))]
let bad = 0
for (const [name, args] of cases) {
  await client.callTool({ name, arguments: args })
  const ms = []
  for (let i = 0; i < Number(n); i++) {
    const t = performance.now()
    const r = await client.callTool({ name, arguments: args })
    ms.push(performance.now() - t)
    if (r.isError && i === 0) console.log(`  ${name} error: ${r.content[0].text.slice(0, 120)}`)
  }
  ms.sort((a, b) => a - b)
  const p95 = q(ms, 0.95)
  if (p95 > 200) bad++
  console.log(`${p95 > 200 ? 'SLOW' : 'ok  '} ${name.padEnd(24)} p50 ${q(ms, 0.5).toFixed(0)}ms p95 ${p95.toFixed(0)}ms max ${ms.at(-1).toFixed(0)}ms`)
}
await client.close()
process.exit(bad ? 1 : 0)
