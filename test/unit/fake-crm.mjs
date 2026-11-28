// In-memory fake CRM exposed as a `fetch` implementation; records every request.
export const DAY = 86_400_000
export const ME = { id: '11111111-1111-1111-1111-111111111111', name: 'Mia Owner', role: 'owner' }

let counter = 0
export const uniqueToken = () => `ops_${ME.id}.secret${++counter}`
export const uniqueOrigin = () => `https://crm${++counter}.test`

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const ok = (data, status = 200) => json(status, { ok: true, data })
const err = (status, message, fields) => json(status, { ok: false, error: { message, ...(fields ? { fields } : {}) } })
const paged = (rows, q) => {
  const limit = Number(q.limit) || 50
  const page = Number(q.page) || 1
  return { records: rows.slice((page - 1) * limit, page * limit), total: rows.length }
}

/** OpenAPI document; `requestKeys` decides whether tasks.create offers a requestKey field. */
export function openapiDoc({ requestKeys = true } = {}) {
  const op = (operationId, summary, extra = {}) => ({ operationId, summary, ...extra })
  const idParam = [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }]
  return {
    paths: {
      '/api/v1/tasks': {
        get: op('tasks.list', 'List tasks', { parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer' } }] }),
        post: op('tasks.create', 'Create a task', { requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: { title: { type: 'string' }, ...(requestKeys ? { requestKey: { type: 'string' } } : {}) } } } } } }),
      },
      '/api/v1/tasks/{id}': {
        get: op('tasks.get', 'Get a task', { parameters: idParam }),
        delete: op('tasks.delete', 'Delete a task', { parameters: idParam }),
      },
      '/api/v1/leads': { get: op('leads.list', 'List leads') },
      '/api/v1/leads/{id}': { get: op('leads.get', 'Get a lead', { parameters: idParam }) },
      '/api/v1/comments': { get: op('comments.list', 'List comments'), post: op('comments.create', 'Add a comment') },
      '/api/v1/guides': { get: op('guides.list', 'List guides') },
      '/api/v1/members': { get: op('members.list', 'List members') },
      '/api/v1/billing': { get: op('billing.list', 'List billing documents') },
      '/api/v1/email/send': { post: op('email.send', 'Send an email') },
      '/api/v1/sms/send': { post: op('sms.send', 'Send an SMS') },
      '/api/v1/voice/calls': { post: op('voice.calls.create', 'Place a call') },
      '/api/v1/files': { post: op('files.upload', 'Upload a file') },
      '/api/v1/demo/purge': { post: op('demo.purge', 'Purge demo data') },
    },
  }
}

/**
 * Build a fake CRM. `crm.fetch` is the fetch implementation; `crm.requests` records every call
 * as { method, path (without /api/v1), query, body, headers }. `crm.state` holds the data and can be changed by tests.
 * `crm.override(method, matcher, handler)` intercepts matching requests first; the handler returns
 * { status, body } or a Response, may throw (network error), and `times` limits how often it applies.
 */
export function createFakeCrm(init = {}) {
  const state = {
    me: { ...ME },
    members: [],
    tasks: [],
    leads: [],
    orgs: [],
    contacts: [],
    billing: [],
    projects: [],
    deals: [],
    guides: [],
    emails: [],
    voice: { configured: true, calls: [], members: [] },
    requestKeys: true,
    delayMs: 0,
    ...init,
  }
  const requests = []
  const overrides = []
  const flight = { now: 0, max: 0 }
  let seq = 0
  const keys = new Map()

  const crm = { state, requests, flight, origin: init.origin ?? 'https://crm.test' }
  crm.override = (method, matcher, handler, times = Infinity) => overrides.push({ method, matcher, handler, times })
  crm.calls = (method, pattern) => requests.filter((r) => r.method === method && (pattern instanceof RegExp ? pattern.test(r.path) : r.path === pattern))
  crm.reset = () => { requests.length = 0 }

  const find = (rows, id) => rows.find((r) => r.id === id)
  const byId = (rows) => (id) => { const row = find(rows, decodeURIComponent(id)); return row ? ok(row) : err(404, 'not found') }

  const billingTotals = (lines) => {
    let sub = 0
    let tax = 0
    for (const l of lines) {
      const line = Math.round((l.quantityMilli * l.unitPriceMinor) / 1000)
      sub += line
      tax += Math.round((line * (l.taxBps ?? 0)) / 10_000)
    }
    return { subtotalMinor: sub, taxMinor: tax, totalMinor: sub + tax }
  }

  const routes = [
    ['GET', /^\/me$/u, () => ok(state.me)],
    ['GET', /^\/members$/u, () => ok({ records: state.members, total: state.members.length })],
    ['GET', /^\/tasks\/queue$/u, (_m, q) => ok(paged(state.tasks.filter((t) => !t.primaryAssigneeId), q))],
    ['GET', /^\/tasks$/u, (_m, q) => {
      let rows = state.tasks
      if (q.stageCategory) { const set = q.stageCategory.split(','); rows = rows.filter((t) => set.includes(t.stageCategory ?? 'open')) }
      if (q.assigneeId) rows = rows.filter((t) => t.primaryAssigneeId === q.assigneeId)
      if (q.unassigned === 'true') rows = rows.filter((t) => !t.primaryAssigneeId)
      if (q.projectId) rows = rows.filter((t) => t.projectId === q.projectId)
      if (q.dueBefore) rows = rows.filter((t) => t.dueAt != null && t.dueAt < Number(q.dueBefore))
      if (q.sort === 'due') rows = [...rows].sort((a, b) => (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity))
      return ok(paged(rows, q))
    }],
    ['GET', /^\/tasks\/([^/]+)$/u, (m) => byId(state.tasks)(m[1])],
    ['POST', /^\/tasks$/u, (_m, _q, body) => {
      if (state.requestKeys && body.requestKey && keys.has(body.requestKey)) return ok({ ...keys.get(body.requestKey), duplicate: true })
      const task = { id: `task-${++seq}`, stageCategory: 'open', updatedAt: 1, ...body }
      state.tasks.push(task)
      if (body.requestKey) keys.set(body.requestKey, task)
      return ok(task, 201)
    }],
    ['POST', /^\/tasks\/([^/]+)\/complete$/u, (m) => {
      const t = find(state.tasks, decodeURIComponent(m[1]))
      if (!t) return err(404, 'not found')
      if (t.completedAt) return ok({ ...t, alreadyDone: true })
      t.completedAt = 1
      t.stageCategory = 'done'
      return ok(t)
    }],
    ['PATCH', /^\/tasks\/([^/]+)$/u, (m, _q, body) => {
      const t = find(state.tasks, decodeURIComponent(m[1]))
      if (!t) return err(404, 'not found')
      Object.assign(t, body.patch, { updatedAt: (t.updatedAt ?? 0) + 1 })
      return ok(t)
    }],
    ['GET', /^\/leads$/u, (_m, q) => ok(paged(q.ownerId ? state.leads.filter((l) => l.ownerId === q.ownerId) : state.leads, q))],
    ['GET', /^\/leads\/([^/]+)$/u, (m) => byId(state.leads)(m[1])],
    ['GET', /^\/organizations$/u, (_m, q) => {
      const needle = q.q?.toLowerCase()
      return ok(paged(needle ? state.orgs.filter((o) => o.name.toLowerCase().includes(needle)) : state.orgs, q))
    }],
    ['GET', /^\/organizations\/([^/]+)$/u, (m) => byId(state.orgs)(m[1])],
    ['GET', /^\/contacts$/u, (_m, q) => ok(paged(state.contacts, q))],
    ['GET', /^\/contacts\/([^/]+)$/u, (m) => byId(state.contacts)(m[1])],
    ['GET', /^\/projects$/u, (_m, q) => ok(paged(state.projects, q))],
    ['GET', /^\/deals$/u, (_m, q) => ok(paged(state.deals, q))],
    ['GET', /^\/guides$/u, (_m, q) => ok(paged(state.guides, q))],
    ['GET', /^\/billing$/u, (_m, q) => ok(paged(q.kind ? state.billing.filter((d) => d.kind === q.kind) : state.billing, q))],
    ['GET', /^\/billing\/([^/]+)$/u, (m) => byId(state.billing)(m[1])],
    ['POST', /^\/billing$/u, (_m, _q, body) => {
      const doc = { id: `doc-${++seq}`, number: `N-${seq}`, status: 'draft', updatedAt: 1, ...body, ...billingTotals(body.lines) }
      state.billing.unshift(doc)
      return ok(doc, 201)
    }],
    ['POST', /^\/billing\/([^/]+)\/status$/u, (m, _q, body) => {
      const d = find(state.billing, decodeURIComponent(m[1]))
      if (!d) return err(404, 'not found')
      d.status = body.to
      if (body.to === 'paid') d.paidAt = Date.now()
      return ok(d)
    }],
    ['POST', /^\/billing\/([^/]+)\/invoice$/u, (m, _q, body) => {
      const q = find(state.billing, decodeURIComponent(m[1]))
      if (!q) return err(404, 'not found')
      const doc = { ...q, id: `doc-${++seq}`, number: `N-${seq}`, kind: 'invoice', status: 'draft', ...(body.dueAt ? { dueAt: body.dueAt } : {}) }
      state.billing.unshift(doc)
      return ok(doc, 201)
    }],
    ['GET', /^\/voice$/u, () => ok(state.voice)],
    ['GET', /^\/email$/u, (_m, q) => ok({ messages: state.emails.filter((e) => !q.recordId || e.recordId === q.recordId).slice(0, Number(q.limit) || 50) })],
    ['POST', /^\/email\/send$/u, () => ok({ id: `mail-${++seq}` }, 201)],
    ['GET', /^\/comments$/u, () => ok({ comments: [] })],
    ['POST', /^\/comments$/u, () => ok({ id: `c-${++seq}` }, 201)],
    ['POST', /^\/tasks\/([^/]+)\/claim$/u, (m) => {
      const t = find(state.tasks, decodeURIComponent(m[1]))
      if (!t) return err(404, 'not found')
      if (t.claimedAt) return err(409, 'taken')
      t.claimedAt = 1
      return ok({ ...t, guides: [], notes: [] })
    }],
  ]

  crm.fetch = async (input, opts = {}) => {
    const url = new URL(typeof input === 'string' ? input : (input.url ?? String(input)))
    const method = (opts.method ?? 'GET').toUpperCase()
    const headers = Object.fromEntries(Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]))
    const body = typeof opts.body === 'string' ? JSON.parse(opts.body) : undefined
    const path = url.pathname.replace(/^\/api\/v1/u, '')
    const query = Object.fromEntries(url.searchParams)
    requests.push({ method, path, query, body, headers, url: url.href })

    flight.now++
    flight.max = Math.max(flight.max, flight.now)
    try {
      if (state.delayMs) await new Promise((r) => setTimeout(r, state.delayMs))
      for (const o of overrides) {
        const hit = o.method === method && (o.matcher instanceof RegExp ? o.matcher.test(path) : o.matcher === path) && o.times > 0
        if (!hit) continue
        o.times--
        const r = await o.handler({ method, path, query, body })
        if (r instanceof Response) return r
        return json(r.status ?? 200, r.body ?? { ok: false, error: { message: `HTTP ${r.status}` } })
      }
      if (path === '/openapi.json') return json(200, openapiDoc({ requestKeys: state.requestKeys }))
      for (const [m, re, fn] of routes) {
        const match = re.exec(path)
        if (m === method && match) return fn(match, query, body ?? {})
      }
      return err(404, `no route ${method} ${path}`)
    } finally {
      flight.now--
    }
  }
  return crm
}

/** Context object for the composite tool functions. */
export const ctxFor = (crm, token = uniqueToken()) => ({ baseUrl: crm.origin, token, fetchImpl: crm.fetch })
export const text = (result) => result.content[0].text
export const parsed = (result) => JSON.parse(result.content[0].text)
