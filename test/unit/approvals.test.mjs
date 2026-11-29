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

const withSend = () => {
  const crm = createFakeCrm()
  crm.override('POST', /^\/deliverables\/[^/]+\/send-for-approval$/u, ({ body }) => ({ status: 200, body: { ok: true, data: body.dryRun ? { dryRun: true, emailEnabled: true, to: 'client@example.test', subject: 'Please review: Logo', textBody: 'Open it here:\n[private approval link, created when you send]' } : { dryRun: false, to: 'client@example.test', message: { id: 'm9', status: 'sent' }, linkExpiresAt: 1 } } }))
  crm.override('POST', /^\/projects\/[^/]+\/content-approvals$/u, ({ body }) => ({ status: 200, body: { ok: true, data: { dryRun: body.dryRun, to: 'client@example.test', subject: 'Posts', textBody: 'x', items: [{}, {}], message: { status: 'sent' } } } }))
  return crm
}

test('request_client_approval previews first and sends nothing without confirmed', async () => {
  const crm = withSend()
  const r = parsed(await call(crm, 'request_client_approval', { deliverableId: 'd1', message: 'Hi' }))
  assert.equal(r.needsConfirmation, true)
  assert.match(r.preview.body, /private approval link/u)
  const sent = crm.calls('POST', /send-for-approval/u)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].body.dryRun, true)
})

test('request_client_approval sends live only with confirmed', async () => {
  const crm = withSend()
  const r = parsed(await call(crm, 'request_client_approval', { deliverableId: 'd1', confirmed: true }))
  assert.equal(r.sent, true)
  assert.equal(r.emailStatus, 'sent')
  assert.equal(crm.calls('POST', /send-for-approval/u)[0].body.dryRun, false)
})

test('request_client_approval sends a batch of content items by month', async () => {
  const crm = withSend()
  const r = parsed(await call(crm, 'request_client_approval', { projectId: 'p1', month: '2026-12', confirmed: true }))
  assert.equal(r.items, 2)
  assert.deepEqual(crm.calls('POST', /content-approvals/u)[0].body, { month: '2026-12', dryRun: false })
})

test('request_client_approval rejects ambiguous targets before calling the CRM', async () => {
  const crm = withSend()
  for (const args of [{}, { deliverableId: 'd1', month: '2026-12', projectId: 'p1' }, { month: '2026-12' }, { projectId: 'p1', month: '2026-12', contentItemIds: ['a'] }]) {
    assert.equal((await call(crm, 'request_client_approval', args)).isError, true)
  }
  assert.equal(crm.calls('POST', /./u).length, 0)
})

test('approval_status lists each deliverable with its answer', async () => {
  const crm = createFakeCrm()
  crm.override('GET', /^\/projects\/p1\/deliverables$/u, () => ({ status: 200, body: { ok: true, data: { records: [{ id: 'd1', title: 'Logo', status: 'changes_requested', sentAt: 1, respondedAt: 2, responseNote: 'Bigger' }] } } }))
  const r = parsed(await call(crm, 'approval_status', { projectId: 'p1' }))
  assert.equal(r.deliverables[0].responseNote, 'Bigger')
})
