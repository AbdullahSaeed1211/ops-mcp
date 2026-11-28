import { test } from 'node:test'
import assert from 'node:assert/strict'
import { crmClient } from '../../src/crm.mjs'
import { createFakeCrm, ctxFor } from './fake-crm.mjs'

const members = [
  { id: 'm1', name: 'Ann Lee', email: 'ann@x.test', active: true },
  { id: 'm2', name: 'Ann Marie', email: 'annm@x.test', active: true },
  { id: 'm3', name: 'Bob Stone', email: 'bob@x.test', active: true },
  { id: 'm4', name: 'Gone Person', email: 'gone@x.test', active: false },
]

test('api sends the bearer token and origin and unwraps the envelope', async () => {
  const crm = createFakeCrm()
  const { api } = crmClient(ctxFor(crm, 'ops_tok'))
  const r = await api('GET', '/me')
  assert.equal(r.ok, true)
  assert.equal(r.status, 200)
  assert.equal(r.data.name, 'Mia Owner')
  assert.equal(crm.requests[0].headers.authorization, 'Bearer ops_tok')
  assert.equal(crm.requests[0].headers.origin, crm.origin)
})

test('a failed envelope reports ok false with the error', async () => {
  const crm = createFakeCrm()
  const { api, why } = crmClient(ctxFor(crm))
  const r = await api('GET', '/tasks/nope')
  assert.equal(r.ok, false)
  assert.equal(r.status, 404)
  assert.equal(why(r), 'not found')
})

test('GET is retried once after a 5xx', async () => {
  const crm = createFakeCrm()
  crm.override('GET', '/me', () => ({ status: 503 }), 1)
  const { api } = crmClient(ctxFor(crm))
  const r = await api('GET', '/me')
  assert.equal(r.ok, true)
  assert.equal(crm.calls('GET', '/me').length, 2)
})

test('GET is retried once after a network error', async () => {
  const crm = createFakeCrm()
  crm.override('GET', '/me', () => { throw new TypeError('fetch failed') }, 1)
  const { api } = crmClient(ctxFor(crm))
  assert.equal((await api('GET', '/me')).ok, true)
  assert.equal(crm.calls('GET', '/me').length, 2)
})

test('GET gives up after the single retry', async () => {
  const crm = createFakeCrm()
  crm.override('GET', '/me', () => ({ status: 500 }))
  const { api, why } = crmClient(ctxFor(crm))
  const r = await api('GET', '/me')
  assert.equal(r.ok, false)
  assert.equal(why(r), 'HTTP 500')
  assert.equal(crm.calls('GET', '/me').length, 2)

  const crm2 = createFakeCrm()
  crm2.override('GET', '/me', () => { throw new TypeError('down') })
  await assert.rejects(crmClient(ctxFor(crm2)).api('GET', '/me'), /down/u)
  assert.equal(crm2.calls('GET', '/me').length, 2)
})

test('POST is never retried, on 5xx or on a network error', async () => {
  const crm = createFakeCrm()
  crm.override('POST', '/tasks', () => ({ status: 500 }))
  const { api } = crmClient(ctxFor(crm))
  const r = await api('POST', '/tasks', { title: 'x' })
  assert.equal(r.ok, false)
  assert.equal(crm.calls('POST', '/tasks').length, 1)

  const crm2 = createFakeCrm()
  crm2.override('POST', '/tasks', () => { throw new TypeError('boom') })
  await assert.rejects(crmClient(ctxFor(crm2)).api('POST', '/tasks', { title: 'x' }), /boom/u)
  assert.equal(crm2.calls('POST', '/tasks').length, 1)
})

test('POST sends a JSON body', async () => {
  const crm = createFakeCrm()
  await crmClient(ctxFor(crm)).api('POST', '/tasks', { title: 'Hello' })
  assert.deepEqual(crm.requests[0].body, { title: 'Hello' })
})

test('listAll fetches page 1, then the remaining pages together', async () => {
  const tasks = Array.from({ length: 250 }, (_, i) => ({ id: `t${i}`, title: `T${i}` }))
  const crm = createFakeCrm({ tasks, delayMs: 20 })
  const { listAll } = crmClient(ctxFor(crm))
  const r = await listAll('/tasks', 'sort=due')
  assert.equal(r.total, 250)
  assert.equal(r.rows.length, 250)
  assert.deepEqual(crm.requests.map((q) => q.query.page), ['1', '2', '3'])
  assert.equal(crm.requests[0].query.limit, '100')
  assert.equal(crm.requests[1].query.sort, 'due')
  // pages 2 and 3 were in flight at the same time
  assert.equal(crm.flight.max, 2)
})

test('listAll caps the page count and reports a failing page', async () => {
  const tasks = Array.from({ length: 800 }, (_, i) => ({ id: `t${i}` }))
  const crm = createFakeCrm({ tasks })
  const r = await crmClient(ctxFor(crm)).listAll('/tasks', '', 3)
  assert.equal(crm.requests.length, 3)
  assert.equal(r.rows.length, 300)
  assert.equal(r.total, 800)

  const crm2 = createFakeCrm({ tasks })
  crm2.override('GET', '/tasks', ({ query }) => (query.page === '2' ? { status: 400, body: { ok: false, error: { message: 'bad page' } } } : undefined) ?? { status: 200, body: { ok: true, data: { records: [], total: 800 } } })
  const bad = await crmClient(ctxFor(crm2)).listAll('/tasks', '')
  assert.equal(bad.error, 'bad page')
})

test('listAll with one page makes one request', async () => {
  const crm = createFakeCrm({ tasks: [{ id: 'a' }] })
  const r = await crmClient(ctxFor(crm)).listAll('/tasks', '')
  assert.deepEqual(r.rows, [{ id: 'a' }])
  assert.equal(crm.requests.length, 1)
})

test('members lists active people only and is cached per token', async () => {
  const crm = createFakeCrm({ members })
  const client = crmClient(ctxFor(crm))
  const list = await client.members()
  assert.deepEqual(list.map((m) => m.id), ['m1', 'm2', 'm3'])
  await client.members()
  assert.equal(crm.calls('GET', '/members').length, 1)
})

test('pick resolves exact, unique partial and ambiguous names', () => {
  const { pick } = crmClient(ctxFor(createFakeCrm()))
  const active = members.filter((m) => m.active)
  assert.equal(pick(active, 'Ann Lee').member.id, 'm1')
  assert.equal(pick(active, '  ann lee ').member.id, 'm1')
  assert.equal(pick(active, 'm3').member.name, 'Bob Stone')
  assert.equal(pick(active, 'BOB@x.test').member.id, 'm3')
  assert.equal(pick(active, 'stone').member.id, 'm3')
  const amb = pick(active, 'ann')
  assert.equal(amb.member, undefined)
  assert.match(amb.error, /Ambiguous "ann": Ann Lee, Ann Marie/u)
  assert.match(pick(active, 'zed').error, /No active member matches "zed"/u)
})

test('findOrg resolves exact, unique partial, ambiguous and missing', async () => {
  const orgs = [{ id: 'o1', name: 'Acme Corp' }, { id: 'o2', name: 'Acme Labs' }, { id: 'o3', name: 'Globex' }]
  const crm = createFakeCrm({ orgs })
  const { findOrg } = crmClient(ctxFor(crm))
  assert.equal((await findOrg('acme corp')).org.id, 'o1')
  assert.equal((await findOrg('glob')).org.id, 'o3')
  assert.match((await findOrg('acme')).error, /Ambiguous "acme": Acme Corp, Acme Labs/u)
  assert.match((await findOrg('nothing')).error, /No client matches "nothing"/u)
  assert.equal(crm.requests[0].query.q, 'acme corp')
  assert.equal(crm.requests[0].query.limit, '5')
})

test('findOrg reports a CRM error', async () => {
  const crm = createFakeCrm()
  crm.override('GET', '/organizations', () => ({ status: 403, body: { ok: false, error: { message: 'forbidden' } } }))
  assert.equal((await crmClient(ctxFor(crm)).findOrg('x')).error, 'forbidden')
})
