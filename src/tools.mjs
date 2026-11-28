const BLOCKED = new Set([
  'files.upload', 'files.download', 'demo.status', 'demo.purge',
  'voice.numbers.purchase', 'voice.numbers.release', 'voice.settings.update',
  'voice.session', 'voice.session.stop', 'voice.calls.create', 'voice.calls.action', 'voice.numbers.update',
])
const CONFIRM = new Set(['email.send', 'sms.send', 'email.approve'])
// operations that reach a person outside the CRM
const OPEN_WORLD = new Set(['email.send', 'sms.send', 'email.approve'])

const toolName = (id) => id.replaceAll(/[^A-Za-z0-9_-]/gu, '_')

/** Builds one MCP tool per allowed OpenAPI operation. */
export function buildTools(doc) {
  const tools = new Map()
  for (const [path, item] of Object.entries(doc.paths)) {
    for (const [method, op] of Object.entries(item)) {
      const id = op.operationId
      if (!id || BLOCKED.has(id)) continue
      const upper = method.toUpperCase()
      const params = op.parameters ?? []
      const properties = {}
      const required = []
      for (const p of params) {
        properties[p.name] = { ...p.schema, description: p.description ?? `${p.in} parameter` }
        if (p.required) required.push(p.name)
      }
      const body = op.requestBody?.content?.['application/json']?.schema
      if (body) {
        properties.body = { ...body, description: 'JSON request body' }
        if (op.requestBody.required) required.push('body')
      }
      const needsConfirm = upper === 'DELETE' || CONFIRM.has(id)
      if (needsConfirm) {
        properties.confirmed = {
          type: 'boolean',
          description: 'Set true only after the user explicitly approved this exact action.',
        }
        required.push('confirmed')
      }
      tools.set(toolName(id), {
        name: toolName(id),
        description: `${op.summary ?? id} [${upper} ${path}]`,
        inputSchema: { type: 'object', properties, ...(required.length ? { required } : {}) },
        annotations: {
          readOnlyHint: upper === 'GET',
          destructiveHint: upper === 'DELETE',
          idempotentHint: ['GET', 'PUT', 'DELETE'].includes(upper),
          openWorldHint: OPEN_WORLD.has(id),
        },
        meta: { method: upper, path, params, needsConfirm },
      })
    }
  }
  return tools
}

/** Calls the CRM API as the caller; returns MCP tool content. */
export async function callTool(tool, args, { baseUrl, token, fetchImpl = fetch }) {
  const { method, path, params, needsConfirm } = tool.meta
  if (needsConfirm && args.confirmed !== true) {
    return fail('Refused: ask the user to approve this specific action, then call again with confirmed: true.')
  }
  let url = path
  const query = new URLSearchParams()
  for (const p of params) {
    const v = args[p.name]
    if (v === undefined || v === null) continue
    if (p.in === 'path') url = url.replace(`{${p.name}}`, encodeURIComponent(String(v)))
    else if (p.in === 'query') query.set(p.name, String(v))
  }
  if (/\{[^}]+\}/u.test(url)) return fail('Missing path parameter.')
  const qs = query.toString()
  const headers = { authorization: `Bearer ${token}`, accept: 'application/json', origin: baseUrl }
  const init = { method, headers }
  if (args.body !== undefined) {
    headers['content-type'] = 'application/json'
    init.body = JSON.stringify(args.body)
  }
  const target = `${baseUrl}${url}${qs ? `?${qs}` : ''}`
  // a read is retried once on a network error or a 5xx; a write is never retried, since it may have applied
  let res
  for (let attempt = 0; ; attempt++) {
    try {
      res = await fetchImpl(target, { ...init, signal: AbortSignal.timeout(30_000) })
      if (res.status >= 500 && method === 'GET' && attempt === 0) { await new Promise((r) => setTimeout(r, 150)); continue }
      break
    } catch (e) {
      if (method !== 'GET' || attempt > 0) throw e
      await new Promise((r) => setTimeout(r, 150))
    }
  }
  const text = await res.text()
  return res.ok ? { content: [{ type: 'text', text }] } : fail(`HTTP ${res.status}: ${text}`)
}

const fail = (text) => ({ isError: true, content: [{ type: 'text', text }] })
