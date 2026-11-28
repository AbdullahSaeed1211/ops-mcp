import { test, describe, mock, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { callAdminTool } from '../../src/admin.mjs'
import { callAgentTool } from '../../src/agent.mjs'
import { createFakeCrm, ctxFor, parsed, text, DAY, ME } from './fake-crm.mjs'

const TODAY = Date.parse('2026-03-11T00:00:00Z')
describe('admin and agent', () => {
before(() => mock.timers.enable({ apis: ['Date'], now: TODAY + 10 * 3_600_000 }))
after(() => mock.timers.reset())

const members = [{ id: 'm1', name: 'Ann Lee', active: true }, { id: 'm2', name: 'Bob Stone', active: true }]
const admin = (crm, name, args) => callAdminTool(name, args, ctxFor(crm))
const agent = (crm, name, args) => callAgentTool(name, args, ctxFor(crm))

test('create_task maps names, dates, priority and repeat onto the request', async () => {
  const crm = createFakeCrm({ members })
  const r = parsed(await admin(crm, 'create_task', { title: 'Report', assignee: 'ann', dueDate: '2026-04-01', priority: 'high', repeat: 'weekly', projectId: 'p1', description: 'D', requestKey: 'k1' }))
  assert.deepEqual(crm.calls('POST', '/tasks')[0].body, {
    title: 'Report', primaryAssigneeId: 'm1', assigneeIds: ['m1'], description: 'D', requestKey: 'k1', priority: 'high', projectId: 'p1', dueAt: Date.parse('2026-04-01T00:00:00Z'), repeat: 'weekly',
  })
  assert.equal(r.created, true)
  assert.equal(r.queue, false)
  assert.equal(r.due, '2026-04-01')
})

test('create_task without an assignee goes to the queue; duplicates are flagged', async () => {
  const crm = createFakeCrm()
  const first = parsed(await admin(crm, 'create_task', { title: 'A', requestKey: 'k' }))
  assert.equal(first.queue, true)
  const second = parsed(await admin(crm, 'create_task', { title: 'A', requestKey: 'k' }))
  assert.equal(second.created, false)
  assert.equal(second.duplicate, true)
  assert.equal(crm.state.tasks.length, 1)
})

test('create_task validates before posting', async () => {
  const crm = createFakeCrm({ members })
  assert.match(text(await admin(crm, 'create_task', { title: 'A', dueDate: 'nope' })), /Bad date/u)
  assert.match(text(await admin(crm, 'create_task', { title: 'A', repeat: 'daily' })), /needs a dueDate/u)
  assert.match(text(await admin(crm, 'create_task', { title: 'A', assignee: 'zzz' })), /No active member/u)
  assert.equal(crm.calls('POST', '/tasks').length, 0)
})

test('whats_due groups overdue, today and upcoming with assignee names', async () => {
  const crm = createFakeCrm({
    members,
    tasks: [
      { id: 'a', title: 'Late', primaryAssigneeId: 'm1', dueAt: TODAY - DAY },
      { id: 'b', title: 'Today', primaryAssigneeId: 'm2', dueAt: TODAY + 3_600_000 },
      { id: 'c', title: 'Tomorrow', primaryAssigneeId: 'm1', dueAt: TODAY + DAY + 3_600_000 },
      { id: 'd', title: 'Far', dueAt: TODAY + 10 * DAY },
    ],
  })
  const r = parsed(await admin(crm, 'whats_due', {}))
  assert.deepEqual(r.overdue.map((x) => x.id), ['a'])
  assert.deepEqual(r.today.map((x) => x.id), ['b'])
  assert.deepEqual(r.upcoming.map((x) => x.id), ['c'])
  assert.equal(r.overdue[0].assignee, 'Ann Lee')
  const mine = parsed(await admin(crm, 'whats_due', { assignee: 'bob' }))
  assert.deepEqual(mine.today.map((x) => x.id), ['b'])
  assert.deepEqual(mine.overdue, [])
})

test('whats_pending counts open work per person and the unassigned queue', async () => {
  const crm = createFakeCrm({
    members,
    tasks: [
      { id: 'a', title: 'a', primaryAssigneeId: 'm1', dueAt: TODAY - DAY },
      { id: 'b', title: 'b', primaryAssigneeId: 'm1' },
      { id: 'c', title: 'c', primaryAssigneeId: 'm2' },
      { id: 'd', title: 'd' },
    ],
  })
  const r = parsed(await admin(crm, 'whats_pending', {}))
  assert.equal(r.openTotal, 4)
  assert.equal(r.unassignedInQueue, 1)
  assert.deepEqual(r.people, [{ person: 'Ann Lee', open: 2, overdue: 1 }, { person: 'Bob Stone', open: 1, overdue: 0 }])
})

test('assign_task patches with the version it read', async () => {
  const crm = createFakeCrm({ members, tasks: [{ id: 't1', title: 'T', updatedAt: 4 }] })
  const r = parsed(await admin(crm, 'assign_task', { taskId: 't1', assignee: 'bob' }))
  assert.equal(r.to, 'Bob Stone')
  assert.equal(crm.calls('PATCH', '/tasks/t1')[0].body.expectedUpdatedAt, 4)
  assert.equal((await admin(crm, 'assign_task', { taskId: 'nope', assignee: 'bob' })).isError, true)
})

test('agent_queue_peek passes its filters; agent_claim_task reports a lost race', async () => {
  const crm = createFakeCrm({ tasks: [{ id: 't1', title: 'T' }, { id: 't2', title: 'U', claimedAt: 1 }] })
  const peek = parsed(await agent(crm, 'agent_queue_peek', { limit: 3, projectId: 'p', minPriority: 'high' }))
  assert.equal(peek.records.length, 2)
  assert.deepEqual(crm.calls('GET', '/tasks/queue')[0].query, { limit: '3', projectId: 'p', minPriority: 'high' })
  const won = parsed(await agent(crm, 'agent_claim_task', { taskId: 't1', leaseSeconds: 600 }))
  assert.equal(won.claimed, true)
  assert.deepEqual(crm.calls('POST', '/tasks/t1/claim')[0].body, { leaseSeconds: 600 })
  const lost = parsed(await agent(crm, 'agent_claim_task', { taskId: 't2' }))
  assert.equal(lost.claimed, false)
})

test('agent_whoami returns the caller and agent_progress posts a note', async () => {
  const crm = createFakeCrm()
  assert.equal(parsed(await agent(crm, 'agent_whoami', {})).id, ME.id)
  await agent(crm, 'agent_progress', { taskId: 't1', note: 'halfway' })
  assert.deepEqual(crm.calls('POST', '/comments')[0].body, { recordType: 'task', recordId: 't1', body: 'halfway' })
})
})
