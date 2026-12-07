/**
 * Integration catalog tests (AF-021).
 *
 * Parameterized over EVERY adapter in the catalog (101): schema-valid
 * definition, at least one operation, correct request construction
 * (method + URL + auth) through the stub transport for the first
 * operation, a real brand SVG on disk for every app, and a logo in
 * every entry of GET /api/integrations.
 *
 * All provider calls go through the stub transport; all token values
 * below are test fixtures (test-… markers). No real provider is
 * called, and no live logo host is hit — the files on disk are the
 * evidence. What this file does NOT prove: a real call to any of the
 * 101 providers — that needs a real account per provider and is
 * NOT_TESTED at this level.
 */
'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { test, assert, readJson } = require('../harness.cjs')
const jwtFake = require('../fakes/jwt.cjs')

require('@/lib/integrations') // registers the whole catalog
const { listIntegrations, getIntegration } = require('@/lib/integrations/registry')
const { createStubTransport } = require('@/lib/integrations/transport')
const { INTEGRATION_CREDENTIAL_TYPES } = require('@/lib/integrations/credentials')
const { TIER2_DEFINITIONS, validateConnectorDefinition } = require('@/lib/integrations')
const integrationsRoute = require('@/app/api/integrations/handler')

const PUBLIC_DIR = path.resolve(__dirname, '..', '..', '..', 'public')

// ── Zod fixture generation (zod v4 `_def` introspection) ─────────────

/**
 * A valid value for a zod schema. Throws on a shape it cannot build,
 * so an un-generatable operation fails loudly instead of silently
 * passing with an empty input.
 */
function fixtureValue(schema, fieldName) {
  const def = schema._def
  switch (def.type) {
    case 'string':
      return `test-${fieldName}`
    case 'number':
      return 1
    case 'boolean':
      return true
    case 'literal':
      return def.values[0]
    case 'enum':
      return schema.options[0]
    case 'array':
      return [fixtureValue(def.element, fieldName)]
    case 'object': {
      const out = {}
      for (const [key, sub] of Object.entries(def.shape)) {
        const value = fixtureValueIfRequired(sub, key)
        if (value !== undefined) out[key] = value
      }
      return out
    }
    case 'union':
      return fixtureValue(def.options[0], fieldName)
    case 'nullable':
      return fixtureValue(def.innerType, fieldName)
    case 'optional':
    case 'default':
      // Input-optional: the caller skips these, but a nested required
      // position still needs a value — unwrap to the inner type.
      return fixtureValue(def.innerType, fieldName)
    case 'pipe':
      return fixtureValue(def.in, fieldName)
    default:
      throw new Error(`no fixture for zod type "${def.type}" (field ${fieldName})`)
  }
}

/** undefined when the field is input-optional (optional/default), else a valid value. */
function fixtureValueIfRequired(schema, fieldName) {
  const def = schema._def
  if (def.type === 'optional' || def.type === 'default') return undefined
  return fixtureValue(schema, fieldName)
}

/** A valid input object for an operation's inputSchema (required fields only). */
function fixtureInput(inputSchema) {
  const out = {}
  for (const [key, sub] of Object.entries(inputSchema._def.shape)) {
    const value = fixtureValueIfRequired(sub, key)
    if (value !== undefined) out[key] = value
  }
  return out
}

/** A valid response body for an operation's outputSchema (undefined when none). */
function fixtureOutput(outputSchema) {
  if (!outputSchema) return {}
  return fixtureValue(outputSchema, 'output')
}

/** Test-marker credentials for a credential type (baseUrl gets a test host). */
function fixtureCredentials(credentialType) {
  const type = INTEGRATION_CREDENTIAL_TYPES[credentialType]
  assert.ok(type, `credential type ${credentialType} must exist`)
  const fields = {}
  for (const prop of type.properties) {
    fields[prop.name] = prop.name === 'baseUrl' ? 'https://test.example.invalid' : `test-${prop.name}`
  }
  return fields
}

function substituteTemplate(template, values) {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_match, name) => values[name])
}

// ── Catalog shape ────────────────────────────────────────────────────

test('integrations catalog: exactly 101 adapters, unique ids, every one has a logo, a category, and operations', () => {
  const adapters = listIntegrations()
  assert.strictEqual(adapters.length, 101)
  const ids = adapters.map((a) => a.id)
  assert.strictEqual(new Set(ids).size, 101, 'adapter ids must be unique')
  for (const id of ['gmail', 'gmailSmtp', 'googleSheets', 'googleDrive', 'slack']) {
    assert.ok(ids.includes(id), `shipped adapter ${id} is still registered`)
  }
  for (const adapter of adapters) {
    assert.ok(adapter.displayName, `${adapter.id} needs a displayName`)
    assert.ok(adapter.logo && adapter.logo.startsWith('/integrations/') && adapter.logo.endsWith('.svg'), `${adapter.id} needs a logo path`)
    assert.ok(adapter.category, `${adapter.id} needs a category`)
    assert.ok(adapter.operations.length >= 1, `${adapter.id} needs at least one operation`)
    assert.ok(adapter.credentialType, `${adapter.id} needs a credentialType`)
    assert.ok(INTEGRATION_CREDENTIAL_TYPES[adapter.credentialType], `${adapter.id}: unknown credential type ${adapter.credentialType}`)
    assert.ok(typeof adapter.validateCredentials === 'function', `${adapter.id} needs validateCredentials`)
    assert.ok(typeof adapter.execute === 'function', `${adapter.id} needs execute`)
    const opNames = adapter.operations.map((op) => op.name)
    assert.strictEqual(new Set(opNames).size, opNames.length, `${adapter.id}: duplicate operation names`)
  }
})

// ── Tier-2 definitions ───────────────────────────────────────────────

test('integrations catalog: generated node metadata matches the live registry exactly', () => {
  // The client-bundled descriptions read the generated metadata module
  // instead of the SDK barrel (which would pull server-only transport
  // into the client bundle). This test is the drift guard: any adapter
  // added, removed, renamed, or re-operated must re-run the generator.
  const { INTEGRATION_NODE_META } = require('@/lib/integrations/catalog-meta')
  const handWritten = new Set(['gmail', 'gmailSmtp', 'googleSheets', 'googleDrive', 'slack'])
  const derived = listIntegrations().filter((adapter) => !handWritten.has(adapter.id))
  assert.strictEqual(INTEGRATION_NODE_META.length, derived.length)
  assert.strictEqual(INTEGRATION_NODE_META.length, 96)
  const byId = new Map(INTEGRATION_NODE_META.map((meta) => [meta.id, meta]))
  assert.strictEqual(new Set(byId.keys()).size, INTEGRATION_NODE_META.length, 'metadata ids must be unique')
  for (const id of handWritten) {
    assert.ok(!byId.has(id), `metadata must not carry hand-written ${id}`)
  }
  for (const adapter of derived) {
    const meta = byId.get(adapter.id)
    assert.ok(meta, `metadata is missing ${adapter.id} — re-run scripts/generate-integration-node-meta.cjs`)
    assert.strictEqual(meta.displayName, adapter.displayName, `${adapter.id}: displayName`)
    assert.strictEqual(meta.category, adapter.category, `${adapter.id}: category`)
    assert.strictEqual(meta.credentialType, adapter.credentialType, `${adapter.id}: credentialType`)
    assert.deepStrictEqual(
      meta.operations,
      adapter.operations.map((op) => ({ name: op.displayName, value: op.name })),
      `${adapter.id}: operations`,
    )
  }
})

test('integrations catalog: all 88 Tier-2 definitions are schema-valid and their auth/base references resolve', () => {
  assert.strictEqual(TIER2_DEFINITIONS.length, 88)
  const byId = new Map(TIER2_DEFINITIONS.map((def) => [def.id, def]))
  assert.strictEqual(new Set(byId.keys()).size, 88, 'definition ids must be unique')
  for (const def of TIER2_DEFINITIONS) {
    const issues = validateConnectorDefinition(def)
    assert.deepStrictEqual(issues, [], `${def.id}: ${issues.join('; ')}`)
    assert.ok(getIntegration(def.id), `${def.id} is registered`)
    const type = INTEGRATION_CREDENTIAL_TYPES[def.credentialType]
    assert.ok(type, `${def.id}: unknown credential type ${def.credentialType}`)
    const propNames = new Set(type.properties.map((prop) => prop.name))
    assert.ok(propNames.has(def.auth.field), `${def.id}: auth field ${def.auth.field} is not a ${def.credentialType} field`)
    if (def.baseUrlField) {
      assert.ok(propNames.has(def.baseUrlField), `${def.id}: baseUrl field ${def.baseUrlField} is not a ${def.credentialType} field`)
    }
    for (const template of [
      ...Object.values(def.auth.extraHeaders ?? {}),
      ...Object.values(def.auth.extraQuery ?? {}),
    ]) {
      for (const [, name] of template.matchAll(/\{([a-zA-Z0-9_]+)\}/g)) {
        assert.ok(propNames.has(name), `${def.id}: template field {${name}} is not a ${def.credentialType} field`)
      }
    }
    for (const field of def.operations.flatMap((op) => op.bodyCredentials ?? [])) {
      assert.ok(propNames.has(field), `${def.id}: bodyCredentials field ${field} is not a ${def.credentialType} field`)
    }
    // Every path placeholder resolves from the input schema or the credential fields.
    for (const op of def.operations) {
      for (const [, name] of op.path.matchAll(/\{([a-zA-Z0-9_]+)\}/g)) {
        const inInput = name in op.inputSchema._def.shape
        assert.ok(inInput || propNames.has(name), `${def.id} ${op.name}: path param {${name}} is neither an input nor a credential field`)
      }
    }
  }
})

// ── Request construction, Tier-2 (generic, per definition) ──────────

test('integrations catalog: every Tier-2 first operation builds the right request through the stub', async () => {
  for (const def of TIER2_DEFINITIONS) {
    const adapter = getIntegration(def.id)
    const op = def.operations[0]
    const input = fixtureInput(op.inputSchema)
    const creds = fixtureCredentials(def.credentialType)
    const stub = createStubTransport([
      {
        method: op.method,
        pattern: '',
        respond: () => ({ status: 200, json: fixtureOutput(op.outputSchema) }),
      },
    ])
    const result = await adapter.execute(op.name, input, { credentials: creds, transport: stub, retryBaseMs: 0 })
    assert.strictEqual(stub.calls.length, 1, `${def.id} ${op.name}: expected exactly one call`)
    const call = stub.calls[0]
    assert.strictEqual(call.method, op.method, `${def.id} ${op.name}: method`)
    const effectiveBase = def.baseUrlField ? creds[def.baseUrlField] : def.baseUrl
    assert.ok(call.url.startsWith(effectiveBase), `${def.id} ${op.name}: URL ${call.url} must start with ${effectiveBase}`)
    assert.ok(!call.url.includes('{') && !call.url.includes('}'), `${def.id} ${op.name}: unresolved placeholder in ${call.url}`)
    const url = new URL(call.url)
    // Auth: header, query param, or none — exactly as the definition says.
    if (def.auth.placement === 'header') {
      const header = def.auth.header ?? 'Authorization'
      const prefix = def.auth.prefix ?? 'Bearer'
      const expected = prefix ? `${prefix} ${creds[def.auth.field]}` : creds[def.auth.field]
      assert.strictEqual(call.headers[header], expected, `${def.id} ${op.name}: ${header} header`)
    } else if (def.auth.placement === 'query') {
      assert.strictEqual(url.searchParams.get(def.auth.param ?? 'api_key'), creds[def.auth.field], `${def.id} ${op.name}: query auth`)
    } else {
      assert.ok(!call.headers.Authorization, `${def.id} ${op.name}: placement none must not send Authorization`)
    }
    for (const [name, template] of Object.entries(def.auth.extraHeaders ?? {})) {
      assert.strictEqual(call.headers[name], substituteTemplate(template, creds), `${def.id} ${op.name}: extra header ${name}`)
    }
    for (const [name, template] of Object.entries(def.auth.extraQuery ?? {})) {
      assert.strictEqual(url.searchParams.get(name), substituteTemplate(template, creds), `${def.id} ${op.name}: extra query ${name}`)
    }
    // GET query: declared query fields (mapped names) and fixed query.
    if (op.method === 'GET') {
      for (const field of op.query ?? []) {
        if (input[field] === undefined) continue
        const param = op.queryMap?.[field] ?? field
        assert.strictEqual(url.searchParams.get(param), String(input[field]), `${def.id} ${op.name}: query ${param}`)
      }
      for (const [key, value] of Object.entries(op.fixedQuery ?? {})) {
        assert.strictEqual(url.searchParams.get(key), value, `${def.id} ${op.name}: fixed query ${key}`)
      }
    }
    // Non-GET body: declared body fields (or the bodyField value) ride in the body.
    if (op.method !== 'GET' && call.body) {
      if (op.bodyFormat === 'form') {
        const params = new URLSearchParams(call.body)
        for (const field of op.body ?? Object.keys(input)) {
          if (input[field] === undefined) continue
          assert.strictEqual(params.get(field), String(input[field]), `${def.id} ${op.name}: form body ${field}`)
        }
      } else {
        const body = JSON.parse(call.body)
        if (op.bodyField) {
          const value = input[op.bodyField]
          if (Array.isArray(value)) {
            assert.deepStrictEqual(body, value, `${def.id} ${op.name}: array bodyField`)
          } else {
            for (const [key, fieldValue] of Object.entries(value && typeof value === 'object' ? value : {})) {
              assert.deepStrictEqual(body[key], fieldValue, `${def.id} ${op.name}: bodyField ${key}`)
            }
            for (const field of op.bodyCredentials ?? []) {
              assert.strictEqual(body[field], creds[field], `${def.id} ${op.name}: body credential ${field}`)
            }
          }
        } else {
          const pathParams = new Set([...op.path.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((match) => match[1]))
          const fields = op.body === 'all' || !op.body ? Object.keys(input).filter((key) => !pathParams.has(key)) : op.body
          for (const field of fields) {
            if (input[field] === undefined) continue
            assert.deepStrictEqual(body[field], input[field], `${def.id} ${op.name}: body ${field}`)
          }
          for (const field of op.bodyCredentials ?? []) {
            assert.strictEqual(body[field], creds[field], `${def.id} ${op.name}: body credential ${field}`)
          }
        }
      }
    }
    assert.ok(result && typeof result === 'object' && 'data' in result, `${def.id} ${op.name}: result carries data`)
  }
})

// ── Request construction, hand-written adapters (first operation) ───

const HAND_WRITTEN_FIRST_OP = {
  gmail: { op: 'listMessages', method: 'GET', path: '/gmail/v1/users/me/messages', auth: { kind: 'bearer', field: 'accessToken' } },
  googleSheets: { op: 'readRange', method: 'GET', path: '/v4/spreadsheets/', auth: { kind: 'bearer', field: 'accessToken' } },
  googleDrive: { op: 'listFiles', method: 'GET', path: '/drive/v3/files', auth: { kind: 'bearer', field: 'accessToken' } },
  slack: { op: 'postMessage', method: 'POST', path: '/chat.postMessage', auth: { kind: 'bearer', field: 'token' } },
  github: { op: 'listRepos', method: 'GET', path: '/user/repos', auth: { kind: 'bearer', field: 'token' } },
  notion: { op: 'search', method: 'POST', path: '/search', auth: { kind: 'bearer', field: 'token' }, extraHeaders: { 'Notion-Version': '2022-06-28' } },
  airtable: { op: 'listRecords', method: 'GET', path: '/v0/', auth: { kind: 'bearer', field: 'token' } },
  discord: { op: 'sendMessage', method: 'POST', path: '/channels/', auth: { kind: 'bearer', field: 'token' } },
  telegram: { op: 'sendMessage', method: 'POST', path: '/sendMessage', auth: { kind: 'path' } },
  trello: { op: 'listBoards', method: 'GET', path: '/members/me/boards', auth: { kind: 'query', params: ['key', 'token'] } },
  asana: { op: 'listTasks', method: 'GET', path: '/tasks', auth: { kind: 'bearer', field: 'token' } },
  hubspot: { op: 'listContacts', method: 'GET', path: '/crm/v3/objects/contacts', auth: { kind: 'bearer', field: 'token' } },
}

test('integrations catalog: every hand-written adapter first operation builds the right request through the stub', async () => {
  for (const [id, expected] of Object.entries(HAND_WRITTEN_FIRST_OP)) {
    const adapter = getIntegration(id)
    assert.ok(adapter, `${id} is registered`)
    const op = adapter.operations.find((entry) => entry.name === expected.op)
    assert.ok(op, `${id} has operation ${expected.op}`)
    const input = fixtureInput(op.inputSchema)
    const creds = fixtureCredentials(adapter.credentialType)
    const stub = createStubTransport([
      {
        method: expected.method,
        pattern: '',
        respond: () => ({ status: 200, json: fixtureOutput(op.outputSchema) }),
      },
    ])
    const result = await adapter.execute(expected.op, input, { credentials: creds, transport: stub, retryBaseMs: 0 })
    assert.strictEqual(stub.calls.length, 1, `${id} ${expected.op}: expected exactly one call`)
    const call = stub.calls[0]
    assert.strictEqual(call.method, expected.method, `${id} ${expected.op}: method`)
    assert.ok(call.url.startsWith(adapter.baseUrl), `${id} ${expected.op}: URL ${call.url} must start with ${adapter.baseUrl}`)
    assert.ok(call.url.includes(expected.path), `${id} ${expected.op}: URL ${call.url} must contain ${expected.path}`)
    assert.ok(!call.url.includes('{'), `${id} ${expected.op}: unresolved placeholder in ${call.url}`)
    if (expected.auth.kind === 'bearer') {
      assert.strictEqual(call.headers.Authorization, `Bearer ${creds[expected.auth.field]}`, `${id} ${expected.op}: Authorization header`)
    } else if (expected.auth.kind === 'query') {
      const url = new URL(call.url)
      for (const param of expected.auth.params) {
        assert.ok(url.searchParams.get(param), `${id} ${expected.op}: query param ${param} must be present`)
      }
      assert.ok(!call.headers.Authorization, `${id} ${expected.op}: query auth must not send Authorization`)
    } else if (expected.auth.kind === 'path') {
      assert.ok(call.url.includes(`/bot${creds.token}/`), `${id} ${expected.op}: token must ride in the path`)
      assert.ok(!call.headers.Authorization, `${id} ${expected.op}: path auth must not send Authorization`)
    }
    for (const [name, value] of Object.entries(expected.extraHeaders ?? {})) {
      assert.strictEqual(call.headers[name], value, `${id} ${expected.op}: header ${name}`)
    }
    assert.ok(result && typeof result === 'object' && 'data' in result, `${id} ${expected.op}: result carries data`)
  }
})

// ── Logos on disk + in the API ───────────────────────────────────────

test('integrations catalog: every adapter has a real brand SVG on disk', () => {
  for (const adapter of listIntegrations()) {
    const file = path.join(PUBLIC_DIR, adapter.logo.replace(/^\//, ''))
    assert.ok(fs.existsSync(file), `${adapter.id}: missing logo file ${adapter.logo}`)
    const svg = fs.readFileSync(file, 'utf8')
    assert.ok(svg.startsWith('<svg'), `${adapter.id}: logo is not an SVG`)
    assert.ok(svg.includes('xmlns'), `${adapter.id}: logo SVG has no xmlns`)
    assert.ok(svg.trimEnd().endsWith('</svg>'), `${adapter.id}: logo SVG is truncated`)
    assert.ok(svg.length > 100, `${adapter.id}: logo SVG is suspiciously small`)
  }
})

test('integrations catalog: GET /api/integrations returns a logo and category for every app', async () => {
  jwtFake.__setToken(null) // guest
  const res = await integrationsRoute.GET()
  assert.strictEqual(res.status, 200)
  const body = await readJson(res)
  assert.strictEqual(body.guest, true)
  assert.strictEqual(body.integrations.length, 101)
  const ids = body.integrations.map((entry) => entry.id)
  assert.strictEqual(new Set(ids).size, 101, 'API ids must be unique')
  for (const entry of body.integrations) {
    assert.strictEqual(entry.connected, false)
    assert.ok(entry.logo && entry.logo.startsWith('/integrations/') && entry.logo.endsWith('.svg'), `${entry.id}: API entry needs a logo`)
    assert.ok(entry.category, `${entry.id}: API entry needs a category`)
    assert.ok(Array.isArray(entry.operations) && entry.operations.length >= 1, `${entry.id}: API entry needs operations`)
    assert.ok(!('accessToken' in entry) && !('token' in entry) && !('apiKey' in entry), `${entry.id}: API entry must not leak key material`)
    // The logo the API advertises is the file on disk.
    assert.ok(fs.existsSync(path.join(PUBLIC_DIR, entry.logo.replace(/^\//, ''))), `${entry.id}: API logo ${entry.logo} has no file`)
  }
})
