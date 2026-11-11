/**
 * Keeping `billing` from calling Stripe without limit (E6d, from the pre-E6
 * security review's L4). Pure, so tests/billing.mjs runs it in Node.
 *
 * Stripe's rate limit is per account, so one signed-in account looping a call
 * could make everyone's Checkout, and the webhook's reads, fail for a while.
 *
 *   cache    the price list is the same for everyone: asked of Stripe at most
 *            once every 5 minutes.
 *   limiter  calls that reach Stripe are capped per team and per login, per
 *            minute.
 *
 * Both live in the function's memory, so each running copy of it keeps its own.
 * That's enough to stop one caller's loop; it isn't an exact count across
 * copies.
 */

export function cache(ttlMs, now = () => Date.now()) {
  const held = new Map()
  return {
    async get(key, load) {
      const hit = held.get(key)
      if (hit && now() - hit.at < ttlMs) return hit.value
      const value = await load()
      // Only a good answer is kept: a refusal is asked again next time.
      if (value?.ok) held.set(key, { at: now(), value })
      return value
    },
  }
}

export function limiter({ limit, windowMs }, now = () => Date.now()) {
  const seen = new Map()
  return {
    /** True if this call may go ahead, counting it. */
    allow(key) {
      const t = now()
      const recent = (seen.get(key) ?? []).filter(at => t - at < windowMs)
      if (recent.length >= limit) {
        seen.set(key, recent)
        return false
      }
      recent.push(t)
      seen.set(key, recent)
      // Keep memory bounded: forget keys with nothing recent.
      if (seen.size > 5000) for (const [k, v] of seen) if (!v.some(at => t - at < windowMs)) seen.delete(k)
      return true
    },
  }
}
