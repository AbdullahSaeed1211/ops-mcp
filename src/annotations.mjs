// Honest MCP tool hints. The spec treats an unannotated write as possibly destructive, so every composite says what it does.
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
const write = (idempotentHint, openWorldHint = false) => ({ readOnlyHint: false, destructiveHint: false, idempotentHint, openWorldHint })

// writes only; any composite not listed here and not read-only is treated as a non-idempotent, CRM-internal write
const WRITES = {
  agent_claim_task: write(false),
  agent_heartbeat: write(true),
  agent_progress: write(false),
  agent_complete_task: write(true),
  agent_release_task: write(true),
  review_handoff: write(false),
  create_task: write(false),
  assign_task: write(true),
  tasks_bulk_complete: write(true),
  tasks_bulk_assign: write(true),
  tasks_bulk_create: write(false),
  routine_create: write(false),
  request_call: write(false),
  invoice_create: write(false),
  invoice_send: write(false, true),
  invoice_mark_paid: write(true),
  quote_to_invoice: write(false),
  decide_approval: write(true, true),
  request_client_approval: write(false, true),
}

const TITLES = {
  my_day: 'My day', client_status: 'Client status', whats_due: 'What is due', whats_pending: 'What is pending', team_status: 'Who is in',
  agent_queue_peek: 'Peek the work queue', agent_claim_task: 'Claim a task', agent_complete_task: 'Complete a task', review_handoff: 'Hand off for review',
  what_can_i_do: 'What can I do here', setup_overview: 'Setup overview', pending_approvals: 'Sends waiting for approval', decide_approval: 'Approve or reject a send', request_client_approval: 'Ask a client to approve', approval_status: 'Client approval status',
}

/** Returns the tool with a title and complete annotations; hints the tool already declares win. */
export function annotate(tool) {
  const base = tool.annotations?.readOnlyHint === true ? READ : (WRITES[tool.name] ?? write(false))
  const title = TITLES[tool.name] ?? tool.name.replaceAll('_', ' ').replace(/^./u, (c) => c.toUpperCase())
  return { ...tool, annotations: { title, ...base, ...tool.annotations } }
}
