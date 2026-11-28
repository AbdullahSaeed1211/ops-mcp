import { test, describe, mock, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { callAgencyTool } from '../../src/agency.mjs'
import { createFakeCrm, ctxFor, parsed, text, DAY } from './fake-crm.mjs'

const TODAY = Date.parse('2026-03-11T00:00:00Z')
describe('agency', () => {
before(() => mock.timers.enable({ apis: ['Date'], now: TODAY + 10 * 3_600_000 }))
after(() => mock.timers.reset())

const members = [{ id: 'm1', name: 'Ann Lee', active: true }, { id: 'm2', name: 'Bob Stone', active: true }]
const call = (crm, name, args, requestKeys) => callAgencyTool(name, args, { ...ctxFor(crm), requestKeys })
const titles = (n) => Array.from({ length: n }, (_, i) => ({ title: `T${i}` }))

test('tasks_bulk_create sends batchKey:index request keys when the CRM supports them', async () => {
  const crm = createFakeCrm({ members })
  const r = parsed(await call(crm, 'tasks_bulk_create', { batchKey: 'b1', tasks: [{ title: 'A' }, { title: 'B', assignee: 'bob', dueDate: '2026-04-01', priority: 'high' }] }, true))
  const bodies = crm.calls('POST', '/tasks').map((q) => q.body)
  assert.deepEqual(bodies.map((b) => b.requestKey).sort(), ['b1:0', 'b1:1'])
  assert.equal(r.retrySafe, true)
  assert.equal(r.warning, undefined)
  assert.equal(r.batchKey, 'b1')
  assert.equal(r.done, 2)
  assert.equal(r.failed, 0)
  assert.deepEqual(r.results.map((x) => x.title), ['A', 'B'])
  const b = bodies.find((x) => x.title === 'B')
  assert.equal(b.primaryAssigneeId, 'm2')
  assert.equal(b.dueAt, Date.parse('2026-04-01T00:00:00Z'))
  assert.equal(b.priority, 'high')
})

test('tasks_bulk_create without request-key support sends none and warns', async () => {
  const crm = createFakeCrm()
  const r = parsed(await call(crm, 'tasks_bulk_create', { batchKey: 'b1', tasks: titles(2) }, false))
  for (const q of crm.calls('POST', '/tasks')) assert.equal('requestKey' in q.body, false)
  assert.equal(r.retrySafe, false)
  assert.match(r.warning, /does not accept request keys/u)
  assert.equal(r.batchKey, 'b1')
  assert.equal(parsed(await call(crm, 'tasks_bulk_create', { tasks: titles(1) })).retrySafe, false)
})

test('tasks_bulk_create returns a generated batchKey when none is given', async () => {
  const crm = createFakeCrm()
  const a = parsed(await call(crm, 'tasks_bulk_create', { tasks: titles(1) }, true))
  const b = parsed(await call(crm, 'tasks_bulk_create', { tasks: titles(1) }, true))
  assert.match(a.batchKey, /^bulk-[0-9a-f-]{36}$/u)
  assert.notEqual(a.batchKey, b.batchKey)
  assert.equal(crm.calls('POST', '/tasks')[0].body.requestKey, `${a.batchKey}:0`)
})

test('retrying with the same batchKey does not duplicate tasks', async () => {
  const crm = createFakeCrm()
  await call(crm, 'tasks_bulk_create', { batchKey: 'same', tasks: titles(3) }, true)
  const again = parsed(await call(crm, 'tasks_bulk_create', { batchKey: 'same', tasks: titles(3) }, true))
  assert.equal(crm.state.tasks.length, 3)
  assert.ok(again.results.every((x) => x.done && x.duplicate))
})

test('tasks_bulk_create runs at most eight requests at once', async () => {
  const crm = createFakeCrm({ delayMs: 8 })
  const r = parsed(await call(crm, 'tasks_bulk_create', { tasks: titles(30) }, true))
  assert.equal(r.done, 30)
  assert.equal(crm.flight.max, 8)
  assert.equal(crm.state.tasks.length, 30)
})

test('tasks_bulk_create reports per item failures in order; all failing is an error', async () => {
  const crm = createFakeCrm()
  crm.override('POST', '/tasks', ({ body }) => (body.title === 'T1' ? { status: 422, body: { ok: false, error: { message: 'bad title' } } } : undefined) ?? new Response(JSON.stringify({ ok: true, data: { id: `id-${body.title}` } }), { status: 201 }))
  const r = await call(crm, 'tasks_bulk_create', { tasks: titles(3) }, true)
  const data = parsed(r)
  assert.equal(r.isError, undefined)
  assert.equal(data.done, 2)
  assert.equal(data.failed, 1)
  assert.deepEqual(data.results.map((x) => [x.title, x.done]), [['T0', true], ['T1', false], ['T2', true]])
  assert.match(data.results[1].error, /bad title/u)

  const crm2 = createFakeCrm()
  crm2.override('POST', '/tasks', () => ({ status: 500 }))
  assert.equal((await call(crm2, 'tasks_bulk_create', { tasks: titles(2) }, true)).isError, true)
})

test('tasks_bulk_complete completes each id once and is idempotent for done tasks', async () => {
  const crm = createFakeCrm({ tasks: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B', completedAt: 1, stageCategory: 'done' }] })
  const r = parsed(await call(crm, 'tasks_bulk_complete', { taskIds: ['a', 'b', 'a', 'ghost'], note: 'Shipped' }))
  assert.equal(crm.calls('POST', /\/complete$/u).length, 3)
  assert.deepEqual(r.results.map((x) => x.id), ['a', 'b', 'ghost'])
  assert.deepEqual(r.results[0], { id: 'a', done: true })
  assert.deepEqual(r.results[1], { id: 'b', done: true, alreadyDone: true })
  assert.equal(r.results[2].done, false)
  assert.equal(r.done, 2)
  assert.equal(r.failed, 1)
  assert.deepEqual(crm.calls('POST', '/tasks/a/complete')[0].body, { note: 'Shipped' })
  // running it again keeps reporting success
  const again = parsed(await call(crm, 'tasks_bulk_complete', { taskIds: ['a', 'b'] }))
  assert.ok(again.results.every((x) => x.done && x.alreadyDone))
})

test('tasks_bulk_assign gives every task to the named person', async () => {
  const crm = createFakeCrm({ members, tasks: [{ id: 'a', title: 'A', updatedAt: 1 }, { id: 'b', title: 'B', updatedAt: 1 }] })
  const r = parsed(await call(crm, 'tasks_bulk_assign', { taskIds: ['a', 'b', 'x'], assignee: 'ann' }))
  assert.equal(r.done, 2)
  assert.equal(r.failed, 1)
  assert.deepEqual(crm.state.tasks.map((t) => t.primaryAssigneeId), ['m1', 'm1'])
  const bad = await call(crm, 'tasks_bulk_assign', { taskIds: ['a'], assignee: 'nobody' })
  assert.equal(bad.isError, true)
})

test('review_handoff releases a claimed task, reassigns it and leaves a note', async () => {
  const crm = createFakeCrm({ members, tasks: [{ id: 't1', title: 'Draft post', claimedAt: 5, updatedAt: 3 }] })
  crm.override('POST', '/tasks/t1/release', () => ({ status: 200, body: { ok: true, data: { updatedAt: 9 } } }))
  const r = parsed(await call(crm, 'review_handoff', { taskId: 't1', reviewer: 'Bob', note: 'Check tone' }))
  assert.equal(r.handedOff, true)
  assert.equal(r.reviewer, 'Bob Stone')
  assert.equal(r.noteLogged, true)
  assert.deepEqual(crm.calls('PATCH', '/tasks/t1')[0].body.patch, { primaryAssigneeId: 'm2', assigneeIds: ['m2'] })
  assert.equal(crm.calls('PATCH', '/tasks/t1')[0].body.expectedUpdatedAt, 9)
  assert.equal(crm.calls('POST', '/comments')[0].body.body, 'Ready for review (Bob Stone): Check tone')
  const bad = await call(crm, 'review_handoff', { taskId: 't1', reviewer: 'zzz', note: 'x' })
  assert.equal(bad.isError, true)
})

test('client_status summarises one client\'s projects, open and overdue tasks', async () => {
  const crm = createFakeCrm({
    orgs: [{ id: 'o1', name: 'Acme Corp' }, { id: 'o2', name: 'Globex' }],
    projects: [{ id: 'p1', name: 'Site', organizationId: 'o1', stageCategory: 'active' }, { id: 'p2', name: 'Other', organizationId: 'o2' }],
    tasks: [
      { id: 't1', title: 'a', projectId: 'p1', dueAt: TODAY - DAY },
      { id: 't2', title: 'b', projectId: 'p1', dueAt: TODAY + DAY },
      { id: 't3', title: 'c', projectId: 'p2', dueAt: TODAY - DAY },
      { id: 't4', title: 'd', projectId: 'p1', stageCategory: 'done' },
    ],
    emails: [{ recordId: 'o1', subject: 'Hello', sentAt: 123 }],
  })
  const r = parsed(await call(crm, 'client_status', { client: 'acme corp' }))
  assert.equal(r.client, 'Acme Corp')
  assert.equal(r.projects.length, 1)
  assert.deepEqual(r.projects[0], { id: 'p1', name: 'Site', stage: 'active', open: 2, overdue: 1, nextDue: TODAY - DAY })
  assert.deepEqual(r.lastEmail, { subject: 'Hello', at: 123 })
  assert.match(text(await call(crm, 'client_status', { client: 'Nobody' })), /No client matches/u)
})

test('triage_inbox suggests the person already on the project, else the lightest load', async () => {
  const crm = createFakeCrm({
    members,
    tasks: [
      { id: 'u1', title: 'New thing', projectId: 'p1' },
      { id: 'u2', title: 'Loose', projectId: undefined },
      { id: 'u3', title: 'Dup', primaryAssigneeId: undefined },
      { id: 'w1', title: 'Work', projectId: 'p1', primaryAssigneeId: 'm2' },
      { id: 'w2', title: 'Work 2', projectId: 'p1', primaryAssigneeId: 'm2' },
      { id: 'w3', title: 'Dup', primaryAssigneeId: 'm2' },
    ],
  })
  const r = parsed(await call(crm, 'triage_inbox', {}))
  const by = Object.fromEntries(r.unassigned.map((x) => [x.id, x]))
  assert.equal(by.u1.suggestedAssignee, 'Bob Stone')
  assert.equal(by.u1.why, 'works this project')
  assert.equal(by.u2.suggestedAssignee, 'Ann Lee')
  assert.equal(by.u2.why, 'lightest load')
  assert.deepEqual(by.u3.possibleDuplicates, ['w3'])
  assert.equal(r.totalUnassigned, 3)
  assert.deepEqual(r.workload.map((w) => [w.person, w.open]), [['Ann Lee', 0], ['Bob Stone', 3]])
})

test('an unknown agency tool is an error', async () => {
  assert.equal((await call(createFakeCrm(), 'nope', {})).isError, true)
})
})
