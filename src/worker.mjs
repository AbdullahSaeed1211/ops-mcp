// Cloudflare Worker entry. Tenant upstreams are reached through service bindings named CRM_<SLUG> when present.
import { createApp } from './app.mjs'
import { parseTenants } from './tenants.mjs'

const bindingName = (slug) => `CRM_${slug.toUpperCase().replaceAll('-', '_')}`

function build(env) {
  const tenants = parseTenants({ tenants: env.TENANTS, defaultUrl: env.OPS_API_URL })
  const bindings = new Map()
  for (const [slug, brand] of Object.entries(tenants)) {
    const binding = env[bindingName(slug)]
    if (binding !== undefined) bindings.set(brand.origin, binding)
  }
  // a service binding skips DNS, TLS and the public edge; the request keeps its public URL
  const fetchFor = (origin) => {
    const binding = bindings.get(origin)
    return binding === undefined ? fetch : (url, init) => binding.fetch(url, init)
  }
  return createApp({
    tenants,
    publicUrl: env.PUBLIC_URL,
    ownerProfile: env.OWNER_PROFILE,
    fetchFor,
    log: env.TRACE_CALLS === '0' ? () => {} : (line) => console.log(JSON.stringify(line)),
  })
}

let app
let builtFor
export default {
  fetch(request, env, ctx) {
    const signature = `${env.OPS_API_URL}|${env.TENANTS}|${env.PUBLIC_URL}|${env.OWNER_PROFILE}`
    if (app === undefined || builtFor !== signature) {
      app = build(env)
      builtFor = signature
    }
    return app.fetch(request, env, ctx)
  },
}
