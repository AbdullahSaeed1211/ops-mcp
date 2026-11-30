import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createApp } from '../../src/app.mjs'
import { parseTenants } from '../../src/tenants.mjs'
import { DEFAULT_PROFILE, PROFILE_NAMES } from '../../src/core.mjs'
import { createFakeCrm, uniqueOrigin, uniqueToken, ME } from './fake-crm.mjs'

const MCP_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }

// each test gets its own CRM origin and token, because token and tool caches are keyed by them
function setup({ tenant = {}, publicUrl, crmInit = {}, ownerProfile } = {}) {
  const origin = uniqueOrigin()
  const crm = createFakeCrm({ origin, ...crmInit })
  const tenants = parseTenants({ tenants: JSON.stringify({ acme: { origin, name: 'Acme', ...tenant }, plain: origin }) })
  const logs = []
  const app = createApp({ tenants, publicUrl, ownerProfile, fetchFor: () => crm.fetch, log: (l) => logs.push(l) })
  const token = uniqueToken()
  const get = (path, headers) => app.fetch(new Request(`http://localhost${path}`, { headers }))
  let id = 0
  const rpc = async (method, params, { path = '/t/acme/mcp', tok = token } = {}) => {
    const res = await app.fetch(new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, authorization: `Bearer ${tok}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    }))
    return { res, body: await res.json() }
  }
  const toolNames = async (path) => (await rpc('tools/list', {}, { path })).body.result.tools.map((t) => t.name)
  const callTool = async (name, args, path) => (await rpc('tools/call', { name, arguments: args }, { path })).body.result
  return { app, crm, logs, token, origin, get, rpc, toolNames, callTool }
}

test('/health reports the tenant count', async () => {
  const { get } = setup()
  const res = await get('/health')
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { status: 'ok', tenants: 2 })
})

test('unknown paths answer 404 JSON', async () => {
  const { get } = setup()
  const res = await get('/nope')
  assert.equal(res.status, 404)
  assert.deepEqual(await res.json(), { error: 'not found' })
})

test('protected-resource metadata for a branded tenant', async () => {
  const { get, origin } = setup({ tenant: { docsUrl: 'https://docs.test' } })
  const res = await get('/.well-known/oauth-protected-resource/t/acme/mcp')
  assert.equal(res.status, 200)
  const meta = await res.json()
  assert.equal(meta.resource, 'http://localhost/t/acme/mcp')
  assert.equal(meta.resource_name, 'Acme')
  assert.deepEqual(meta.authorization_servers, [origin])
  assert.equal(meta.resource_documentation, 'https://docs.test')
  assert.deepEqual(meta.bearer_methods_supported, ['header'])
})

test('protected-resource metadata for a plain tenant falls back to the slug', async () => {
  const { get, origin } = setup()
  const meta = await (await get('/.well-known/oauth-protected-resource/t/plain/mcp')).json()
  assert.equal(meta.resource_name, 'plain')
  assert.deepEqual(meta.authorization_servers, [origin])
  assert.equal('resource_documentation' in meta, false)
})

test('the default tenant has metadata at /mcp, honouring PUBLIC_URL', async () => {
  const origin = uniqueOrigin()
  const tenants = parseTenants({ defaultUrl: origin })
  const app = createApp({ tenants, publicUrl: 'https://gw.example.com', fetchFor: () => fetch, log() {} })
  for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
    const meta = await (await app.fetch(new Request(`http://localhost${path}`))).json()
    assert.equal(meta.resource, 'https://gw.example.com/mcp')
    assert.deepEqual(meta.authorization_servers, [origin])
  }
})

test('metadata for an unknown tenant is 404', async () => {
  const { get } = setup()
  const res = await get('/.well-known/oauth-protected-resource/t/ghost/mcp')
  assert.equal(res.status, 404)
  assert.deepEqual(await res.json(), { error: 'unknown tenant' })
  // no default tenant configured here
  assert.equal((await get('/.well-known/oauth-protected-resource')).status, 404)
})

test('the MCP endpoint of an unknown tenant is 404', async () => {
  const { get } = setup()
  assert.equal((await get('/t/ghost/mcp', { authorization: 'Bearer ops_x' })).status, 404)
  assert.equal((await get('/t/Bad_Slug/mcp', { authorization: 'Bearer ops_x' })).status, 404)
  assert.equal((await get('/t/ghost')).status, 404)
})

test('no token gives 401 with resource_metadata in WWW-Authenticate', async () => {
  const { get, crm } = setup()
  const res = await get('/t/acme/mcp')
  assert.equal(res.status, 401)
  const challenge = res.headers.get('www-authenticate')
  assert.match(challenge, /^Bearer resource_metadata="http:\/\/localhost\/\.well-known\/oauth-protected-resource\/t\/acme\/mcp"$/u)
  assert.equal(crm.requests.length, 0)
  const plain = await get('/t/plain/mcp')
  assert.match(plain.headers.get('www-authenticate'), /resource_metadata="http:\/\/localhost\/\.well-known\/oauth-protected-resource\/t\/plain\/mcp"/u)
})

test('a token that is not an ops_ token or not Bearer is treated as missing', async () => {
  const { get, crm } = setup()
  assert.equal((await get('/t/acme/mcp', { authorization: 'Bearer sk_nope' })).status, 401)
  assert.equal((await get('/t/acme/mcp', { authorization: 'Basic ops_abc' })).status, 401)
  assert.equal(crm.requests.length, 0)
})

test('a token the CRM rejects with 401 gives invalid_token', async () => {
  const { get, crm, token } = setup()
  crm.override('GET', '/me', () => ({ status: 401, body: { ok: false } }))
  const res = await get('/t/acme/mcp', { authorization: `Bearer ${token}` })
  assert.equal(res.status, 401)
  assert.match(res.headers.get('www-authenticate'), /error="invalid_token"/u)
  assert.match(res.headers.get('www-authenticate'), /resource_metadata=/u)
  assert.equal(crm.calls('GET', '/me')[0].headers.authorization, `Bearer ${token}`)
})

test('a CRM that is unreachable for the token check does not block the request', async () => {
  const { get, crm, token } = setup()
  crm.override('GET', '/me', () => { throw new TypeError('network') })
  assert.equal((await get('/t/acme/mcp', { authorization: `Bearer ${token}` })).status, 405)
})

test('GET on /mcp with a good token is 405', async () => {
  const { get, token } = setup()
  const res = await get('/t/acme/mcp', { authorization: `Bearer ${token}` })
  assert.equal(res.status, 405)
  assert.deepEqual(await res.json(), { error: 'POST only (stateless)' })
})

test('an unknown profile is 400 and lists the valid ones', async () => {
  const { rpc } = setup()
  const { res, body } = await rpc('tools/list', {}, { path: '/t/acme/mcp?profile=bogus' })
  assert.equal(res.status, 400)
  assert.deepEqual(body.profiles, PROFILE_NAMES)
  assert.match(body.error, /Unknown profile "bogus"/u)
})

test('a valid token is checked upstream once and then cached', async () => {
  const { rpc, crm } = setup()
  const full = { path: '/t/acme/mcp?profile=full' }
  await rpc('tools/list', {}, full)
  await rpc('tools/list', {}, full)
  assert.equal(crm.calls('GET', '/me').length, 1)
  assert.equal(crm.calls('GET', '/openapi.json').length, 1)
})

test('the daily profile never waits on the OpenAPI document', async () => {
  const { rpc, crm } = setup()
  await rpc('tools/list', {})
  await rpc('tools/call', { name: 'my_day', arguments: {} })
  assert.equal(crm.calls('GET', '/openapi.json').length, 0)
})

// connect page

test('the connect page shows the brand, the MCP URL and the accent', async () => {
  const { get } = setup({ tenant: { accent: '#10b981', logoUrl: 'https://cdn.test/logo.png' } })
  const res = await get('/t/acme')
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type'), /text\/html/u)
  const html = await res.text()
  assert.match(html, /<h1>Connect to Acme<\/h1>/u)
  assert.ok(html.includes('http://localhost/t/acme/mcp'))
  assert.match(html, /--accent:#10b981/u)
  assert.ok(html.includes('<img src="https://cdn.test/logo.png"'))
})

test('the connect page escapes the brand name', async () => {
  const { get } = setup({ tenant: { name: '<b>Bold</b>' } })
  const html = await (await get('/t/acme')).text()
  assert.ok(!html.includes('<b>Bold</b>'))
  assert.ok(html.includes('&lt;b&gt;Bold&lt;/b&gt;'))
})

test('the connect page ignores an invalid accent and a non-https logo', async () => {
  const { get } = setup({ tenant: { accent: 'url(javascript:1)', logoUrl: 'http://cdn.test/logo.png' } })
  const html = await (await get('/t/acme')).text()
  assert.match(html, /--accent:#2563eb/u)
  assert.ok(!html.includes('<img'))
  assert.ok(!html.includes('javascript'))
})

test('the connect page uses PUBLIC_URL for the MCP address', async () => {
  const { get } = setup({ publicUrl: 'https://gw.example.com' })
  assert.ok((await (await get('/t/plain')).text()).includes('https://gw.example.com/t/plain/mcp'))
})

// MCP over HTTP

test('initialize returns the tenant title and default instructions', async () => {
  const { rpc } = setup()
  const { res, body } = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } })
  assert.equal(res.status, 200)
  assert.equal(body.result.serverInfo.title, 'Acme')
  assert.equal(body.result.serverInfo.name, 'ops-crm')
  assert.match(body.result.instructions, /Acme's CRM/u)
  assert.ok(body.result.capabilities.tools)
})

test('a tenant can supply its own instructions', async () => {
  const { rpc } = setup({ tenant: { instructions: 'Always be brief.' } })
  const { body } = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } })
  assert.equal(body.result.instructions, 'Always be brief.')
})

test('the default profile is daily: 14 tools led by my_day and client_status', async () => {
  const { toolNames } = setup()
  const names = await toolNames('/t/acme/mcp')
  assert.equal(DEFAULT_PROFILE, 'daily')
  assert.equal(names.length, 14)
  assert.deepEqual(names.slice(0, 2), ['my_day', 'client_status'])
  assert.deepEqual(await toolNames('/t/acme/mcp?profile=daily'), names)
})

test('staff, agent, admin and full list different tool sets; all equals full', async () => {
  const { toolNames } = setup()
  const sets = {}
  for (const p of ['daily', 'staff', 'agent', 'admin', 'full', 'all']) sets[p] = await toolNames(`/t/acme/mcp?profile=${p}`)
  const has = (p, n) => sets[p].includes(n)

  assert.ok(has('staff', 'routine_create') && has('staff', 'tasks_list') && has('staff', 'comments_create'))
  assert.ok(!has('staff', 'agent_claim_task') && !has('staff', 'invoice_create') && !has('staff', 'tasks_delete'))

  assert.ok(has('agent', 'agent_claim_task') && has('agent', 'review_handoff') && has('agent', 'guides_list'))
  assert.ok(!has('agent', 'routine_create') && !has('agent', 'invoice_create'))

  assert.ok(has('admin', 'team_status') && has('admin', 'invoice_create') && has('admin', 'tasks_bulk_create') && has('admin', 'tasks_delete') && has('admin', 'members_list'))
  assert.ok(!has('admin', 'agent_claim_task') && !has('admin', 'review_handoff'))

  assert.ok(has('full', 'agent_claim_task') && has('full', 'invoice_create') && has('full', 'routine_create') && has('full', 'email_send'))

  const key = (p) => [...sets[p]].sort().join()
  const distinct = new Set(['daily', 'staff', 'agent', 'admin', 'full'].map(key))
  assert.equal(distinct.size, 5)
  assert.equal(key('all'), key('full'))
  for (const p of Object.keys(sets)) assert.equal(new Set(sets[p]).size, sets[p].length, `${p} has no duplicates`)
})

test('tools never expose blocked operations or internal metadata', async () => {
  const { rpc } = setup()
  const { body } = await rpc('tools/list', {}, { path: '/t/acme/mcp?profile=full' })
  const names = body.result.tools.map((t) => t.name)
  for (const blocked of ['voice_calls_create', 'files_upload', 'demo_purge']) assert.ok(!names.includes(blocked), blocked)
  assert.ok(body.result.tools.every((t) => !('meta' in t)))
  const email = body.result.tools.find((t) => t.name === 'email_send')
  assert.ok(email.inputSchema.required.includes('confirmed'))
})

test('a tool outside the profile is refused, names the profile and makes no CRM call', async () => {
  const { callTool, crm } = setup()
  const result = await callTool('tasks_list', {}, '/t/acme/mcp')
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /"tasks_list" is not in the "daily" tool set/u)
  const other = await callTool('invoice_create', {}, '/t/acme/mcp?profile=staff')
  assert.match(other.content[0].text, /"staff" tool set/u)
  assert.ok(crm.requests.every((r) => r.path === '/me' || r.path === '/openapi.json'), 'only the token check and the tool list were fetched')
})

test('tools/call results carry _meta.crmCalls', async () => {
  const { rpc, crm } = setup({ crmInit: { tasks: [], leads: [] } })
  const { body } = await rpc('tools/call', { name: 'my_day', arguments: {} })
  assert.equal(body.result.isError, undefined)
  assert.equal(body.result._meta.crmCalls, 3)
  assert.equal(typeof body.result._meta.ms, 'number')
  assert.equal(JSON.parse(body.result.content[0].text).person, ME.name)
  assert.deepEqual(crm.requests.map((r) => r.path).sort(), ['/leads', '/me', '/me', '/tasks'].sort())
})

test('a generated tool forwards the caller token and reports one CRM call', async () => {
  const { rpc, crm, token } = setup({ crmInit: { tasks: [{ id: 't1', title: 'Hello' }] } })
  const { body } = await rpc('tools/call', { name: 'tasks_get', arguments: { id: 't1' } }, { path: '/t/acme/mcp?profile=full' })
  assert.equal(body.result._meta.crmCalls, 1)
  assert.equal(JSON.parse(body.result.content[0].text).data.title, 'Hello')
  assert.equal(crm.calls('GET', '/tasks/t1')[0].headers.authorization, `Bearer ${token}`)
})

test('a gated generated tool is refused without confirmed and runs with it', async () => {
  const { callTool, crm } = setup({ crmInit: { tasks: [{ id: 't1', title: 'x' }] } })
  crm.override('DELETE', '/tasks/t1', () => ({ status: 200, body: { ok: true, data: {} } }))
  const refused = await callTool('tasks_delete', { id: 't1' }, '/t/acme/mcp?profile=full')
  assert.equal(refused.isError, true)
  assert.equal(crm.calls('DELETE', '/tasks/t1').length, 0)
  const done = await callTool('tasks_delete', { id: 't1', confirmed: true }, '/t/acme/mcp?profile=full')
  assert.equal(done.isError, undefined)
  assert.equal(crm.calls('DELETE', '/tasks/t1').length, 1)
})

test('an unknown tool name in the full profile is an error result', async () => {
  const { callTool } = setup()
  const result = await callTool('nonexistent_tool', {}, '/t/acme/mcp?profile=full')
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /not in the "full" tool set/u)
})

test('every tool call is logged with its upstream count', async () => {
  const { rpc, logs } = setup()
  await rpc('tools/call', { name: 'my_day', arguments: {} })
  assert.equal(logs.length, 1)
  assert.equal(logs[0].tool, 'my_day')
  assert.equal(logs[0].upstreamCalls, 3)
  assert.equal(logs[0].err, false)
})

test('a failing CRM surfaces as an error result, not a crash', async () => {
  const { rpc, crm } = setup()
  crm.override('GET', '/me', () => { throw new TypeError('socket hang up') })
  const { res, body } = await rpc('tools/call', { name: 'my_day', arguments: {} })
  assert.equal(res.status, 200)
  assert.equal(body.result.isError, true)
  assert.match(body.result.content[0].text, /socket hang up/u)
})

test('tasks_bulk_create sends request keys when the CRM offers requestKey', async () => {
  const { rpc, crm } = setup({ crmInit: { requestKeys: true } })
  const { body } = await rpc('tools/call', { name: 'tasks_bulk_create', arguments: { batchKey: 'bk', tasks: [{ title: 'A' }, { title: 'B' }] } }, { path: '/t/acme/mcp?profile=admin' })
  const result = JSON.parse(body.result.content[0].text)
  assert.equal(result.retrySafe, true)
  assert.deepEqual(crm.calls('POST', '/tasks').map((q) => q.body.requestKey).sort(), ['bk:0', 'bk:1'])
})

test('tasks_bulk_create warns and sends no keys when the CRM lacks requestKey', async () => {
  const { rpc, crm } = setup({ crmInit: { requestKeys: false } })
  const { body } = await rpc('tools/call', { name: 'tasks_bulk_create', arguments: { tasks: [{ title: 'A' }] } }, { path: '/t/acme/mcp?profile=admin' })
  const result = JSON.parse(body.result.content[0].text)
  assert.equal(result.retrySafe, false)
  assert.match(result.warning, /request keys/u)
  assert.equal('requestKey' in crm.calls('POST', '/tasks')[0].body, false)
})

test('the transport rejects a request without the required Accept header', async () => {
  const { app, token } = setup()
  const res = await app.fetch(new Request('http://localhost/t/acme/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  }))
  assert.equal(res.status, 406)
})

test('a tenant slug that is an Object.prototype property is unknown', async () => {
  const { get } = setup()
  assert.equal((await get('/t/constructor')).status, 404)
  assert.equal((await get('/.well-known/oauth-protected-resource/t/constructor/mcp')).status, 404)
})

test('OWNER_PROFILE gives an owner the full tool set by default, and ?profile= still wins', async () => {
  const { toolNames } = setup({ ownerProfile: 'full' })
  const full = await toolNames('/t/acme/mcp?profile=full')
  assert.deepEqual(await toolNames('/t/acme/mcp'), full)
  assert.equal((await toolNames('/t/acme/mcp?profile=daily')).length, 14)
})

test('OWNER_PROFILE leaves non-owner roles on the daily default', async () => {
  const staff = setup({ ownerProfile: 'full' })
  staff.crm.state.me = { ...ME, role: 'staff' }
  assert.equal((await staff.toolNames('/t/acme/mcp')).length, 14)
  const admin = setup({ ownerProfile: 'full' })
  admin.crm.state.me = { ...ME, role: 'admin' }
  assert.ok((await admin.toolNames('/t/acme/mcp')).length > 14)
})

test('an unknown OWNER_PROFILE is ignored', async () => {
  const { toolNames } = setup({ ownerProfile: 'bogus' })
  assert.equal((await toolNames('/t/acme/mcp')).length, 14)
})
