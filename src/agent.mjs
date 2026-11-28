// Agent work-loop tools: one call each, lean output; the CRM enforces queue rules, leases and scope.
const obj = (properties, required = []) => ({ type: 'object', properties, ...(required.length ? { required } : {}) })
const str = (description) => ({ type: 'string', description })
const RECORDS = ['organization', 'contact', 'lead', 'deal', 'project', 'task']

export const AGENT_TOOLS = [
  { name: 'agent_whoami', description: 'Who this agent is in the CRM (id, name, role, kind).', inputSchema: obj({}), annotations: { readOnlyHint: true } },
  {
    name: 'agent_queue_peek',
    description: 'Next claimable tasks, best first (priority, due date, rank). Read-only; call agent_claim_task to take one.',
    inputSchema: obj({ limit: { type: 'integer', minimum: 1, maximum: 20, default: 5 }, projectId: str('Only this project'), minPriority: { type: 'string', enum: ['low', 'medium', 'high', 'urgent'] } }),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'agent_claim_task',
    description: 'Atomically take a queued task. Returns the task, matching SOP guides and the latest notes in one answer. claimed:false means someone else got it; peek again.',
    inputSchema: obj({ taskId: str('Task id'), leaseSeconds: { type: 'integer', minimum: 60, maximum: 14400, default: 1800 } }, ['taskId']),
  },
  { name: 'agent_heartbeat', description: 'Extend the lease on a task you hold.', inputSchema: obj({ taskId: str('Task id'), leaseSeconds: { type: 'integer', minimum: 60, maximum: 14400 } }, ['taskId']) },
  { name: 'agent_progress', description: 'Post a progress note on a task you hold.', inputSchema: obj({ taskId: str('Task id'), note: str('What happened or what is next') }, ['taskId', 'note']) },
  {
    name: 'agent_complete_task',
    description: 'Finish a task you hold: posts the summary as a note, optionally logs minutes, moves it to done.',
    inputSchema: obj({ taskId: str('Task id'), summary: str('Result and links'), minutes: { type: 'integer', minimum: 1, maximum: 1440, description: 'Time spent' } }, ['taskId', 'summary']),
  },
  { name: 'agent_release_task', description: 'Hand a task back to the queue with a reason (blocked, needs a human).', inputSchema: obj({ taskId: str('Task id'), reason: str('Why it is going back') }, ['taskId', 'reason']) },
  {
    name: 'record_context',
    description: 'Everything about a record in one call: the record, latest notes, recent activity and emails.',
    inputSchema: obj({ recordType: { type: 'string', enum: RECORDS }, recordId: str('Record id') }, ['recordType', 'recordId']),
    annotations: { readOnlyHint: true },
  },
]

export const isAgentTool = (name) => AGENT_TOOLS.some((t) => t.name === name)

const PLURAL = { organization: 'organizations', contact: 'contacts', lead: 'leads', deal: 'deals', project: 'projects', task: 'tasks' }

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
  const out = (v) => ({ content: [{ type: 'text', text: JSON.stringify(v) }] })
  const fail = (t) => ({ isError: true, content: [{ type: 'text', text: t }] })
  const why = (r) => `${r.error?.message ?? `HTTP ${r.status}`}${r.error?.fields ? ` ${JSON.stringify(r.error.fields)}` : ''}`

  if (name === 'agent_whoami') {
    const r = await api('GET', '/me')
    return r.ok ? out(r.data) : fail(`CRM rejected this token (${r.status}): ${why(r)}`)
  }
  if (name === 'agent_queue_peek') {
    const q = new URLSearchParams({ limit: String(args.limit ?? 5) })
    if (args.projectId) q.set('projectId', args.projectId)
    if (args.minPriority) q.set('minPriority', args.minPriority)
    const r = await api('GET', `/tasks/queue?${q}`)
    return r.ok ? out(r.data) : fail(why(r))
  }
  if (name === 'record_context') {
    const { recordType: t, recordId: id } = args
    const [rec, notes, act, mail] = await Promise.all([
      api('GET', `/${PLURAL[t]}/${id}`),
      api('GET', `/comments?recordType=${t}&recordId=${id}&limit=10`),
      api('GET', `/records/${t}/${id}/activity?limit=10`),
      api('GET', `/email?recordType=${t}&recordId=${id}&limit=5`),
    ])
    if (!rec.ok) return fail(`record not found or not visible: ${why(rec)}`)
    return out({ record: rec.data, notes: notes.data?.comments ?? [], activity: act.data?.events ?? [], emails: mail.data?.messages ?? [] })
  }
  if (name === 'agent_claim_task') {
    const c = await api('POST', `/tasks/${args.taskId}/claim`, args.leaseSeconds ? { leaseSeconds: args.leaseSeconds } : {})
    if (c.status === 409) return out({ claimed: false, reason: 'held by someone else or lost the race; peek again' })
    if (!c.ok) return fail(`claim failed: ${why(c)}`)
    const [g, n] = await Promise.all([api('GET', `/guides/match?taskId=${args.taskId}`), api('GET', `/comments?recordType=task&recordId=${args.taskId}&limit=5`)])
    return out({ claimed: true, task: c.data, guides: g.data?.guides ?? [], notes: n.data?.comments ?? [] })
  }
  if (name === 'agent_heartbeat') {
    const r = await api('POST', `/tasks/${args.taskId}/heartbeat`, args.leaseSeconds ? { leaseSeconds: args.leaseSeconds } : {})
    return r.ok ? out(r.data) : fail(why(r))
  }
  if (name === 'agent_progress') {
    const r = await api('POST', '/comments', { recordType: 'task', recordId: args.taskId, body: args.note })
    return r.ok ? out({ posted: true }) : fail(why(r))
  }
  if (name === 'agent_release_task') {
    const r = await api('POST', `/tasks/${args.taskId}/release`, { reason: args.reason })
    return r.ok ? out({ released: true }) : fail(why(r))
  }
  if (name === 'agent_complete_task') {
    const t = await api('GET', `/tasks/${args.taskId}`)
    if (!t.ok) return fail(`task not found: ${why(t)}`)
    if (t.data.primaryAssigneeId !== me) return fail('This task is not assigned to you; claim it first.')
    const r = await api('POST', `/tasks/${args.taskId}/complete`, { expectedUpdatedAt: t.data.updatedAt })
    if (!r.ok) return fail(`complete failed: ${why(r)}`)
    // note and time are independent of each other: one round trip
    const [note] = await Promise.all([
      api('POST', '/comments', { recordType: 'task', recordId: args.taskId, body: `Done: ${args.summary}` }),
      args.minutes ? api('POST', '/time', { taskId: args.taskId, minutes: args.minutes }) : null,
    ])
    return out({ completed: true, noteSaved: note.ok })
  }
  return fail('Unknown agent tool.')
}
