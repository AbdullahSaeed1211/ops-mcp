import { test, describe, mock, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { callBillingTool } from '../../src/billing.mjs'
import { createFakeCrm, ctxFor, parsed, text, DAY } from './fake-crm.mjs'

const NOW = Date.parse('2026-03-11T10:00:00Z')
describe('billing', () => {
before(() => mock.timers.enable({ apis: ['Date'], now: NOW }))
after(() => mock.timers.reset())

const orgs = [{ id: 'o1', name: 'Acme Corp', email: 'billing@acme.test' }, { id: 'o2', name: 'Globex' }]
const line = { description: 'Work', quantity: 2.5, unitPrice: 450.5, taxPercent: 8.25 }
const call = (crm, name, args) => callBillingTool(name, args, ctxFor(crm))

test('invoice_create converts units to minor units, thousandths and basis points', async () => {
  const crm = createFakeCrm({ orgs })
  const r = parsed(await call(crm, 'invoice_create', { client: 'Acme Corp', currency: 'usd', lines: [line], dueDate: '2026-04-01', note: 'Thanks' }))
  const [req] = crm.calls('POST', '/billing')
  assert.deepEqual(req.body.lines, [{ description: 'Work', quantityMilli: 2500, unitPriceMinor: 45050, taxBps: 825 }])
  assert.equal(req.body.currency, 'USD')
  assert.equal(req.body.organizationId, 'o1')
  assert.equal(req.body.kind, 'invoice')
  assert.equal(req.body.note, 'Thanks')
  assert.equal(req.body.dueAt, Date.parse('2026-04-01T00:00:00Z'))
  assert.equal(r.created, true)
  assert.equal(r.client, 'Acme Corp')
  assert.equal(r.subtotal, 1126.25)
  assert.equal(r.tax, 92.92)
  assert.equal(r.total, 1219.17)
  assert.equal(r.due, '2026-04-01')
})

test('invoice_create rounds floating point prices correctly and supports quotes', async () => {
  const crm = createFakeCrm({ orgs })
  await call(crm, 'invoice_create', { client: 'Globex', currency: 'USD', kind: 'quote', lines: [{ description: 'A', quantity: 1, unitPrice: 19.99 }, { description: 'B', quantity: 0.333, unitPrice: 1 }] })
  const body = crm.calls('POST', '/billing')[0].body
  assert.equal(body.kind, 'quote')
  assert.equal(body.lines[0].unitPriceMinor, 1999)
  assert.equal(body.lines[0].taxBps, 0)
  assert.equal(body.lines[1].quantityMilli, 333)
})

test('invoice_create uses whole units for zero-decimal currencies', async () => {
  const crm = createFakeCrm({ orgs })
  const r = parsed(await call(crm, 'invoice_create', { client: 'Acme Corp', currency: 'jpy', lines: [{ description: 'Job', quantity: 2, unitPrice: 1500, taxPercent: 10 }] }))
  assert.equal(crm.calls('POST', '/billing')[0].body.lines[0].unitPriceMinor, 1500)
  assert.equal(r.subtotal, 3000)
  assert.equal(r.tax, 300)
  assert.equal(r.total, 3300)
})

test('invoice_create copies the currency from the latest document', async () => {
  const crm = createFakeCrm({ orgs, billing: [{ id: 'old', currency: 'EUR', kind: 'invoice' }] })
  await call(crm, 'invoice_create', { client: 'Acme Corp', lines: [line] })
  assert.equal(crm.calls('POST', '/billing')[0].body.currency, 'EUR')
  assert.equal(crm.calls('GET', '/billing')[0].query.limit, '1')
})

test('invoice_create errors when there is no currency and no earlier document', async () => {
  const crm = createFakeCrm({ orgs })
  const r = await call(crm, 'invoice_create', { client: 'Acme Corp', lines: [line] })
  assert.equal(r.isError, true)
  assert.match(text(r), /currency/u)
  assert.equal(crm.calls('POST', '/billing').length, 0)
})

test('invoice_create rejects an unknown client and a bad date before creating', async () => {
  const crm = createFakeCrm({ orgs })
  assert.match(text(await call(crm, 'invoice_create', { client: 'Nobody', currency: 'USD', lines: [line] })), /No client matches/u)
  const bad = await call(crm, 'invoice_create', { client: 'Acme Corp', currency: 'USD', lines: [line], dueDate: 'soon' })
  assert.equal(bad.isError, true)
  assert.match(text(bad), /Bad date/u)
  assert.equal(crm.calls('POST', '/billing').length, 0)
})

const sendFixture = (over = {}) => createFakeCrm({
  orgs,
  contacts: [{ id: 'c1', email: 'pat@acme.test' }],
  billing: [{ id: 'd1', number: 'INV-1', kind: 'invoice', status: 'draft', organizationId: 'o1', contactId: 'c1', currency: 'USD', totalMinor: 123456, updatedAt: 7, dueAt: NOW + DAY, lines: [{ description: 'Work', quantityMilli: 2000, unitPriceMinor: 61728, taxBps: 0 }], ...over }],
})

test('invoice_send without confirmed returns a preview and sends nothing', async () => {
  const crm = sendFixture()
  const r = parsed(await call(crm, 'invoice_send', { id: 'd1', message: 'Hello' }))
  assert.equal(r.needsConfirmation, true)
  assert.equal(r.preview.to, 'pat@acme.test')
  assert.equal(r.preview.subject, 'Invoice INV-1')
  assert.equal(r.preview.total, 1234.56)
  assert.match(r.preview.body, /^Hello\nInvoice INV-1 for Acme Corp/u)
  assert.equal(crm.calls('POST', '/email/send').length, 0)
  assert.equal(crm.calls('POST', /\/status$/u).length, 0)
})

test('invoice_send with confirmed emails first, then moves the draft to sent', async () => {
  const crm = sendFixture()
  const r = parsed(await call(crm, 'invoice_send', { id: 'd1', confirmed: true }))
  assert.equal(r.sent, true)
  assert.equal(r.status, 'sent')
  const mailAt = crm.requests.findIndex((q) => q.path === '/email/send')
  const statusAt = crm.requests.findIndex((q) => /\/status$/u.test(q.path))
  assert.ok(mailAt >= 0 && statusAt > mailAt)
  const mail = crm.requests[mailAt].body
  assert.deepEqual(mail.to, ['pat@acme.test'])
  assert.equal(mail.recordType, 'organization')
  assert.equal(mail.recordId, 'o1')
  assert.deepEqual(crm.requests[statusAt].body, { expectedUpdatedAt: 7, to: 'sent' })
})

test('invoice_send uses the explicit recipient, else the client email', async () => {
  const crm = sendFixture()
  await call(crm, 'invoice_send', { id: 'd1', to: 'x@y.test', confirmed: true })
  assert.deepEqual(crm.calls('POST', '/email/send')[0].body.to, ['x@y.test'])
  const crm2 = sendFixture({ contactId: undefined })
  await call(crm2, 'invoice_send', { id: 'd1', confirmed: true })
  assert.deepEqual(crm2.calls('POST', '/email/send')[0].body.to, ['billing@acme.test'])
})

test('invoice_send says so when the status step fails after the email', async () => {
  const crm = sendFixture()
  crm.override('POST', /\/status$/u, () => ({ status: 409, body: { ok: false, error: { message: 'stale' } } }))
  const r = parsed(await call(crm, 'invoice_send', { id: 'd1', confirmed: true }))
  assert.equal(r.sent, false)
  assert.equal(r.emailed, 'pat@acme.test')
  assert.match(r.warning, /email went out/u)
  assert.match(r.warning, /Do not email again/u)
  assert.equal(crm.calls('POST', '/email/send').length, 1)
})

test('invoice_send changes nothing when the email fails', async () => {
  const crm = sendFixture()
  crm.override('POST', '/email/send', () => ({ status: 502, body: { ok: false, error: { message: 'smtp down' } } }))
  const r = await call(crm, 'invoice_send', { id: 'd1', confirmed: true })
  assert.equal(r.isError, true)
  assert.match(text(r), /nothing was changed/u)
  assert.equal(crm.calls('POST', /\/status$/u).length, 0)
})

test('invoice_send refuses paid and void documents', async () => {
  for (const status of ['paid', 'void']) {
    const crm = sendFixture({ status })
    const r = await call(crm, 'invoice_send', { id: 'd1', confirmed: true })
    assert.equal(r.isError, true)
    assert.match(text(r), new RegExp(status, 'u'))
    assert.equal(crm.calls('POST', '/email/send').length, 0)
  }
})

test('invoice_send on an already sent document only emails', async () => {
  const crm = sendFixture({ status: 'sent' })
  const r = parsed(await call(crm, 'invoice_send', { id: 'd1', confirmed: true }))
  assert.equal(r.sent, true)
  assert.equal(crm.calls('POST', '/email/send').length, 1)
  assert.equal(crm.calls('POST', /\/status$/u).length, 0)
})

test('invoice_send needs a recipient and a known document', async () => {
  const crm = createFakeCrm({ orgs: [{ id: 'o2', name: 'Globex' }], billing: [{ id: 'd2', number: 'X', kind: 'invoice', status: 'draft', organizationId: 'o2', currency: 'USD', totalMinor: 1, lines: [] }] })
  const r = await call(crm, 'invoice_send', { id: 'd2', confirmed: true })
  assert.match(text(r), /No recipient/u)
  assert.equal(crm.calls('POST', '/email/send').length, 0)
  assert.match(text(await call(crm, 'invoice_send', { id: 'nope' })), /document not found/u)
})

test('invoice_mark_paid posts the paid status with the document version', async () => {
  const crm = sendFixture({ status: 'sent' })
  const r = parsed(await call(crm, 'invoice_mark_paid', { id: 'd1' }))
  assert.equal(r.paid, true)
  assert.equal(r.total, 1234.56)
  assert.deepEqual(crm.calls('POST', '/billing/d1/status')[0].body, { expectedUpdatedAt: 7, to: 'paid' })
  assert.equal((await call(crm, 'invoice_mark_paid', { id: 'zzz' })).isError, true)
})

test('quote_to_invoice creates the invoice and passes the due date', async () => {
  const crm = createFakeCrm({ billing: [{ id: 'q1', kind: 'quote', currency: 'USD', totalMinor: 5000, status: 'accepted', lines: [] }] })
  const r = parsed(await call(crm, 'quote_to_invoice', { quoteId: 'q1', dueDate: '2026-05-01' }))
  assert.equal(r.created, true)
  assert.equal(r.total, 50)
  assert.equal(r.status, 'draft')
  assert.equal(crm.calls('POST', '/billing/q1/invoice')[0].body.dueAt, Date.parse('2026-05-01T00:00:00Z'))
  assert.equal((await call(crm, 'quote_to_invoice', { quoteId: 'q1', dueDate: 'x' })).isError, true)
  assert.equal(crm.calls('POST', '/billing/q1/invoice').length, 1)
  assert.equal((await call(crm, 'quote_to_invoice', { quoteId: 'missing' })).isError, true)
})

const inv = (id, org, status, totalMinor, extra = {}) => ({ id, kind: 'invoice', currency: 'USD', organizationId: org, status, totalMinor, ...extra })

test('unpaid_invoices buckets by days overdue and totals per client', async () => {
  const crm = createFakeCrm({
    orgs,
    billing: [
      inv('a', 'o1', 'sent', 10_000, { dueAt: NOW + 5 * DAY }),
      inv('b', 'o1', 'sent', 20_000, { dueAt: NOW - 10 * DAY }),
      inv('c', 'o2', 'sent', 30_000, { dueAt: NOW - 45 * DAY }),
      inv('d', 'o2', 'sent', 40_000, { dueAt: NOW - 90 * DAY }),
      inv('e', 'o1', 'sent', 5_000),
      inv('f', 'o1', 'paid', 99_900, { dueAt: NOW - 90 * DAY }),
      inv('g', 'o1', 'draft', 88_800),
      { id: 'q', kind: 'quote', organizationId: 'o1', status: 'sent', totalMinor: 77_700, currency: 'USD' },
    ],
  })
  const r = parsed(await call(crm, 'unpaid_invoices', {}))
  assert.equal(r.openInvoices, 5)
  assert.deepEqual(r.ageing, { current: 150, d1_30: 200, d31_60: 300, over60: 400 })
  assert.deepEqual(r.clients.map((c) => [c.client, c.owed, c.invoices, c.maxDaysOverdue]), [['Globex', 700, 2, 90], ['Acme Corp', 350, 3, 10]])
  assert.equal(crm.calls('GET', '/billing')[0].query.kind, 'invoice')
})

test('unpaid_invoices honours the limit and zero-decimal currencies', async () => {
  const crm = createFakeCrm({
    orgs,
    billing: [inv('a', 'o1', 'sent', 5000, { currency: 'JPY', dueAt: NOW - DAY }), inv('b', 'o2', 'sent', 100, { dueAt: NOW - 2 * DAY })],
  })
  const r = parsed(await call(crm, 'unpaid_invoices', { limit: 1 }))
  assert.equal(r.clients.length, 1)
  assert.equal(r.clients[0].client, 'Globex')
  assert.equal(r.ageing.d1_30, 5001)
})

test('billing_summary builds a monthly revenue series from paid invoices', async () => {
  const paid = (id, at, minor) => inv(id, 'o1', 'paid', minor, { paidAt: Date.parse(at) })
  const crm = createFakeCrm({
    orgs,
    billing: [
      paid('p1', '2026-03-02T00:00:00Z', 10_000),
      paid('p2', '2026-03-09T00:00:00Z', 2_550),
      paid('p3', '2026-01-15T00:00:00Z', 70_000),
      paid('old', '2025-06-01T00:00:00Z', 999_900),
      inv('s1', 'o1', 'sent', 30_000),
      inv('dr', 'o1', 'draft', 4_000),
    ],
  })
  const r = parsed(await call(crm, 'billing_summary', { months: 3 }))
  assert.deepEqual(r.series, [
    { month: '2026-01', revenue: 700, invoices: 1 },
    { month: '2026-02', revenue: 0, invoices: 0 },
    { month: '2026-03', revenue: 125.5, invoices: 2 },
  ])
  assert.equal(r.outstanding, 300)
  assert.equal(r.drafts, 40)
  assert.equal(r.documents, 6)
  assert.equal(parsed(await call(crm, 'billing_summary', {})).series.length, 6)
})

test('billing tools report a CRM refusal', async () => {
  const crm = createFakeCrm()
  crm.override('GET', '/billing', () => ({ status: 403, body: { ok: false, error: { message: 'owners only' } } }))
  const r = await call(crm, 'unpaid_invoices', {})
  assert.equal(r.isError, true)
  assert.equal(text(r), 'owners only')
})
})
