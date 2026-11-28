// Agent queue tools composed from the CRM API; claim is atomic via expectedUpdatedAt compare-and-set.
const OPEN = new Set(['backlog', 'open'])
const PRIO = { urgent: 0, high: 1, medium: 2, low: 3, none: 4 }

const obj = (properties, required = []) => ({ type: 'object', properties, ...(required.length ? { required } : {}) })
const str = (description) => ({ type: 'string', description })

export const AGENT_TOOLS = [
  { name: 'agent_whoami', description: 'Who this agent is in the CRM (id, name, role).', inputSchema: obj({}), annotations: { readOnlyHint: true } },
  {
    name: 'agent_queue_peek',
    description: 'Open unassigned tasks, best first (priority, due date, rank). Read-only; call agent_claim_task to take one.',
    inputSchema: obj({ limit: { type: 'integer', minimum: 1, maximum: 20, default: 5 }, projectId: str('Only this project') }),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'agent_claim_task',
    description: 'Atomically take an unassigned task. Returns claimed:false if another agent got it first; then peek again.',
    inputSchema: obj({ taskId: str('Task id') }, ['taskId']),
  },
  {
    name: 'agent_progress',
    description: 'Post a progress note on a task you hold.',
    inputSchema: obj({ taskId: str('Task id'), note: str('What happened or what is next') }, ['taskId', 'note']),
  },
  {
    name: 'agent_complete_task',
    description: 'Finish a task you hold: posts the summary as a note, then moves it to done.',
    inputSchema: obj({ taskId: str('Task id'), summary: str('Result and links') }, ['taskId', 'summary']),
  },
  {
    name: 'agent_release_task',
    description: 'Hand a task back to the queue with a reason (blocked, needs a human).',
    inputSchema: obj({ taskId: str('Task id'), reason: str('Why it is going back') }, ['taskId', 'reason']),
  },
]

AGENT_TOOLS.push({
  name: 'report_team',
  description: 'Admin report: per person tasks open/done and average hours from creation to done (managers and owners).',
  inputSchema: obj({}),
  annotations: { readOnlyHint: true },
})

export const isAgentTool = (name) => AGENT_TOOLS.some((t) => t.name === name)

export async function callAgentTool(name, args, { baseUrl, token, fetchImpl = fetch }) {
  const me = /^ops_([0-9a-f-]{36})\./u.exec(token)?.[1]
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
  const out = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] })
  const fail = (text) => ({ isError: true, content: [{ type: 'text', text }] })
  const mine = (t) => t.primaryAssigneeId === me

  if (name === 'agent_whoami') {
    const r = await api('GET', '/members')
    if (!r.ok) return fail(`CRM rejected this token (${r.status}): ${r.error?.message ?? 'unauthorized'}`)
    return out(r.data.records.find((m) => m.id === me) ?? { id: me })
  }
  if (name === 'agent_queue_peek') {
    const q = args.projectId ? `&projectId=${encodeURIComponent(args.projectId)}` : ''
    const list = await api('GET', `/tasks?limit=100${q}`)
    if (!list.ok) return fail(`list failed: ${list.error?.message}`)
    const cands = list.data.records.filter((t) => !t.primaryAssigneeId)
    const detailed = await Promise.all(cands.map(async (t) => (await api('GET', `/tasks/${t.id}`)).data))
    const open = detailed.filter((t) => t && OPEN.has(t.stageCategory) && !t.completedAt)
    open.sort((a, b) => PRIO[a.priority] - PRIO[b.priority] || (a.dueAt ?? 1e15) - (b.dueAt ?? 1e15) || a.rank.localeCompare(b.rank))
    const pick = ({ id, title, priority, dueAt, description, projectId, updatedAt }) => ({ id, title, priority, dueAt, description, projectId, updatedAt })
    return out({ total: open.length, tasks: open.slice(0, args.limit ?? 5).map(pick) })
  }

  if (name === 'report_team') {
    const [list, members] = await Promise.all([api('GET', '/tasks?limit=100'), api('GET', '/members')])
    if (!list.ok) return fail(`list failed: ${list.error?.message}`)
    const names = Object.fromEntries((members.data?.records ?? []).map((m) => [m.id, m.name]))
    const all = await Promise.all(list.data.records.map(async (t) => (await api('GET', `/tasks/${t.id}`)).data))
    const by = {}
    for (const t of all.filter(Boolean)) {
      const k = names[t.primaryAssigneeId] ?? (t.primaryAssigneeId ? 'unknown' : 'unassigned')
      const r = (by[k] ??= { open: 0, done: 0, hours: [] })
      if (t.completedAt) { r.done++; r.hours.push((t.completedAt - t.createdAt) / 3.6e6) } else r.open++
    }
    return out({ truncated: list.data.hasMore, people: Object.entries(by).map(([person, r]) => ({ person, open: r.open, done: r.done, avgHoursToDone: r.hours.length ? +(r.hours.reduce((a, b) => a + b) / r.hours.length).toFixed(2) : null })) })
  }

  const task = await api('GET', `/tasks/${args.taskId}`)
  if (!task.ok) return fail(`task not found or not visible: ${task.error?.message}`)
  const t = task.data

  if (name === 'agent_claim_task') {
    if (t.primaryAssigneeId) return out({ claimed: false, reason: mine(t) ? 'already yours' : 'assigned to someone else' })
    const r = await api('PATCH', `/tasks/${t.id}`, { expectedUpdatedAt: t.updatedAt, patch: { primaryAssigneeId: me, assigneeIds: [me] } })
    if (r.status === 409) return out({ claimed: false, reason: 'lost the race; peek again' })
    if (!r.ok) return fail(`claim failed: ${r.error?.message}`)
    await api('POST', '/comments', { recordType: 'task', recordId: t.id, body: 'Agent claimed this task.' })
    return out({ claimed: true, task: { id: t.id, title: t.title, description: t.description, priority: t.priority, dueAt: t.dueAt, projectId: t.projectId, updatedAt: r.data.updatedAt } })
  }
  if (!mine(t)) return fail('This task is not assigned to you; claim it first.')
  if (name === 'agent_progress') {
    const r = await api('POST', '/comments', { recordType: 'task', recordId: t.id, body: args.note })
    return r.ok ? out({ posted: true }) : fail(`comment failed: ${r.error?.message}`)
  }
  if (name === 'agent_complete_task') {
    await api('POST', '/comments', { recordType: 'task', recordId: t.id, body: `Done: ${args.summary}` })
    const r = await api('POST', `/tasks/${t.id}/complete`, { expectedUpdatedAt: t.updatedAt })
    return r.ok ? out({ completed: true, completedAt: r.data?.completedAt ?? null }) : fail(`complete failed: ${r.error?.message}`)
  }
  if (name === 'agent_release_task') {
    await api('POST', '/comments', { recordType: 'task', recordId: t.id, body: `Released: ${args.reason}` })
    const r = await api('PATCH', `/tasks/${t.id}`, { expectedUpdatedAt: t.updatedAt, patch: { primaryAssigneeId: null, assigneeIds: [] } })
    return r.ok ? out({ released: true }) : fail(`release failed: ${r.error?.message}`)
  }
  return fail('Unknown agent tool.')
}
