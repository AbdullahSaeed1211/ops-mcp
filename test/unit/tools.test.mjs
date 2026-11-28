import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildTools, callTool } from '../../src/tools.mjs'
import { createFakeCrm, openapiDoc, text } from './fake-crm.mjs'

const tools = buildTools(openapiDoc())

test('operations become tools with sanitised names and descriptions', () => {
  const t = tools.get('tasks_list')
  assert.ok(t)
  assert.match(t.description, /List tasks \[GET \/api\/v1\/tasks\]/u)
  assert.equal(t.annotations.readOnlyHint, true)
  assert.equal(tools.get('tasks_create').annotations.readOnlyHint, false)
})

test('required path parameters and the body are required in the schema', () => {
  const get = tools.get('tasks_get').inputSchema
  assert.deepEqual(get.required, ['id'])
  assert.equal(get.properties.id.type, 'string')
  const create = tools.get('tasks_create').inputSchema
  assert.deepEqual(create.required, ['body'])
  assert.equal(create.properties.body.description, 'JSON request body')
  assert.equal(tools.get('tasks_list').inputSchema.required, undefined)
})

test('DELETE, email_send and sms_send require confirmed', () => {
  for (const name of ['tasks_delete', 'email_send', 'sms_send']) {
    const t = tools.get(name)
    assert.ok(t.inputSchema.required.includes('confirmed'), name)
    assert.equal(t.inputSchema.properties.confirmed.type, 'boolean')
    assert.equal(t.meta.needsConfirm, true)
  }
  assert.equal(tools.get('tasks_delete').annotations.destructiveHint, true)
  assert.equal(tools.get('tasks_create').meta.needsConfirm, false)
})

test('operations the gateway never exposes are blocked', () => {
  const ids = ['files.upload', 'files.download', 'demo.status', 'demo.purge', 'voice.numbers.purchase', 'voice.numbers.release', 'voice.numbers.update', 'voice.settings.update', 'voice.session', 'voice.session.stop', 'voice.calls.create', 'voice.calls.action']
  const paths = Object.fromEntries(ids.map((id, i) => [`/api/v1/x${i}`, { post: { operationId: id } }]))
  paths['/api/v1/ok'] = { get: { operationId: 'ok.list' } }
  const built = buildTools({ paths })
  assert.deepEqual([...built.keys()], ['ok_list'])
  for (const name of ['voice_calls_create', 'files_upload', 'demo_purge']) assert.equal(tools.has(name), false)
})

test('operations without an id are skipped', () => {
  assert.equal(buildTools({ paths: { '/a': { get: {} } } }).size, 0)
})

test('callTool refuses a gated call without confirmed and makes no request', async () => {
  const crm = createFakeCrm({ tasks: [{ id: 't1', title: 'x' }] })
  for (const args of [{ id: 't1' }, { id: 't1', confirmed: false }, { id: 't1', confirmed: 'true' }]) {
    const r = await callTool(tools.get('tasks_delete'), args, { baseUrl: crm.origin, token: 'ops_t', fetchImpl: crm.fetch })
    assert.equal(r.isError, true)
    assert.match(text(r), /confirmed: true/u)
  }
  assert.equal(crm.requests.length, 0)
})

test('callTool with confirmed sends the request, encoding path parameters', async () => {
  const crm = createFakeCrm()
  crm.override('DELETE', /^\/tasks\//u, () => ({ status: 200, body: { ok: true, data: { deleted: true } } }))
  const r = await callTool(tools.get('tasks_delete'), { id: 'a/b c', confirmed: true }, { baseUrl: crm.origin, token: 'ops_t', fetchImpl: crm.fetch })
  assert.equal(r.isError, undefined)
  assert.equal(crm.requests[0].method, 'DELETE')
  assert.equal(crm.requests[0].url, `${crm.origin}/api/v1/tasks/a%2Fb%20c`)
  assert.equal(crm.requests[0].headers.authorization, 'Bearer ops_t')
})

test('query parameters are sent and empty ones skipped; body is JSON', async () => {
  const crm = createFakeCrm()
  await callTool(tools.get('tasks_list'), { limit: 5 }, { baseUrl: crm.origin, token: 't', fetchImpl: crm.fetch })
  assert.deepEqual(crm.requests[0].query, { limit: '5' })
  await callTool(tools.get('tasks_list'), { limit: null }, { baseUrl: crm.origin, token: 't', fetchImpl: crm.fetch })
  assert.deepEqual(crm.requests[1].query, {})
  const r = await callTool(tools.get('tasks_create'), { body: { title: 'Hi' } }, { baseUrl: crm.origin, token: 't', fetchImpl: crm.fetch })
  assert.equal(crm.requests[2].headers['content-type'], 'application/json')
  assert.deepEqual(crm.requests[2].body, { title: 'Hi' })
  assert.equal(JSON.parse(text(r)).data.title, 'Hi')
})

test('a missing path parameter is reported without a request', async () => {
  const crm = createFakeCrm()
  const r = await callTool(tools.get('tasks_get'), {}, { baseUrl: crm.origin, token: 't', fetchImpl: crm.fetch })
  assert.equal(r.isError, true)
  assert.match(text(r), /Missing path parameter/u)
  assert.equal(crm.requests.length, 0)
})

test('a non-2xx answer becomes an error with the status', async () => {
  const crm = createFakeCrm()
  const r = await callTool(tools.get('tasks_get'), { id: 'nope' }, { baseUrl: crm.origin, token: 't', fetchImpl: crm.fetch })
  assert.equal(r.isError, true)
  assert.match(text(r), /^HTTP 404: /u)
})
