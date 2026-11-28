// Tenant registry: each tenant is a CRM origin plus optional branding shown to its users and agents.
const HEX = /^#[0-9a-fA-F]{6}$/u

/** `tenants` is the TENANTS JSON (slug to origin string or to an object); `defaultUrl` adds one tenant served at /mcp. */
export function parseTenants({ tenants, defaultUrl }) {
  const raw = { ...(defaultUrl ? { default: defaultUrl } : {}), ...JSON.parse(tenants ?? '{}') }
  const registry = {}
  for (const [slug, value] of Object.entries(raw)) {
    const entry = typeof value === 'string' ? { origin: value } : value
    if (typeof entry?.origin !== 'string') throw new Error(`Tenant "${slug}" needs an origin.`)
    registry[slug] = {
      slug,
      origin: entry.origin.replace(/\/$/u, ''),
      name: entry.name ?? slug,
      instructions: entry.instructions,
      docsUrl: entry.docsUrl,
      logoUrl: typeof entry.logoUrl === 'string' && entry.logoUrl.startsWith('https://') ? entry.logoUrl : undefined,
      accent: typeof entry.accent === 'string' && HEX.test(entry.accent) ? entry.accent : undefined,
    }
  }
  if (Object.keys(registry).length === 0) throw new Error('No tenants configured: set TENANTS (JSON slug to origin or object) or OPS_API_URL.')
  return registry
}

/** What the model is told on connect, unless the tenant supplies its own text. */
export const defaultInstructions = (brand) =>
  [
    `These tools work on ${brand.name}'s CRM as the person or agent who signed in; their role and access apply.`,
    'Workers: agent_queue_peek, then agent_claim_task (it returns the task, the matching guides and recent notes), follow the guides, then agent_complete_task with a short summary and the minutes spent, or agent_release_task with a reason when blocked. Use review_handoff to pass finished work to a person.',
    'Sends and deletes need confirmed: true, and only after the user approved that exact action. Phone calls cannot be placed by a tool because the CRM connects each call to a person\'s browser: use call_list to find who to phone and request_call to ask a person to call.',
    'Prefer the summary tools (whats_due, whats_pending, team_status, client_status, triage_inbox) over listing records, and the bulk tools for many tasks at once.',
  ].join('\n')
