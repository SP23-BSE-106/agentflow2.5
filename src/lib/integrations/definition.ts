/**
 * Integration SDK — declarative connector definitions (AF-021).
 *
 * Tier-2 apps are data, not code: one `ConnectorDefinition` per app
 * (id, displayName, category, logo slug, credential type, auth, base
 * URL, operations as {method, path template, zod inputSchema}) and ONE
 * generic executor (`adapterFromDefinition`) that interprets them on
 * the existing SSRF-guarded transport. No per-app code is generated
 * and no endpoint is faked: an operation is only listed when its
 * method + path match the provider's real public API, and the
 * parameterized catalog test proves request construction (method +
 * URL + auth) for every entry through the stub transport.
 *
 * Auth kinds stay `oauth2` | `token` (the SDK's two kinds). How the
 * token travels is the definition's `placement`: a header (default
 * `Authorization: Bearer <token>`, or a provider header such as
 * `X-Figma-Token` / `Api-Key` with an empty prefix) or a query param
 * (e.g. `api_key`, `appid`). `extraHeaders` / `extraQuery` carry
 * provider headers/params whose values are `{field}` templates
 * resolved from the credential fields, or literals.
 */

import { z } from 'zod'

import { IntegrationError } from './errors'
import { callJson, getDefaultTransport, withRetry } from './transport'
import { validateIntegrationCredentialFields } from './credentials'
import { validateOperationInput } from './validate'
import type {
  IntegrationAdapter,
  IntegrationAuthKind,
  IntegrationCallContext,
  IntegrationResult,
} from './types'
import { requireCredentialField } from './adapters/shared'

export type DefinitionAuth = {
  kind: Exclude<IntegrationAuthKind, 'smtp'>
  /** Credential field holding the token/key. */
  field: string
  /** Where the credential travels: a header, a query parameter, or
   *  'none' (the credential travels only via `bodyCredentials`, e.g.
   *  Plaid's client_id/secret in the JSON body). */
  placement: 'header' | 'query' | 'none'
  /** Header name for placement 'header' (default 'Authorization'). */
  header?: string
  /** Prefix before the token in that header, e.g. 'Bearer' (default
   *  'Bearer' for Authorization, '' for provider headers). */
  prefix?: string
  /** Query parameter name for placement 'query' (default 'api_key'). */
  param?: string
  /** Extra headers: values are `{field}` templates resolved from the
   *  credential fields, or literals (e.g. '2023-06-01'). */
  extraHeaders?: Record<string, string>
  /** Extra query params, same `{field}` templating. */
  extraQuery?: Record<string, string>
  /** OAuth2 scopes the provider needs (kind 'oauth2' only). */
  scopes?: string[]
}

export type DefinitionOperation = {
  name: string
  displayName: string
  description: string
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  /** Path template, e.g. '/repos/{owner}/{repo}'. Placeholders resolve
   *  from the validated input first, then from credential fields. */
  path: string
  inputSchema: z.ZodTypeAny
  /** Input fields sent as query params (GET). Use `queryMap` to rename
   *  an input field to the provider's parameter name. */
  query?: string[]
  /** Input field -> provider query parameter name. */
  queryMap?: Record<string, string>
  /** Query params always sent with this operation. */
  fixedQuery?: Record<string, string>
  /** Input fields sent as the request body (non-GET). 'all' (the
   *  default) sends every validated field not used in the path. */
  body?: string[] | 'all'
  /** When set, the request body IS this input field's value (an object
   *  or array), sent as JSON — for APIs whose body is one value, e.g.
   *  a row array. Incompatible with bodyFormat 'form'. */
  bodyField?: string
  /** Body encoding: 'json' (default) or 'form' (application/x-www-form-urlencoded). */
  bodyFormat?: 'json' | 'form'
  /** Credential field names merged into a JSON body (APIs that need
   *  key material in the body, e.g. Plaid's client_id/secret). */
  bodyCredentials?: string[]
  /** The operation pages through results (list operations). */
  paginated?: boolean
  /** The operation registers or sends through a webhook. */
  webhook?: boolean
  outputSchema?: z.ZodTypeAny
}

export type ConnectorDefinition = {
  id: string
  displayName: string
  category: string
  /** Simple Icons slug — the logo file is `public/integrations/<slug>.svg`. */
  logoSlug: string
  credentialType: string
  auth: DefinitionAuth
  /** Scheme + host (and any fixed base path) of the provider's API. */
  baseUrl: string
  /** When set, the base URL comes from this credential field instead
   *  (self-hosted / per-instance APIs: Jira, Salesforce, Shopify…). */
  baseUrlField?: string
  webhooks?: boolean
  maxRetries?: number
  operations: DefinitionOperation[]
}

/** Structural validation of a definition (no network, no secrets).
 *  Returns the issues; an empty list means the definition is valid. */
export function validateConnectorDefinition(def: ConnectorDefinition): string[] {
  const issues: string[] = []
  const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
  if (!nonEmpty(def.id)) issues.push('id must be a non-empty string')
  if (!nonEmpty(def.displayName)) issues.push('displayName must be a non-empty string')
  if (!nonEmpty(def.category)) issues.push('category must be a non-empty string')
  if (!nonEmpty(def.logoSlug) || !/^[a-z0-9][a-z0-9-]*$/.test(def.logoSlug)) {
    issues.push('logoSlug must be a lowercase slug (letters, digits, hyphens)')
  }
  if (!nonEmpty(def.credentialType)) issues.push('credentialType must be a non-empty string')
  if (!def.auth || (def.auth.kind !== 'oauth2' && def.auth.kind !== 'token')) {
    issues.push('auth.kind must be oauth2 or token')
  }
  if (def.auth && !nonEmpty(def.auth.field)) issues.push('auth.field must be a non-empty string')
  if (def.auth && def.auth.placement !== 'header' && def.auth.placement !== 'query' && def.auth.placement !== 'none') {
    issues.push('auth.placement must be header, query, or none')
  }
  if (!nonEmpty(def.baseUrl)) {
    issues.push('baseUrl must be a non-empty string')
  } else {
    try {
      const parsed = new URL(def.baseUrl)
      if (parsed.protocol !== 'https:') issues.push('baseUrl must use https')
    } catch {
      issues.push('baseUrl must be a valid URL')
    }
  }
  if (!Array.isArray(def.operations) || def.operations.length === 0) {
    issues.push('operations must be a non-empty array')
    return issues
  }
  const names = new Set<string>()
  for (const op of def.operations) {
    if (!nonEmpty(op.name)) {
      issues.push('every operation needs a non-empty name')
      continue
    }
    if (names.has(op.name)) issues.push(`duplicate operation name: ${op.name}`)
    names.add(op.name)
    if (!nonEmpty(op.displayName)) issues.push(`operation ${op.name}: displayName must be non-empty`)
    if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(op.method)) {
      issues.push(`operation ${op.name}: method must be GET/POST/PUT/PATCH/DELETE`)
    }
    if (!nonEmpty(op.path) || !op.path.startsWith('/')) {
      issues.push(`operation ${op.name}: path must start with /`)
    }
    if (op.bodyField && op.bodyFormat === 'form') {
      issues.push(`operation ${op.name}: bodyField is incompatible with bodyFormat 'form'`)
    }
    if (!(op.inputSchema instanceof z.ZodType)) {
      issues.push(`operation ${op.name}: inputSchema must be a zod schema`)
    }
  }
  return issues
}

/** Join a base URL and an absolute path without dropping a base path
 *  (unlike `new URL(path, base)`, which does). */
export function joinUrl(baseUrl: string, path: string): string {
  const base = baseUrl.replace(/\/+$/, '')
  return `${base}${path.startsWith('/') ? path : `/${path}`}`
}

function substituteTemplate(
  provider: string,
  template: string,
  values: Record<string, unknown>,
  what: string,
): string {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_match, name: string) => {
    const value = values[name]
    if (typeof value !== 'string' || !value) {
      throw new IntegrationError(provider, 'validation', `${what} template needs a non-empty {${name}}.`)
    }
    return value
  })
}

/** Resolve a path template's `{placeholders}` from the validated input
 *  first, then from credential fields (realm/account ids live there). */
function resolvePath(
  provider: string,
  template: string,
  input: Record<string, unknown>,
  credentials: Record<string, unknown>,
): string {
  const missing: string[] = []
  const resolved = template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_match, name: string) => {
    const fromInput = input[name]
    if (fromInput !== undefined && fromInput !== null && String(fromInput) !== '') {
      return encodeURIComponent(String(fromInput))
    }
    const fromCreds = credentials[name]
    if (typeof fromCreds === 'string' && fromCreds) return encodeURIComponent(fromCreds)
    missing.push(name)
    return `{${name}}`
  })
  if (missing.length > 0) {
    throw new IntegrationError(
      provider,
      'validation',
      `Path needs value(s) for: ${missing.map((name) => `{${name}}`).join(', ')}.`,
    )
  }
  return resolved
}

function toStringRecord(obj: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined || value === null) continue
    out[key] = typeof value === 'string' ? value : JSON.stringify(value)
  }
  return out
}

const PAGE_TOKEN_KEYS = ['nextPageToken', 'next_page_token', 'next_cursor', 'cursor']

function extractPageToken(json: unknown): string | undefined {
  if (!json || typeof json !== 'object') return undefined
  const record = json as Record<string, unknown>
  for (const key of PAGE_TOKEN_KEYS) {
    const value = record[key]
    if (typeof value === 'string' && value) return value
  }
  return undefined
}

/** Build a full `IntegrationAdapter` from a declarative definition.
 *  Throws on an invalid definition — a bad definition must fail at
 *  registration, never at first use. */
export function adapterFromDefinition(def: ConnectorDefinition): IntegrationAdapter {
  const issues = validateConnectorDefinition(def)
  if (issues.length > 0) {
    throw new Error(`Invalid connector definition '${def.id}': ${issues.join('; ')}`)
  }
  const provider = def.id
  const operations = def.operations.map((op) => ({
    name: op.name,
    displayName: op.displayName,
    description: op.description,
    inputSchema: op.inputSchema,
    outputSchema: op.outputSchema,
    paginated: op.paginated,
    webhook: op.webhook,
  }))
  return {
    id: def.id,
    displayName: def.displayName,
    logo: `/integrations/${def.logoSlug}.svg`,
    category: def.category,
    credentialType: def.credentialType,
    auth: {
      kind: def.auth.kind,
      header: def.auth.placement === 'header' ? (def.auth.header ?? 'Authorization') : undefined,
      prefix: def.auth.placement === 'header' ? (def.auth.prefix ?? 'Bearer') : undefined,
      scopes: def.auth.scopes,
    },
    baseUrl: def.baseUrl,
    webhooks: def.webhooks ?? false,
    maxRetries: def.maxRetries ?? 3,
    operations,
    validateCredentials(fields) {
      return validateIntegrationCredentialFields(def.credentialType, fields)
    },
    async execute(operation, input, ctx: IntegrationCallContext): Promise<IntegrationResult> {
      const op = def.operations.find((entry) => entry.name === operation)
      if (!op) {
        throw new IntegrationError(provider, 'validation', `${def.displayName} has no operation named "${operation}".`)
      }
      const validated = validateOperationInput(
        { name: op.name, displayName: op.displayName, description: op.description, inputSchema: op.inputSchema },
        input,
      )
      if (!validated.ok) {
        throw new IntegrationError(provider, 'validation', `${def.displayName} ${operation}: ${validated.issues.join('; ')}`)
      }
      const data = validated.data
      const credentials = ctx.credentials
      const baseUrl = def.baseUrlField
        ? requireCredentialField(provider, credentials, def.baseUrlField, 'base URL')
        : def.baseUrl
      const path = resolvePath(provider, op.path, data, credentials)
      const query: Record<string, string | number | undefined> = { ...(op.fixedQuery ?? {}) }
      if (op.method === 'GET') {
        for (const field of op.query ?? []) {
          const value = data[field]
          if (value !== undefined && value !== null && value !== '') {
            query[op.queryMap?.[field] ?? field] = String(value)
          }
        }
      }
      const headers: Record<string, string> = {}
      if (def.auth.placement !== 'none') {
        const token = requireCredentialField(provider, credentials, def.auth.field, 'credential')
        if (def.auth.placement === 'header') {
          const header = def.auth.header ?? 'Authorization'
          const prefix = def.auth.prefix ?? 'Bearer'
          headers[header] = prefix ? `${prefix} ${token}` : token
        } else {
          query[def.auth.param ?? 'api_key'] = token
        }
      }
      for (const [name, template] of Object.entries(def.auth.extraHeaders ?? {})) {
        headers[name] = substituteTemplate(provider, template, credentials, `Header ${name}`)
      }
      for (const [name, template] of Object.entries(def.auth.extraQuery ?? {})) {
        query[name] = substituteTemplate(provider, template, credentials, `Query param ${name}`)
      }
      let body: string | undefined
      if (op.method !== 'GET') {
        if (op.bodyField) {
          // The body IS this field's value: an array stays an array
          // (credential fields cannot join an array); an object takes
          // the bodyCredentials merged into it.
          const value = data[op.bodyField]
          if (Array.isArray(value)) {
            headers['Content-Type'] = 'application/json'
            body = JSON.stringify(value)
          } else {
            const bodyObj: Record<string, unknown> =
              value && typeof value === 'object' ? { ...(value as Record<string, unknown>) } : {}
            for (const field of op.bodyCredentials ?? []) {
              const credentialValue = credentials[field]
              if (typeof credentialValue === 'string' && credentialValue) bodyObj[field] = credentialValue
            }
            headers['Content-Type'] = 'application/json'
            body = JSON.stringify(bodyObj)
          }
        } else {
          const pathParams = new Set([...op.path.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((match) => match[1]))
          const bodyObj: Record<string, unknown> = {}
          const fields =
            op.body === 'all' || !op.body
              ? Object.keys(data).filter((key) => !pathParams.has(key))
              : op.body
          for (const field of fields) {
            if (data[field] !== undefined) bodyObj[field] = data[field]
          }
          for (const field of op.bodyCredentials ?? []) {
            const value = credentials[field]
            if (typeof value === 'string' && value) bodyObj[field] = value
          }
          if (op.bodyFormat === 'form') {
            headers['Content-Type'] = 'application/x-www-form-urlencoded'
            body = new URLSearchParams(toStringRecord(bodyObj)).toString()
          } else {
            headers['Content-Type'] = 'application/json'
            body = JSON.stringify(bodyObj)
          }
        }
      }
      const url = new URL(joinUrl(baseUrl, path))
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== '') url.searchParams.set(key, String(value))
      }
      const transport = ctx.transport ?? getDefaultTransport()
      const result = await withRetry(
        () => callJson(provider, transport, { method: op.method, url: url.toString(), headers, body }),
        { maxRetries: ctx.maxRetries ?? def.maxRetries ?? 3, baseMs: ctx.retryBaseMs ?? 200 },
      )
      if (op.outputSchema) {
        const parsed = op.outputSchema.safeParse(result.json)
        if (!parsed.success) {
          throw new IntegrationError(
            provider,
            'provider',
            `${def.displayName} ${operation} returned an unexpected shape.`,
          )
        }
      }
      return { data: result.json, nextPageToken: extractPageToken(result.json) }
    },
    // No refreshCredentials / revokeCredentials: token-kind credentials
    // do not refresh, and revocation is provider-specific. The route
    // answers 501 for refresh, honestly, and disconnect still deletes
    // the stored row.
  }
}
