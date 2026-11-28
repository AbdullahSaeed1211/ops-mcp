// A branded page that tells a tenant's people how to connect their AI client to the gateway.
const escape = (s) => String(s).replace(/[&<>"']/gu, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

export function connectPage({ brand, mcpUrl }) {
  const accent = brand.accent ?? '#2563eb'
  const name = escape(brand.name)
  const url = escape(mcpUrl)
  const logo = brand.logoUrl ? `<img src="${escape(brand.logoUrl)}" alt="" height="40">` : ''
  const docs = brand.docsUrl?.startsWith('https://') ? `<p><a href="${escape(brand.docsUrl)}">Documentation</a></p>` : ''
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect to ${name}</title>
<style>
:root{--accent:${accent};--bg:#fff;--fg:#14171f;--mute:#5b6270;--card:#f4f5f8;--line:#dfe2e8}
@media (prefers-color-scheme:dark){:root{--bg:#0f1218;--fg:#eef0f5;--mute:#9aa1b0;--card:#181c25;--line:#2a2f3b}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,sans-serif}
main{max-width:640px;margin:0 auto;padding:48px 16px}
h1{margin:12px 0 4px;font-size:28px}p{color:var(--mute)}
code,pre{background:var(--card);border:1px solid var(--line);border-radius:8px;font:14px ui-monospace,monospace}
code{padding:2px 6px}pre{padding:12px;overflow-x:auto;color:var(--fg)}
.url{display:block;padding:12px;margin:8px 0;word-break:break-all;color:var(--fg)}
a{color:var(--accent)}h2{margin-top:32px;font-size:18px}
</style></head><body><main>
${logo}
<h1>Connect to ${name}</h1>
<p>Use your AI assistant with ${name}'s CRM. You sign in with your own account, and what the assistant can see and do matches your role.</p>
<h2>Connector address</h2>
<code class="url">${url}</code>
<h2>Claude Code</h2>
<pre>claude mcp add --transport http crm ${url}</pre>
<p>Then run <code>/mcp</code> and choose Authenticate to sign in.</p>
<h2>Other clients</h2>
<p>Add a custom connector (Streamable HTTP) with the address above and leave the headers empty. Your client opens a sign-in page; approve access there.</p>
${docs}
</main></body></html>`
}
