import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseTenants, defaultInstructions } from '../../src/tenants.mjs'

test('a string entry becomes a tenant named after its slug', () => {
  const r = parseTenants({ tenants: JSON.stringify({ acme: 'https://crm.acme.test' }) })
  assert.equal(r.acme.slug, 'acme')
  assert.equal(r.acme.origin, 'https://crm.acme.test')
  assert.equal(r.acme.name, 'acme')
  assert.equal(r.acme.logoUrl, undefined)
  assert.equal(r.acme.accent, undefined)
})

test('an object entry keeps its branding', () => {
  const r = parseTenants({
    tenants: JSON.stringify({ acme: { origin: 'https://crm.acme.test', name: 'Acme Co', instructions: 'Be nice', docsUrl: 'https://docs.acme.test', logoUrl: 'https://acme.test/l.png', accent: '#AbCdEf' } }),
  })
  assert.deepEqual(r.acme, {
    slug: 'acme', origin: 'https://crm.acme.test', name: 'Acme Co', instructions: 'Be nice',
    docsUrl: 'https://docs.acme.test', logoUrl: 'https://acme.test/l.png', accent: '#AbCdEf',
  })
})

test('object entry without a name falls back to the slug', () => {
  const r = parseTenants({ tenants: JSON.stringify({ foo: { origin: 'https://x.test' } }) })
  assert.equal(r.foo.name, 'foo')
})

test('one trailing slash is stripped from the origin', () => {
  const r = parseTenants({ tenants: JSON.stringify({ a: 'https://x.test/', b: { origin: 'https://y.test/' } }) })
  assert.equal(r.a.origin, 'https://x.test')
  assert.equal(r.b.origin, 'https://y.test')
})

test('invalid accent colours are ignored', () => {
  for (const accent of ['red', '#fff', '#12345g', '123456', '#1234567', 42]) {
    const r = parseTenants({ tenants: JSON.stringify({ a: { origin: 'https://x.test', accent } }) })
    assert.equal(r.a.accent, undefined, String(accent))
  }
})

test('non-https logos are ignored', () => {
  for (const logoUrl of ['http://x.test/l.png', 'javascript:alert(1)', '//x.test/l.png', 7]) {
    const r = parseTenants({ tenants: JSON.stringify({ a: { origin: 'https://x.test', logoUrl } }) })
    assert.equal(r.a.logoUrl, undefined, String(logoUrl))
  }
})

test('OPS_API_URL becomes the default tenant, and TENANTS may add or override', () => {
  const only = parseTenants({ defaultUrl: 'https://crm.test/' })
  assert.deepEqual(Object.keys(only), ['default'])
  assert.equal(only.default.origin, 'https://crm.test')

  const both = parseTenants({ defaultUrl: 'https://crm.test', tenants: JSON.stringify({ acme: 'https://a.test' }) })
  assert.deepEqual(Object.keys(both).sort(), ['acme', 'default'])

  const overridden = parseTenants({ defaultUrl: 'https://crm.test', tenants: JSON.stringify({ default: 'https://other.test' }) })
  assert.equal(overridden.default.origin, 'https://other.test')
})

test('an entry without an origin throws', () => {
  assert.throws(() => parseTenants({ tenants: JSON.stringify({ a: {} }) }), /Tenant "a" needs an origin/u)
  assert.throws(() => parseTenants({ tenants: JSON.stringify({ a: { origin: 5 } }) }), /needs an origin/u)
  assert.throws(() => parseTenants({ tenants: JSON.stringify({ a: null }) }), /needs an origin/u)
})

test('an empty registry throws', () => {
  assert.throws(() => parseTenants({}), /No tenants configured/u)
  assert.throws(() => parseTenants({ tenants: '{}' }), /No tenants configured/u)
})

test('default instructions name the tenant and the confirmation rule', () => {
  const text = defaultInstructions({ name: 'Acme' })
  assert.match(text, /Acme's CRM/u)
  assert.match(text, /confirmed: true/u)
})
