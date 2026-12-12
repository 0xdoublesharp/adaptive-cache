import {
  createHttpLoader,
  HttpSourceError,
  isHttpLoadCancellation,
  unwrapHttpSourceError,
  UNSHAREABLE_HTTP_RESULT,
} from './httpLoader'
import {
  encodeHttpResponse,
  decodeHttpResponse,
  cloneHttpBody,
  cachedPolicyResponse,
  CachedHttpHeaders,
  getReplayableHttpHeaders,
  HttpResponseTransport,
  watchHttpResponse,
} from './httpResponse'
import {
  boundedNegativeTTL,
  buildHttpCacheKey,
  hasCacheableResponseHeaders,
  HttpPolicyOptions,
  HttpResponseLike,
  isCacheableHttpBody,
  isRequestCacheable,
  isResponseCacheable,
  normalizeHttpBody,
  snapshotHttpResponse,
} from './httpPolicy'
import { AdaptiveCache } from './AdaptiveCache'
import { AdaptiveCacheHit, AdaptiveCacheLoaderContext, AdaptiveCacheLoadOptions, AdaptiveCacheOptions } from './types'

export type FastifyRequestLike = {
  method?: string
  url: string
  query: any
  params?: unknown
  headers?: Record<string, unknown>
  get?: (name: string) => unknown
  header?: (name: string) => unknown
}

export type FastifyReplyLike = HttpResponseLike & {
  sent?: boolean
  header: (name: string, value: any) => FastifyReplyLike
  getHeaders?: () => Record<string, unknown>
  send: (payload?: any) => any
  serializer: (fn: (payload: any) => string) => FastifyReplyLike
}

type FastifyRouteReply = FastifyReplyLike & { raw: HttpResponseTransport }

type FastifyInstanceLike = {
  addHook: (name: 'onRoute' | 'onRequest' | 'onError' | 'onClose', handler: (...args: any[]) => unknown) => unknown
}

export type AdaptiveFastifyCacheOptions<Req extends FastifyRequestLike = FastifyRequestLike> = AdaptiveCacheOptions &
  HttpPolicyOptions<Req> & {
    cache?: AdaptiveCache
    tags?: string[] | ((req: Req) => string[])
    loader?: (req: Req, context: AdaptiveCacheLoaderContext) => Promise<unknown>
  }

export type AdaptiveFastifyCachePlugin<Req extends FastifyRequestLike = FastifyRequestLike> = ((
  instance: FastifyInstanceLike,
  registrationOptions?: { prefix?: string },
) => Promise<void>) & {
  cache: AdaptiveCache
  clear: (req: Req) => Promise<void>
  flush: () => Promise<void>
  close: () => Promise<void>
}

const setCachedHeaders = (reply: FastifyReplyLike, headers?: CachedHttpHeaders) => {
  for (const [name, value] of Object.entries(headers || {})) reply.header(name, value)
}

const setHitHeaders = (reply: FastifyReplyLike, includeHeaders: boolean, hit: AdaptiveCacheHit<unknown>) => {
  if (includeHeaders) {
    reply.header('X-Cache', 'HIT')
    reply.header('X-Cache-TTL', hit.ttl.toString())
  }
  if (hit.metadata) {
    reply.header('X-Cache-Data-TTL', hit.metadata.dataTTL)
    reply.header('X-Cache-Last-Modified', hit.metadata.lastChanged || 'unknown')
    reply.header('X-Cache-Refreshed', hit.metadata.changeCount)
  }
}

const captureResponse = (body: unknown, reply: HttpResponseLike) => ({
  body: cloneHttpBody(normalizeHttpBody(body)),
  statusCode: reply.statusCode,
  headers: getReplayableHttpHeaders(reply.getHeaders?.(), reply.getHeader?.('content-type')),
})

// The final status/headers determine storage policy, while each request must
// enter Fastify's serialization and send hooks with the original representation.
const finalizeResponse = (
  candidate: ReturnType<typeof captureResponse>,
  reply: HttpResponseLike,
  policyHeaders: string[] | undefined,
) =>
  Object.assign(
    encodeHttpResponse(
      candidate.body,
      reply.statusCode,
      reply.getHeader?.('content-type'),
      reply.getHeaders?.(),
      policyHeaders,
    ),
    { fastifyReplay: { statusCode: candidate.statusCode, headers: candidate.headers } },
  )

const replayResponse = (data: any, response: ReturnType<typeof decodeHttpResponse>) => ({
  ...response,
  ...(data?.__adaptiveCacheHttpResponse === 1 ? data.fastifyReplay : undefined),
})

const captureWriteToken = async (cache: AdaptiveCache): Promise<{ token?: string; writable: boolean }> => {
  if (!cache.supportsWriteFencing()) return { writable: true }
  try {
    return { token: await cache.captureWriteToken(), writable: true }
  } catch (error) {
    cache.logger.warn('adaptiveCache failed to capture write token:', error)
    return { writable: false }
  }
}

const asFastifyPlugin = <Req extends FastifyRequestLike>(plugin: AdaptiveFastifyCachePlugin<Req>) =>
  Object.assign(plugin, {
    [Symbol.for('skip-override')]: true,
    [Symbol.for('fastify.display-name')]: 'adaptive-fastify-cache',
    [Symbol.for('plugin-meta')]: { name: 'adaptive-fastify-cache' },
  })

export const adaptiveFastifyCache = <Req extends FastifyRequestLike = FastifyRequestLike>(
  options: AdaptiveFastifyCacheOptions<Req> = {},
): AdaptiveFastifyCachePlugin<Req> => {
  const {
    redisPrefix = 'adaptive:',
    keyPrefix,
    includeHeaders = true,
    forceRefresh = false,
    tags,
    ignoreQueryParams,
    loader,
  } = options
  const cachePrefix = keyPrefix || redisPrefix
  const owned = !options.cache
  const cacheInstance = options.cache || new AdaptiveCache(options)
  const rawHeaders = new WeakMap<object, Record<string, unknown>>()
  const requestCacheKey = (req: Req) =>
    buildHttpCacheKey({
      req,
      requestPath: req.url.split('?')[0],
      query: req.query,
      cachePrefix,
      ignoreQueryParams,
      key: options.key,
      varyBy: options.varyBy,
      rawHeaders: rawHeaders.get(req),
    })
  const pendingWrites = new Set<Promise<unknown>>()
  const bypassed = new WeakSet<FastifyRequestLike>()
  let closed = false
  let closePromise: Promise<void> | undefined

  const trackWrite = (promise: Promise<unknown>) => {
    pendingWrites.add(promise)
    const forget = () => pendingWrites.delete(promise)
    void promise.then(forget, forget)
    return promise
  }

  const clear = async (req: Req): Promise<void> => {
    if (owned && closed) throw new Error('HTTP cache adapter is closed')
    const key = requestCacheKey(req)
    if (!key) throw new TypeError('Custom cache key must be a non-empty string')
    await cacheInstance.clear(key)
  }

  const flush = async () => {
    await Promise.allSettled([...pendingWrites])
    await cacheInstance.flush()
  }

  const close = (): Promise<void> => {
    if (!owned) return Promise.resolve()
    if (!closePromise) {
      closed = true
      closePromise = cacheInstance.close()
    }
    return closePromise
  }

  const responseCacheable = (req: Req, response: HttpResponseLike, policyResponse = response) => {
    try {
      return isResponseCacheable(req, response, options, policyResponse)
    } catch (error) {
      cacheInstance.logger.warn('adaptiveCache response policy failed:', error)
      return false
    }
  }

  const plugin = async (instance: FastifyInstanceLike, registrationOptions: { prefix?: string } = {}) => {
    const prefix = (registrationOptions.prefix || '').replace(/\/$/, '')
    const handleRequest = async (req: Req, reply: FastifyRouteReply) => {
      let sendStarted = false
      const transport = loader ? watchHttpResponse(reply.raw, reply) : undefined
      const { loadOnce, wait, remaining, signal, expire } = createHttpLoader(
        (context) => loader!(req, context),
        cacheInstance.resolveLoadTimeoutMs(options),
        transport?.signal,
      )
      const serveBypass = async (diagnostic: 'BYPASS' | 'RETRY' = 'BYPASS') => {
        if (includeHeaders || diagnostic === 'RETRY') reply.header('X-Cache', diagnostic)
        if (loader) {
          try {
            return reply.send(await wait(loadOnce))
          } catch (error) {
            throw unwrapHttpSourceError(error)
          }
        }
      }
      if (owned && closed) return serveBypass()

      const allowsReplay = () => hasCacheableResponseHeaders(reply, options.varyBy)
      let requestEligible: boolean
      try {
        requestEligible = isRequestCacheable(req, options, rawHeaders.get(req))
      } catch (error) {
        cacheInstance.logger.warn('adaptiveCache request policy failed:', error)
        return serveBypass('RETRY')
      }

      if (!requestEligible || !allowsReplay()) {
        return serveBypass()
      }

      const overrideCache = req.query?.refresh === 'true' || forceRefresh

      try {
        const adaptiveCacheKey = requestCacheKey(req)
        if (!adaptiveCacheKey) return serveBypass()

        if (loader) {
          const existing = overrideCache
            ? null
            : await wait(() => cacheInstance.get(adaptiveCacheKey, { allowStale: true }))
          if (existing) {
            const cached = decodeHttpResponse(existing.data)
            if (!responseCacheable(req, cachedPolicyResponse(cached))) {
              await wait(() => cacheInstance.clear(adaptiveCacheKey))
            } else if (!existing.stale) {
              if (!allowsReplay()) return serveBypass()
              const response = replayResponse(existing.data, cached)
              setHitHeaders(reply, includeHeaders, existing)
              if (response.statusCode) reply.statusCode = response.statusCode
              setCachedHeaders(reply, response.headers)
              return reply.send(response.body)
            }
          }

          if (includeHeaders) reply.header('X-Cache', overrideCache ? 'BYPASS' : 'MISS')
          const loaderResponse = snapshotHttpResponse(reply)
          const loadOptions: AdaptiveCacheLoadOptions<unknown> = {
            maxTTL: (data) => {
              const response = decodeHttpResponse(data)
              const value = cacheInstance.resolveMaxTTL(cloneHttpBody(response.body), { maxTTL: options.maxTTL })
              return response.statusCode === 404 ? boundedNegativeTTL(options.negativeTTL, value) : value
            },
            tags: Array.isArray(tags) ? tags : typeof tags === 'function' ? tags(req) : [],
            // A background result cannot pass this request's final response
            // hooks after its stale response has already been sent.
            staleWhileRevalidate: 0,
            staleIfError: options.staleIfError,
            negativeTTL: options.negativeTTL,
            isNegative: (data) => decodeHttpResponse(data).statusCode === 404,
            forceRefresh: overrideCache,
            lockWaitTimeoutMs: options.lockWaitTimeoutMs,
            loadTimeoutMs: remaining(),
            signal,
            shouldStore: (data: unknown) =>
              data !== UNSHAREABLE_HTTP_RESULT &&
              responseCacheable(req, cachedPolicyResponse(decodeHttpResponse(data))),
          }
          const value = await wait(() => {
            if (!allowsReplay()) return Promise.resolve(UNSHAREABLE_HTTP_RESULT)
            return trackWrite(
              cacheInstance.getOrSet(
                adaptiveCacheKey,
                async (context) => {
                  const body = await loadOnce(context)
                  expire()
                  if (
                    signal.aborted ||
                    !allowsReplay() ||
                    !responseCacheable(req, loaderResponse) ||
                    !isCacheableHttpBody(body)
                  )
                    return UNSHAREABLE_HTTP_RESULT
                  const candidate = captureResponse(body, loaderResponse)
                  sendStarted = true
                  try {
                    reply.send(cloneHttpBody(candidate.body))
                  } catch (error) {
                    sendStarted = false
                    throw new HttpSourceError(error)
                  }
                  const finalReply = await transport!.completion
                  return finalReply && !bypassed.has(req) && responseCacheable(req, finalReply)
                    ? finalizeResponse(candidate, finalReply, options.policyHeaders)
                    : UNSHAREABLE_HTTP_RESULT
                },
                loadOptions,
              ),
            )
          })
          if (sendStarted) return reply
          if (!allowsReplay()) return serveBypass()
          if (value === UNSHAREABLE_HTTP_RESULT) return reply.send(await wait(loadOnce))
          const response = decodeHttpResponse(value)
          if (!responseCacheable(req, cachedPolicyResponse(response))) {
            await wait(() => cacheInstance.clear(adaptiveCacheKey))
            return reply.send(await wait(loadOnce))
          }
          const replay = replayResponse(value, response)
          if (replay.statusCode) reply.statusCode = replay.statusCode
          setCachedHeaders(reply, replay.headers)
          return reply.send(cloneHttpBody(replay.body))
        }

        const result = overrideCache ? null : await wait(() => cacheInstance.get(adaptiveCacheKey))
        if (!allowsReplay()) return serveBypass()
        if (result) {
          const response = decodeHttpResponse(result.data)
          if (responseCacheable(req, cachedPolicyResponse(response))) {
            const replay = replayResponse(result.data, response)
            setHitHeaders(reply, includeHeaders, result)
            if (replay.statusCode) reply.statusCode = replay.statusCode
            setCachedHeaders(reply, replay.headers)
            return reply.send(replay.body)
          }
        }

        if (includeHeaders) reply.header('X-Cache', overrideCache ? 'BYPASS' : 'MISS')
        const writeFence = await wait(() => captureWriteToken(cacheInstance))
        if (writeFence.writable) captureHandlerResponse(req, reply, adaptiveCacheKey, writeFence.token)
      } catch (error) {
        if (sendStarted) return reply
        if (loader && (error instanceof HttpSourceError || isHttpLoadCancellation(error)))
          throw unwrapHttpSourceError(error)
        cacheInstance.logger.warn('adaptiveCache failed to fetch data:', error)
        reply.header('X-Cache', 'RETRY')
        if (loader) {
          try {
            return reply.send(await wait(loadOnce))
          } catch (sourceError) {
            throw unwrapHttpSourceError(sourceError)
          }
        }
      }
    }

    instance.addHook('onRequest', async (req: Req) => {
      rawHeaders.set(req, { ...req.headers })
    })

    const captureHandlerResponse = (
      req: Req,
      reply: FastifyRouteReply,
      adaptiveCacheKey: string,
      writeToken?: string,
    ) => {
      const update = async (
        candidate: ReturnType<typeof captureResponse>,
        finalReply: HttpResponseLike | undefined,
      ) => {
        if (!finalReply || closed || bypassed.has(req)) return
        const response = finalizeResponse(candidate, finalReply, options.policyHeaders)
        const payload = candidate.body
        let body = payload
        if (typeof payload === 'string') {
          try {
            body = JSON.parse(payload)
          } catch {
            // Plain text stays plain text for dynamic TTL callbacks.
          }
        }
        let currentMaxTTL = cacheInstance.resolveMaxTTL(cloneHttpBody(body), { maxTTL: options.maxTTL })
        if (typeof options.maxTTL === 'function') cacheInstance.logger.debug('Overriding maxTTL:', currentMaxTTL)
        if (finalReply.statusCode === 404) {
          currentMaxTTL = boundedNegativeTTL(options.negativeTTL, currentMaxTTL) as number
        }
        const requestTags = Array.isArray(tags) ? tags : typeof tags === 'function' ? tags(req) : []
        await cacheInstance.set(adaptiveCacheKey, response, {
          maxTTL: currentMaxTTL,
          tags: requestTags,
          writeToken,
          ...(finalReply.statusCode === 404 ? { staleTTL: 0 } : {}),
        })
      }

      // Per-response serializers installed inside a handler would be missing on a hit.
      const serializer = reply.serializer
      reply.serializer = function (fn) {
        bypassed.add(req)
        return serializer.call(this, fn)
      }
      const send = reply.send
      reply.send = function (body: unknown) {
        reply.send = send
        if (
          bypassed.has(req) ||
          reply.raw.headersSent ||
          reply.raw.destroyed ||
          reply.raw.closed ||
          !isCacheableHttpBody(body)
        )
          return send.call(this, body)
        const candidate = captureResponse(body, reply)
        // Snapshot at finish before onResponse observers can change headers or
        // prevent later observers from running. A synchronous throw may lead to
        // a separate fallback response, so only track a successful send call.
        const { completion } = watchHttpResponse(
          reply.raw,
          reply,
          cacheInstance.resolveLoadTimeoutMs(options),
          (snapshot) => responseCacheable(req, snapshot, reply),
        )
        const sent = send.call(this, cloneHttpBody(candidate.body))
        trackWrite(
          completion
            .then((finalReply) => update(candidate, finalReply))
            .catch((error) => cacheInstance.logger.error('Cache update failed:', error)),
        )
        return sent
      }
    }

    instance.addHook('onRoute', (route: { url: string; handler: (this: unknown, ...args: any[]) => unknown }) => {
      if (prefix && route.url !== prefix && !route.url.startsWith(prefix + '/')) return
      const originalHandler = route.handler
      route.handler = function (req: Req, reply: FastifyRouteReply) {
        const method = req.method?.toUpperCase()
        if (method && method !== 'GET' && !(loader && method === 'HEAD')) return originalHandler.call(this, req, reply)
        // A later onRoute hook may append a preHandler. Only the handler runs
        // after the whole chain, including authorization and request transforms.
        return handleRequest(req, reply).then(() => {
          if (reply.sent || reply.raw.destroyed || reply.raw.closed || loader) return
          const result = originalHandler.call(this, req, reply)
          // A synchronous callback-style handler may send later. Fastify treats
          // a promise resolving to undefined as an immediate empty response.
          return result === undefined ? reply : result
        })
      }
    })

    instance.addHook('onError', async (req: Req) => {
      bypassed.add(req)
    })

    instance.addHook('onClose', close)
  }

  return asFastifyPlugin(Object.assign(plugin, { cache: cacheInstance, clear, flush, close }))
}
