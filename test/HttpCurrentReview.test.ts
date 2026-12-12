import { EventEmitter, once } from 'node:events'
import { request as httpRequest } from 'node:http'
import { performance } from 'node:perf_hooks'
import { setTimeout as realTimeout } from 'node:timers/promises'
import express from 'express'
import Fastify from 'fastify'
import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'
import { adaptiveExpressCache } from '../src/AdaptiveExpressCache'
import { adaptiveFastifyCache } from '../src/AdaptiveFastifyCache'
import { watchHttpResponse } from '../src/httpResponse'
import { gate } from './helpers/coreCache'
import { controlledCache } from './helpers/httpFixtures'

type Response = {
  status: number
  body?: string
  headers?: Record<string, string>
}

const harness = async (framework: 'Express' | 'Fastify', handler: (headers: Record<string, unknown>) => Response) => {
  const { cache, backend } = controlledCache()
  const headers = { host: 'localhost:80' }
  if (framework === 'Express') {
    const adapter = adaptiveExpressCache({ cache })
    const app = express()
    app.get('/data', adapter, (req, res) => {
      const response = handler(req.headers)
      for (const [name, value] of Object.entries(response.headers ?? {})) res.set(name, value)
      res.status(response.status).send(response.body)
    })
    return {
      backend,
      flush: adapter.flush,
      close: () => cache.close(),
      get: async (query = '', requestHeaders: Record<string, string> = {}) => {
        const response = await request(app)
          .get('/data' + query)
          .set({ ...headers, ...requestHeaders })
        return { status: response.status, body: response.text, headers: response.headers }
      },
    }
  }
  const adapter = adaptiveFastifyCache({ cache })
  const app = Fastify()
  await app.register(adapter)
  app.get('/data', (req, reply) => {
    const response = handler(req.headers)
    for (const [name, value] of Object.entries(response.headers ?? {})) reply.header(name, value)
    return reply.code(response.status).send(response.body)
  })
  return {
    backend,
    flush: adapter.flush,
    close: async () => {
      await app.close()
      await cache.close()
    },
    get: async (query = '', requestHeaders: Record<string, string> = {}) => {
      const response = await app.inject({ url: '/data' + query, headers: { ...headers, ...requestHeaders } })
      return { status: response.statusCode, body: response.payload, headers: response.headers }
    },
  }
}

describe.each(['Express', 'Fastify'] as const)('%s HTTP behavior', (framework) => {
  it('forces refresh without reading the old response', async () => {
    let calls = 0
    const app = await harness(framework, () => ({ status: 200, body: String(++calls) }))
    try {
      expect((await app.get()).body).toBe('1')
      await app.flush()
      const fetch = vi.spyOn(app.backend, 'fetch').mockRejectedValueOnce(new Error('Unable to read old response'))
      const refreshed = await app.get('?refresh=true')
      expect(refreshed.body).toBe('2')
      expect(refreshed.headers['x-cache']).toBe('BYPASS')
      expect(fetch).not.toHaveBeenCalled()
      fetch.mockRestore()
      await app.flush()
      const hit = await app.get()
      expect(hit.body).toBe('2')
      expect(hit.headers['x-cache']).toBe('HIT')
    } finally {
      await app.close()
    }
  })

  it.each(['if-none-match', 'if-modified-since'])('lets the origin evaluate a warm %s request', async (name) => {
    const app = await harness(framework, (headers) =>
      headers[name] === undefined ? { status: 200, body: 'document' } : { status: 304 },
    )
    try {
      expect((await app.get()).body).toBe('document')
      await app.flush()
      const condition = name === 'if-none-match' ? '"current"' : 'Fri, 11 Dec 2026 00:00:00 GMT'
      const response = await app.get('', { [name]: condition })
      expect(response.status).toBe(304)
      expect(response.headers['x-cache']).toBe('BYPASS')
      expect((await app.get()).headers['x-cache']).toBe('HIT')
    } finally {
      await app.close()
    }
  })

  it('preserves the attachment filename on a cache hit', async () => {
    const disposition = 'attachment; filename="report.txt"'
    const app = await harness(framework, () => ({
      status: 200,
      body: 'report',
      headers: { 'content-disposition': disposition },
    }))
    try {
      expect((await app.get()).headers['content-disposition']).toBe(disposition)
      await app.flush()
      const hit = await app.get()
      expect(hit.headers['x-cache']).toBe('HIT')
      expect(hit.headers['content-disposition']).toBe(disposition)
    } finally {
      await app.close()
    }
  })
})

it('does not publish an Express handler response when its transport closes before finish', async () => {
  const { cache, backend } = controlledCache()
  const adapter = adaptiveExpressCache({ cache })
  const transport = Object.assign(new EventEmitter(), {
    statusCode: 200,
    writableEnded: false,
    set: vi.fn(),
    send: vi.fn(() => transport.emit('close')),
  })
  try {
    await adapter({ originalUrl: '/data', query: {}, method: 'GET' }, transport, () => transport.send('data'))
    await adapter.flush()
    expect(transport.send).toHaveBeenCalledExactlyOnceWith('data')
    expect(backend.updateInputs).toHaveLength(0)
  } finally {
    await cache.close()
  }
})

it('does not cache an Express response with directly committed headers', async () => {
  const { cache, backend } = controlledCache()
  const adapter = adaptiveExpressCache({ cache, includeHeaders: false })
  const app = express()
  app.disable('x-powered-by')
  app.get('/data', adapter, (_req, res) => {
    res.writeHead(200, { 'cache-control': 'private' })
    res.end('document')
  })
  try {
    const response = await request(app).get('/data')
    expect(response.headers['cache-control']).toBe('private')
    expect(response.text).toBe('document')
    await adapter.flush()
    expect(backend.updateInputs).toHaveLength(0)
  } finally {
    await cache.close()
  }
})

it('drains Express writes when an async handler sends after a client disconnects', async () => {
  const { cache, backend } = controlledCache()
  const adapter = adaptiveExpressCache({ cache })
  const app = express()
  const entered = gate(),
    disconnected = gate(),
    finishHandler = gate(),
    sent = gate()
  app.get('/data', adapter, async (_req, res) => {
    res.once('close', disconnected.resolve)
    entered.resolve()
    await finishHandler.promise
    res.send('late response')
    sent.resolve()
  })
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected a TCP listener')
  const client = httpRequest({ host: '127.0.0.1', port: address.port, path: '/data' })
  client.on('error', () => {})
  client.end()
  try {
    await entered.promise
    client.destroy()
    await disconnected.promise
    finishHandler.resolve()
    await sent.promise
    const drained = await Promise.race([adapter.flush().then(() => true), realTimeout(500, false)])
    expect(drained).toBe(true)
    expect(backend.updateInputs).toHaveLength(0)
  } finally {
    client.destroy()
    finishHandler.resolve()
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
    await cache.close()
  }
})

it('bounds the wait for a stalled Express response to finish', async () => {
  const { cache, backend } = controlledCache()
  const adapter = adaptiveExpressCache({ cache, loadTimeoutMs: 20 })
  const transport = Object.assign(new EventEmitter(), {
    statusCode: 200,
    writableEnded: true,
    set: vi.fn(),
    send: vi.fn(),
  })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
  try {
    await adapter({ originalUrl: '/data', query: {}, method: 'GET' }, transport, () => transport.send('data'))
    const flushing = adapter.flush()
    await vi.advanceTimersByTimeAsync(20)
    await flushing
    transport.emit('finish')
    expect(transport.listenerCount('finish')).toBe(0)
    expect(backend.updateInputs).toHaveLength(0)
  } finally {
    clock.mockRestore()
    vi.useRealTimers()
    await cache.close()
  }
})

it.each(['writableFinished', 'destroyed', 'closed'] as const)(
  'settles when response observation begins after %s',
  async (state) => {
    const transport = Object.assign(new EventEmitter(), { writableEnded: state === 'writableFinished', [state]: true })
    const response = watchHttpResponse(transport, { statusCode: 201 })
    if (state === 'writableFinished') await expect(response.completion).resolves.toMatchObject({ statusCode: 201 })
    else await expect(response.completion).resolves.toBeUndefined()
    expect(response.signal.aborted).toBe(state !== 'writableFinished')
    expect(transport.eventNames()).toEqual([])
  },
)
