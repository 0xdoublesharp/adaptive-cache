import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { GenericContainer, type StartedTestContainer } from 'testcontainers'
import Redis from 'ioredis'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { AdaptiveCache } from '../src/AdaptiveCache'
import { RedisAdaptiveCacheBackend } from '../src/backends/RedisAdaptiveCacheBackend'
import { ClusteredLruAdaptiveCacheBackend } from '../src/backends/ClusteredLruAdaptiveCacheBackend'
import { L1RedisAdaptiveCacheBackend } from '../src/backends/L1RedisAdaptiveCacheBackend'
import { Logger } from '../src/lib/logger'
import { checkPeriodicTrace, periodicState, type PeriodicEvent } from './helpers/periodicTrace'
import type { AdaptiveCacheBackend, AdaptiveCacheBackendUpdateInput, AdaptiveCacheTtlPolicy } from '../src/types'

const logger = new Logger('silent')
const policies: Array<{ name: string; policy?: AdaptiveCacheTtlPolicy }> = [
  { name: 'default adaptive' },
  { name: 'explicit adaptive', policy: { type: 'adaptive' } },
  { name: 'periodic', policy: { type: 'periodic' } },
  { name: 'aimd', policy: { type: 'aimd' } },
  { name: 'ewma', policy: { type: 'ewma', halfLifeSeconds: 10 } },
]
const input = (ttlPolicy?: AdaptiveCacheTtlPolicy): AdaptiveCacheBackendUpdateInput => ({
  key: 'policy:item:',
  dataKey: 'policy:item:data',
  metaKey: 'policy:item:meta',
  redisPrefix: 'policy:',
  responseHash: 'a',
  encodedData: 'value',
  initialTTL: 5,
  maxTTL: 100,
  ttlScaling: 2,
  metaTTL: 3600,
  tags: [],
  ttlPolicy,
})

describe('TTL policy backend parity', () => {
  let container: StartedTestContainer
  let client: Redis
  let redis: RedisAdaptiveCacheBackend
  let lru: ClusteredLruAdaptiveCacheBackend
  let now: number
  const clock = async (value: number) => {
    now = value
    await client.hset('test:clock', 'seconds', Math.floor(now / 1000), 'micros', (now % 1000) * 1000)
  }
  beforeAll(async () => {
    container = await new GenericContainer('redis:alpine').withExposedPorts(6379).start()
    client = new Redis({ host: container.getHost(), port: container.getMappedPort(6379) })
    redis = new RedisAdaptiveCacheBackend(client, logger)
    // Run the production Lua atomically in real Redis, replacing only its clock with an explicit fixture.
    for (const [name, numberOfKeys] of [
      ['adaptiveCacheUpdate', 2],
      ['adaptiveCacheFetch', 1],
    ] as const) {
      const lua = fs.readFileSync(path.resolve('src/redis-lua', `${name}.lua`), 'utf8')
      client.defineCommand(name, {
        numberOfKeys,
        lua: lua.replaceAll("redis.call('TIME')", "redis.call('HMGET', 'test:clock', 'seconds', 'micros')"),
      })
    }
  })
  beforeEach(async () => {
    await client.flushall()
    now = 1800000000000
    await clock(now)
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    lru = new ClusteredLruAdaptiveCacheBackend({ namespace: randomUUID() }, logger)
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    await lru.quit()
  })
  afterAll(async () => {
    await client?.quit()
    await container?.stop()
  })

  it('replays stored Redis and clustered LRU learner states against the TLA+ transition', async () => {
    const start = now
    const events: PeriodicEvent[] = []
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const observe = async (time: number, value: number, low: number, high = 100000, factor = 1000) => {
      await clock(start + time)
      const entry = {
        ...input({ type: 'periodic' }),
        initialTTL: low / 1000,
        maxTTL: high / 1000,
        responseHash: String(value),
        ttlJitter: (1000 - factor) / 500,
        staleTTL: 60, // Retain the payload across real I/O while the fixture controls freshness.
      }
      const reset = time === 0
      if (reset) {
        for (const backend of [redis, lru])
          await backend.clear(entry.key, entry.dataKey, entry.metaKey, entry.redisPrefix)
      }
      const result = await redis.update(entry)
      expect(await lru.update(entry)).toEqual(result)
      const local = await lru.fetch({ ...entry, includeDebugHeaders: true })
      const raw = await client.hgetall(entry.metaKey)
      const stored = periodicState({ ...raw, ttlPolicyState: JSON.parse(raw.ttlPolicyState) }, start)
      const clustered = periodicState(local!.metadata!, start)
      expect(clustered).toEqual(stored)
      expect(Number(raw.dataTTL)).toBe(result[1])
      events.push({ reset, time, value, low, high, factor, redis: stored, lru: clustered })
      return stored
    }
    // Timestamps use the same schedule at second and sub-second scales.
    for (const [unit, low] of [
      [1000, 5000],
      [1000, 1000],
      [100, 500],
      [10, 1],
    ]) {
      for (const [tick, value, factor = 1000, limit = 100] of [
        [0, 0, 750],
        [1, 0],
        [3.75, 0], // Original jittered deadline after an early refresh.
        [50, 0],
        [60, 1],
        [110, 1],
        [120, 2],
        [170, 2],
        [180, 3], // Third change activates prediction.
        [195, 3],
        [225, 3],
        [233.1, 3],
        [240, 3],
        [410, 4], // Unexpected interval drops confidence.
        [420, 4, 1000, 7.5],
        [420, 5],
        [400, 5],
        [395, 6],
        [400, 6],
        [410, 6],
        [430, 6],
      ]) {
        const stored = await observe(Math.round(tick * unit), value, low, limit * unit, factor)
        if (tick === 180) expect(stored.history.confident).toBe(true)
        if (value === 4 && tick === 410) expect(stored.history.confident).toBe(false)
        // Seven observed versions damp the 20-second increment to 19 seconds.
        if (low === 5000 && tick === 430) expect(stored.ttl).toBe(39000)
      }
    }
    // Midpoints at 1, period + 1 and 2 * period + 1 exercise both sides of
    // a half-millisecond tie, including 2002 / 4 = 500.5 ms.
    for (const period of [2001, 2002, 2003]) {
      for (let i = 0; i < 3; i++) {
        await observe(i * period, i, 100)
        const learned = await observe(i * period + 2, i + 1, 100)
        if (i === 2) expect(learned.ttl).toBe(Math.round(period / 4))
      }
    }
    await observe(0, 0, 1005)
    await observe(1005, 0, 1005)
    await observe(0, 0, 90, 1000, 700)
    checkPeriodicTrace(events)
  })

  it.each([
    [1.005, 0, 1005],
    [1.005, 0.4, 804],
    [0.09, 0.6, 63],
    [1.0049999999999997, 0, 1004],
    [1.0055, 0, 1005, 5.0005], // Two half-millisecond remainders carry a full tick.
  ])('preserves exact expiry for %s seconds with jitter %s', async (initialTTL, ttlJitter, ms, staleTTL = 5.001) => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const entry = { ...input({ type: 'periodic' }), initialTTL, ttlJitter, staleTTL, tags: ['duration'] }
    const read = { ...entry, includeDebugHeaders: true }
    const result = await redis.update(entry)
    expect(await lru.update(entry)).toEqual(result)
    const state = JSON.parse((await client.hget(entry.metaKey, 'ttlPolicyState'))!)
    const local = await lru.fetch(read)
    expect([state.growAfterMs, local?.freshUntil]).toEqual([now + ms, now + ms])
    const retention = await client.zscore('policy:__adaptive:tag-index:duration', entry.key)
    expect(Number(retention)).toBe(now + ms + 5001)
    await clock(now + ms - 1)
    for (const backend of [redis, lru]) expect(await backend.fetch(read)).not.toBeNull()
    await clock(now + 1)
    for (const backend of [redis, lru]) expect(await backend.fetch(read)).toBeNull()
    await clock(now + 5000)
    expect((await lru.fetch({ ...read, allowStale: true }))?.stale).toBe(true)
    await clock(now + 1)
    expect(await lru.fetch({ ...read, allowStale: true })).toBeNull()
  })

  it.each([1, 2])('keeps jittered expiry and the growth deadline aligned for a %d ms TTL', async (ms) => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const entry = { ...input({ type: 'periodic' }), initialTTL: ms / 1000, ttlJitter: 0.5, staleTTL: 60 }
    const read = { ...entry, includeDebugHeaders: true }
    const result = await redis.update(entry)
    expect(await lru.update(entry)).toEqual(result)
    expect(result[1]).toBe(entry.initialTTL)
    const state = JSON.parse((await client.hget(entry.metaKey, 'ttlPolicyState'))!)
    const local = await lru.fetch(read)
    // Both 0.75 and 1.5 ms map to one storage tick.
    expect(state.growAfterMs).toBe(now + 1)
    expect(local?.metadata?.ttlPolicyState?.growAfterMs).toBe(state.growAfterMs)
    expect(local?.freshUntil).toBe((await redis.fetch(read))?.freshUntil)
    await clock(now + 1)
    for (const backend of [redis, lru]) {
      expect(await backend.fetch(read)).toBeNull()
      expect((await backend.fetch({ ...read, allowStale: true }))?.stale).toBe(true)
      expect((await backend.update(entry))[1]).toBe(entry.initialTTL * 2)
    }
  })

  it('matches the fewest possible source reads with a fixed cap and exact invalidation', async () => {
    const start = now
    const cap = 5000
    const requests = [
      [0, 0],
      [1000, 0],
      [4999, 0],
      [5000, 0],
      [5001, 1],
      [5001, 1],
      [8000, 1],
      [10000, 1],
      [11000, 1],
      [11001, 0],
      [19500, 0],
    ]
    // Exhaust both options at every legal hit, including an early reload.
    function minimum(i: number, loaded: number): number {
      if (i === requests.length) return 0
      const [time, version] = requests[i]
      const read = 1 + minimum(i + 1, i)
      if (loaded < 0 || requests[loaded][1] !== version || time >= requests[loaded][0] + cap) return read
      return Math.min(read, minimum(i + 1, loaded))
    }
    for (const backend of [redis, lru]) {
      const cache = new AdaptiveCache({ backend, initialTTL: cap / 1000, maxTTL: cap / 1000, logLevel: 'silent' })
      let calls = 0
      try {
        for (const [i, [time, version]] of requests.entries()) {
          await clock(start + time)
          if (i && version !== requests[i - 1][1]) await cache.clear('item')
          const answer = await cache.getOrSet('item', async () => {
            calls++
            return version
          })
          expect(answer).toBe(version)
        }
        expect(calls).toBe(minimum(0, -1))
      } finally {
        await cache.close()
      }
    }
  })

  it('distinguishes an unexpired hit from a guarantee of source freshness', async () => {
    const start = now
    const cache = new AdaptiveCache({
      backend: redis,
      ttlPolicy: { type: 'periodic' },
      initialTTL: 5,
      maxTTL: 60,
      logLevel: 'silent',
    })
    try {
      let version = 'first'
      const load = vi.fn(async () => version)
      expect(await cache.getOrSet('feed', load)).toBe('first')
      await clock(start + 1000)
      version = 'second'
      expect(await cache.getOrSet('feed', load)).toBe('first')
      expect(load).toHaveBeenCalledTimes(1)
      await cache.clear('feed')
      expect(await cache.getOrSet('feed', load)).toBe('second')
      expect(load).toHaveBeenCalledTimes(2)
    } finally {
      await cache.close()
    }
  })

  it.each([
    [{ type: 'adaptive' }, [5, 10, 20, 5]],
    [{ type: 'aimd', increaseSeconds: 3, decreaseFactor: 0.5 }, [5, 8, 11, 6]],
    [{ type: 'ewma', halfLifeSeconds: 10, targetChangeProbability: 0.1 }, [5, 10, 20, 5]],
  ] as const)('matches deterministic changed and unchanged trajectories for %j', async (policy, expected) => {
    const actual: number[] = []
    for (const hash of ['a', 'a', 'a', 'b']) {
      const value = { ...input(policy), responseHash: hash }
      const left = await redis.update(value)
      const right = await lru.update(value)
      expect(left).toEqual(right)
      actual.push(left[1])
      if (policy.type !== 'adaptive') {
        const state = JSON.parse((await client.hget(value.metaKey, 'ttlPolicyState'))!)
        const fetched = await lru.fetch({ ...value, includeDebugHeaders: true })
        expect(fetched?.metadata?.ttlPolicyState?.signature).toBe(state.signature)
        expect(fetched?.metadata?.ttlPolicyState?.changeRate).toBeCloseTo(state.changeRate, 12)
        expect(fetched?.metadata?.ttlPolicyState?.observedAt).toBe(state.observedAt)
      }
      await clock(now + 10000)
    }
    expect(actual).toEqual(expected)
  })

  it.each([
    [0.25, 2, [0.25, 0.5, 1, 2]],
    [0.1, 3, [0.1, 0.30000000000000004, 0.9000000000000001, 1.9000000000000001]],
    [5, 1.2, [5, 6, 7, 8]],
    [5, 1.4, [5, 7, 9, 12]],
    [45, 1.4, [45, 63, 88, 100]],
  ] as const)(
    'preserves small adaptive gains starting at %s with scaling %s',
    async (initialTTL, ttlScaling, trajectory) => {
      const value = { ...input(), initialTTL, ttlScaling }
      for (const ttl of trajectory) {
        for (const backend of [lru, redis]) expect((await backend.update(value))[1]).toBe(ttl)
        expect(Number(await client.hget(value.metaKey, 'dataTTL'))).toBe(ttl)
      }
    },
  )

  it('counts a same-clock EWMA reversal once and ages it out on the next interval', async () => {
    const value = input({ type: 'ewma', halfLifeSeconds: 10 })
    for (const hash of ['a', 'b', 'a']) {
      for (const backend of [redis, lru]) await backend.update({ ...value, responseHash: hash })
    }
    for (const elapsed of [10, 20]) {
      await clock(now + 10000)
      const stored = await redis.update(value)
      expect(await lru.update(value)).toEqual(stored)
      const state = JSON.parse((await client.hget(value.metaKey, 'ttlPolicyState'))!)
      expect(state.changeRate).toBeCloseTo((-Math.log1p(-0.1) / 5 + 0.1) / 2 ** (elapsed / 10), 12)
      expect(state.observedChangeCount).toBe(3)
    }
  })

  it.each([1, 0.01])(
    'learns a periodic source, then drops the forecast after a phase change at scale %s',
    async (scale) => {
      const value = { ...input({ type: 'periodic' }), initialTTL: 5 * scale }
      const start = now
      // Each change lies in a ten-second window. The midpoints are 55, 115 and 175.
      for (const [t, hash, expected] of [
        [0, 'a', 5],
        [50, 'a', 10],
        [60, 'b', 5],
        [110, 'b', 10],
        [120, 'c', 5],
        [170, 'c', 10],
        [180, 'd', 15],
        [195, 'd', 30],
        [225, 'd', 8],
        [233, 'd', 5],
        [240, 'd', 10],
        [410, 'e', 5],
      ] as const) {
        await clock(start + Math.round(t * scale * 1000))
        const entry = { ...value, responseHash: hash }
        const stored = await redis.update(entry)
        expect(await lru.update(entry)).toEqual(stored)
        expect(stored[1]).toBeCloseTo(expected * scale, 9)
        const state = JSON.parse((await client.hget(value.metaKey, 'ttlPolicyState'))!)
        const local = await lru.fetch({ ...entry, includeDebugHeaders: true })
        expect(local?.metadata?.ttlPolicyState).toMatchObject({
          ...state,
          changeRate: expect.closeTo(state.changeRate, 10),
        })
        if (t === 180) expect(state).toMatchObject({ predictable: true, periodMs: scale * 60000 })
        if (t === 410) expect(state.predictable).toBe(false)
      }
    },
  )

  it('bounds periodic learning across early refreshes, cap changes and backward clocks', async () => {
    const start = now
    const value = input({ type: 'periodic' })
    for (const [t, hash, maxTTL, expected] of [
      [0, 'a', 100, 5],
      [0, 'a', 100, 5],
      [0.001, 'a', 100, 5],
      [1, 'a', 100, 5],
      [4.999, 'a', 100, 5],
      [5, 'a', 100, 10],
      [4, 'a', 7.5, 7.5],
      [3, 'b', 100, 5],
      [60, 'c', 100, 5],
      [120, 'd', 100, 5],
      [180, 'e', 100, 5], // Change windows are too wide to trust.
      [235, 'e', 100, 10],
      [240, 'f', 7.5, 7.5],
      [240, 'g', 100, 5],
    ] as const) {
      await clock(start + t * 1000)
      const entry = { ...value, responseHash: hash, maxTTL }
      const stored = await redis.update(entry)
      expect(await lru.update(entry)).toEqual(stored)
      expect(stored[1]).toBe(expected)
    }
    const state = JSON.parse((await client.hget(value.metaKey, 'ttlPolicyState'))!)
    expect(state.periodMs).toBeUndefined()
  })

  it('grows only at the original jittered deadline, including after early refreshes', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const value = { ...input({ type: 'periodic' }), initialTTL: 10, ttlJitter: 0.1 }
    const start = now
    for (const [offset, expected] of [
      [0, 10],
      [9499, 10],
      [9500, 20],
      [28500, 40],
    ]) {
      await clock(start + offset)
      for (const backend of [lru, redis]) expect((await backend.update(value))[1]).toBe(expected)
    }
  })

  it('uses the new clock after a change during a rollback', async () => {
    const value = input({ type: 'periodic' })
    const start = now
    for (const [offset, responseHash, expected] of [
      [0, 'a', 5],
      [-60000, 'b', 5],
      [-55000, 'b', 10],
    ] as const) {
      await clock(start + offset)
      for (const backend of [lru, redis]) expect((await backend.update({ ...value, responseHash }))[1]).toBe(expected)
    }
  })

  it('never rounds past a predicted update when the initial TTL fits', async () => {
    const value = { ...input({ type: 'periodic' }), initialTTL: 1 }
    const start = now
    for (const [t, hash] of [
      [0, 'a'],
      [50, 'a'],
      [60, 'b'],
      [110, 'b'],
      [120, 'c'],
      [170, 'c'],
      [180, 'd'],
      [233.1, 'd'],
    ] as const) {
      await clock(start + t * 1000)
      const entry = { ...value, responseHash: hash }
      const stored = await redis.update(entry)
      expect(await lru.update(entry)).toEqual(stored)
      if (t === 233.1) expect(stored[1]).toBe(1.9)
    }
  })

  it('retains EWMA state on zero/backward time and clamps TTLs', async () => {
    const value = input({ type: 'ewma', halfLifeSeconds: 10, targetChangeProbability: 0.1 })
    await redis.update(value)
    await lru.update(value)
    await clock(now + 10000)
    expect((await redis.update(value))[1]).toBe(10)
    expect((await lru.update(value))[1]).toBe(10)
    const saved = await client.hget(value.metaKey, 'ttlPolicyState')
    for (const offset of [0, -1000]) {
      await clock(now + offset)
      const changed = { ...value, responseHash: 'changed', maxTTL: 7.5 }
      expect((await redis.update(changed))[1]).toBe(7.5)
      expect(Number(await client.hget(value.metaKey, 'dataTTL'))).toBe(7.5)
      expect((await lru.update(changed))[1]).toBe(7.5)
      expect(JSON.parse((await client.hget(value.metaKey, 'ttlPolicyState'))!)).toEqual(JSON.parse(saved!))
    }
  })

  it.each(['clear', 'namespace', 'metadata'] as const)('resets policy history after %s invalidation', async (kind) => {
    const value = input({ type: 'aimd' })
    const backends: AdaptiveCacheBackend[] = [redis, lru]
    for (const backend of backends) {
      await backend.update(value)
      expect((await backend.update(value))[1]).toBe(10)
      if (kind === 'clear') await backend.clear(value.key, value.dataKey, value.metaKey, value.redisPrefix)
      if (kind === 'namespace') await backend.invalidateNamespace!(value.redisPrefix)
    }
    if (kind === 'metadata') {
      await client.del(value.metaKey)
      await (lru as any).getCache().then((cache: any) => cache.delete(value.metaKey))
    }
    for (const backend of backends) expect((await backend.update(value))[1]).toBe(5)
  })

  it('resets on parameter changes and when returning to the legacy adaptive policy', async () => {
    for (const backend of [redis, lru]) {
      const value = input({ type: 'aimd' })
      await backend.update(value)
      await backend.update(value)
      expect((await backend.update({ ...value, ttlPolicy: { type: 'aimd', increaseSeconds: 2 } }))[1]).toBe(5)
      expect((await backend.update({ ...value, ttlPolicy: { type: 'adaptive' } }))[1]).toBe(5)
      expect((await backend.update({ ...value, ttlPolicy: undefined }))[1]).toBe(10)
    }
  })

  it('keeps fractional TTL caps and write fencing authoritative for every policy', async () => {
    for (const backend of [redis, lru])
      for (const { policy } of policies) {
        const value = { ...input(policy), initialTTL: 0.5, maxTTL: 0.5 }
        const token = await backend.captureWriteToken(value.redisPrefix)
        await backend.clear(value.key, value.dataKey, value.metaKey, value.redisPrefix)
        expect(await backend.update({ ...value, writeToken: token })).toEqual(['INVALIDATED', 0])
        expect((await backend.update(value))[1]).toBe(0.5)
        const hit = await backend.fetch({ ...value, includeDebugHeaders: true })
        expect(Number(hit?.metadata?.dataTTL)).toBe(0.5)
      }
  })

  it('keeps tiny probabilities finite and includes same-clock changes in the next timed sample', async () => {
    const value = input({ type: 'ewma', halfLifeSeconds: 10, targetChangeProbability: 1e-20 })
    for (const backend of [redis, lru]) {
      expect((await backend.update(value))[1]).toBe(5)
      expect((await backend.update({ ...value, responseHash: 'b' }))[1]).toBe(5)
    }
    const original = JSON.parse((await client.hget(value.metaKey, 'ttlPolicyState'))!)
    expect(original.observedHash).toBe('a')
    expect(original.changeRate).toBeGreaterThan(0)
    await clock(now + 10000)
    for (const backend of [redis, lru]) expect((await backend.update({ ...value, responseHash: 'b' }))[1]).toBe(5)
    const observed = JSON.parse((await client.hget(value.metaKey, 'ttlPolicyState'))!)
    expect(observed.observedHash).toBe('b')
    expect(observed.changeRate).toBeCloseTo(0.05, 12)
    const local = await lru.fetch({ ...value, includeDebugHeaders: true })
    expect(local?.metadata?.ttlPolicyState?.changeRate).toBeCloseTo(observed.changeRate, 12)
  })

  it('matches the documented long-interval EWMA trajectory and explicit defaults', async () => {
    const value = { ...input({ type: 'ewma' }), initialTTL: 10 }
    const results: number[] = []
    for (const hash of ['a', 'a', 'b']) {
      const left = await redis.update({ ...value, responseHash: hash })
      const right = await lru.update({
        ...value,
        responseHash: hash,
        ttlPolicy: { type: 'ewma', halfLifeSeconds: 300, targetChangeProbability: 0.1 },
      })
      expect(left).toEqual(right)
      results.push(left[1])
      await clock(now + 300000)
    }
    expect(results).toEqual([10, 20, 25])
  })

  it.each(policies.flatMap((entry) => [false, true].map((expired) => ({ ...entry, expired }))))(
    'resets $name namespace history with expired payload = $expired',
    async ({ policy, expired }) => {
      const value = input(policy)
      for (const backend of [redis, lru]) expect((await backend.update(value))[1]).toBe(5)
      await clock(now + 10000)
      for (const backend of [redis, lru]) expect((await backend.update(value))[1]).toBe(10)
      if (expired) {
        // Expire the actual payload while leaving its longer-lived metadata intact.
        await client.pexpire(value.dataKey, 1)
        await new Promise((resolve) => setTimeout(resolve, 10))
        await clock(now + 10001)
        expect(await client.get(value.dataKey)).toBeNull()
        expect(await lru.fetch({ ...value, includeDebugHeaders: true })).toBeNull()
      }
      for (const backend of [redis, lru]) {
        await backend.invalidateNamespace(value.redisPrefix)
        const result = await backend.update(value)
        expect(result[1]).toBe(5)
        expect(result[3]).toBe(1)
      }
    },
  )

  it('preserves small AIMD increases when Redis returns its policy TTL', async () => {
    const value = input({ type: 'aimd', increaseSeconds: 1e-12 })
    for (const backend of [redis, lru]) {
      expect((await backend.update(value))[1]).toBe(5)
      expect((await backend.update(value))[1]).toBe(6)
    }
  })

  it('uses Redis policy state as the authority through L1 hydration', async () => {
    const combined = new L1RedisAdaptiveCacheBackend(redis, lru, 'policy:', logger, 'await-redis')
    try {
      const value = input({ type: 'aimd', increaseSeconds: 3 })
      expect(combined.supportsTtlPolicies).toBe(true)
      expect(redis.supportsTtlPolicies).toBe(true)
      expect(lru.supportsTtlPolicies).toBe(true)
      expect((await combined.update(value))[1]).toBe(5)
      expect((await combined.update(value))[1]).toBe(8)
      expect((await combined.update({ ...value, responseHash: 'b' }))[1]).toBe(5)
      const fetched = await combined.fetch({ ...value, includeDebugHeaders: true })
      expect(Number(fetched?.metadata?.dataTTL)).toBe(5)
      expect(Number(await client.hget(value.metaKey, 'dataTTL'))).toBe(5)
    } finally {
      await combined.quit(true)
    }
  })
})
