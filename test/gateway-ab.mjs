// Compare two gateway deployments: node test/gateway-ab.mjs <baseUrlA> <baseUrlB> <tenantSlug> [runs]
// Interleaves requests to A and B over kept-alive connections and prints p50, p95 and min in ms for three cases.
// A well-formed fake token is used, so no real credential is needed: the third case makes each gateway ask the CRM about it and get a 401.
const [a, b, slug, runs = '40'] = process.argv.slice(2)
if (!a || !b || !slug) throw new Error('usage: node test/gateway-ab.mjs <baseUrlA> <baseUrlB> <tenantSlug> [runs]')
const fake = `ops_00000000-0000-0000-0000-000000000000.${'a'.repeat(48)}`
const post = (base, withToken) => () =>
  fetch(`${base}/t/${slug}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', ...(withToken ? { authorization: `Bearer ${fake}` } : {}) }, body: '{}' }).then((r) => r.arrayBuffer())
const cases = [
  ['gateway only: GET /health', (base) => () => fetch(`${base}/health`).then((r) => r.arrayBuffer())],
  ['gateway only: 401, no token', (base) => post(base, false)],
  ['gateway plus one CRM call (fake token)', (base) => post(base, true)],
]
const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]
const sum = (ms) => ({ p50: Math.round(pct(ms, 0.5)), p95: Math.round(pct(ms, 0.95)), min: Math.round(ms[0]) })
for (const [name, make] of cases) {
  const [ra, rb] = [make(a), make(b)]
  const [ta, tb] = [[], []]
  for (let i = 0; i < 3; i++) { await ra(); await rb() }
  for (let i = 0; i < Number(runs); i++) {
    let t = performance.now(); await ra(); ta.push(performance.now() - t)
    t = performance.now(); await rb(); tb.push(performance.now() - t)
  }
  console.log(JSON.stringify({ case: name, A: sum(ta.sort((x, y) => x - y)), B: sum(tb.sort((x, y) => x - y)) }))
}
