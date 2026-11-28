// Tools for anyone using the CRM through an assistant: your day, repeating routines, and what the workspace could be set up to do.
import { crmClient } from './crm.mjs'

const obj = (properties, required = []) => ({ type: 'object', properties, ...(required.length ? { required } : {}) })
const str = (description) => ({ type: 'string', description })
const DAY = 86_400_000
const OPEN = 'backlog,open,active,waiting'
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']

export const STAFF_TOOLS = [
  {
    name: 'my_day',
    description: 'Your day in one call: your open tasks that are overdue or due today, and your leads whose follow-up is due.',
    inputSchema: obj({}),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'routine_create',
    description: 'Set up a repeating routine: several tasks that recur together with deadlines relative to the start. Example: every week, "Request newsletter content" on Monday and "Send the newsletter" on Wednesday. Each step becomes its own repeating task; the steps are not linked to each other.',
    inputSchema: obj(
      {
        name: str('Routine name, kept in each task description'),
        every: { type: 'string', enum: ['daily', 'weekly', 'biweekly', 'monthly', 'quarterly', 'yearly'], default: 'weekly' },
        starts: str('First day: a weekday name such as monday (the next one) or YYYY-MM-DD'),
        steps: {
          type: 'array',
          minItems: 1,
          maxItems: 10,
          items: obj({ title: str('Task title'), offsetDays: { type: 'integer', minimum: 0, maximum: 31, description: 'Days after the start; default 0' }, assignee: str('Person name or id; omit to queue it'), priority: { type: 'string', enum: ['none', 'low', 'medium', 'high', 'urgent'] }, description: str('Details') }, ['title']),
        },
      },
      ['name', 'starts', 'steps'],
    ),
  },
  {
    name: 'setup_overview',
    description: 'What this workspace already uses and what it could be set up to do: leads, pipeline, clients, projects, tasks and the agent queue, billing, written procedures, calling. Each area says what exists and what to ask for next.',
    inputSchema: obj({}),
    annotations: { readOnlyHint: true },
  },
]

export const isStaffTool = (name) => STAFF_TOOLS.some((t) => t.name === name)

const day = (ms) => new Date(ms).toISOString().slice(0, 10)

function startOf(starts) {
  const now = Date.now()
  const today = now - (now % DAY)
  const weekday = WEEKDAYS.indexOf(String(starts).trim().toLowerCase())
  if (weekday >= 0) return today + ((weekday - new Date(today).getUTCDay() + 7) % 7) * DAY
  const ms = /^\d{4}-\d{2}-\d{2}$/u.test(starts) ? Date.parse(`${starts}T00:00:00Z`) : NaN
  return Number.isNaN(ms) ? null : ms
}

export async function callStaffTool(name, args, ctx) {
  const { api, why, members, pick } = crmClient(ctx)
  const out = (v) => ({ content: [{ type: 'text', text: JSON.stringify(v) }] })
  const fail = (t) => ({ isError: true, content: [{ type: 'text', text: t }] })

  if (name === 'my_day') {
    const me = await api('GET', '/me')
    if (!me.ok) return fail(why(me))
    const now = Date.now()
    const today = now - (now % DAY)
    const [tasks, leads] = await Promise.all([
      api('GET', `/tasks?limit=100&assigneeId=${me.data.id}&stageCategory=${OPEN}&dueBefore=${today + DAY}&sort=due`),
      api('GET', `/leads?limit=100&ownerId=${me.data.id}`),
    ])
    if (!tasks.ok) return fail(why(tasks))
    const row = (t) => ({ id: t.id, title: t.title, priority: t.priority, due: day(t.dueAt) })
    const due = tasks.data.records.filter((t) => t.dueAt)
    const followUps = (leads.data?.records ?? []).filter((l) => l.nextActionAt && l.nextActionAt < today + DAY && !l.convertedAt)
    return out({
      person: me.data.name,
      overdue: due.filter((t) => t.dueAt < today).map(row),
      today: due.filter((t) => t.dueAt >= today).map(row),
      followUps: followUps.sort((a, b) => a.nextActionAt - b.nextActionAt).slice(0, 20).map((l) => ({ id: l.id, name: [l.firstName, l.lastName].filter(Boolean).join(' ') || l.title, company: l.companyName ?? null, phone: l.phone ?? null, due: day(l.nextActionAt) })),
    })
  }

  if (name === 'routine_create') {
    const first = startOf(args.starts)
    if (first === null) return fail(`Bad start "${args.starts}": use a weekday name like monday, or YYYY-MM-DD.`)
    const people = args.steps.some((s) => s.assignee) ? await members() : []
    const planned = []
    for (const step of args.steps) {
      const body = { title: step.title, repeat: args.every ?? 'weekly', dueAt: first + (step.offsetDays ?? 0) * DAY, primaryAssigneeId: null, assigneeIds: [], description: [`Routine: ${args.name}`, step.description].filter(Boolean).join('\n') }
      if (step.priority) body.priority = step.priority
      if (step.assignee) {
        const p = pick(people, step.assignee)
        if (p.error) return fail(`${step.title}: ${p.error}`)
        body.primaryAssigneeId = p.member.id
        body.assigneeIds = [p.member.id]
      }
      planned.push({ step, body })
    }
    // every step is checked before any task is created, so a typo cannot leave half a routine behind
    const created = []
    for (const { step, body } of planned) {
      const r = await api('POST', '/tasks', body)
      if (!r.ok) return out({ created, failedAt: step.title, error: why(r), note: 'Earlier steps were created; do not repeat the routine from the start.' })
      created.push({ id: r.data.id, title: step.title, firstDue: day(body.dueAt), repeats: body.repeat })
    }
    return out({ routine: args.name, created })
  }

  if (name === 'setup_overview') {
    const total = async (path) => { const r = await api('GET', path); return r.ok ? (r.data.total ?? r.data.records?.length ?? 0) : null }
    const [leads, deals, orgs, contacts, projects, tasks, queue, billing, guides, voice, people] = await Promise.all([
      total('/leads?limit=1'), total('/deals?limit=1'), total('/organizations?limit=1'), total('/contacts?limit=1'), total('/projects?limit=1'),
      total('/tasks?limit=1'), total('/tasks/queue?limit=1'), total('/billing?limit=1'), total('/guides?limit=1'),
      api('GET', '/voice'), api('GET', '/members'),
    ])
    const agents = people.ok ? people.data.records.filter((m) => m.kind === 'agent' && m.active).length : null
    const area = (what, count, ready, next) => ({ area: what, status: count === null ? 'not available to you' : count > 0 ? 'in use' : 'not started', ...(count === null ? {} : { count }), ready, next: count > 0 ? ready : next })
    return out({
      areas: [
        area('Lead capture and pipeline', leads, 'Ask "who should I phone today" (call_list) or "what needs triage" (triage_inbox).', 'Create leads, or connect an intake form on your website, then ask for a triage.'),
        area('Deals', deals, 'Ask for the pipeline by stage or what is stuck.', 'Convert a qualified lead into a deal.'),
        area('Clients and contacts', orgs, 'Ask for "client status for <name>" (client_status).', 'Add your first client, or import a CSV in Settings.'),
        area('Projects', projects, 'Ask what is due on a project, or for a status draft.', 'Create a project for a client.'),
        area('Tasks and routines', tasks, 'Ask "what is due this week" (whats_due) or set up a repeating routine (routine_create).', 'Create a task, or a routine such as a weekly request and delivery pair.'),
        area('Agent work queue', queue, 'Agents can claim queued tasks: agent_queue_peek, then agent_claim_task.', 'Create tasks with no assignee and they enter the queue for agents.'),
        area('Billing', billing, 'Ask for unpaid invoices (unpaid_invoices) or draft one (invoice_create).', 'Draft a quote or invoice for a client with invoice_create; owners and managers only.'),
        area('Written procedures for agents', guides, 'Agents receive matching guides with each claimed task.', 'Write a guide for a task type, so an agent follows your steps.'),
        { area: 'AI agents', status: agents === null ? 'not available to you' : agents > 0 ? 'in use' : 'not started', ...(agents === null ? {} : { count: agents }), next: 'An owner adds an agent member and a token under Settings, Members.' },
        { area: 'Calling', status: voice.ok ? (voice.data.configured ? 'in use' : 'not started') : 'not available to you', next: 'Calling is set up by the platform operator. Until then use call_list and request_call to prepare callbacks for people.' },
      ],
      ideas: [
        'A weekly routine: request content on Monday, publish on Wednesday (routine_create).',
        'Draft an invoice from a won deal, review it, then send it (invoice_create, invoice_send).',
        'Start every morning with my_day, or have an agent run triage_inbox on new leads.',
        'Give agents a written procedure for repeat work, then let them claim tasks from the queue.',
        'Ask for a money summary any time: billing_summary and unpaid_invoices.',
      ],
    })
  }

  return fail('Unknown tool.')
}
