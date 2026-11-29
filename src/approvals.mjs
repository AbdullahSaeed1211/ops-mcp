// Owners and managers review what AI agents want to send and decide it, without leaving the conversation.
import { crmClient } from './crm.mjs'

const obj = (properties, required = []) => ({ type: 'object', properties, ...(required.length ? { required } : {}) })
const str = (description) => ({ type: 'string', description })

export const APPROVAL_TOOLS = [
  {
    name: 'pending_approvals',
    description: 'Emails and texts that an AI agent wrote and that wait for an owner or manager to approve: who it goes to, the subject and the text, and who asked. Nothing is sent. Use decide_approval to approve or reject one.',
    inputSchema: obj({ limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 } }),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'decide_approval',
    description: 'Approve or reject one waiting send. Approving sends the message to the recipient now, so it needs confirmed: true, and only after the user has seen the text and said yes. Without confirmed it returns the message for the user to read and sends nothing. Rejecting never sends and may carry a reason. Only the first decision counts.',
    inputSchema: obj(
      { id: str('Message id from pending_approvals'), decision: { type: 'string', enum: ['approve', 'reject'] }, reason: str('Why it was rejected (optional, up to 500 characters)'), confirmed: { type: 'boolean', description: 'Set true only after the user approved sending exactly this text' } },
      ['id', 'decision'],
    ),
  },
  {
    name: 'request_client_approval',
    description: 'Email a client a private link to approve or ask for changes on one deliverable, or on a batch of content items (posts) of a project. Without confirmed: true it only returns the email the client would get (the link is a placeholder) and sends nothing. Only owners and managers can send; others can preview. Every send creates a new 30-day link.',
    inputSchema: obj(
      { deliverableId: str('Deliverable id (send one deliverable)'), projectId: str('Project id (send content items)'), contentItemIds: { type: 'array', items: { type: 'string' }, maxItems: 50, description: 'Content item ids of that project' }, month: str('Or a month, YYYY-MM, instead of ids'), contactId: str('Contact to email; default the company contact that has an email'), message: str('A short covering note'), confirmed: { type: 'boolean', description: 'Set true only after the user approved this exact email' } },
    ),
  },
  {
    name: 'approval_status',
    description: 'Where client approvals stand for a project: each deliverable with its status (draft, sent_to_client, approved, changes_requested), when it was sent, when the client answered and their note. Read only.',
    inputSchema: obj({ projectId: str('Project id') }, ['projectId']),
    annotations: { readOnlyHint: true },
  },
]

export const isApprovalTool = (name) => APPROVAL_TOOLS.some((t) => t.name === name)

const excerpt = (text, n = 400) => (text && text.length > n ? `${text.slice(0, n)}...` : (text ?? ''))

export async function callApprovalTool(name, args, ctx) {
  const { api, why } = crmClient(ctx)
  const out = (v) => ({ content: [{ type: 'text', text: JSON.stringify(v) }] })
  const fail = (t) => ({ isError: true, content: [{ type: 'text', text: t }] })
  const list = async (limit) => {
    const r = await api('GET', `/approvals?limit=${limit}`)
    if (r.status === 404) return { error: 'This CRM does not have approvals yet.' }
    return r.ok ? { items: r.data.approvals ?? [] } : { error: why(r) }
  }

  if (name === 'request_client_approval') return requestClientApproval(args, api, why, out, fail)

  if (name === 'approval_status') {
    const r = await api('GET', `/projects/${encodeURIComponent(args.projectId)}/deliverables`)
    if (r.status === 404) return fail('Project not found, or this CRM has no client approvals yet.')
    if (!r.ok) return fail(why(r))
    const rows = r.data?.records ?? r.data?.deliverables ?? (Array.isArray(r.data) ? r.data : [])
    const day = (ms) => (ms ? new Date(ms).toISOString().slice(0, 16) : null)
    return out({ count: rows.length, deliverables: rows.map((d) => ({ id: d.id, title: d.title, status: d.status, sentAt: day(d.sentAt), respondedAt: day(d.respondedAt), responseNote: d.responseNote ?? null })) })
  }

  if (name === 'pending_approvals') {
    const found = await list(args.limit ?? 20)
    if (found.error) return fail(found.error)
    return out({ waiting: found.items.length, items: found.items.map((a) => ({ id: a.id, kind: a.kind, to: a.to, subject: a.subject ?? null, text: excerpt(a.text), requestedBy: a.requestedBy ?? null, requestedAt: a.requestedAt ? new Date(a.requestedAt).toISOString().slice(0, 16) : null })) })
  }

  if (args.decision === 'reject') {
    const r = await api('POST', `/email/${encodeURIComponent(args.id)}/reject`, args.reason ? { reason: args.reason } : {})
    return r.ok ? out({ rejected: true, id: args.id }) : fail(`could not reject: ${why(r)}`)
  }
  if (args.confirmed !== true) {
    const found = await list(50)
    if (found.error) return fail(found.error)
    const item = found.items.find((a) => a.id === args.id)
    if (!item) return fail('That message is not waiting for approval (already decided, or you cannot see it).')
    return out({ needsConfirmation: true, message: 'Not sent. Show this to the user, then call again with confirmed: true.', preview: { kind: item.kind, to: item.to, subject: item.subject ?? null, text: item.text } })
  }
  const r = await api('POST', `/email/${encodeURIComponent(args.id)}/approve`, {})
  return r.ok ? out({ approved: true, sent: r.data?.status === 'sent', id: args.id }) : fail(`could not approve: ${why(r)}`)
}

// one deliverable, or a batch of content items; the CRM issues the link and sends the email, a dry run sends nothing
async function requestClientApproval(args, api, why, out, fail) {
  const batch = args.contentItemIds !== undefined || args.month !== undefined
  if (batch === (args.deliverableId !== undefined)) return fail('Give either deliverableId, or projectId with contentItemIds or month.')
  if (batch && args.projectId === undefined) return fail('A batch needs projectId.')
  if (batch && args.contentItemIds !== undefined && args.month !== undefined) return fail('Give contentItemIds or month, not both.')
  const path = batch ? `/projects/${encodeURIComponent(args.projectId)}/content-approvals` : `/deliverables/${encodeURIComponent(args.deliverableId)}/send-for-approval`
  const body = { ...(args.contactId ? { contactId: args.contactId } : {}), ...(args.message ? { message: args.message } : {}), ...(batch ? (args.month ? { month: args.month } : { contentItemIds: args.contentItemIds }) : {}) }
  const live = args.confirmed === true
  const r = await api('POST', path, { ...body, dryRun: !live })
  if (!r.ok) return fail(`${live ? 'could not send' : 'could not preview'}: ${why(r)}`)
  const d = r.data ?? {}
  if (!live) return out({ needsConfirmation: true, sent: false, message: 'Not sent. Show this to the user, then call again with confirmed: true.', emailEnabled: d.emailEnabled ?? null, preview: { to: d.to, subject: d.subject, body: d.textBody } })
  return out({ sent: true, to: d.to, emailStatus: d.message?.status ?? null, linkExpiresAt: d.linkExpiresAt ?? null, items: d.items?.length ?? 1 })
}
