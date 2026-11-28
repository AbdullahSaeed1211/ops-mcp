import { test } from 'node:test'
import assert from 'node:assert/strict'
import { annotate } from '../../src/annotations.mjs'
import { buildTools } from '../../src/tools.mjs'
import { ADMIN_TOOLS } from '../../src/admin.mjs'
import { AGENT_TOOLS } from '../../src/agent.mjs'
import { AGENCY_TOOLS } from '../../src/agency.mjs'
import { BILLING_TOOLS } from '../../src/billing.mjs'
import { STAFF_TOOLS } from '../../src/staff.mjs'
import { DIALER_TOOLS } from '../../src/dialer.mjs'
import { APPROVAL_TOOLS } from '../../src/approvals.mjs'

const ALL = [...AGENT_TOOLS, ...ADMIN_TOOLS, ...AGENCY_TOOLS, ...BILLING_TOOLS, ...STAFF_TOOLS, ...DIALER_TOOLS, ...APPROVAL_TOOLS].map(annotate)

test('every composite tool declares all four hints and a title', () => {
  for (const t of ALL) {
    for (const hint of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) assert.equal(typeof t.annotations[hint], 'boolean', `${t.name} ${hint}`)
    assert.ok(t.annotations.title.length > 2, `${t.name} title`)
  }
})

test('no composite is marked destructive, and read-only tools are idempotent and closed-world', () => {
  for (const t of ALL) {
    assert.equal(t.annotations.destructiveHint, false, t.name)
    if (t.annotations.readOnlyHint) assert.deepEqual([t.annotations.idempotentHint, t.annotations.openWorldHint], [true, false], t.name)
  }
})

test('tools that reach people outside the CRM are open-world, and retry-safe ones are idempotent', () => {
  const by = Object.fromEntries(ALL.map((t) => [t.name, t.annotations]))
  assert.equal(by.invoice_send.openWorldHint, true)
  assert.equal(by.decide_approval.openWorldHint, true)
  assert.equal(by.agent_complete_task.idempotentHint, true)
  assert.equal(by.agent_claim_task.idempotentHint, false)
  assert.equal(by.tasks_bulk_create.idempotentHint, false)
  assert.equal(by.create_task.openWorldHint, false)
})

test('a hint the tool declares itself wins over the default', () => {
  const t = annotate({ name: 'x_tool', description: '', inputSchema: {}, annotations: { readOnlyHint: true, idempotentHint: false } })
  assert.equal(t.annotations.idempotentHint, false)
})

test('generated tools: DELETE is destructive and idempotent, sends are open-world and confirmed, approve needs confirmation', () => {
  const doc = { paths: {
    '/api/v1/x/{id}': { delete: { operationId: 'x.delete', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }] } },
    '/api/v1/email/send': { post: { operationId: 'email.send' } },
    '/api/v1/email/{id}/approve': { post: { operationId: 'email.approve', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }] } },
    '/api/v1/things': { get: { operationId: 'things.list' }, post: { operationId: 'things.create' } },
  } }
  const tools = buildTools(doc)
  assert.deepEqual([tools.get('x_delete').annotations.destructiveHint, tools.get('x_delete').annotations.idempotentHint], [true, true])
  assert.equal(tools.get('email_send').annotations.openWorldHint, true)
  assert.ok(tools.get('email_send').inputSchema.required.includes('confirmed'))
  assert.ok(tools.get('email_approve').inputSchema.required.includes('confirmed'))
  assert.deepEqual(tools.get('things_list').annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false })
  assert.equal(tools.get('things_create').annotations.destructiveHint, false)
})
