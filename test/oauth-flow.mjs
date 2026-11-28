// OAuth connect through the gateway: node test/oauth-flow.mjs <gatewayMcpUrl> <crmUrl>  (local CRM seed: owner@example.test)
import { createHash, randomBytes } from 'node:crypto'

const [mcp, crm] = process.argv.slice(2)
const withFull = (u) => (u.includes('profile=') ? u : `${u}${u.includes('?') ? '&' : '?'}profile=full`)
const REDIRECT = 'http://127.0.0.1:9999/cb'
const ok = (name, pass, saw = '') => { console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${saw ? ` — ${saw}` : ''}`); if (!pass) process.exitCode = 1 }
const rpc = (token, name, args = {}) => fetch(withFull(mcp), { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })
const text = async (r) => JSON.parse((await r.json()).result.content[0].text)

// 1. the gateway challenges, the client discovers
const c = await rpc(null, 'agent_whoami')
const meta = /resource_metadata="([^"]+)"/u.exec(c.headers.get('www-authenticate') ?? '')?.[1]
ok('gateway answers 401 with resource_metadata', c.status === 401 && !!meta, meta)
const prm = await (await fetch(meta)).json()
const as = prm.authorization_servers[0]
const asMeta = await (await fetch(`${as}/.well-known/oauth-authorization-server`)).json()
ok('authorization server metadata (S256, public clients)', asMeta.code_challenge_methods_supported?.includes('S256') && !!asMeta.registration_endpoint, asMeta.issuer)

// 2. dynamic client registration
const reg = await (await fetch(asMeta.registration_endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude (test)', redirect_uris: [REDIRECT] }) })).json()
ok('client registered', !!reg.client_id, reg.client_id)

// 3. owner signs in and consents, choosing to connect as an agent
const login = await fetch(`${crm}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: crm }, body: JSON.stringify({ email: 'owner@example.test', password: 'local-dev-password' }) })
const cookie = login.headers.getSetCookie().map((x) => x.split(';')[0]).join('; ')
const jsonH = { cookie, origin: crm, 'content-type': 'application/json' }
const agent = (await (await fetch(`${crm}/api/v1/members/agent`, { method: 'POST', headers: jsonH, body: JSON.stringify({ name: `Oauth Agent ${Date.now() % 1000}` }) })).json()).data
async function authorize(scope, actAs) {
  const verifier = randomBytes(32).toString('base64url')
  const p = { response_type: 'code', client_id: reg.client_id, redirect_uri: REDIRECT, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', state: 'st1', scope, resource: mcp }
  const url = `${asMeta.authorization_endpoint}?${new URLSearchParams(p)}`
  const page = await (await fetch(url, { headers: { cookie, 'sec-fetch-site': 'none' } })).text()
  const action = /name="(\$ACTION_ID_[0-9a-f]+)"/u.exec(page)?.[1]
  if (!action) return { error: 'no consent form' }
  const form = new FormData()
  form.append(action, '')
  for (const [k, v] of Object.entries(p)) form.append(k, v)
  form.append('decision', 'approve')
  if (actAs) form.append('actAs', actAs)
  const r = await fetch(url, { method: 'POST', body: form, headers: { cookie, origin: crm }, redirect: 'manual' })
  const loc = new URL(r.headers.get('location') ?? 'http://x/')
  return { code: loc.searchParams.get('code'), state: loc.searchParams.get('state'), verifier }
}
const tok = async (body) => (await fetch(asMeta.token_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) })).json()

const a = await authorize('full_access', agent.id)
ok('consent returns a code and the same state', !!a.code && a.state === 'st1')
const t = await tok({ grant_type: 'authorization_code', code: a.code, code_verifier: a.verifier, client_id: reg.client_id, redirect_uri: REDIRECT })
ok('token issued (1 h) with a refresh token', t.access_token?.startsWith('ops_') && t.refresh_token?.startsWith('opr_') && t.expires_in === 3600)

// 4. the connection acts as the agent through the MCP gateway
const me = await text(await rpc(t.access_token, 'agent_whoami'))
ok('gateway call acts as the chosen agent', me.id === agent.id && me.kind === 'agent', `${me.name} (${me.kind})`)
const made = await text(await rpc(t.access_token, 'create_task', { title: 'Created over OAuth', priority: 'low' }))
ok('full_access can write', made.created === true)

// 5. read-only grant cannot write
const b = await authorize('read_only', agent.id)
const ro = await tok({ grant_type: 'authorization_code', code: b.code, code_verifier: b.verifier, client_id: reg.client_id, redirect_uri: REDIRECT })
const read = await text(await rpc(ro.access_token, 'agent_queue_peek', { limit: 1 }))
ok('read_only can read', Array.isArray(read.tasks))
const write = await (await rpc(ro.access_token, 'create_task', { title: 'must fail' })).json()
ok('read_only cannot write', write.result?.isError === true && /read-only/iu.test(write.result.content[0].text), write.result?.content[0].text.slice(0, 80))

// 6. refresh rotates; the old refresh token is dead
const r2 = await tok({ grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: reg.client_id })
ok('refresh rotates tokens', r2.access_token?.startsWith('ops_') && r2.refresh_token !== t.refresh_token)
const reuse = await tok({ grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: reg.client_id })
ok('old refresh token rejected', reuse.error === 'invalid_grant', reuse.error)

// 7. revoke ends the grant; the gateway answers 401 so the client re-authorizes
await fetch(asMeta.revocation_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: r2.refresh_token, client_id: reg.client_id }) })
const dead = await rpc(r2.access_token, 'agent_whoami')
ok('revoked grant gets 401 from the gateway', dead.status === 401 && /invalid_token/u.test(dead.headers.get('www-authenticate') ?? ''))
