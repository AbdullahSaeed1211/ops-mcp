// Cloudflare Worker entry. Tenant upstreams are reached through service bindings named CRM_<SLUG> when present.
import { createApp } from './app.mjs'

const bindingName = (slug) => `CRM_${slug.toUpperCase().replaceAll('-', '_')}`

function build(env) {
  const defaultUrl = (env.OPS_API_URL ?? 'https://crm.example.com').replace(/\/$/u, '')
  const tenants = { default: defaultUrl, ...JSON.parse(env.TENANTS ?? '{}') }
  const bindings = new Map()
  for (const [slug, origin] of Object.entries(tenants)) {
    const binding = env[bindingName(slug)]
    if (binding !== undefined) bindings.set(origin, binding)
  }
  // a service binding skips DNS, TLS and the public edge; the request keeps its public URL
  const fetchFor = (origin) => {
    const binding = bindings.get(origin)
    return binding === undefined ? fetch : (url, init) => binding.fetch(url, init)
  }
  return createApp({
    tenants,
    publicUrl: env.PUBLIC_URL,
    fetchFor,
    log: env.TRACE_CALLS === '0' ? () => {} : (line) => console.log(JSON.stringify(line)),
  })
}

let app
let builtFor
export default {
  fetch(request, env, ctx) {
    const signature = `${env.OPS_API_URL}|${env.TENANTS}|${env.PUBLIC_URL}`
    if (app === undefined || builtFor !== signature) {
      app = build(env)
      builtFor = signature
    }
    return app.fetch(request, env, ctx)
  },
}
