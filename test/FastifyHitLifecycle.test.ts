import { get } from 'node:http'
import { setImmediate } from 'node:timers/promises'
import request from 'supertest'
import Fastify from 'fastify'
import { expect, it, vi } from 'vitest'
import { adaptiveFastifyCache } from '../src/AdaptiveFastifyCache'
import { gate } from './helpers/coreCache'
import { controlledCache } from './helpers/httpFixtures'

it('does not store a second send after raw Fastify headers and body were committed', async () => {
  const { cache, backend } = controlledCache()
  const app = Fastify()
  const plugin = adaptiveFastifyCache({ cache, includeHeaders: false })
  await app.register(plugin)
  app.get('/data', (_req, reply) => {
    reply.raw.writeHead(200, { 'cache-control': 'private' })
    reply.raw.end('first')
    return reply.send('second')
  })
  await app.ready()
  try {
    const result = await request(app.server).get('/data')
    expect(result.text).toBe('first')
    expect(result.headers['cache-control']).toBe('private')
    await plugin.flush()
    expect(backend.updateInputs).toHaveLength(0)
  } finally {
    await app.close()
    await cache.close()
  }
})

it('skips the route handler if the client disconnects during a cache hit', async () => {
  const { cache } = controlledCache()
  const app = Fastify()
  const plugin = adaptiveFastifyCache({ cache, key: () => 'item' })
  await app.register(plugin)
  const sending = gate()
  const closed = gate()
  const finish = gate()
  const handler = vi.fn(() => 'document')
  app.addHook('onSend', async (_req, reply, payload) => {
    if (reply.getHeader('x-cache') === 'HIT') {
      reply.raw.once('close', closed.resolve)
      sending.resolve()
      await finish.promise
    }
    return payload
  })
  app.get('/data', handler)
  const origin = await app.listen({ host: '127.0.0.1', port: 0 })
  try {
    expect((await app.inject('/data')).payload).toBe('document')
    await plugin.flush()
    const client = get(origin + '/data')
    client.on('error', () => {})
    await sending.promise
    client.destroy()
    await closed.promise
    finish.resolve()
    await setImmediate()
    expect(handler).toHaveBeenCalledOnce()
  } finally {
    finish.resolve()
    await app.close()
    await cache.close()
  }
})

it('passes the live Fastify reply to handler write policies', async () => {
  const { cache, backend } = controlledCache()
  const app = Fastify()
  let sent: unknown
  let observed: unknown
  let afterSend: unknown
  const plugin = adaptiveFastifyCache({
    cache,
    shouldCache: (_req, response) => {
      if (response) {
        observed = response
        afterSend = response.getHeader?.('x-after-send')
      }
      return true
    },
  })
  await app.register(plugin)
  app.addHook('onResponse', async (_req, reply) => {
    reply.header('x-after-send', 'changed')
  })
  app.get('/data', (_req, reply) => {
    sent = reply
    return 'document'
  })
  try {
    expect((await app.inject('/data')).payload).toBe('document')
    await plugin.flush()
    expect(backend.updateInputs).toHaveLength(1)
    expect(observed === sent).toBe(true)
    expect(afterSend).toBeUndefined()
  } finally {
    await app.close()
    await cache.close()
  }
})
