/**
 * AES-256-GCM symmetric encryption / decryption utility.
 * Used to encrypt user-supplied LLM API keys before storing them in MongoDB.
 *
 * Key derivation (AF-018 — replaces the old bare SHA-256):
 * - v2 (current, what encrypt() writes): scrypt(ENCRYPTION_KEY, salt, 32,
 *   { N: 16384, r: 8, p: 1, maxmem: 64 MiB }) with a fresh 16-byte random
 *   salt per encryption, stored in the payload. Format (hex, colon-joined):
 *   `v2:<salt>:<iv>:<authTag>:<ciphertext>`
 * - v1 (legacy, read-only): key = SHA-256(ENCRYPTION_KEY), format
 *   `iv:authTag:ciphertext`. decrypt() still reads v1 so rows encrypted
 *   before this change keep working; encrypt() never writes v1.
 *
 * Migration (re-entry, no orphaning): every write path in the app calls
 * encrypt(), so any credential re-saved after this change is automatically
 * re-encrypted as v2. Legacy rows decrypt fine until their next save.
 * A bulk migration can call migrateCiphertext() over stored rows.
 * If this deployment ever ran with ENCRYPTION_KEY unset (the old
 * JWT_SECRET fallback), set ENCRYPTION_KEY to the old JWT_SECRET value
 * before deploying — v1 rows decrypt under it, and the next save
 * re-encrypts them as v2. After that, rotate JWT_SECRET.
 *
 * No JWT_SECRET fallback: ENCRYPTION_KEY is required. A JWT-secret
 * compromise must not decrypt stored credentials or BYOK keys.
 *
 * The env var is read at call time, not at module load: several modules
 * import this file at startup (nodeRunner, credentials store), so a
 * load-time read would freeze an empty key whenever the var is set after
 * the first import — the phase0 P0-4 block sets it inside main() and
 * encrypts afterwards, which broke the moment nodeRunner started
 * importing the credentials store.
 */

import crypto from 'crypto'

/** scrypt parameters for v2 derivation (stated here and in the AF-018 report). */
const SCRYPT_N = 16384
const SCRYPT_R = 8
const SCRYPT_P = 1
const SCRYPT_MAXMEM = 64 * 1024 * 1024 // 64 MiB
const SALT_BYTES = 16

function getRawSecret(): string {
  const raw = process.env.ENCRYPTION_KEY || ''
  if (!raw) {
    throw new Error('ENCRYPTION_KEY env var is not set')
  }
  return raw
}

/** Legacy v1 derivation (read-only): a single SHA-256 of the env secret. */
function deriveKeyV1(raw: string): Buffer {
  return crypto.createHash('sha256').update(raw).digest()
}

/** Current v2 derivation: scrypt with the per-value salt stored in the payload. */
function deriveKeyV2(raw: string, salt: Buffer): Buffer {
  return crypto.scryptSync(raw, salt, 32, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  })
}

function decryptAesGcm(key: Buffer, ivHex: string, authTagHex: string, ciphertextHex: string): string {
  const iv = Buffer.from(ivHex, 'hex')
  const authTag = Buffer.from(authTagHex, 'hex')
  const ciphertext = Buffer.from(ciphertextHex, 'hex')
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(authTag)
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  return decrypted.toString('utf8')
}

/**
 * Encrypts `plaintext` with AES-256-GCM under a fresh scrypt-derived key.
 * Returns `v2:<salt>:<iv>:<authTag>:<ciphertext>` (hex).
 */
export function encrypt(plaintext: string): string {
  const salt = crypto.randomBytes(SALT_BYTES)
  const key = deriveKeyV2(getRawSecret(), salt)
  const iv = crypto.randomBytes(12) // 96-bit IV recommended for GCM
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)

  const encrypted = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ])
  const authTag = cipher.getAuthTag()

  return ['v2', salt.toString('hex'), iv.toString('hex'), authTag.toString('hex'), encrypted.toString('hex')].join(':')
}

/**
 * Decrypts a payload produced by `encrypt()` (v2) or by the legacy v1
 * format (`iv:authTag:ciphertext`). Throws on a malformed payload or a
 * failed authentication tag.
 */
export function decrypt(encoded: string): string {
  const parts = encoded.split(':')
  if (parts[0] === 'v2') {
    if (parts.length !== 5) throw new Error('Invalid encrypted payload format')
    const [, saltHex, ivHex, authTagHex, ciphertextHex] = parts
    const key = deriveKeyV2(getRawSecret(), Buffer.from(saltHex, 'hex'))
    return decryptAesGcm(key, ivHex, authTagHex, ciphertextHex)
  }
  if (parts.length !== 3) throw new Error('Invalid encrypted payload format')
  const [ivHex, authTagHex, ciphertextHex] = parts
  return decryptAesGcm(deriveKeyV1(getRawSecret()), ivHex, authTagHex, ciphertextHex)
}

/** True when `encoded` is a legacy v1 payload (still decryptable, never written). */
export function isLegacyCiphertext(encoded: string): boolean {
  const parts = encoded.split(':')
  return parts[0] !== 'v2' && parts.length === 3
}

/**
 * Re-encrypts a legacy v1 payload as v2. A v2 payload is returned
 * unchanged. Use for bulk migration over stored rows; the app's normal
 * write paths already re-encrypt on next save via encrypt().
 */
export function migrateCiphertext(encoded: string): string {
  if (!isLegacyCiphertext(encoded)) return encoded
  return encrypt(decrypt(encoded))
}
