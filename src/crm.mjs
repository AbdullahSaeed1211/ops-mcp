// Shared CRM client for the composite tools: one place for the request wrapper, member lookup and paging.
const ROSTER_MS = 60_000
const roster = new Map()

export function crmClient({ baseUrl, token, fetchImpl = fetch }) {
  // a read is retried once on a network error or a 5xx; a write is never retried, since it may have applied
  const api = async (method, path, body) => {
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await fetchImpl(`${baseUrl}/api/v1${path}`, {
          method,
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', origin: baseUrl },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(30_000),
        })
        if (res.status >= 500 && method === 'GET' && attempt === 0) { await new Promise((r) => setTimeout(r, 150)); continue }
        const json = await res.json().catch(() => ({}))
        return { status: res.status, ok: res.ok && json.ok !== false, data: json.data, error: json.error }
      } catch (e) {
        if (method !== 'GET' || attempt > 0) throw e
        await new Promise((r) => setTimeout(r, 150))
      }
    }
  }
  const why = (r) => r.error?.message ?? `HTTP ${r.status}`
  // names change rarely: reuse the member list for a minute
  const members = async () => {
    const key = `${baseUrl}|${token}`
    const hit = roster.get(key)
    if (hit && Date.now() - hit.at < ROSTER_MS) return hit.list
    const r = await api('GET', '/members')
    const list = r.data?.records?.filter((m) => m.active) ?? []
    if (r.ok) { roster.set(key, { at: Date.now(), list }); if (roster.size > 200) roster.clear() }
    return list
  }
  const pick = (list, who) => {
    const q = String(who).trim().toLowerCase()
    const exact = list.filter((m) => m.id === who || m.name.toLowerCase() === q || m.email?.toLowerCase() === q)
    const hits = exact.length ? exact : list.filter((m) => m.name.toLowerCase().includes(q))
    return hits.length === 1 ? { member: hits[0] } : { error: hits.length ? `Ambiguous "${who}": ${hits.map((m) => m.name).join(', ')}` : `No active member matches "${who}"` }
  }
  // first page gives the total; the remaining pages load together
  const listAll = async (path, query, cap = 5) => {
    const url = (page) => `${path}?limit=100&page=${page}${query ? `&${query}` : ''}`
    const first = await api('GET', url(1))
    if (!first.ok) return { error: why(first) }
    const pages = Math.min(Math.ceil((first.data.total ?? 0) / 100), cap)
    const rest = await Promise.all(Array.from({ length: Math.max(pages - 1, 0) }, (_, i) => api('GET', url(i + 2))))
    const bad = rest.find((r) => !r.ok)
    if (bad) return { error: why(bad) }
    return { rows: [first, ...rest].flatMap((r) => r.data.records), total: first.data.total ?? 0 }
  }
  // one organization by exact name, id or a unique partial name
  const findOrg = async (client) => {
    const r = await api('GET', `/organizations?limit=5&q=${encodeURIComponent(client)}`)
    if (!r.ok) return { error: why(r) }
    const exact = r.data.records.filter((o) => o.id === client || o.name.toLowerCase() === String(client).trim().toLowerCase())
    const hits = exact.length ? exact : r.data.records
    if (hits.length === 1) return { org: hits[0] }
    return { error: hits.length ? `Ambiguous "${client}": ${hits.map((o) => o.name).join(', ')}` : `No client matches "${client}"` }
  }
  return { api, why, members, pick, listAll, findOrg }
}
