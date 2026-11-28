import { crmClient } from './crm.mjs'
import { callAdminTool } from './admin.mjs'

// Agency workflow tools composed from the CRM API: each runs its CRM calls in as few sequential steps as possible.
const obj = (properties, required = []) => ({ type: 'object', properties, ...(required.length ? { required } : {}) })
const str = (description) => ({ type: 'string', description })
const OPEN = 'backlog,open,active,waiting'
const DAY = 86_400_000
const BULK_PARALLEL = 8

export const AGENCY_TOOLS = [
  {
    name: 'review_handoff',
    description: 'Hand finished work to a person for review: releases your claim, reassigns the task to the reviewer by name and leaves your note as a comment. One call instead of release + assign + comment.',
    inputSchema: obj({ taskId: str('Task id'), reviewer: str('Person name or id'), note: str('What was done and what to check') }, ['taskId', 'reviewer', 'note']),
  },
  {
    name: 'triage_inbox',
    description: 'Unassigned open tasks with a suggested assignee (who already works the same project, else the lightest load), likely duplicates and workload per person. Suggestions only; nothing is changed.',
    inputSchema: obj({ limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 } }),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'client_status',
    description: 'One client at a glance by organization name: projects, open and overdue tasks, and the latest email.',
    inputSchema: obj({ client: str('Organization name (or id)') }, ['client']),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'tasks_bulk_complete',
    description: 'Complete many tasks in one call (up to 200 ids, eight at a time). Returns a result per id, so partial failures are visible. Safe to retry: a task already done by you with the same note reports alreadyDone.',
    inputSchema: obj({ taskIds: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 200, description: 'Task ids' }, note: str('Optional note posted on every task') }, ['taskIds']),
  },
  {
    name: 'tasks_bulk_assign',
    description: 'Give many tasks to one person in one call (up to 200 ids, eight at a time). Returns a result per id.',
    inputSchema: obj({ taskIds: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 200, description: 'Task ids' }, assignee: str('Person name or id') }, ['taskIds', 'assignee']),
  },
  {
    name: 'tasks_bulk_create',
    description: 'Create many tasks in one call (up to 200, eight at a time). Each item takes the same fields as create_task. Returns a result per item, in order, and a batchKey. Repeat-safe when the CRM supports request keys (retrySafe in the result): call again with the same batchKey and tasks already created are returned, not duplicated. Without that support, re-send only the failed items.',
    inputSchema: obj({ batchKey: str('Repeat-safety key for this batch; keep it and send it again when retrying. Generated when omitted and returned in the result.'), tasks: { type: 'array', minItems: 1, maxItems: 200, items: { type: 'object', properties: { title: str('Task title'), description: str('Details'), priority: str('low, medium, high or urgent'), projectId: str('Project id'), assignee: str('Person name or id; leave out for the queue'), dueDate: str('YYYY-MM-DD'), repeat: str('none, daily, weekly, biweekly, monthly, quarterly or yearly') }, required: ['title'] } } }, ['tasks']),
  },
]

export const isAgencyTool = (name) => AGENCY_TOOLS.some((t) => t.name === name)

export async function callAgencyTool(name, args, ctx) {
  const { api, why, members, pick, listAll } = crmClient(ctx)
  const out = (v) => ({ content: [{ type: 'text', text: JSON.stringify(v) }] })
  const fail = (t) => ({ isError: true, content: [{ type: 'text', text: t }] })

  if (name === 'review_handoff') {
    const [ms, t] = await Promise.all([members(), api('GET', `/tasks/${encodeURIComponent(args.taskId)}`)])
    const p = pick(ms, args.reviewer)
    if (p.error) return fail(p.error)
    if (!t.ok) return fail(`task not found: ${why(t)}`)
    const task = t.data
    let version = task.updatedAt
    if (task.claimedAt && !task.completedAt) {
      const rel = await api('POST', `/tasks/${task.id}/release`, { reason: 'Handed to review' })
      if (rel.ok) version = rel.data?.updatedAt ?? (await api('GET', `/tasks/${task.id}`)).data?.updatedAt ?? version
    }
    const [patch, note] = await Promise.all([
      api('PATCH', `/tasks/${task.id}`, { expectedUpdatedAt: version, patch: { primaryAssigneeId: p.member.id, assigneeIds: [p.member.id] } }),
      api('POST', '/comments', { recordType: 'task', recordId: task.id, body: `Ready for review (${p.member.name}): ${args.note}` }),
    ])
    if (!patch.ok) return fail(`handoff failed: ${why(patch)}`)
    return out({ handedOff: true, task: task.title, reviewer: p.member.name, noteLogged: note.ok })
  }

  if (name === 'triage_inbox') {
    const [ms, unassigned, open] = await Promise.all([
      members(),
      api('GET', `/tasks?limit=${args.limit ?? 20}&unassigned=true&stageCategory=${OPEN}&sort=priority`),
      listAll('/tasks', `stageCategory=${OPEN}`),
    ])
    if (!unassigned.ok) return fail(why(unassigned))
    if (open.error) return fail(open.error)
    const names = Object.fromEntries(ms.map((m) => [m.id, m.name]))
    const load = Object.fromEntries(ms.map((m) => [m.id, 0]))
    const byProject = new Map()
    const titles = new Map()
    for (const x of open.rows) {
      const who = x.primaryAssigneeId
      if (who && load[who] !== undefined) load[who]++
      if (who && x.projectId) {
        const c = byProject.get(x.projectId) ?? {}
        c[who] = (c[who] ?? 0) + 1
        byProject.set(x.projectId, c)
      }
      const key = x.title.trim().toLowerCase()
      titles.set(key, [...(titles.get(key) ?? []), x.id])
    }
    const lightest = ms.map((m) => m.id).sort((a, b) => load[a] - load[b])[0]
    const suggest = (x) => {
      const c = x.projectId ? byProject.get(x.projectId) : undefined
      const top = c && Object.entries(c).sort((a, b) => b[1] - a[1])[0]?.[0]
      return top ? { id: top, why: 'works this project' } : { id: lightest, why: 'lightest load' }
    }
    return out({
      unassigned: unassigned.data.records.map((x) => {
        const s = suggest(x)
        const dupes = (titles.get(x.title.trim().toLowerCase()) ?? []).filter((id) => id !== x.id)
        return { id: x.id, title: x.title, priority: x.priority, due: x.dueAt ? new Date(x.dueAt).toISOString().slice(0, 10) : null, suggestedAssignee: names[s.id] ?? null, why: s.why, ...(dupes.length ? { possibleDuplicates: dupes } : {}) }
      }),
      totalUnassigned: unassigned.data.total,
      workload: Object.entries(load).map(([id, open]) => ({ person: names[id], open })).sort((a, b) => a.open - b.open),
    })
  }

  if (name === 'client_status') {
    // the name search cannot match an id, so look the id up directly first
    const byId = await api('GET', `/organizations/${encodeURIComponent(args.client)}`)
    const orgs = byId.ok ? { ok: true, data: { records: [byId.data] } } : await api('GET', `/organizations?limit=5&q=${encodeURIComponent(args.client)}`)
    if (!orgs.ok) return fail(why(orgs))
    const exact = orgs.data.records.filter((o) => o.id === args.client || o.name.toLowerCase() === String(args.client).trim().toLowerCase())
    const hits = exact.length ? exact : orgs.data.records
    if (hits.length !== 1) return fail(hits.length ? `Ambiguous "${args.client}": ${hits.map((o) => o.name).join(', ')}` : `No client matches "${args.client}"`)
    const org = hits[0]
    const [projects, mail] = await Promise.all([
      listAll('/projects', ''),
      api('GET', `/email?recordType=organization&recordId=${org.id}&limit=1`),
    ])
    if (projects.error) return fail(projects.error)
    const mine = projects.rows.filter((p) => p.organizationId === org.id)
    const tasks = await Promise.all(mine.map((p) => listAll('/tasks', `stageCategory=${OPEN}&projectId=${p.id}`, 2)))
    const now = Date.now()
    const dayStart = now - (now % DAY)
    const last = mail.data?.messages?.[0]
    return out({
      client: org.name,
      projects: mine.map((p, i) => {
        const rows = tasks[i].rows ?? []
        return { id: p.id, name: p.name, stage: p.stageCategory, open: rows.length, overdue: rows.filter((x) => x.dueAt && x.dueAt < dayStart).length, nextDue: rows.map((x) => x.dueAt).filter(Boolean).sort((a, b) => a - b)[0] ?? null }
      }),
      lastEmail: last ? { subject: last.subject, at: last.sentAt ?? last.createdAt ?? null } : null,
    })
  }
  if (name === 'tasks_bulk_complete' || name === 'tasks_bulk_assign' || name === 'tasks_bulk_create') {
    const create = name === 'tasks_bulk_create'
    const items = create ? args.tasks : [...new Set(args.taskIds)]
    const batchKey = args.batchKey ?? `bulk-${crypto.randomUUID()}`
    const run = {
      tasks_bulk_complete: async (id) => {
        const r = await api('POST', `/tasks/${encodeURIComponent(id)}/complete`, args.note ? { note: args.note.slice(0, 4000) } : {})
        return r.ok ? { done: true, ...(r.data?.alreadyDone ? { alreadyDone: true } : {}) } : { done: false, error: why(r) }
      },
      tasks_bulk_assign: async (id) => viaAdmin('assign_task', { taskId: id, assignee: args.assignee }),
      tasks_bulk_create: async (task, at) => viaAdmin('create_task', ctx.requestKeys ? { ...task, requestKey: `${batchKey}:${at}` } : task),
    }[name]
    const viaAdmin = async (tool, a) => {
      const r = await callAdminTool(tool, a, ctx)
      const text = r.content[0].text
      if (r.isError) return { done: false, error: text }
      const made = create ? JSON.parse(text) : {}
      return { done: true, ...(create ? { id: made.id, ...(made.duplicate ? { duplicate: true } : {}) } : {}) }
    }
    const results = new Array(items.length)
    let next = 0
    await Promise.all(Array.from({ length: Math.min(BULK_PARALLEL, items.length) }, async () => {
      while (next < items.length) {
        const at = next++
        results[at] = { ...(create ? { title: items[at].title } : { id: items[at] }), ...(await run(items[at], at)) }
      }
    }))
    const done = results.filter((r) => r.done).length
    const res = out({ done, failed: results.length - done, ...(create ? { batchKey, retrySafe: ctx.requestKeys === true, ...(ctx.requestKeys ? {} : { warning: 'This CRM does not accept request keys yet, so retrying the whole batch would duplicate tasks. Re-send only the failed items.' }) } : {}), results })
    return done ? res : { ...res, isError: true }
  }
  return fail('Unknown tool.')
}
