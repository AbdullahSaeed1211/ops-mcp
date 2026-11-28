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
