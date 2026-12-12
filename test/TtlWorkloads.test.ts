import { expect, it } from 'vitest'
import { calculateNextMetadata } from '../src/backends/lruEnvelope'
import type { AdaptiveCacheMetadata, AdaptiveCacheTtlPolicy } from '../src/types'

type Source = (seconds: number) => number

// Count a wrong value against the simulated origin even when its TTL is fresh.
// A miss observes the current version and starts the next TTL at that request.
function replay(source: Source, policy?: AdaptiveCacheTtlPolicy) {
  let requests = 0,
    calls = 0,
    wrong = 0
  for (const step of [1, 3, 7]) {
    for (const offset of [0, 1, 7, 15, 22, 40, 52, 87]) {
      let expires = 0
      let previous: AdaptiveCacheMetadata | undefined
      for (let t = 0; t < 7200; t += step) {
        requests++
        const hash = String(source(t + offset))
        if (t >= expires) {
          calls++
          const next = calculateNextMetadata(previous, hash, 5, 900, 2, policy, t * 1000)
          previous = { ...next, hash }
          expires = t + next.dataTTL
        } else if (previous?.hash !== hash) wrong++
      }
    }
  }
  return { requests, calls, wrong }
}

it('reduces outdated responses and source calls on recurrent data without polling static data more often', () => {
  const periodic = { type: 'periodic' } as const
  const totals = { calls: 0, wrong: 0, periodicCalls: 0, periodicWrong: 0 }
  const compare = (name: string, source: Source) => {
    const base = replay(source)
    const learned = replay(source, periodic)
    if (process.env.PRINT_TTL_REPORT) console.log(name, { adaptive: base, periodic: learned })
    totals.calls += base.calls
    totals.wrong += base.wrong
    totals.periodicCalls += learned.calls
    totals.periodicWrong += learned.wrong
    return { base, learned }
  }
  const stable = () => 0
  expect(replay(stable, periodic)).toEqual(replay(stable))
  for (const period of [20, 30, 45, 60, 90, 120, 180, 240, 300, 600, 900, 1800]) {
    const { base, learned } = compare('period ' + period, (t) => Math.floor(t / period))
    if (period >= 30 && period <= 900) {
      expect(learned.wrong).toBeLessThan(base.wrong * 0.8)
      expect(learned.calls).toBeLessThan(base.calls)
    }
  }
  compare('faster than initial TTL', (t) => Math.floor(t / 3))
  compare('burst', (t) => Math.floor(t / 600) * 10 + Math.min(9, Math.floor((t % 600) / 10)))
  compare('sporadic', (t) => Math.floor(t / 300) * 3 + Math.min(2, Math.floor((t % 300) / 10)))
  compare('period shift', (t) => (t < 3600 ? Math.floor(t / 240) : 15 + Math.floor((t - 3600) / 60)))
  compare('stop', (t) => Math.min(60, Math.floor(t / 60)))
  compare('irregular', (t) => Math.floor(Math.sqrt(t) * 2.5))
  if (process.env.PRINT_TTL_REPORT) console.log('Changing sources combined', totals)
  expect(totals.periodicWrong).toBeLessThan(totals.wrong * 0.8)
  expect(totals.periodicCalls).toBeLessThanOrEqual(totals.calls * 1.05)
})
