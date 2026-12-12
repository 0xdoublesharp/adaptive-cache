import { normalizeTtlPolicy } from './ttlPolicy'
import type { AdaptiveCacheTtlPolicy, AdaptiveCacheTtlPolicyState } from './types'

// Restore exact millisecond or per-mille inputs only when the integer
// round-trips. An epsilon would also round up genuinely shorter durations.
function thousandths(value: number) {
  const scaled = value * 1000
  const nearest = Math.round(scaled)
  return nearest / 1000 === value ? nearest : scaled
}

export function storageDurations(dataTTL: number, factor: number, staleTTL: number) {
  const ttlMs = thousandths(dataTTL)
  const retained = Math.max(1, factor === 1 ? ttlMs : (ttlMs * thousandths(factor)) / 1000)
  const freshMs = Math.floor(retained)
  if (staleTTL <= 0) return { freshMs, retentionMs: freshMs }
  // Add fractional remainders separately so a long stale window cannot
  // round a just-short-of-one-millisecond remainder up to a full tick.
  const stale = thousandths(staleTTL)
  const staleMs = Math.floor(stale)
  const carry = Math.floor(retained - freshMs + (stale - staleMs))
  return { freshMs, retentionMs: freshMs + staleMs + carry }
}

// Redis cjson stores 14 significant digits. Ignore representational noise at
// integer boundaries for EWMA, with tolerance capped far below one second.
const roundedTTL = (value: number, initialTTL: number, maxTTL: number, ewma = false) => {
  const bounded = Math.max(initialTTL, Math.min(maxTTL, value))
  const tolerance = ewma ? Math.min(1e-7, Math.abs(bounded) * 1e-12) : 0
  return Math.max(initialTTL, Math.min(maxTTL, Math.ceil(bounded - tolerance)))
}

interface Observation {
  previousTTL: number
  previousState?: AdaptiveCacheTtlPolicyState
  changed: boolean
  changeCount: number
  hash: string
  initialTTL: number
  maxTTL: number
  ttlScaling: number
  policy?: AdaptiveCacheTtlPolicy
  nowMs: number
}

function adaptiveTTL({ changed, previousTTL, initialTTL, maxTTL, ttlScaling, changeCount }: Observation) {
  if (changed) return initialTTL
  if (previousTTL >= maxTTL) return maxTTL
  // Account for floating-point noise near whole seconds, e.g. 45 * 1.4.
  // Smaller steps must survive or the TTL can remain frozen indefinitely.
  const scaled = previousTTL * Math.max(1, ttlScaling)
  const growth = scaled - previousTTL
  const whole = Math.floor(growth + Math.min(1e-6, scaled * Number.EPSILON * 2))
  const increase = whole === 0 ? growth : Math.ceil((whole * (100 - Math.min(90, changeCount))) / 100)
  return Math.max(initialTTL, Math.min(previousTTL + increase, maxTTL))
}

function periodicTTL(input: Observation, previous: AdaptiveCacheTtlPolicyState) {
  const { nowMs, hash, initialTTL, maxTTL, changed } = input
  const elapsedMs = nowMs - previous.observedAt
  if (elapsedMs <= 0) {
    // Repeated writes at one instant are not additional evidence of stability.
    const dataTTL = changed ? initialTTL : Math.max(initialTTL, Math.min(maxTTL, input.previousTTL))
    const ttlPolicyState = changed
      ? { signature: previous.signature, observedAt: nowMs, observedHash: hash, changeRate: 0 }
      : previous
    return { dataTTL, ttlPolicyState }
  }
  const state = { ...previous, observedAt: nowMs, observedHash: hash }
  if (changed) {
    // The source changed sometime between these two observations. A midpoint
    // avoids treating the entire polling delay as part of the source period.
    const midpoint = previous.observedAt + Math.floor(elapsedMs / 2)
    if (previous.changeAtMs !== undefined) {
      const interval = midpoint - previous.changeAtMs
      const period = previous.periodMs
      const agrees = period !== undefined && Math.abs(interval - period) <= period / 2
      state.predictable = agrees && elapsedMs < period / 2
      state.periodMs = agrees ? Math.round((interval + period) / 2) : interval
      state.changeRate = 1000 / state.periodMs
    }
    state.changeAtMs = midpoint
  }
  let dataTTL = adaptiveTTL(input)
  const periodMs = state.periodMs ?? 0
  if (state.predictable && periodMs >= 4 * thousandths(initialTTL)) {
    const remainingMs = state.changeAtMs! + periodMs - nowMs
    if (remainingMs > 0) {
      // Use twentieths of a millisecond for the 4/5 margin and 1/4 step.
      // This keeps half-ticks exact until rounding, as in periodicTarget.
      const scaled = Math.min(16 * remainingMs, Math.max(20 * thousandths(dataTTL), 5 * periodMs))
      const unit = initialTTL < 1 ? 1 : 1000
      const roundedMs = Math.floor((scaled + 10 * unit) / (20 * unit)) * unit
      dataTTL = Math.max(initialTTL, Math.min(maxTTL, Math.min(remainingMs, roundedMs) / 1000))
    }
  }
  // Keep the original deadline across forced refreshes. A natural expiry
  // earns growth even when jitter shortened the previous lifetime.
  const deadline = previous.growAfterMs ?? previous.observedAt + input.previousTTL * 1000
  if (!changed && nowMs < deadline) {
    state.growAfterMs = deadline
    dataTTL = Math.min(dataTTL, Math.max(initialTTL, input.previousTTL))
  } else delete state.growAfterMs
  return { dataTTL, ttlPolicyState: state }
}

export function calculatePolicyTTL(input: Observation): {
  dataTTL: number
  ttlPolicyState?: AdaptiveCacheTtlPolicyState
} {
  const { previousTTL, previousState, changed, changeCount, hash, initialTTL, maxTTL, nowMs } = input
  const normalized = input.policy && normalizeTtlPolicy(input.policy)
  if (!normalized || normalized.type === 'adaptive') {
    return { dataTTL: previousState ? initialTTL : adaptiveTTL(input) }
  }
  const signature = JSON.stringify(normalized)
  const mass = normalized.type === 'ewma' ? -Math.log1p(-normalized.targetChangeProbability) : 0
  if (!previousState || previousState.signature !== signature) {
    const state: AdaptiveCacheTtlPolicyState = {
      signature,
      observedAt: nowMs,
      observedHash: hash,
      changeRate: mass / initialTTL,
    }
    if (normalized.type === 'ewma') state.observedChangeCount = changeCount
    return { dataTTL: initialTTL, ttlPolicyState: state }
  }
  if (normalized.type === 'periodic') return periodicTTL(input, previousState)
  if (normalized.type === 'aimd') {
    const target = changed ? previousTTL * normalized.decreaseFactor : previousTTL + normalized.increaseSeconds
    return { dataTTL: roundedTTL(target, initialTTL, maxTTL), ttlPolicyState: previousState }
  }
  const elapsedSeconds = (nowMs - previousState.observedAt) / 1000
  if (elapsedSeconds <= 0) {
    return { dataTTL: Math.max(initialTTL, Math.min(maxTTL, previousTTL)), ttlPolicyState: previousState }
  }
  const alpha = -Math.expm1((-Math.LN2 * elapsedSeconds) / normalized.halfLifeSeconds)
  // A→B→A can happen without advancing the clock. Count it once at the next
  // timed sample, retaining hash comparison for metadata from older writers.
  const sawChange =
    changed || previousState.observedHash !== hash || changeCount > (previousState.observedChangeCount ?? changeCount)
  const sampleRate = sawChange ? 1 / elapsedSeconds : 0
  const changeRate = (1 - alpha) * previousState.changeRate + alpha * sampleRate
  const target = changeRate > 0 ? mass / changeRate : maxTTL
  return {
    dataTTL: roundedTTL(target, initialTTL, maxTTL, true),
    ttlPolicyState: { signature, observedAt: nowMs, observedHash: hash, changeRate, observedChangeCount: changeCount },
  }
}
