import { test } from 'node:test'
import assert from 'node:assert/strict'
import { connectPage } from '../../src/connect-page.mjs'

const brand = { slug: 'a', name: 'Acme' }

test('the page shows the brand name and the MCP URL', () => {
  const html = connectPage({ brand, mcpUrl: 'https://gw.test/t/a/mcp' })
  assert.match(html, /<h1>Connect to Acme<\/h1>/u)
  assert.match(html, /<code class="url">https:\/\/gw\.test\/t\/a\/mcp<\/code>/u)
  assert.match(html, /claude mcp add --transport http crm https:\/\/gw\.test\/t\/a\/mcp/u)
})

test('markup in the brand name and URL is escaped', () => {
  const html = connectPage({ brand: { ...brand, name: '<b>Acme</b> & "co"' }, mcpUrl: 'https://gw.test/?a=1&b="2"' })
  assert.ok(!html.includes('<b>Acme</b>'))
  assert.ok(html.includes('&lt;b&gt;Acme&lt;/b&gt; &amp; &quot;co&quot;'))
  assert.ok(html.includes('a=1&amp;b=&quot;2&quot;'))
})

test('accent defaults, and a logo and docs link appear only when given', () => {
  const plain = connectPage({ brand, mcpUrl: 'https://gw.test/mcp' })
  assert.match(plain, /--accent:#2563eb/u)
  assert.ok(!plain.includes('<img'))
  assert.ok(!plain.includes('Documentation'))
  const rich = connectPage({ brand: { ...brand, accent: '#ff0000', logoUrl: 'https://x.test/l.png', docsUrl: 'https://x.test/docs' }, mcpUrl: 'https://gw.test/mcp' })
  assert.match(rich, /--accent:#ff0000/u)
  assert.match(rich, /<img src="https:\/\/x\.test\/l\.png"/u)
  assert.match(rich, /<a href="https:\/\/x\.test\/docs">Documentation<\/a>/u)
})

test('a non-https docs link is not rendered', () => {
  const html = connectPage({ brand: { ...brand, docsUrl: 'http://x.test/docs' }, mcpUrl: 'https://gw.test/mcp' })
  assert.ok(!html.includes('Documentation'))
})
