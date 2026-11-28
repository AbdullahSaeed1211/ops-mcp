// Dialer tools: who to call, what happened on past calls, and a callback request for a person.
// The CRM bridges every call to a person's own browser session, so a tool cannot place a call itself.
import { crmClient } from './crm.mjs'

const obj = (properties, required = []) => ({ type: 'object', properties, ...(required.length ? { required } : {}) })
const str = (description) => ({ type: 'string', description })
const DAY = 86_400_000

export const DIALER_TOOLS = [
  {
    name: 'call_list',
    description: 'Leads to phone next: they have a phone number and a follow-up due today or overdue, most overdue first. Pass includeUnscheduled to add leads with a number and no follow-up date.',
    inputSchema: obj({
      owner: str('Person name; default every lead you can see'),
      includeUnscheduled: { type: 'boolean', description: 'Also list leads that have a phone number but no follow-up date' },
      limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
    }),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'call_history',
    description: 'Recent calls with direction, number, state, outcome, minutes and notes, newest first. Pass a lead id for one lead. Reports that calling is not set up when the workspace has no calling.',
    inputSchema: obj({ lead: str('Lead id'), limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 } }),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'request_call',
    description: 'Ask a person to phone a lead: creates a task linked to the lead with the number, company and your note, due on the date you give. Leave assignee empty to put it in the queue.',
    inputSchema: obj(
      {
        lead: str('Lead id'),
        assignee: str('Person name or id; omit to queue it'),
        when: str('YYYY-MM-DD or ISO date-time; default today'),
        note: str('What to cover on the call'),
      },
      ['lead'],
    ),
  },
]

export const isDialerTool = (name) => DIALER_TOOLS.some((t) => t.name === name)

const nameOf = (lead) => [lead.firstName, lead.lastName].filter(Boolean).join(' ') || lead.title || 'Lead'
const day = (ms) => new Date(ms).toISOString().slice(0, 10)
const toMs = (v) => {
  const ms = /^\d{4}-\d{2}-\d{2}$/u.test(v) ? Date.parse(`${v}T00:00:00Z`) : Date.parse(v)
  return Number.isNaN(ms) ? null : ms
}

export async function callDialerTool(name, args, ctx) {
  const { api, why, members, pick, listAll } = crmClient(ctx)
  const out = (v) => ({ content: [{ type: 'text', text: JSON.stringify(v) }] })
  const fail = (t) => ({ isError: true, content: [{ type: 'text', text: t }] })

  if (name === 'call_list') {
    const ms = await members()
    const names = Object.fromEntries(ms.map((m) => [m.id, m.name]))
    let owner = ''
    if (args.owner) {
      const p = pick(ms, args.owner)
      if (p.error) return fail(p.error)
      owner = `&ownerId=${p.member.id}`
    }
    const found = await listAll('/leads', owner.slice(1))
    if (found.error) return fail(found.error)
    const now = Date.now()
    const endOfToday = now - (now % DAY) + DAY
    const callable = found.rows.filter((l) => l.phone && !l.convertedAt && (l.nextActionAt ? l.nextActionAt < endOfToday : args.includeUnscheduled === true))
    callable.sort((a, b) => (a.nextActionAt ?? Infinity) - (b.nextActionAt ?? Infinity))
    const limit = args.limit ?? 20
    return out({
      total: callable.length,
      leads: callable.slice(0, limit).map((l) => ({
        id: l.id,
        name: nameOf(l),
        company: l.companyName ?? null,
        phone: l.phone,
        due: l.nextActionAt ? day(l.nextActionAt) : null,
        overdueDays: l.nextActionAt && l.nextActionAt < now - (now % DAY) ? Math.floor((now - (now % DAY) - l.nextActionAt) / DAY) : 0,
        owner: names[l.ownerId] ?? null,
      })),
    })
  }

  if (name === 'call_history') {
    const r = await api('GET', '/voice')
    if (!r.ok) return fail(`Call history is unavailable: ${why(r)}`)
    if (r.data?.configured === false) return out({ configured: false, calls: [], message: 'Calling is not set up for this workspace.' })
    const who = Object.fromEntries((r.data?.members ?? []).map((m) => [m.id, m.name]))
    const calls = (r.data?.calls ?? []).filter((c) => !args.lead || c.leadId === args.lead).sort((a, b) => b.createdAt - a.createdAt)
    return out({
      configured: true,
      calls: calls.slice(0, args.limit ?? 20).map((c) => ({
        id: c.id,
        at: new Date(c.createdAt).toISOString().slice(0, 16),
        direction: c.direction,
        number: c.direction === 'outbound' ? c.to : c.from,
        by: who[c.userId] ?? null,
        state: c.state,
        outcome: c.outcome,
        minutes: c.answeredAt && c.endedAt ? +((c.endedAt - c.answeredAt) / 60_000).toFixed(1) : 0,
        notes: c.notes ? c.notes.slice(0, 200) : null,
        leadId: c.leadId,
        callbackAt: c.nextActionAt ? day(c.nextActionAt) : null,
      })),
    })
  }

  if (name === 'request_call') {
    const lead = await api('GET', `/leads/${encodeURIComponent(args.lead)}`)
    if (!lead.ok) return fail(`lead not found: ${why(lead)}`)
    if (!lead.data.phone) return fail('This lead has no phone number.')
    const body = { title: `Call ${nameOf(lead.data)}`, relatedType: 'lead', relatedId: lead.data.id, primaryAssigneeId: null, assigneeIds: [] }
    body.description = [`Phone: ${lead.data.phone}`, lead.data.companyName ? `Company: ${lead.data.companyName}` : null, args.note ? `Note: ${args.note}` : null].filter(Boolean).join('\n')
    body.dueAt = args.when ? toMs(args.when) : Date.now() - (Date.now() % DAY)
    if (body.dueAt === null) return fail(`Bad date "${args.when}"; use YYYY-MM-DD.`)
    let to = null
    if (args.assignee) {
      const p = pick(await members(), args.assignee)
      if (p.error) return fail(p.error)
      body.primaryAssigneeId = p.member.id
      body.assigneeIds = [p.member.id]
      to = p.member.name
    }
    const r = await api('POST', '/tasks', body)
    if (!r.ok) return fail(`could not create the callback task: ${why(r)}`)
    return out({ requested: true, taskId: r.data.id, lead: nameOf(lead.data), phone: lead.data.phone, assignee: to, queue: to === null, due: day(body.dueAt) })
  }

  return fail('Unknown tool.')
}
