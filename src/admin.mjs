// Conversational team tools composed from the CRM API: names in, lean answers out.
const obj = (properties, required = []) => ({ type: 'object', properties, ...(required.length ? { required } : {}) })
const str = (description) => ({ type: 'string', description })
const REPEAT = ['none', 'daily', 'weekly', 'biweekly', 'monthly', 'quarterly', 'yearly']
const PRIORITY = ['none', 'low', 'medium', 'high', 'urgent']

export const ADMIN_TOOLS = [
  {
    name: 'team_status',
    description: 'Who is checked in and who is checked out right now (attendance), with check-in time. Managers and owners.',
    inputSchema: obj({}),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'whats_due',
    description: 'Open tasks that are overdue, due today or due within the next N hours, grouped, with assignee names.',
    inputSchema: obj({ withinHours: { type: 'integer', minimum: 1, maximum: 720, default: 48 }, assignee: str('Person name; default everyone you can see') }),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'whats_pending',
    description: 'Open work at a glance: per person open and overdue counts, plus how many tasks wait unassigned in the queue.',
    inputSchema: obj({}),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'assign_task',
    description: 'Give a task to a person by name (or id). Replaces the current responsible person.',
    inputSchema: obj({ taskId: str('Task id'), assignee: str('Person name or id') }, ['taskId', 'assignee']),
  },
  {
    name: 'create_task',
    description: 'Create a task; optionally assign by name, set a due date (YYYY-MM-DD or ISO), priority, and make it repeat (needs a due date). Leave assignee empty to put it in the agent queue.',
    inputSchema: obj(
      {
        title: str('What needs doing'),
        description: str('Details or acceptance criteria'),
        assignee: str('Person name or id; omit to queue it for agents'),
        dueDate: str('YYYY-MM-DD or ISO date-time'),
        priority: { type: 'string', enum: PRIORITY },
        repeat: { type: 'string', enum: REPEAT, description: 'Recurring cadence; completing it advances the next due date' },
        projectId: str('Project id'),
      },
      ['title'],
    ),
  },
  {
    name: 'team_report',
    description: 'Admin report for the last N days: per person (human or agent) tasks claimed, completed, released, lease-expired, average minutes claim to done, minutes logged. Owners and managers.',
    inputSchema: obj({ days: { type: 'integer', minimum: 1, maximum: 90, default: 7 } }),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'list_recurring',
    description: 'Tasks that repeat: cadence, next due date and assignee.',
    inputSchema: obj({}),
    annotations: { readOnlyHint: true },
  },
]

export const isAdminTool = (name) => ADMIN_TOOLS.some((t) => t.name === name)

const DAY = 86_400_000

export async function callAdminTool(name, args, { baseUrl, token, fetchImpl = fetch }) {
  const api = async (method, path, body) => {
    const res = await fetchImpl(`${baseUrl}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', origin: baseUrl },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    })
    const json = await res.json().catch(() => ({}))
    return { status: res.status, ok: res.ok && json.ok !== false, data: json.data, error: json.error }
  }
  const out = (v) => ({ content: [{ type: 'text', text: JSON.stringify(v) }] })
  const fail = (t) => ({ isError: true, content: [{ type: 'text', text: t }] })
  const members = async () => (await api('GET', '/members')).data?.records?.filter((m) => m.active) ?? []
  const pick = (list, who) => {
    const q = String(who).trim().toLowerCase()
    const exact = list.filter((m) => m.id === who || m.name.toLowerCase() === q || m.email?.toLowerCase() === q)
    const hits = exact.length ? exact : list.filter((m) => m.name.toLowerCase().includes(q))
    return hits.length === 1 ? { member: hits[0] } : { error: hits.length ? `Ambiguous "${who}": ${hits.map((m) => m.name).join(', ')}` : `No active member matches "${who}"` }
  }
  const toMs = (v) => {
    const ms = /^\d{4}-\d{2}-\d{2}$/u.test(v) ? Date.parse(`${v}T00:00:00Z`) : Date.parse(v)
    return Number.isNaN(ms) ? null : ms
  }
  const allTasks = async () => {
    const rows = []
    for (let page = 1; page <= 5; page++) {
      const r = await api('GET', `/tasks?limit=100&page=${page}`)
      if (!r.ok) return { error: r.error?.message ?? `HTTP ${r.status}` }
      rows.push(...r.data.records)
      if (!r.data.hasMore) break
    }
    return { rows }
  }
  // rows from the list may lack stage info; read the few that matter
  const openOnly = async (rows) => {
    const full = await Promise.all(rows.map(async (t) => (t.stageCategory !== undefined ? t : (await api('GET', `/tasks/${t.id}`)).data)))
    return full.filter((t) => t && !t.completedAt && !['done_success', 'done_failure', 'cancelled'].includes(t.stageCategory))
  }

  if (name === 'team_status') {
    const [ms, att] = await Promise.all([members(), api('GET', '/attendance?view=team&limit=100')])
    if (!att.ok) return fail(`${att.error?.message ?? 'attendance unavailable'}`)
    const open = new Map()
    for (const s of att.data) if (s.reportedCheckOutAt === null && !open.has(s.userId)) open.set(s.userId, s)
    const humans = ms.filter((m) => m.kind !== 'agent')
    return out({
      asOf: Date.now(),
      in: humans.filter((m) => open.has(m.id)).map((m) => ({ name: m.name, role: m.role, since: open.get(m.id).reportedCheckInAt })),
      out: humans.filter((m) => !open.has(m.id)).map((m) => m.name),
    })
  }

  if (name === 'whats_due') {
    const [t, ms] = await Promise.all([allTasks(), members()])
    if (t.error) return fail(t.error)
    const names = Object.fromEntries(ms.map((m) => [m.id, m.name]))
    let who = null
    if (args.assignee) {
      const p = pick(ms, args.assignee)
      if (p.error) return fail(p.error)
      who = p.member.id
    }
    const now = Date.now()
    const horizon = now + (args.withinHours ?? 48) * 3_600_000
    const dayStart = now - (now % DAY)
    const due = t.rows.filter((x) => x.dueAt && x.dueAt < horizon && (!who || x.primaryAssigneeId === who))
    const open = await openOnly(due)
    const row = (x) => ({ id: x.id, title: x.title, priority: x.priority, due: new Date(x.dueAt).toISOString().slice(0, 16), assignee: names[x.primaryAssigneeId] ?? null, repeat: x.repeat && x.repeat !== 'none' ? x.repeat : undefined })
    const by = (f) => open.filter(f).sort((a, b) => a.dueAt - b.dueAt).map(row)
    return out({ overdue: by((x) => x.dueAt < dayStart), today: by((x) => x.dueAt >= dayStart && x.dueAt < dayStart + DAY), upcoming: by((x) => x.dueAt >= dayStart + DAY) })
  }

  if (name === 'whats_pending') {
    const [t, ms] = await Promise.all([allTasks(), members()])
    if (t.error) return fail(t.error)
    const names = Object.fromEntries(ms.map((m) => [m.id, m.name]))
    const open = await openOnly(t.rows)
    const now = Date.now()
    const per = {}
    let unassigned = 0
    for (const x of open) {
      if (!x.primaryAssigneeId) { unassigned++; continue }
      const r = (per[names[x.primaryAssigneeId] ?? 'unknown'] ??= { open: 0, overdue: 0 })
      r.open++
      if (x.dueAt && x.dueAt < now - (now % DAY)) r.overdue++
    }
    return out({ openTotal: open.length, unassignedInQueue: unassigned, people: Object.entries(per).map(([person, r]) => ({ person, ...r })).sort((a, b) => b.open - a.open) })
  }

  if (name === 'assign_task') {
    const p = pick(await members(), args.assignee)
    if (p.error) return fail(p.error)
    const t = await api('GET', `/tasks/${args.taskId}`)
    if (!t.ok) return fail(`task not found: ${t.error?.message}`)
    const r = await api('PATCH', `/tasks/${t.data.id}`, { expectedUpdatedAt: t.data.updatedAt, patch: { primaryAssigneeId: p.member.id, assigneeIds: [p.member.id] } })
    return r.ok ? out({ assigned: true, task: t.data.title, to: p.member.name }) : fail(`assign failed: ${r.error?.message}`)
  }

  if (name === 'create_task') {
    const body = { title: args.title, primaryAssigneeId: null, assigneeIds: [] }
    if (args.description) body.description = args.description
    if (args.priority) body.priority = args.priority
    if (args.projectId) body.projectId = args.projectId
    if (args.assignee) {
      const p = pick(await members(), args.assignee)
      if (p.error) return fail(p.error)
      body.primaryAssigneeId = p.member.id
      body.assigneeIds = [p.member.id]
    }
    if (args.dueDate) {
      const ms = toMs(args.dueDate)
      if (ms === null) return fail(`Bad date "${args.dueDate}"; use YYYY-MM-DD.`)
      body.dueAt = ms
    }
    if (args.repeat && args.repeat !== 'none') {
      if (!body.dueAt) return fail('A repeating task needs a dueDate.')
      body.repeat = args.repeat
    }
    const r = await api('POST', '/tasks', body)
    if (!r.ok) return fail(`create failed: ${r.error?.message} ${JSON.stringify(r.error?.fields ?? '')}`)
    return out({ created: true, id: r.data.id, title: r.data.title, queue: !body.primaryAssigneeId, repeat: r.data.repeat, due: r.data.dueAt ? new Date(r.data.dueAt).toISOString().slice(0, 10) : null })
  }

  if (name === 'team_report') {
    const days = args.days ?? 7
    const iso = (ms) => new Date(ms).toISOString().slice(0, 10)
    const from = iso(Date.now() - days * DAY)
    const to = iso(Date.now() + DAY)
    const text = async (path) => {
      const res = await fetchImpl(`${baseUrl}/api/v1${path}`, { headers: { authorization: `Bearer ${token}`, origin: baseUrl }, signal: AbortSignal.timeout(30_000) })
      return res.ok ? res.text() : null
    }
    const [act, time, ms] = await Promise.all([text(`/export/activity?type=task&from=${from}&to=${to}`), text(`/export/time?from=${from}&to=${to}`), members()])
    if (act === null) return fail('Activity export needs an owner or manager token.')
    const rows = (csv) => csv.replace(/^\uFEFF/u, '').trim().split('\n').slice(1).filter(Boolean).map((l) => l.match(/("([^"]|"")*"|[^,]*)(,|$)/gu).map((c) => c.replace(/,$/u, '').replace(/^"|"$/gu, '').replaceAll('""', '"')))
    const kind = Object.fromEntries(ms.map((m) => [m.name, m.kind ?? 'human']))
    const by = {}
    const person = (n) => (by[n] ??= { kind: kind[n] ?? 'human', claimed: 0, completed: 0, released: 0, expired: 0, minutes: 0, durations: [] })
    const claimedAt = new Map()
    for (const [at, who, event, , id] of rows(act).reverse()) {
      const r = person(who)
      const ms2 = Date.parse(at)
      if (event === 'task.claimed') { r.claimed++; claimedAt.set(id, ms2) }
      else if (event === 'task.completed') { r.completed++; if (claimedAt.has(id)) r.durations.push((ms2 - claimedAt.get(id)) / 60_000) }
      else if (event === 'task.released') r.released++
      else if (event === 'task.lease_expired') r.expired++
    }
    if (time) for (const c of rows(time)) person(c[1]).minutes += Number(c[5]) || 0
    return out({ days, people: Object.entries(by).map(([name, r]) => ({ name, kind: r.kind, claimed: r.claimed, completed: r.completed, released: r.released, expired: r.expired, avgMinutesToDone: r.durations.length ? +(r.durations.reduce((a, b) => a + b) / r.durations.length).toFixed(1) : null, minutesLogged: r.minutes })).sort((a, b) => b.completed - a.completed) })
  }

  if (name === 'list_recurring') {
    const [t, ms] = await Promise.all([allTasks(), members()])
    if (t.error) return fail(t.error)
    const names = Object.fromEntries(ms.map((m) => [m.id, m.name]))
    const rep = await Promise.all(t.rows.map(async (x) => (x.repeat !== undefined ? x : (await api('GET', `/tasks/${x.id}`)).data)))
    const rows = rep.filter((x) => x && x.repeat && x.repeat !== 'none' && !x.completedAt)
    return out({ recurring: rows.map((x) => ({ id: x.id, title: x.title, repeat: x.repeat, nextDue: x.dueAt ? new Date(x.dueAt).toISOString().slice(0, 10) : null, assignee: names[x.primaryAssigneeId] ?? null })) })
  }
  return fail('Unknown tool.')
}
