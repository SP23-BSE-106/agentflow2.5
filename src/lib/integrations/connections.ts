/**
 * Integration SDK — connection status (AF-011).
 *
 * One user's connection to a provider is one saved credential row of
 * the adapter's type. Status answers never carry key material — only
 * whether a credential exists and which stored row it is.
 *
 * OAuth honesty: `oauthFlowAvailable` is true only when the platform
 * actually has an OAuth app configured (GOOGLE_CLIENT_ID set) for a
 * Google adapter. Otherwise users connect by saving their own token
 * (BYOK, same as stored provider keys) and the status says so — a
 * redirect-based OAuth flow is never faked.
 */

import { listCredentials } from '@/lib/credentials/store'
import type { IntegrationAdapter, IntegrationConnectionStatus } from './types'

/** The user's most recent credential row of a type, or null. */
export async function findProviderCredential(
  userId: string,
  credentialType: string,
): Promise<{ id: string; name: string } | null> {
  const rows = await listCredentials(userId)
  const row = rows.find((entry) => entry.type === credentialType)
  return row ? { id: row.id, name: row.name } : null
}

function oauthFlowAvailable(adapter: IntegrationAdapter): boolean {
  if (adapter.auth.kind !== 'oauth2') return false
  // Google OAuth app: only when the platform itself has a client id.
  // No client id configured means no authorization-code flow exists.
  return Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_ID.trim())
}

export async function buildConnectionStatus(
  adapter: IntegrationAdapter,
  userId: string | null,
): Promise<IntegrationConnectionStatus> {
  const credential = userId ? await findProviderCredential(userId, adapter.credentialType) : null
  return {
    id: adapter.id,
    displayName: adapter.displayName,
    logo: adapter.logo,
    category: adapter.category,
    connected: credential !== null,
    credentialId: credential?.id ?? null,
    credentialName: credential?.name ?? null,
    credentialType: adapter.credentialType,
    oauthFlowAvailable: oauthFlowAvailable(adapter),
    operations: adapter.operations.map((op) => op.name),
    webhooks: adapter.webhooks,
  }
}
