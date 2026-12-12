import { expect } from 'vitest'
import type { AdaptiveCacheMetadata } from '../../src/types'
import { checkTlaTrace } from './tlaTrace'

// TLC uses small integers. Translate epoch timestamps to offsets from the
// fixture clock and keep millisecond precision for expiry and prediction.
export function periodicState(meta: AdaptiveCacheMetadata, epoch: number) {
  const state = meta.ttlPolicyState!
  const ttl = Number(meta.dataTTL) * 1000
  expect(ttl).toBeCloseTo(Math.round(ttl), 8)
  expect(meta.hash).toBe(state.observedHash)
  expect(state.changeRate).toBeCloseTo(state.periodMs ? 1000 / state.periodMs : 0, 10)
  return {
    at: state.observedAt - epoch,
    hash: Number(state.observedHash),
    count: Number(meta.changeCount),
    history: {
      point: state.changeAtMs === undefined ? -1 : state.changeAtMs - epoch,
      period: state.periodMs ?? 0,
      confident: state.predictable ?? false,
    },
    ttl: Math.round(ttl),
    deadline: state.growAfterMs! - epoch,
  }
}

export interface PeriodicEvent {
  reset: boolean
  time: number
  value: number
  low: number
  high: number
  factor: number
  redis: ReturnType<typeof periodicState>
  lru: ReturnType<typeof periodicState>
}

function record(value: object | boolean | number): string {
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE'
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new Error('Expected integer trace field')
    return String(value)
  }
  return (
    '[' +
    Object.entries(value)
      .map(([key, field]) => key + ' |-> ' + record(field))
      .join(', ') +
    ']'
  )
}

export function checkPeriodicTrace(events: PeriodicEvent[]) {
  const data = (trace: PeriodicEvent[]) => `---- MODULE TraceData ----
EXTENDS Integers
Trace == <<
  ${trace.map(record).join(',\n  ')}
>>
====
`
  const config = `SPECIFICATION Spec
INVARIANTS RedisMatches LruMatches
PROPERTY Complete
`
  checkTlaTrace('PeriodicPolicy', data(events), config)
  // Change only the last recorded TTL. A parser failure or a skipped suffix
  // must not count as detecting a backend mismatch.
  const wrong = events.slice()
  const last = wrong.at(-1)!
  wrong[wrong.length - 1] = { ...last, redis: { ...last.redis, ttl: last.redis.ttl + 1 } }
  checkTlaTrace('PeriodicPolicy', data(wrong), config, 'RedisMatches')
}
