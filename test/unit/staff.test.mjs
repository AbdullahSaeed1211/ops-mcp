import { test, describe, mock, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { callStaffTool } from '../../src/staff.mjs'
import { createFakeCrm, ctxFor, parsed, text, DAY, ME } from './fake-crm.mjs'

// Wednesday 2026-03-11, 10:00 UTC
const NOW = Date.parse('2026-03-11T10:00:00Z')
const TODAY = Date.parse('2026-03-11T00:00:00Z')
describe('staff', () => {
before(() => mock.timers.enable({ apis: ['Date'], now: NOW }))
after(() => mock.timers.reset())

const members = [
  { id: 'm1', name: 'Ann Lee', active: true },
  { id: 'm2', name: 'Bob Stone', active: true },
]
const call = (crm, name, args) => callStaffTool(name, args, ctxFor(crm))
const posts = (crm) => crm.calls('POST', '/tasks')

test('routine_create from a weekday name starts on the next such day', async () => {
  const crm = createFakeCrm({ members })
  const r = parsed(await call(crm, 'routine_create', { name: 'Newsletter', starts: 'Monday', steps: [{ title: 'Request content' }, { title: 'Send it', offsetDays: 2 }] }))
  assert.deepEqual(r.created.map((c) => c.firstDue), ['2026-03-16', '2026-03-18'])
  assert.deepEqual(posts(crm).map((q) => q.body.dueAt), [TODAY + 5 * DAY, TODAY + 7 * DAY])
  assert.equal(posts(crm)[0].body.repeat, 'weekly')
  assert.match(posts(crm)[0].body.description, /^Routine: Newsletter/u)
  assert.equal(posts(crm)[0].body.primaryAssigneeId, null)
})

test('routine_create: today\'s weekday means today', async () => {
  const crm = createFakeCrm({ members })
  const r = parsed(await call(crm, 'routine_create', { name: 'R', starts: 'wednesday', steps: [{ title: 'A' }] }))
  assert.equal(r.created[0].firstDue, '2026-03-11')
})

test('routine_create from a calendar date applies offsetDays and the cadence', async () => {
  const crm = createFakeCrm({ members })
  const r = parsed(await call(crm, 'routine_create', { name: 'R', every: 'monthly', starts: '2026-04-01', steps: [{ title: 'A', offsetDays: 3, priority: 'high', description: 'Details' }] }))
  assert.equal(r.created[0].firstDue, '2026-04-04')
  assert.equal(r.created[0].repeats, 'monthly')
  const body = posts(crm)[0].body
  assert.equal(body.priority, 'high')
  assert.equal(body.description, 'Routine: R\nDetails')
})

test('routine_create rejects a bad start without any request', async () => {
  const crm = createFakeCrm({ members })
  for (const starts of ['someday', '2026-13-45', '01/02/2026']) {
    const r = await call(crm, 'routine_create', { name: 'R', starts, steps: [{ title: 'A' }] })
    assert.equal(r.isError, true, starts)
    assert.match(text(r), /Bad start/u)
  }
  assert.equal(crm.requests.length, 0)
})

test('routine_create resolves assignees and validates every step before creating any task', async () => {
  const crm = createFakeCrm({ members })
  const bad = await call(crm, 'routine_create', { name: 'R', starts: 'friday', steps: [{ title: 'One', assignee: 'Ann' }, { title: 'Two', assignee: 'Nobody' }] })
  assert.equal(bad.isError, true)
  assert.match(text(bad), /^Two: No active member matches "Nobody"/u)
  assert.equal(posts(crm).length, 0)

  const good = parsed(await call(crm, 'routine_create', { name: 'R', starts: 'friday', steps: [{ title: 'One', assignee: 'Ann' }, { title: 'Two' }] }))
  assert.equal(good.created.length, 2)
  assert.equal(posts(crm)[0].body.primaryAssigneeId, 'm1')
  assert.deepEqual(posts(crm)[0].body.assigneeIds, ['m1'])
  assert.equal(crm.calls('GET', '/members').length, 2)
})

test('routine_create does not fetch members when no step has an assignee', async () => {
  const crm = createFakeCrm({ members })
  await call(crm, 'routine_create', { name: 'R', starts: 'monday', steps: [{ title: 'A' }] })
  assert.equal(crm.calls('GET', '/members').length, 0)
})

test('routine_create reports a partial failure without repeating earlier steps', async () => {
  const crm = createFakeCrm({ members })
  crm.override('POST', '/tasks', () => ({ status: 500, body: { ok: false, error: { message: 'db down' } } }), Infinity)
  crm.requests.length = 0
  // first step succeeds, second fails
  const crm2 = createFakeCrm({ members })
  let n = 0
  crm2.override('POST', '/tasks', () => (++n === 2 ? { status: 500, body: { ok: false, error: { message: 'db down' } } } : undefined) ?? new Response(JSON.stringify({ ok: true, data: { id: `t${n}` } }), { status: 201 }))
  const r = parsed(await call(crm2, 'routine_create', { name: 'R', starts: 'monday', steps: [{ title: 'A' }, { title: 'B' }, { title: 'C' }] }))
  assert.deepEqual(r.created.map((c) => c.title), ['A'])
  assert.equal(r.failedAt, 'B')
  assert.equal(r.error, 'db down')
  assert.match(r.note, /do not repeat/iu)
  assert.equal(posts(crm2).length, 2)
})

test('my_day groups overdue and today for the signed-in person, plus due follow-ups', async () => {
  const mine = ME.id
  const crm = createFakeCrm({
    tasks: [
      { id: 't1', title: 'Late', priority: 'high', primaryAssigneeId: mine, dueAt: TODAY - 2 * DAY },
      { id: 't2', title: 'Today', priority: 'low', primaryAssigneeId: mine, dueAt: TODAY + 3_600_000 },
      { id: 't3', title: 'Tomorrow', primaryAssigneeId: mine, dueAt: TODAY + DAY + 1 },
      { id: 't4', title: 'Not mine', primaryAssigneeId: 'other', dueAt: TODAY - DAY },
      { id: 't5', title: 'Done', primaryAssigneeId: mine, dueAt: TODAY - DAY, stageCategory: 'done' },
      { id: 't6', title: 'No date', primaryAssigneeId: mine },
    ],
    leads: [
      { id: 'l1', ownerId: mine, firstName: 'Zed', lastName: 'Q', companyName: 'Zco', phone: '555', nextActionAt: TODAY + 1000 },
      { id: 'l2', ownerId: mine, title: 'Old lead', nextActionAt: TODAY - 3 * DAY },
      { id: 'l3', ownerId: mine, firstName: 'Future', nextActionAt: TODAY + 2 * DAY },
      { id: 'l4', ownerId: mine, firstName: 'Won', nextActionAt: TODAY - DAY, convertedAt: 1 },
      { id: 'l5', ownerId: 'other', firstName: 'Else', nextActionAt: TODAY - DAY },
      { id: 'l6', ownerId: mine, firstName: 'Unscheduled' },
    ],
  })
  const r = parsed(await call(crm, 'my_day', {}))
  assert.equal(r.person, 'Mia Owner')
  assert.deepEqual(r.overdue.map((t) => t.id), ['t1'])
  assert.deepEqual(r.today.map((t) => t.id), ['t2'])
  assert.equal(r.overdue[0].due, '2026-03-09')
  assert.deepEqual(r.followUps.map((l) => l.id), ['l2', 'l1'])
  assert.equal(r.followUps[0].name, 'Old lead')
  assert.equal(r.followUps[1].company, 'Zco')
  const q = crm.calls('GET', '/tasks')[0].query
  assert.equal(q.assigneeId, mine)
  assert.equal(q.dueBefore, String(TODAY + DAY))
})

test('my_day fails clearly when the token is rejected', async () => {
  const crm = createFakeCrm()
  crm.override('GET', '/me', () => ({ status: 401, body: { ok: false, error: { message: 'bad token' } } }))
  const r = await call(crm, 'my_day', {})
  assert.equal(r.isError, true)
  assert.equal(text(r), 'bad token')
})

test('setup_overview marks areas in use or not started', async () => {
  const crm = createFakeCrm({
    members: [{ id: 'a1', name: 'Bot', kind: 'agent', active: true }, { id: 'a2', name: 'Off', kind: 'agent', active: false }],
    leads: [{ id: 'l1' }, { id: 'l2' }],
    orgs: [{ id: 'o1', name: 'A' }],
    voice: { configured: false },
  })
  const r = parsed(await call(crm, 'setup_overview', {}))
  const by = Object.fromEntries(r.areas.map((a) => [a.area, a]))
  assert.equal(by['Lead capture and pipeline'].status, 'in use')
  assert.equal(by['Lead capture and pipeline'].count, 2)
  assert.equal(by['Lead capture and pipeline'].next, by['Lead capture and pipeline'].ready)
  assert.equal(by.Deals.status, 'not started')
  assert.notEqual(by.Deals.next, by.Deals.ready)
  assert.equal(by['Clients and contacts'].status, 'in use')
  assert.equal(by['AI agents'].status, 'in use')
  assert.equal(by['AI agents'].count, 1)
  assert.equal(by.Calling.status, 'not started')
  assert.ok(r.ideas.length > 0)
})

test('setup_overview tolerates a 403 from /members and other areas', async () => {
  const crm = createFakeCrm({ voice: { configured: true } })
  crm.override('GET', '/members', () => ({ status: 403, body: { ok: false, error: { message: 'forbidden' } } }))
  crm.override('GET', '/billing', () => ({ status: 403, body: { ok: false, error: { message: 'forbidden' } } }))
  const out = await call(crm, 'setup_overview', {})
  assert.equal(out.isError, undefined)
  const by = Object.fromEntries(parsed(out).areas.map((a) => [a.area, a]))
  assert.equal(by['AI agents'].status, 'not available to you')
  assert.equal(by['AI agents'].count, undefined)
  assert.equal(by.Billing.status, 'not available to you')
  assert.equal(by.Calling.status, 'in use')
})

test('an unknown staff tool is an error', async () => {
  assert.equal((await call(createFakeCrm(), 'nope', {})).isError, true)
})
})
