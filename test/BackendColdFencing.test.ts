import { randomUUID } from 'node:crypto'
import Redis from 'ioredis'
import { GenericContainer, type StartedTestContainer } from 'testcontainers'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { AdaptiveCache } from '../src/AdaptiveCache'
import { ClusteredLruAdaptiveCacheBackend } from '../src/backends/ClusteredLruAdaptiveCacheBackend'
import { RedisAdaptiveCacheBackend } from '../src/backends/RedisAdaptiveCacheBackend'
import { Logger } from '../src/lib/logger'
import { FakeRedis } from './helpers/FakeRedis'

describe('write fences on a cold namespace', () => {
  let container: StartedTestContainer
  let client: Redis
  beforeAll(async () => {
    container = await new GenericContainer('redis:alpine').withExposedPorts(6379).start()
    client = new Redis({ host: container.getHost(), port: container.getMappedPort(6379) })
  })
  afterAll(async () => {
    await client?.quit()
    await container?.stop()
  })

  it('preserves command ordering on Redis after a script flush', async () => {
    const key = randomUUID() + ':'
    const cache = new AdaptiveCache({ logLevel: 'silent', keyPrefix: key }, client)
    try {
      await cache.captureWriteToken()
      await client.script('FLUSH')
      const write = cache.set(key, 'obsolete')
      await cache.clear(key)
      expect(await write).toEqual(['INVALIDATED', 0])
      expect(await cache.get(key)).toBeNull()
    } finally {
      await cache.close()
    }
  })

  describe.each(['redis', 'clustered-lru', 'l1-redis'] as const)('%s', (backend) => {
    it.each(['clear', 'tags', 'namespace'])(
      'fences the first batch against same-turn %s invalidation',
      async (kind) => {
        const key = randomUUID() + ':'
        const cache = new AdaptiveCache(
          { backend, logLevel: 'silent', keyPrefix: key, lru: { namespace: key } },
          client,
        )
        try {
          const options = { tags: ['red'] }
          const writes = cache.setMany([
            { key, data: 'first', options },
            { key, data: 'last', options },
          ])
          const invalidate =
            kind === 'clear'
              ? cache.clear(key)
              : kind === 'tags'
                ? cache.invalidateTags(options.tags)
                : cache.invalidateNamespace()
          await Promise.all([writes, invalidate])
          await cache.flush()
          expect(await cache.get(key)).toBeNull()
          await cache.set(key, 'after')
          await cache.flush()
          expect((await cache.get(key))?.data).toBe('after')
        } finally {
          await cache.close()
        }
      },
    )
  })
})

describe('backend token capture', () => {
  const logger = new Logger('silent')

  it.each([undefined, randomUUID()])(
    'shares consecutive captures until a mutation in namespace %s',
    async (namespace) => {
      const backend = new ClusteredLruAdaptiveCacheBackend({ namespace }, logger)
      try {
        const first = await backend.captureWriteToken('cold:')
        const cache = await backend['getCache']()
        const many = vi.spyOn(cache, 'mGet')
        const captures = Array.from({ length: 10 }, () => backend.captureWriteToken('cold:'))
        const clear = backend.invalidateNamespace('cold:')
        const next = backend.captureWriteToken('cold:')
        expect(await Promise.all(captures)).toEqual(Array(10).fill(first))
        await clear
        expect(await next).not.toBe(first)
        expect(many).toHaveBeenCalledTimes(2)
        expect(many).toHaveBeenCalledWith(['__adaptive:legacy-barrier', 'cold:__adaptive:barrier'], { bypassL1: true })
      } finally {
        await backend.quit()
      }
    },
  )

  it.each([undefined, vi.fn()])(
    'retains token capture for minimal clients without registered scripts',
    async (defineCommand) => {
      const redis = new FakeRedis()
      const backend = new RedisAdaptiveCacheBackend(
        { defineCommand, mget: redis.mget.bind(redis), setnx: redis.setnx.bind(redis) } as never,
        logger,
      )
      const first = await backend.captureWriteToken('cold:')
      expect(await backend.captureWriteToken('cold:')).toBe(first)
      await redis.del('cold:__adaptive:barrier')
      const lost = new RedisAdaptiveCacheBackend(
        { mget: redis.mget.bind(redis), setnx: vi.fn().mockResolvedValue(0) } as never,
        logger,
      )
      await expect(lost.captureWriteToken('cold:')).rejects.toThrow('cannot retain invalidation barriers')
    },
  )

  it('fails closed when a script client returns a partial snapshot', async () => {
    const client = { defineCommand: vi.fn(), adaptiveCacheInvalidate: vi.fn().mockResolvedValue(['partial']) }
    const backend = new RedisAdaptiveCacheBackend(client as never, logger)
    await expect(backend.captureWriteToken('cold:')).rejects.toThrow('cannot retain invalidation barriers')
  })
})
