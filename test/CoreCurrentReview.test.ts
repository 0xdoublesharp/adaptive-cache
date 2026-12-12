import { setImmediate } from 'node:timers/promises'
import { describe, expect, it, vi } from 'vitest'
import { AdaptiveCache } from '../src/AdaptiveCache'
import { FakeRedis } from './helpers/FakeRedis'
import { gate, registerCoreCacheFixture } from './helpers/coreCache'

const { create } = registerCoreCacheFixture()

describe('core cache review regressions', () => {
  it.each(['clear', 'tags', 'namespace'] as const)(
    'does not let a new caller join a load that predates %s invalidation',
    async (kind) => {
      const cache = create()
      const started = gate()
      const release = gate()
      const options = { tags: ['items'] }
      const old = cache.getOrSet(
        'item',
        async () => {
          started.resolve()
          await release.promise
          return 'before'
        },
        options,
      )
      await started.promise
      if (kind === 'clear') await cache.clear('item')
      if (kind === 'tags') await cache.invalidateTags(['items'])
      if (kind === 'namespace') await cache.invalidateNamespace()
      const current = cache.getOrSet('item', async () => 'after', options)
      await setImmediate()
      release.resolve()
      expect(await old).toBe('before')
      expect(await current).toBe('after')
      expect((await cache.get('item'))?.data).toBe('after')
    },
  )

  it('keeps an unrelated in-flight source shared across a tag invalidation', async () => {
    const cache = create()
    const started = gate()
    const release = gate()
    const loader = vi.fn(async () => {
      started.resolve()
      await release.promise
      return 5
    })
    const first = cache.getOrSet('other', loader)
    await started.promise
    await cache.invalidateTags(['items'])
    const second = cache.getOrSet('other', loader)
    await setImmediate()
    release.resolve()
    expect(await Promise.all([first, second])).toEqual([5, 5])
    expect(loader).toHaveBeenCalledOnce()
  })

  it('forces a source call when a joined non-forced load only re-read the cache', async () => {
    const cache = create()
    const backend = cache['backend']
    const acquire = backend.shouldRefresh.bind(backend)
    const started = gate()
    const release = gate()
    vi.spyOn(backend, 'shouldRefresh').mockImplementationOnce(async (...args) => {
      started.resolve()
      await release.promise
      return acquire(...args)
    })
    const ordinary = cache.getOrSet('item', async () => 'unexpected')
    await started.promise
    await cache.set('item', 'cached')
    const forced = cache.getOrSet('item', async () => 'refreshed', { forceRefresh: true })
    await setImmediate()
    release.resolve()
    expect(await ordinary).toBe('cached')
    expect(await forced).toBe('refreshed')
    expect((await cache.get('item'))?.data).toBe('refreshed')
  })

  it('can load under an immediately available lock without waiting for contention', async () => {
    const cache = create()
    const loader = vi.fn(async () => 'loaded')
    await expect(cache.getOrSet('immediate-lease', loader, { lockWaitTimeoutMs: 0 })).resolves.toBe('loaded')
    expect(loader).toHaveBeenCalledOnce()
    expect((await cache.get('immediate-lease'))?.data).toBe('loaded')
  })

  it('tries an occupied lock once with a zero wait budget', async () => {
    const cache = create()
    const held = await cache.shouldRefresh('adaptive:loader:contended-lease', 0)
    expect(held[0]).toBe('UPDATE')
    const loader = vi.fn(async () => 'unexpected')
    await expect(cache.getOrSet('contended-lease', loader, { lockWaitTimeoutMs: 0 })).rejects.toThrow(
      'Timed out waiting for cache loader lock for contended-lease',
    )
    expect(cache.getStats().counters['lock-contention']).toBe(1)
    expect(loader).not.toHaveBeenCalled()
  })

  it('rejects an unknown backend before creating a Redis connection', () => {
    expect(() => new AdaptiveCache({ backend: 'memory' as never }, new FakeRedis() as never)).toThrow(
      'Unknown cache backend: memory',
    )
  })

  it('applies duplicate batch writes in input order while allowing other keys to proceed', async () => {
    const cache = create({ compress: false })
    const backend = cache['backend']
    const update = backend.update.bind(backend)
    const firstStarted = gate()
    const finishFirst = gate()
    const otherWritten = gate()
    const writes: string[] = []
    vi.spyOn(backend, 'update').mockImplementation(async (input) => {
      if (input.key === 'duplicate' && input.encodedData.includes('first')) {
        firstStarted.resolve()
        await finishFirst.promise
      }
      const written = await update(input)
      writes.push(input.key)
      if (input.key === 'other') otherWritten.resolve()
      return written
    })
    const batch = cache.setMany([
      { key: 'duplicate', data: 'first' },
      { key: 'duplicate', data: 'last' },
      { key: 'other', data: true },
    ])
    try {
      await Promise.all([firstStarted.promise, otherWritten.promise])
      expect(writes).toEqual(['other'])
    } finally {
      finishFirst.resolve()
      await batch
    }
    expect((await cache.get('duplicate'))?.data).toBe('last')
  })

  it('settles later writes to a key after its first batch write fails', async () => {
    const cache = create()
    const failure = new Error('write failed')
    vi.spyOn(cache['backend'], 'update').mockRejectedValueOnce(failure)

    await expect(
      cache.setMany([
        { key: 'retry', data: 'failed' },
        { key: 'retry', data: 'persisted' },
      ]),
    ).rejects.toBe(failure)
    expect((await cache.get('retry'))?.data).toBe('persisted')
  })

  it('fences queued duplicate writes when the key is cleared during the batch', async () => {
    const cache = create({ compress: false })
    const backend = cache['backend']
    const update = backend.update.bind(backend)
    const started = gate(),
      release = gate()
    vi.spyOn(backend, 'update').mockImplementationOnce(async (input) => {
      started.resolve()
      await release.promise
      return update(input)
    })
    const capture = vi.spyOn(backend, 'captureWriteToken')
    const batch = cache.setMany([
      { key: 'duplicate', data: 'first' },
      { key: 'duplicate', data: 'last' },
    ])
    try {
      await started.promise
      expect(capture).toHaveBeenCalledTimes(2)
      await cache.clear('duplicate')
    } finally {
      release.resolve()
      await batch
    }
    expect(await cache.get('duplicate')).toBeNull()
  })

  it('reports a failed duplicate fence while accepting a later explicit token', async () => {
    const cache = create()
    const token = await cache.captureWriteToken()
    const failure = new Error('fence unavailable')
    const capture = vi.spyOn(cache['backend'], 'captureWriteToken')
    const update = vi.spyOn(cache['backend'], 'update')
    const events = vi.fn()
    cache.onEvent(events)
    capture.mockResolvedValueOnce(token).mockRejectedValueOnce(failure)
    await expect(
      cache.setMany([
        { key: 'ordered', data: 'first' },
        { key: 'ordered', data: 'skipped' },
        { key: 'ordered', data: 'last', options: { writeToken: token } },
      ]),
    ).rejects.toBe(failure)
    expect(update.mock.calls.map(([input]) => input.writeToken)).toEqual([token, token])
    expect(events).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', reason: 'write', error: failure }))
    expect((await cache.get('ordered'))?.data).toBe('last')
  })
})
