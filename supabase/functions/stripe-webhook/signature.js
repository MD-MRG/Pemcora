/**
 * Checking that a webhook really came from Stripe (build plan E1b).
 *
 * Stripe signs every event it sends with the endpoint's signing secret
 * (`whsec_…`, STRIPE_WEBHOOK_SECRET). The `Stripe-Signature` header reads
 *
 *     t=1731150000,v1=5257a869…,v1=…
 *
 * where each v1 is HMAC-SHA256(secret, `${t}.${raw body}`) in hex. There can be
 * more than one v1 while a secret is being rolled; any one matching is enough.
 * The time stops an old, captured event being sent again later: it has to be
 * within five minutes, as Stripe's own libraries require.
 *
 * Plain JavaScript and Web Crypto, so Deno runs it as it is and
 * tests/stripe-webhook.mjs runs it in Node. No Stripe library.
 */

export const TOLERANCE_SECONDS = 300

const encoder = new TextEncoder()

const hex = buffer => [...new Uint8Array(buffer)].map(b => b.toString(16).padStart(2, '0')).join('')

// Same length, every character compared, whatever matches first: how long it
// takes says nothing about how close a guess was.
function sameText(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

/** The header's time and its v1 signatures, or null when it isn't one. */
export function parseSignatureHeader(header) {
  if (typeof header !== 'string' || !header) return null
  let t = null
  const v1 = []
  for (const part of header.split(',')) {
    const at = part.indexOf('=')
    if (at < 1) continue
    const key = part.slice(0, at).trim()
    const value = part.slice(at + 1).trim()
    if (key === 't' && /^\d+$/.test(value)) t = Number(value)
    else if (key === 'v1' && /^[0-9a-f]{64}$/i.test(value)) v1.push(value.toLowerCase())
  }
  return t === null || v1.length === 0 ? null : { t, v1 }
}

export async function signPayload(secret, timestamp, rawBody) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return hex(await crypto.subtle.sign('HMAC', key, encoder.encode(`${timestamp}.${rawBody}`)))
}

/**
 * Whether `rawBody` (exactly as received, before any parsing) was signed by
 * Stripe with `secret`, recently. Returns { ok: true } or { ok: false, reason }.
 */
export async function verifyStripeSignature(rawBody, header, secret, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!secret) return { ok: false, reason: 'no-secret' }
  const parsed = parseSignatureHeader(header)
  if (!parsed) return { ok: false, reason: 'no-signature' }
  if (Math.abs(nowSeconds - parsed.t) > TOLERANCE_SECONDS) return { ok: false, reason: 'too-old' }
  const expected = await signPayload(secret, parsed.t, rawBody)
  return parsed.v1.some(sig => sameText(sig, expected)) ? { ok: true } : { ok: false, reason: 'mismatch' }
}
