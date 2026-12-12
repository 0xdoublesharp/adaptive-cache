import { get } from 'node:http'
import { setImmediate } from 'node:timers'
import express from 'express'
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import request from 'supertest'
import { expect, it, vi } from 'vitest'
import { adaptiveExpressCache } from '../src/AdaptiveExpressCache'
import { adaptiveFastifyCache } from '../src/AdaptiveFastifyCache'
import { gate } from './helpers/coreCache'
import { ControlledBackend, controlledCache } from './helpers/httpFixtures'

it.each(['handler', 'loader'])(
  'evaluates Express %s policy before finish observers change the live status',
  async (mode) => {
    const { cache, backend } = controlledCache()
    const app = express()
    let status: number | undefined
    const adapter = adaptiveExpressCache<express.Request>({
      cache,
      shouldCache: (req, response) => {
        if (response && response === req.res) status = response.statusCode
        return !response || response.statusCode === 200
      },
      loader:
        mode === 'loader'
          ? async (req) => {
              req.res!.status(201)
              return 'document'
            }
          : undefined,
    })
    app.get(
      '/data',
      (_req, res, next) => {
        res.once('finish', () => {
          res.statusCode = 200
        })
        next()
      },
      adapter,
      (_req, res) => res.status(201).send('document'),
    )
    try {
      expect((await request(app).get('/data')).status).toBe(201)
      await adapter.flush()
      expect(status).toBe(201)
      expect(backend.updateInputs).toHaveLength(0)
    } finally {
      await cache.close()
    }
  },
)

it('uses header getters for an Express-compatible loader without transport events or a header map', async () => {
  const { cache, backend } = controlledCache()
  const adapter = adaptiveExpressCache({ cache, loader: async () => 'document' })
  const response = {
    set: vi.fn(),
    send: vi.fn(),
    statusCode: 200,
    getHeader: (name: string) => (name === 'content-type' ? 'text/plain' : undefined),
  }
  try {
    await adapter({ originalUrl: '/data', query: {} }, response, vi.fn())
    await adapter.flush()
    expect(response.send).toHaveBeenCalledExactlyOnceWith('document')
    expect(backend.updateInputs[0].encodedData).toContain('text/plain')
  } finally {
    await cache.close()
  }
})

it('keeps the Express loader status sent to the client when finish observers mutate the response', async () => {
  const { cache, backend } = controlledCache()
  const app = express()
  const adapter = adaptiveExpressCache<express.Request>({
    cache,
    loader: async (req) => {
      req.res!.status(404)
      return 'missing'
    },
  })
  app.get(
    '/data',
    (_req, res, next) => {
      res.once('finish', () => {
        res.statusCode = 200
      })
      next()
    },
    adapter,
  )
  try {
    expect((await request(app).get('/data')).status).toBe(404)
    await adapter.flush()
    expect(backend.updateInputs).toHaveLength(0)
  } finally {
    await cache.close()
  }
})

it.each(['Express', 'Fastify'])('skips a late %s handler write after owned closure', async (framework) => {
  const backend = new ControlledBackend()
  if (framework === 'Express') {
    const app = express()
    const adapter = adaptiveExpressCache({ backend })
    const set = vi.spyOn(adapter.cache, 'set')
    app.get('/data', adapter, async (_req, res) => {
      await adapter.close()
      res.send('late')
    })
    expect((await request(app).get('/data')).text).toBe('late')
    expect(set).not.toHaveBeenCalled()
  } else {
    const app = Fastify()
    const plugin = adaptiveFastifyCache({ backend })
    const set = vi.spyOn(plugin.cache, 'set')
    await app.register(plugin)
    app.get('/data', async () => {
      await plugin.close()
      return 'late'
    })
    try {
      expect((await app.inject('/data')).payload).toBe('late')
      expect(set).not.toHaveBeenCalled()
    } finally {
      await app.close()
    }
  }
  expect(backend.quitCalls).toBe(1)
})

it.each(['handler', 'loader'])('runs late Fastify preHandlers before a %s lookup', async (mode) => {
  const { cache, backend } = controlledCache()
  const app = Fastify()
  const source = vi.fn(async () => 'document')
  const plugin = adaptiveFastifyCache({ cache, loader: mode === 'loader' ? source : undefined })
  await app.register(plugin)
  let allowed = true
  app.addHook('onRoute', (route) => {
    route.preHandler = [
      ...(route.preHandler ? [route.preHandler].flat() : []),
      async (_req: FastifyRequest, reply: FastifyReply) => {
        if (!allowed) return reply.code(403).send('denied')
      },
    ]
  })
  app.get('/data', source)
  try {
    expect((await app.inject('/data')).payload).toBe('document')
    await plugin.flush()
    expect((await app.inject('/data')).headers['x-cache']).toBe('HIT')
    allowed = false
    const read = vi.spyOn(backend, 'fetch')
    expect((await app.inject('/data')).statusCode).toBe(403)
    expect((await app.inject('/data?refresh=true')).statusCode).toBe(403)
    expect(read).not.toHaveBeenCalled()
    expect(source).toHaveBeenCalledTimes(1)
  } finally {
    await app.close()
    await cache.close()
  }
})

it('preserves Fastify callback-style handlers and their bound instance', async () => {
  const { cache } = controlledCache()
  const app = Fastify()
  const plugin = adaptiveFastifyCache({ cache })
  await app.register(plugin)
  app.get('/data', function (_req, reply) {
    setImmediate(() => reply.send(this === app ? 'later' : 'wrong instance'))
  })
  try {
    expect((await app.inject('/data')).payload).toBe('later')
    await plugin.flush()
    expect((await app.inject('/data')).headers['x-cache']).toBe('HIT')
    expect((await app.inject({ url: '/data', headers: { cookie: 'a=b' } })).payload).toBe('later')
  } finally {
    await app.close()
    await cache.close()
  }
})

it('uses the Fastify response policy at finish, before onResponse observers run', async () => {
  const { cache, backend } = controlledCache()
  const app = Fastify()
  app.addHook('onResponse', async (_req, reply) => {
    reply.header('cache-control', 'public')
  })
  const plugin = adaptiveFastifyCache({ cache })
  await app.register(plugin)
  app.get('/data', (_req, reply) => reply.header('cache-control', 'private').send('document'))
  try {
    expect((await app.inject('/data')).headers['cache-control']).toBe('private')
    await plugin.flush()
    expect(backend.updateInputs).toHaveLength(0)
  } finally {
    await app.close()
    await cache.close()
  }
})

it('publishes a completed Fastify handler response when an onResponse observer fails', async () => {
  const { cache } = controlledCache()
  const app = Fastify()
  app.addHook('onResponse', async () => {
    throw new Error('observer unavailable')
  })
  const plugin = adaptiveFastifyCache({ cache })
  await app.register(plugin)
  app.get('/data', () => 'document')
  try {
    expect((await app.inject('/data')).payload).toBe('document')
    await plugin.flush()
    expect((await app.inject('/data')).headers['x-cache']).toBe('HIT')
  } finally {
    await app.close()
    await cache.close()
  }
})

it('discards a rejected Fastify send when a handler sends its own fallback', async () => {
  const { cache, backend } = controlledCache()
  const app = Fastify()
  app.addHook('onRequest', async (_req, reply) => {
    const send = reply.send
    reply.send = function (payload) {
      if (payload === 'candidate') throw new Error('unavailable')
      return send.call(this, payload)
    }
  })
  const plugin = adaptiveFastifyCache({ cache })
  await app.register(plugin)
  app.get('/data', (_req, reply) => {
    try {
      return reply.send('candidate')
    } catch {
      return reply.send('fallback')
    }
  })
  try {
    expect((await app.inject('/data')).payload).toBe('fallback')
    await plugin.flush()
    expect(backend.updateInputs).toHaveLength(0)
  } finally {
    await app.close()
    await cache.close()
  }
})

it('discards a Fastify handler candidate when an onSend failure finishes via an error handler', async () => {
  const { cache, backend } = controlledCache()
  const app = Fastify()
  const plugin = adaptiveFastifyCache({ cache })
  await app.register(plugin)
  app.addHook('onSend', async (_req, _reply, payload) => {
    if (payload === 'candidate') throw new Error('unavailable')
    return payload
  })
  app.setErrorHandler((_error, _req, reply) => reply.code(200).send('fallback'))
  app.get('/data', () => 'candidate')
  try {
    expect((await app.inject('/data')).payload).toBe('fallback')
    await plugin.flush()
    expect(backend.updateInputs).toHaveLength(0)
  } finally {
    await app.close()
    await cache.close()
  }
})

it('drains without publishing when a Fastify client disconnects during onSend', async () => {
  const { cache, backend } = controlledCache()
  const app = Fastify()
  const plugin = adaptiveFastifyCache({ cache })
  await app.register(plugin)
  const entered = gate()
  const closed = gate()
  const release = gate()
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.raw.once('close', closed.resolve)
    entered.resolve()
    await release.promise
    return payload
  })
  app.get('/data', () => 'document')
  const origin = await app.listen({ host: '127.0.0.1', port: 0 })
  const client = get(origin + '/data')
  client.on('error', () => {})
  try {
    await entered.promise
    client.destroy()
    await closed.promise
    await plugin.flush()
    expect(backend.updateInputs).toHaveLength(0)
  } finally {
    client.destroy()
    release.resolve()
    await app.close()
    await cache.close()
  }
})
