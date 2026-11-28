// Makes two agents (Atlas, Nova) and tokens on a local CRM seeded with `pnpm seed:dev`: node scripts/local-setup.mjs <crmUrl> <out.json>
import { writeFileSync } from 'node:fs'

const [crm, out] = process.argv.slice(2)
const login = await fetch(`${crm}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: crm }, body: JSON.stringify({ email: 'owner@example.test', password: process.env.SEED_PASSWORD ?? 'local-dev-password' }) })
const cookie = login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
const j = async (method, path, body) => (await (await fetch(`${crm}/api/v1${path}`, { method, headers: { cookie, origin: crm, 'content-type': 'application/json' }, body: body && JSON.stringify(body) })).json()).data
const owner = (await j('GET', '/members')).records.find((m) => m.role === 'owner').id
const atlas = (await j('POST', '/members/agent', { name: 'Atlas', description: 'Delivery agent' })).id
const nova = (await j('POST', '/members/agent', { name: 'Nova', description: 'Research agent' })).id
const tokens = {
  owner: (await j('POST', `/members/${owner}/tokens`, { name: 'owner-local' })).token,
  atlas: (await j('POST', `/members/${atlas}/tokens`, { name: 'atlas', expiresInDays: 30 })).token,
  nova: (await j('POST', `/members/${nova}/tokens`, { name: 'nova', expiresInDays: 30 })).token,
  atlas_ro: (await j('POST', `/members/${atlas}/tokens`, { name: 'atlas-readonly', readOnly: true })).token,
}
writeFileSync(out, JSON.stringify(tokens, null, 2))
console.log('wrote', out, Object.keys(tokens).join(', '))
