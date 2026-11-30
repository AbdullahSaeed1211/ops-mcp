// The gateway as a Hono app: the same code serves from a Cloudflare Worker and from Node.
import { Hono } from 'hono'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { createCore, DEFAULT_PROFILE, PROFILE_NAMES } from './core.mjs'
import { connectPage } from './connect-page.mjs'

const TENANT_SLUG = /^[a-z0-9-]+$/u

/** `tenants` is the registry from `parseTenants` (slug to origin and branding); `fetchFor` and `log` come from the runtime entry. */
export function createApp({ tenants, publicUrl, fetchFor, log, ownerProfile }) {
  // tool set that owners and admins get when the connection names no profile; unset keeps everyone on the default
  const ownerSet = PROFILE_NAMES.includes(ownerProfile) ? ownerProfile : undefined
  const app = new Hono()
  // runtime-specific: a Worker keeps background work alive with waitUntil, Node just detaches it
  const deferIn = (c) => (promise) => {
    const safe = promise.catch(() => {})
    try { c.executionCtx.waitUntil(safe) } catch { void safe }
  }
  const coreFor = (c) => createCore({ fetchFor, defer: deferIn(c), log })
  const originOf = (c) => publicUrl ?? new URL(c.req.url).origin
  const brandOf = (slug) => (TENANT_SLUG.test(slug) && Object.hasOwn(tenants, slug) ? tenants[slug] : undefined)

  // RFC 9728 resource metadata; each tenant's own server is its authorization server
  const metadata = (slug, path) => (c) => {
    const slugValue = slug ?? c.req.param('slug')
    const brand = brandOf(slugValue)
    if (brand === undefined) return c.json({ error: 'unknown tenant' }, 404)
    return c.json({
      resource: `${originOf(c)}${path ?? `/t/${slugValue}/mcp`}`,
      resource_name: brand.name,
      ...(brand.docsUrl ? { resource_documentation: brand.docsUrl } : {}),
      authorization_servers: [brand.origin],
      bearer_methods_supported: ['header'],
      scopes_supported: ['full_access', 'read_only'],
    })
  }
  app.get('/.well-known/oauth-protected-resource', metadata('default', '/mcp'))
  app.get('/.well-known/oauth-protected-resource/mcp', metadata('default', '/mcp'))
  app.get('/.well-known/oauth-protected-resource/t/:slug/mcp', metadata(undefined, undefined))
  app.get('/health', (c) => c.json({ status: 'ok', tenants: Object.keys(tenants).length }))

  const unauthorized = (c, message, invalid) => {
    const resource = `${originOf(c)}/.well-known/oauth-protected-resource${new URL(c.req.url).pathname}`
    c.header('www-authenticate', `Bearer resource_metadata="${resource}"${invalid ? ', error="invalid_token"' : ''}`)
    return c.json({ error: message }, 401)
  }

  async function mcp(c, slug) {
    const brand = brandOf(slug)
    if (brand === undefined) return c.json({ error: 'unknown tenant' }, 404)
    const baseUrl = brand.origin
    const header = c.req.header('authorization') ?? ''
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    if (!token.startsWith('ops_')) return unauthorized(c, 'Authorize through OAuth, or send Authorization: Bearer <API token>.', false)
    const core = coreFor(c)
    if (!(await core.tokenValid(baseUrl, token).catch(() => true))) return unauthorized(c, 'invalid_token', true)
    if (c.req.method !== 'POST') return c.json({ error: 'POST only (stateless)' }, 405)
    // stateless: a fresh server and transport per request, closed once the JSON reply is built
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    let profile = c.req.query('profile')
    if (profile === undefined) {
      profile = DEFAULT_PROFILE
      if (ownerSet !== undefined) {
        const role = await core.roleOf(baseUrl, token).catch(() => undefined)
        if (role === 'owner' || role === 'admin') profile = ownerSet
      }
    }
    if (!PROFILE_NAMES.includes(profile)) return c.json({ error: `Unknown profile "${profile}".`, profiles: PROFILE_NAMES }, 400)
    const server = core.mcpFor(token, brand, profile)
    await server.connect(transport)
    const response = await transport.handleRequest(c.req.raw)
    void transport.close()
    void server.close()
    return response
  }
  // a branded page per tenant: how its people connect an AI client
  app.get('/t/:slug', (c) => {
    const brand = brandOf(c.req.param('slug'))
    if (brand === undefined) return c.json({ error: 'unknown tenant' }, 404)
    return c.html(connectPage({ brand, mcpUrl: `${originOf(c)}/t/${brand.slug}/mcp` }))
  })
  app.all('/mcp', (c) => mcp(c, 'default'))
  app.all('/t/:slug/mcp', (c) => mcp(c, c.req.param('slug')))

  app.notFound((c) => c.json({ error: 'not found' }, 404))
  return app
}
