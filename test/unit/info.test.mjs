import { test } from 'node:test'
import assert from 'node:assert/strict'
import { callStaffTool } from '../../src/staff.mjs'
import { createFakeCrm, ctxFor, parsed } from './fake-crm.mjs'

const CAPS = {
  actor: { id: 'a1', name: 'Sam Staff', role: 'staff', kind: 'human', readOnly: false, workProfile: null, groups: [], recordTypes: null },
  workspace: { name: 'Acme', currency: 'USD', timezone: 'UTC', locale: 'en' },
  can: { createRecords: true, assignWork: true, billing: false, manageMembers: false, archiveRestore: false, claimQueue: false },
  features: { calling: false, email: true },
  limits: { leaseSecondsDefault: 1800, leaseSecondsMin: 60, leaseSecondsMax: 14400 },
}
const NAMES = ['what_can_i_do', 'my_day', 'client_status', 'agent_claim_task', 'invoice_create', 'routine_create', 'tasks_list']
const run = (crm, extra = {}) => callStaffTool('what_can_i_do', {}, { ...ctxFor(crm), profile: 'staff', toolNames: NAMES, ...extra })
const withCaps = () => {
  const crm = createFakeCrm()
  crm.override('GET', '/capabilities', () => ({ status: 200, body: { ok: true, data: CAPS } }))
  return crm
}

test('what_can_i_do splits what the CRM allows from what it does not, in plain words', async () => {
  const r = parsed(await run(withCaps()))
  assert.ok(r.allowed.includes('create leads, contacts, tasks and other records'))
  assert.ok(r.notAllowed.includes('create, send and track quotes and invoices'))
  assert.ok(!r.allowed.includes('create, send and track quotes and invoices'))
  assert.deepEqual(r.you, CAPS.actor)
  assert.equal(r.workspace.currency, 'USD')
  assert.equal(r.note, undefined)
})

test('what_can_i_do groups the tools this connection offers and counts the rest', async () => {
  const r = parsed(await run(withCaps()))
  assert.equal(r.tools.connection, 'staff')
  assert.equal(r.tools.total, NAMES.length)
  assert.deepEqual(r.tools.byArea.Money, ['invoice_create'])
  assert.equal(r.tools.otherTools, 1)
  assert.match(r.tools.more, /profile=full/u)
})

test('what_can_i_do on a full connection does not suggest widening it', async () => {
  assert.equal(parsed(await run(withCaps(), { profile: 'full' })).tools.more, undefined)
})

test('what_can_i_do suggests only requests whose tools the connection has', async () => {
  const asks = parsed(await run(withCaps())).tryAsking
  assert.ok(asks.includes('What is on my plate today?'))
  assert.ok(!asks.some((a) => /leads need an owner/u.test(a)))
})

test('what_can_i_do falls back to the role when the CRM has no capabilities report', async () => {
  const crm = createFakeCrm()
  crm.override('GET', '/capabilities', () => ({ status: 404, body: { ok: false, error: { message: 'not found' } } }))
  const r = parsed(await run(crm))
  assert.equal(r.you.role, 'owner')
  assert.deepEqual(r.allowed, [])
  assert.match(r.note, /does not publish a capabilities report/u)
  assert.equal(r.workspace, undefined)
})

test('what_can_i_do fails clearly when the token is rejected', async () => {
  const crm = createFakeCrm()
  crm.override('GET', '/me', () => ({ status: 401, body: { ok: false, error: { message: 'Sign in to use the API.' } } }))
  assert.equal((await run(crm)).isError, true)
})

test('what_can_i_do separates a granted capability whose feature is not set up', async () => {
  const crm = createFakeCrm()
  const data = { ...CAPS, can: { ...CAPS.can, sendEmail: true, sendSms: true }, features: { calling: false, email: true, sms: false } }
  crm.override('GET', '/capabilities', () => ({ status: 200, body: { ok: true, data } }))
  const r = parsed(await run(crm))
  assert.ok(r.allowed.includes('send email from a record'))
  assert.ok(!r.allowed.includes('send text messages'))
  assert.equal(r.notSetUp.length, 1)
  assert.match(r.notSetUp[0], /send text messages: your role allows it, but this workspace has not set it up/u)
})
