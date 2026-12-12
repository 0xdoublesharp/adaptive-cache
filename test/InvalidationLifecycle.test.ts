import { setImmediate } from 'node:timers/promises'
import Redis from 'ioredis'
import { GenericContainer } from 'testcontainers'
import { expect, it, vi } from 'vitest'
import { AdaptiveCache } from '../src/AdaptiveCache'
import type { ClusteredLruAdaptiveCacheBackend } from '../src/backends/ClusteredLruAdaptiveCacheBackend'
import { gate, registerCoreCacheFixture } from './helpers/coreCache'

const { create } = registerCoreCacheFixture()

it('releases a lease that arrives after invalidation without storing the superseded load', async () => {
  const cache = create()
  const backend = cache['backend']
  const grant = backend.shouldRefresh.bind(backend)
  const entered = gate()
  const resume = gate()
  const release = vi.spyOn(backend, 'releaseLock')
  vi.spyOn(backend, 'shouldRefresh').mockImplementationOnce(async (...args) => {
    const lock = await grant(...args)
    entered.resolve()
    await resume.promise
    return lock
  })
  const old = cache.getOrSet('late', async () => 'old')
  try {
    await entered.promise
    await cache.clear('late')
  } finally {
    resume.resolve()
  }
  expect(await old).toBe('old')
  expect(release).toHaveBeenCalledOnce()
  expect(await cache.get('late')).toBeNull()
})

it.each(['clear', 'tags', 'namespace'])(
  'releases the invalidated lease before the old source finishes after %s',
  async (kind) => {
    const cache = create({ lockWaitTimeoutMs: 0 })
    const started = gate()
    const finish = gate()
    const options = { tags: ['red'] }
    const release = vi.spyOn(cache['backend'], 'releaseLock')
    const old = cache.getOrSet(
      'k',
      async () => {
        started.resolve()
        await finish.promise
        return 'old'
      },
      options,
    )
    try {
      await started.promise
      if (kind === 'clear') await cache.clear('k')
      if (kind === 'tags') await cache.invalidateTags(['red'])
      if (kind === 'namespace') await cache.invalidateNamespace()
      expect(await cache.getOrSet('k', async () => 'new', options)).toBe('new')
    } finally {
      finish.resolve()
      await old
    }
    expect(await old).toBe('old')
    expect(release).toHaveBeenCalledTimes(2)
    expect((await cache.get('k'))?.data).toBe('new')
  },
)

it('retires affected loads even when Redis rejects cleanup after advancing the tag epoch', async () => {
  const container = await new GenericContainer('redis:alpine').withExposedPorts(6379).start()
  const client = new Redis({ host: container.getHost(), port: container.getMappedPort(6379) })
  const cache = new AdaptiveCache({ redis: { maxTagCleanupKeys: 1 }, lockWaitTimeoutMs: 0 }, client)
  const options = { tags: ['red'] }
  const started = gate()
  const finish = gate()
  try {
    await cache.set('a', 1, options)
    await cache.set('b', 2, options)
    const old = cache.getOrSet(
      'k',
      async () => {
        started.resolve()
        await finish.promise
        return 'old'
      },
      options,
    )
    await started.promise
    await expect(cache.invalidateTags(['red'])).rejects.toThrow('cleanup limit exceeded')
    expect(await cache.get('a')).toBeNull()
    expect(await cache.getOrSet('k', async () => 'new', { ...options, loadTimeoutMs: 1000 })).toBe('new')
    finish.resolve()
    expect(await old).toBe('old')
    expect((await cache.get('k'))?.data).toBe('new')
  } finally {
    finish.resolve()
    await cache.close()
    await client.quit()
    await container.stop()
  }
})

it.each(['write', 'cleanup'])('captures a clustered token while unrelated %s work is paused', async (kind) => {
  const cache = create()
  const backend = cache['backend'] as ClusteredLruAdaptiveCacheBackend
  await cache.set('red', 1, { tags: ['red'] })
  const primary = await backend['getCache']()
  const entered = gate()
  const resume = gate()
  const pause = async (key: string) => {
    if (key === 'reddata') {
      entered.resolve()
      await resume.promise
    }
  }
  if (kind === 'cleanup') {
    const remove = primary.delete.bind(primary)
    vi.spyOn(primary, 'delete').mockImplementation(async (key) => {
      await pause(key)
      return remove(key)
    })
  } else {
    const set = primary.set.bind(primary)
    vi.spyOn(primary, 'set').mockImplementation(async (key, ...args) => {
      await pause(key)
      return set(key, ...args)
    })
  }
  const work = kind === 'cleanup' ? cache.invalidateTags(['red']) : cache.set('red', 2)
  try {
    await entered.promise
    const capture = cache.captureWriteToken()
    expect(await Promise.race([capture, setImmediate(null)])).toBeTypeOf('string')
    expect(await capture).toBe(await cache.captureWriteToken())
  } finally {
    resume.resolve()
    await work
  }
})
