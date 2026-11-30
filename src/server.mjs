// Node entry (any Node host or local): the same Hono app as the Worker, served with @hono/node-server.
import { serve } from '@hono/node-server'
import { createApp } from './app.mjs'
import { parseTenants } from './tenants.mjs'

// TENANTS='{"slug":"https://crm.example.com"}' or slug to an object with origin, name, instructions, logoUrl, accent, docsUrl.
// OPS_API_URL adds a single tenant served at /mcp (slug "default").
const tenants = parseTenants({ tenants: process.env.TENANTS, defaultUrl: process.env.OPS_API_URL })
const port = Number(process.env.PORT ?? 8080)

const app = createApp({
  tenants,
  publicUrl: process.env.PUBLIC_URL,
  ownerProfile: process.env.OWNER_PROFILE,
  fetchFor: () => fetch,
  log: process.env.TRACE_CALLS === '0' ? () => {} : (line) => console.log(JSON.stringify(line)),
})

serve({ fetch: app.fetch, port }, () => console.log(`ops-mcp on :${port}, tenants: ${Object.keys(tenants).join(',')}`))
