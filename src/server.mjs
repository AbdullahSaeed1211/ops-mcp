// Node entry (Railway or local): the same Hono app as the Worker, served with @hono/node-server.
import { serve } from '@hono/node-server'
import { createApp } from './app.mjs'

const defaultUrl = (process.env.OPS_API_URL ?? 'https://crm.example.com').replace(/\/$/u, '')
// slug -> upstream origin; one entry per tenant, from TENANTS='{"slug":"https://crm.example.com"}'
const tenants = { default: defaultUrl, ...JSON.parse(process.env.TENANTS ?? '{}') }
const port = Number(process.env.PORT ?? 8080)

const app = createApp({
  tenants,
  publicUrl: process.env.PUBLIC_URL,
  fetchFor: () => fetch,
  log: process.env.TRACE_CALLS === '0' ? () => {} : (line) => console.log(JSON.stringify(line)),
})

serve({ fetch: app.fetch, port }, () => console.log(`ops-mcp on :${port}, tenants: ${Object.keys(tenants).join(',')}`))
