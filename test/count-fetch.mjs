// Preload: logs every outbound fetch (url + ms) as a JSON line on stderr so a harness can count CRM round trips.
const real = globalThis.fetch
globalThis.fetch = async (url, init) => {
  const t = performance.now()
  try { return await real(url, init) } finally { console.error(JSON.stringify({ fetch: String(url).replace(/^https?:\/\/[^/]+/u, ''), ms: Math.round(performance.now() - t), at: Date.now() })) }
}
