import { test } from 'node:test'
import assert from 'node:assert/strict'
import { callApprovalTool } from '../../src/approvals.mjs'
import { createFakeCrm, ctxFor, parsed, text } from './fake-crm.mjs'

const ITEM = { id: 'm1', kind: 'email', recordType: 'contact', recordId: 'c1', to: ['client@example.test'], subject: 'Quote', text: 'Hello there', requestedBy: 'Atlas', requestedAt: Date.parse('2026-03-11T10:00:00Z') }
const withApprovals = (items = [ITEM]) => {
  const crm = createFakeCrm()
  crm.override('GET', '/approvals', () => ({ status: 200, body: { ok: true, data: { approvals: items } } }))
  crm.override('POST', /^\/email\/[^/]+\/approve$/u, () => ({ status: 201, body: { ok: true, data: { status: 'sent', id: 'm1' } } }))
  crm.override('POST', /^\/email\/[^/]+\/reject$/u, () => ({ status: 200, body: { ok: true, data: { status: 'rejected', id: 'm1' } } }))
  return crm
}
const call = (crm, name, args) => callApprovalTool(name, args, ctxFor(crm))

test('pending_approvals lists what waits, with a trimmed text and nothing sent', async () => {
  const crm = withApprovals([{ ...ITEM, text: 'x'.repeat(900) }])
  const r = parsed(await call(crm, 'pending_approvals', {}))
  assert.equal(r.waiting, 1)
  assert.equal(r.items[0].to[0], 'client@example.test')
  assert.ok(r.items[0].text.length < 410)
  assert.equal(crm.calls('POST', /./u).length, 0)
})

test('approving without confirmed returns the message to read and sends nothing', async () => {
  const crm = withApprovals()
  const r = parsed(await call(crm, 'decide_approval', { id: 'm1', decision: 'approve' }))
  assert.equal(r.needsConfirmation, true)
  assert.equal(r.preview.text, 'Hello there')
  assert.equal(crm.calls('POST', /approve/u).length, 0)
})

test('approving with confirmed sends once through the CRM', async () => {
  const crm = withApprovals()
  const r = parsed(await call(crm, 'decide_approval', { id: 'm1', decision: 'approve', confirmed: true }))
  assert.deepEqual([r.approved, r.sent], [true, true])
  assert.equal(crm.calls('POST', /approve/u).length, 1)
})

test('rejecting needs no confirmation, passes the reason and never approves', async () => {
  const crm = withApprovals()
  const r = parsed(await call(crm, 'decide_approval', { id: 'm1', decision: 'reject', reason: 'Call instead' }))
  assert.equal(r.rejected, true)
  assert.deepEqual(crm.calls('POST', /reject/u)[0].body, { reason: 'Call instead' })
  assert.equal(crm.calls('POST', /approve/u).length, 0)
})

test('a message that is not waiting cannot be previewed for approval', async () => {
  const r = await call(withApprovals([]), 'decide_approval', { id: 'gone', decision: 'approve' })
  assert.equal(r.isError, true)
  assert.match(text(r), /not waiting for approval/u)
})

test('a CRM without approvals says so', async () => {
  const crm = createFakeCrm()
  crm.override('GET', '/approvals', () => ({ status: 404, body: { ok: false, error: { message: 'not found' } } }))
  const r = await call(crm, 'pending_approvals', {})
  assert.match(text(r), /does not have approvals yet/u)
})

test('an approval the CRM refuses reports why', async () => {
  const crm = createFakeCrm()
  crm.override('POST', /approve/u, () => ({ status: 409, body: { ok: false, error: { message: 'already decided' } } }))
  const r = await call(crm, 'decide_approval', { id: 'm1', decision: 'approve', confirmed: true })
  assert.equal(r.isError, true)
  assert.match(text(r), /already decided/u)
})
