import { test, describe, mock, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { callDialerTool } from '../../src/dialer.mjs'
import { createFakeCrm, ctxFor, parsed, text, DAY } from './fake-crm.mjs'

const NOW = Date.parse('2026-03-11T10:00:00Z')
const TODAY = Date.parse('2026-03-11T00:00:00Z')
describe('dialer', () => {
before(() => mock.timers.enable({ apis: ['Date'], now: NOW }))
after(() => mock.timers.reset())

const members = [{ id: 'm1', name: 'Ann Lee', active: true }, { id: 'm2', name: 'Bob Stone', active: true }]
const call = (crm, name, args) => callDialerTool(name, args, ctxFor(crm))
const lead = (id, extra) => ({ id, firstName: id, phone: '+1555', ownerId: 'm1', ...extra })

const leads = () => [
  lead('Today', { nextActionAt: TODAY + 5 * 3_600_000 }),
  lead('ThreeDays', { nextActionAt: TODAY - 3 * DAY, companyName: 'Co' }),
  lead('Yesterday', { nextActionAt: TODAY - DAY, ownerId: 'm2' }),
  lead('Tomorrow', { nextActionAt: TODAY + DAY }),
  lead('NoPhone', { nextActionAt: TODAY - 5 * DAY, phone: undefined }),
  lead('Converted', { nextActionAt: TODAY - 5 * DAY, convertedAt: 1 }),
  lead('Unscheduled'),
]

test('call_list keeps callable leads, most overdue first', async () => {
  const crm = createFakeCrm({ members, leads: leads() })
  const r = parsed(await call(crm, 'call_list', {}))
  assert.deepEqual(r.leads.map((l) => l.id), ['ThreeDays', 'Yesterday', 'Today'])
  assert.equal(r.total, 3)
  assert.equal(r.leads[0].overdueDays, 3)
  assert.equal(r.leads[0].company, 'Co')
  assert.equal(r.leads[1].overdueDays, 1)
  assert.equal(r.leads[1].owner, 'Bob Stone')
  assert.equal(r.leads[2].overdueDays, 0)
  assert.equal(r.leads[2].due, '2026-03-11')
})

test('call_list adds unscheduled leads last only when asked', async () => {
  const crm = createFakeCrm({ members, leads: leads() })
  const r = parsed(await call(crm, 'call_list', { includeUnscheduled: true }))
  assert.deepEqual(r.leads.map((l) => l.id), ['ThreeDays', 'Yesterday', 'Today', 'Unscheduled'])
  assert.equal(r.leads[3].due, null)
  assert.equal(r.leads[3].overdueDays, 0)
})

test('call_list applies the limit but reports the total, and filters by owner', async () => {
  const crm = createFakeCrm({ members, leads: leads() })
  const r = parsed(await call(crm, 'call_list', { limit: 2 }))
  assert.equal(r.leads.length, 2)
  assert.equal(r.total, 3)
  const mine = parsed(await call(crm, 'call_list', { owner: 'bob' }))
  assert.deepEqual(mine.leads.map((l) => l.id), ['Yesterday'])
  assert.equal(crm.calls('GET', '/leads').at(-1).query.ownerId, 'm2')
  const bad = await call(crm, 'call_list', { owner: 'zzz' })
  assert.equal(bad.isError, true)
})

test('call_history reports calling not set up', async () => {
  const crm = createFakeCrm({ voice: { configured: false } })
  const r = parsed(await call(crm, 'call_history', {}))
  assert.equal(r.configured, false)
  assert.deepEqual(r.calls, [])
  assert.match(r.message, /not set up/u)
})

test('call_history lists calls newest first, per lead and with minutes', async () => {
  const at = (h) => TODAY + h * 3_600_000
  const crm = createFakeCrm({
    voice: {
      configured: true,
      members: [{ id: 'm1', name: 'Ann Lee' }],
      calls: [
        { id: 'c1', createdAt: at(1), direction: 'outbound', to: '+1', from: '+9', userId: 'm1', state: 'ended', outcome: 'connected', answeredAt: at(1), endedAt: at(1) + 150_000, leadId: 'L1', notes: 'x'.repeat(300) },
        { id: 'c2', createdAt: at(3), direction: 'inbound', to: '+9', from: '+2', userId: 'zz', state: 'missed', leadId: 'L2', nextActionAt: TODAY + DAY },
        { id: 'c3', createdAt: at(2), direction: 'outbound', to: '+3', from: '+9', state: 'ended', leadId: 'L1' },
      ],
    },
  })
  const all = parsed(await call(crm, 'call_history', {}))
  assert.deepEqual(all.calls.map((c) => c.id), ['c2', 'c3', 'c1'])
  const byId = Object.fromEntries(all.calls.map((c) => [c.id, c]))
  assert.equal(byId.c1.number, '+1')
  assert.equal(byId.c2.number, '+2')
  assert.equal(byId.c1.minutes, 2.5)
  assert.equal(byId.c1.by, 'Ann Lee')
  assert.equal(byId.c2.by, null)
  assert.equal(byId.c1.notes.length, 200)
  assert.equal(byId.c2.callbackAt, '2026-03-12')
  const one = parsed(await call(crm, 'call_history', { lead: 'L1', limit: 1 }))
  assert.deepEqual(one.calls.map((c) => c.id), ['c3'])
})

test('call_history reports an unavailable service', async () => {
  const crm = createFakeCrm()
  crm.override('GET', '/voice', () => ({ status: 403, body: { ok: false, error: { message: 'no access' } } }))
  const r = await call(crm, 'call_history', {})
  assert.equal(r.isError, true)
  assert.match(text(r), /unavailable: no access/u)
})

test('request_call creates a task linked to the lead', async () => {
  const crm = createFakeCrm({ members, leads: [lead('L1', { firstName: 'Jane', lastName: 'Doe', companyName: 'Doe Inc' })] })
  const r = parsed(await call(crm, 'request_call', { lead: 'L1', assignee: 'ann', when: '2026-03-20', note: 'Ask about renewal' }))
  const [req] = crm.calls('POST', '/tasks')
  assert.equal(req.body.title, 'Call Jane Doe')
  assert.equal(req.body.relatedType, 'lead')
  assert.equal(req.body.relatedId, 'L1')
  assert.equal(req.body.primaryAssigneeId, 'm1')
  assert.deepEqual(req.body.assigneeIds, ['m1'])
  assert.equal(req.body.dueAt, Date.parse('2026-03-20T00:00:00Z'))
  assert.equal(req.body.description, 'Phone: +1555\nCompany: Doe Inc\nNote: Ask about renewal')
  assert.equal(r.requested, true)
  assert.equal(r.assignee, 'Ann Lee')
  assert.equal(r.queue, false)
  assert.equal(r.due, '2026-03-20')
})

test('request_call defaults to the queue and to today', async () => {
  const crm = createFakeCrm({ members, leads: [lead('L1')] })
  const r = parsed(await call(crm, 'request_call', { lead: 'L1' }))
  const [req] = crm.calls('POST', '/tasks')
  assert.equal(req.body.primaryAssigneeId, null)
  assert.equal(req.body.dueAt, TODAY)
  assert.equal(r.queue, true)
  assert.equal(r.assignee, null)
})

test('request_call rejects a lead without a phone, a bad date and an unknown assignee', async () => {
  const crm = createFakeCrm({ members, leads: [lead('NP', { phone: undefined }), lead('OK')] })
  const noPhone = await call(crm, 'request_call', { lead: 'NP' })
  assert.match(text(noPhone), /no phone number/u)
  const badDate = await call(crm, 'request_call', { lead: 'OK', when: 'next week' })
  assert.match(text(badDate), /Bad date/u)
  const badWho = await call(crm, 'request_call', { lead: 'OK', assignee: 'Nobody' })
  assert.match(text(badWho), /No active member/u)
  const missing = await call(crm, 'request_call', { lead: 'ghost' })
  assert.match(text(missing), /lead not found/u)
  for (const r of [noPhone, badDate, badWho, missing]) assert.equal(r.isError, true)
  assert.equal(crm.calls('POST', '/tasks').length, 0)
})
})
