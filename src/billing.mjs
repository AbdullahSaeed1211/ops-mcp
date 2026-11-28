// Billing tools: draft, send and track quotes and invoices, and read what is owed. Owners and managers only (the CRM enforces it).
import { crmClient } from './crm.mjs'

const obj = (properties, required = []) => ({ type: 'object', properties, ...(required.length ? { required } : {}) })
const str = (description) => ({ type: 'string', description })
const DAY = 86_400_000
const ZERO_DECIMAL = new Set(['JPY', 'KRW', 'VND', 'CLP', 'ISK', 'UGX'])

const LINES = {
  type: 'array',
  minItems: 1,
  maxItems: 100,
  description: 'Line items: quantity and unitPrice are in normal units (for example 2 and 450.50), taxPercent such as 8.25',
  items: obj({ description: str('What is being charged'), quantity: { type: 'number', exclusiveMinimum: 0 }, unitPrice: { type: 'number', minimum: 0 }, taxPercent: { type: 'number', minimum: 0, maximum: 100 } }, ['description', 'quantity', 'unitPrice']),
}

export const BILLING_TOOLS = [
  {
    name: 'invoice_create',
    description: 'Create a draft invoice (or quote) for a client by name, with line items, a due date and a note. Nothing is sent. Amounts are in normal units; the currency defaults to the one on the most recent document.',
    inputSchema: obj({ client: str('Organization name or id'), lines: LINES, kind: { type: 'string', enum: ['invoice', 'quote'], default: 'invoice' }, dueDate: str('YYYY-MM-DD'), currency: str('Three-letter code, for example USD'), note: str('Shown on the document') }, ['client', 'lines']),
  },
  {
    name: 'invoice_send',
    description: 'Email a quote or invoice to the client and mark it sent. Without confirmed: true it only returns a preview of the email and the total. Email goes out first, then the status changes; if the status step fails the result says so.',
    inputSchema: obj({ id: str('Document id'), to: str('Recipient email; default the contact on the document, else the client'), message: str('A short covering note placed above the details'), confirmed: { type: 'boolean', description: 'Set true only after the user approved this exact email' } }, ['id']),
  },
  {
    name: 'invoice_mark_paid',
    description: 'Mark a sent invoice as paid.',
    inputSchema: obj({ id: str('Invoice id') }, ['id']),
  },
  {
    name: 'quote_to_invoice',
    description: 'Turn an accepted quote into a draft invoice with the same lines.',
    inputSchema: obj({ quoteId: str('Quote id'), dueDate: str('YYYY-MM-DD') }, ['quoteId']),
  },
  {
    name: 'unpaid_invoices',
    description: 'Sent invoices that are not paid: per client totals, days overdue and an ageing summary (current, 1-30, 31-60, over 60 days). Amounts in normal units.',
    inputSchema: obj({ limit: { type: 'integer', minimum: 1, maximum: 100, default: 25 } }),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'billing_summary',
    description: 'Chart-ready money figures: revenue by month from paid invoices, what is outstanding, drafts and counts. Amounts in normal units.',
    inputSchema: obj({ months: { type: 'integer', minimum: 1, maximum: 24, default: 6 } }),
    annotations: { readOnlyHint: true },
  },
]

export const isBillingTool = (name) => BILLING_TOOLS.some((t) => t.name === name)

const factor = (currency) => (ZERO_DECIMAL.has(String(currency).toUpperCase()) ? 1 : 100)
const major = (minor, currency) => +(minor / factor(currency)).toFixed(factor(currency) === 1 ? 0 : 2)
const toMs = (v) => {
  const ms = /^\d{4}-\d{2}-\d{2}$/u.test(v) ? Date.parse(`${v}T00:00:00Z`) : Date.parse(v)
  return Number.isNaN(ms) ? null : ms
}
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10)

export async function callBillingTool(name, args, ctx) {
  const { api, why, listAll, findOrg } = crmClient(ctx)
  const out = (v) => ({ content: [{ type: 'text', text: JSON.stringify(v) }] })
  const fail = (t) => ({ isError: true, content: [{ type: 'text', text: t }] })
  const doc = async (id) => {
    const r = await api('GET', `/billing/${encodeURIComponent(id)}`)
    return r.ok ? { doc: r.data } : { error: `document not found: ${why(r)}` }
  }

  if (name === 'invoice_create') {
    const found = await findOrg(args.client)
    if (found.error) return fail(found.error)
    let currency = args.currency?.toUpperCase()
    if (!currency) {
      const last = await api('GET', '/billing?limit=1')
      currency = last.data?.records?.[0]?.currency
      if (!currency) return fail('Say which currency to use, for example USD: there is no earlier document to copy it from.')
    }
    const f = factor(currency)
    const lines = args.lines.map((l) => ({ description: l.description, quantityMilli: Math.round(l.quantity * 1000), unitPriceMinor: Math.round(l.unitPrice * f), taxBps: Math.round((l.taxPercent ?? 0) * 100) }))
    const body = { kind: args.kind ?? 'invoice', organizationId: found.org.id, currency, lines }
    if (args.note) body.note = args.note
    if (args.dueDate) {
      const ms = toMs(args.dueDate)
      if (ms === null) return fail(`Bad date "${args.dueDate}"; use YYYY-MM-DD.`)
      body.dueAt = ms
    }
    const r = await api('POST', '/billing', body)
    if (!r.ok) return fail(`could not create the document: ${why(r)} ${JSON.stringify(r.error?.fields ?? '')}`)
    const d = r.data
    return out({ created: true, id: d.id, number: d.number, kind: d.kind, status: d.status, client: found.org.name, currency, subtotal: major(d.subtotalMinor, currency), tax: major(d.taxMinor, currency), total: major(d.totalMinor, currency), due: d.dueAt ? dayOf(d.dueAt) : null })
  }

  if (name === 'invoice_send') {
    const got = await doc(args.id)
    if (got.error) return fail(got.error)
    const d = got.doc
    if (d.status === 'void' || d.status === 'paid') return fail(`A ${d.kind} that is ${d.status} should not be sent.`)
    const [org, contact] = await Promise.all([api('GET', `/organizations/${d.organizationId}`), d.contactId ? api('GET', `/contacts/${d.contactId}`) : Promise.resolve(null)])
    const to = args.to ?? contact?.data?.email ?? org.data?.email
    if (!to) return fail('No recipient: pass "to", or add an email to the contact or the client.')
    const total = major(d.totalMinor, d.currency)
    const label = d.kind === 'quote' ? 'Quote' : 'Invoice'
    const lines = d.lines.map((l) => `- ${l.description}: ${l.quantityMilli / 1000} x ${major(l.unitPriceMinor, d.currency)}${l.taxBps ? ` (+${l.taxBps / 100}% tax)` : ''}`)
    const textBody = [args.message, `${label} ${d.number} for ${org.data?.name ?? 'your account'}`, ...lines, `Total: ${total} ${d.currency}`, d.dueAt ? `Due: ${dayOf(d.dueAt)}` : null, d.paymentLink ? `Pay online: ${d.paymentLink}` : null, d.note].filter(Boolean).join('\n')
    const subject = `${label} ${d.number}`
    if (args.confirmed !== true) return out({ needsConfirmation: true, message: 'Not sent. Show this to the user, then call again with confirmed: true.', preview: { to, subject, body: textBody, total, currency: d.currency, status: d.status } })
    const mail = await api('POST', '/email/send', { recordType: 'organization', recordId: d.organizationId, to: [to], subject, textBody })
    if (!mail.ok) return fail(`Email failed, nothing was changed: ${why(mail)}`)
    if (d.status !== 'draft') return out({ sent: true, emailed: to, status: d.status, note: 'Already marked sent; only the email went out.' })
    const moved = await api('POST', `/billing/${d.id}/status`, { expectedUpdatedAt: d.updatedAt, to: 'sent' })
    return moved.ok ? out({ sent: true, emailed: to, status: 'sent', number: d.number }) : out({ sent: false, emailed: to, status: d.status, warning: `The email went out but the status could not change (${why(moved)}). Do not email again; only the status change needs another try.` })
  }

  if (name === 'invoice_mark_paid') {
    const got = await doc(args.id)
    if (got.error) return fail(got.error)
    const r = await api('POST', `/billing/${got.doc.id}/status`, { expectedUpdatedAt: got.doc.updatedAt, to: 'paid' })
    return r.ok ? out({ paid: true, number: got.doc.number, total: major(got.doc.totalMinor, got.doc.currency), currency: got.doc.currency }) : fail(`could not mark paid: ${why(r)}`)
  }

  if (name === 'quote_to_invoice') {
    const body = {}
    if (args.dueDate) {
      const ms = toMs(args.dueDate)
      if (ms === null) return fail(`Bad date "${args.dueDate}"; use YYYY-MM-DD.`)
      body.dueAt = ms
    }
    const r = await api('POST', `/billing/${encodeURIComponent(args.quoteId)}/invoice`, body)
    return r.ok ? out({ created: true, id: r.data.id, number: r.data.number, total: major(r.data.totalMinor, r.data.currency), currency: r.data.currency, status: r.data.status }) : fail(`could not create the invoice: ${why(r)}`)
  }

  if (name === 'unpaid_invoices' || name === 'billing_summary') {
    const [all, orgs] = await Promise.all([listAll('/billing', 'kind=invoice', 5), listAll('/organizations', '', 5)])
    if (all.error) return fail(all.error)
    const names = Object.fromEntries((orgs.rows ?? []).map((o) => [o.id, o.name]))
    const now = Date.now()
    if (name === 'unpaid_invoices') {
      const open = all.rows.filter((d) => d.status === 'sent')
      const age = { current: 0, d1_30: 0, d31_60: 0, over60: 0 }
      const byClient = new Map()
      for (const d of open) {
        const late = d.dueAt && d.dueAt < now ? Math.floor((now - d.dueAt) / DAY) : 0
        const amount = major(d.totalMinor, d.currency)
        const bucket = late === 0 ? 'current' : late <= 30 ? 'd1_30' : late <= 60 ? 'd31_60' : 'over60'
        age[bucket] += amount
        const c = byClient.get(d.organizationId) ?? { client: names[d.organizationId] ?? d.organizationId, currency: d.currency, owed: 0, invoices: 0, maxDaysOverdue: 0 }
        c.owed += amount; c.invoices++; c.maxDaysOverdue = Math.max(c.maxDaysOverdue, late)
        byClient.set(d.organizationId, c)
      }
      const clients = [...byClient.values()].map((c) => ({ ...c, owed: +c.owed.toFixed(2) })).sort((a, b) => b.maxDaysOverdue - a.maxDaysOverdue || b.owed - a.owed)
      return out({ openInvoices: open.length, ageing: Object.fromEntries(Object.entries(age).map(([k, v]) => [k, +v.toFixed(2)])), clients: clients.slice(0, args.limit ?? 25), note: 'Amounts are summed as written; mixed currencies are not converted.' })
    }
    const months = args.months ?? 6
    const start = new Date(); start.setUTCDate(1); start.setUTCMonth(start.getUTCMonth() - (months - 1)); start.setUTCHours(0, 0, 0, 0)
    const series = []
    for (let i = 0; i < months; i++) { const d = new Date(start); d.setUTCMonth(start.getUTCMonth() + i); series.push({ month: d.toISOString().slice(0, 7), revenue: 0, invoices: 0 }) }
    let outstanding = 0, drafts = 0
    for (const d of all.rows) {
      const amount = major(d.totalMinor, d.currency)
      if (d.status === 'paid' && d.paidAt) { const bucket = series.find((s) => s.month === new Date(d.paidAt).toISOString().slice(0, 7)); if (bucket) { bucket.revenue += amount; bucket.invoices++ } }
      else if (d.status === 'sent') outstanding += amount
      else if (d.status === 'draft') drafts += amount
    }
    return out({ months, series: series.map((s) => ({ ...s, revenue: +s.revenue.toFixed(2) })), outstanding: +outstanding.toFixed(2), drafts: +drafts.toFixed(2), documents: all.rows.length, note: 'Amounts are summed as written; mixed currencies are not converted.' })
  }

  return fail('Unknown tool.')
}
