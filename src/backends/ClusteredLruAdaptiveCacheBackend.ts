import { addLruControlKeys, fetchLruMany, lruFetchResult, validateLruControls } from './lruRead'
import {
  type LruEnvelope,
  METADATA_SIZE_OVERHEAD_BYTES,
  toFiniteNumber,
  calculateNextMetadata,
  metadataFromEnvelope,
  createEnvelope,
  estimateEnvelopeSize,
} from './lruEnvelope'
import { Logger } from '../lib/logger'
import { normalizeCacheTags } from '../tagValidation'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import cluster from 'node:cluster'
import { installClusteredLockHandler, releasePrimaryLock, requestClusteredLock } from './clusteredLruLocks'
import {
  AdaptiveCacheBackend,
  AdaptiveCacheEvent,
  AdaptiveCacheBackendFetchInput,
  AdaptiveCacheBackendUpdateInput,
  AdaptiveCacheFetchResult,
  AdaptiveCacheLruOptions,
  AdaptiveCacheMetadata,
  AdaptiveCacheUpdateResult,
  ShouldRefreshCacheEXISTS,
  ShouldRefreshCacheUPDATE,
  ShouldRefreshCacheUPDATING,
  UpdateCacheAndReleaseLockLOCK_MISMATCH,
  UpdateCacheAndReleaseLockUPDATED,
} from '../types'

const DEFAULT_LRU_MAX_SIZE_BYTES = 64 * 1024 * 1024
const entrySize = (key: string, valueBytes: number) => Buffer.byteLength(key, 'utf8') + valueBytes
const toLruTtlMs = (ms: number) => Math.max(1, Math.ceil(ms))

const assertUserKeys = (prefix: string, ...keys: string[]) => {
  const reserved = prefix + '__adaptive:'
  if (keys.some((key) => key.startsWith(reserved) || key === '__adaptive:legacy-barrier'))
    throw new RangeError('Cache key uses the reserved __adaptive: namespace')
}

const validateByteLimit = (name: string, value: number) => {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive safe integer`)
}

type ClusteredCache = {
  getCache(): Parameters<typeof releasePrimaryLock>[0]
  mGet(keys: string[], opts?: { bypassL1?: boolean }): Promise<Map<string, any>>
  get(key: string, opts?: Record<string, unknown>): Promise<any>
  set(key: string, value: any, opts?: { ttl?: number; size?: number; updateL1?: boolean }): Promise<boolean>
  setIfAbsent(key: string, value: any, opts?: { ttl?: number; size?: number }): Promise<boolean>
  delete(key: string): Promise<boolean>
  getRemainingTTL(key: string): Promise<number>
  clear(): Promise<void>
  destroy?(): Promise<boolean>
  healthCheck?(): Promise<void>
  stats?(): Promise<{ evictions: number }>
  localStats?(): unknown
  clearLocal?(): void
  withoutLocal?(): ClusteredCache
}

type SharedLocalCache = { key: string; cache: ClusteredCache; users: number }

// The peer only detaches its subscriber when it destroys the primary cache.
// Keep one subscribed wrapper per configuration ready for preserving reopens.
const sharedLocalCaches = new Map<string, SharedLocalCache>()
const sortOptions = (_key: string, value: unknown) =>
  value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).sort()) : value

// Expiry belongs to each member; refreshing one member never renews another.
const liveTagMembers = async (cache: ClusteredCache, key: string, indexes?: Map<string, unknown>) => {
  const value = (indexes ? indexes.get(key) : await cache.get(key, { bypassL1: true })) as
    string[] | Record<string, number> | undefined
  if (!value || typeof value !== 'object') return {}
  if (Array.isArray(value)) {
    if (!value.every((member) => typeof member === 'string')) return {}
    const remaining = await cache.getRemainingTTL(key)
    if (remaining <= 0) return {}
    const expiresAt = Date.now() + remaining
    return Object.fromEntries(value.map((member) => [member, expiresAt]))
  }
  const members = Object.entries(value)
  // Legacy tag keys share a namespace with user data and metadata.
  if (!members.every(([, expiresAt]) => Number.isFinite(expiresAt))) return {}
  const now = Date.now()
  return Object.fromEntries(members.filter(([, expiresAt]) => expiresAt > now))
}

const mutationQueues = new Map<string, Promise<unknown>>()
const barrierQueues = new Map<string, Promise<unknown>>()

const requireOptional = createRequire(__filename)

export class ClusteredLruAdaptiveCacheBackend implements AdaptiveCacheBackend {
  public static loadModule = () => requireOptional('@0xdoublesharp/lru-cache-clustered')

  public readonly name = 'clustered-lru' as const
  public readonly supportsTtlPolicies = true
  private readonly logger: Logger
  private readonly options: AdaptiveCacheLruOptions
  private readonly maxSizeBytes: number
  private readonly maxEntrySizeBytes: number
  private cachePromise?: Promise<ClusteredCache>
  private cache?: ClusteredCache
  private sharedLocalCache?: SharedLocalCache
  private pendingCapture?: { prefix: string; promise: Promise<string> }
  private lockHandlerReady?: Promise<unknown>
  private closed = false
  private listeners = new Set<(event: AdaptiveCacheEvent) => void>()
  private lastEvictions = 0

  public onEvent(listener: (event: AdaptiveCacheEvent) => void) {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private async reportEvictions(cache: ClusteredCache) {
    if (this.listeners.size === 0 || !cache.stats) return
    const count = (await cache.stats()).evictions
    const delta = Math.max(0, count - this.lastEvictions)
    this.lastEvictions = count
    if (delta)
      for (const listener of this.listeners) {
        try {
          listener({ type: 'eviction', timestamp: Date.now(), backend: this.name, layer: 'lru', count: delta })
        } catch {
          /* observers cannot break cache writes */
        }
      }
  }

  private get namespace() {
    return this.options.namespace || 'adaptive-cache'
  }

  private serialize<T>(operation: () => Promise<T>, queues = mutationQueues): Promise<T> {
    const namespace = this.namespace
    const previous = queues.get(namespace) || Promise.resolve()
    const current = previous.catch(() => undefined).then(operation)
    queues.set(namespace, current)
    void current
      .finally(() => {
        if (queues.get(namespace) === current) queues.delete(namespace)
      })
      .catch(() => undefined)
    return current
  }

  private async generation(key: string) {
    const cache = await this.getCache()
    let value = (await cache.get(key, { bypassL1: true })) as string | undefined
    if (!value) {
      await cache.setIfAbsent(key, randomUUID(), { size: entrySize(key, 64) })
      value = (await cache.get(key, { bypassL1: true })) as string | undefined
    }
    if (!value) throw new Error('Clustered LRU cannot retain invalidation barrier')
    return value
  }

  private assertGenerationFits(key: string) {
    if (entrySize(key, 64) > this.maxEntrySizeBytes) throw new Error('Clustered LRU cannot retain invalidation state')
  }

  private async setGeneration(key: string) {
    this.assertGenerationFits(key)
    const cache = await this.getCache()
    const value = randomUUID()
    const stored = await cache.set(key, value, { size: entrySize(key, 64), updateL1: true })
    const retained = (await cache.get(key, { bypassL1: true })) as string | undefined
    if (!stored || retained !== value) throw new Error('Clustered LRU cannot retain invalidation state')
  }

  public captureWriteToken(redisPrefix: string) {
    // Keep initialization ahead of later invalidations. Consecutive captures
    // in the same batch can use one primary snapshot until an invalidation queues.
    const pending = this.pendingCapture
    if (pending?.prefix === redisPrefix && barrierQueues.get(this.namespace) === pending.promise) return pending.promise
    const promise = this.serialize(() => this.readWriteToken(redisPrefix), barrierQueues)
    this.pendingCapture = { prefix: redisPrefix, promise }
    globalThis.queueMicrotask(() => {
      this.pendingCapture = undefined
    })
    return promise
  }

  private async readWriteToken(redisPrefix: string) {
    const cache = await this.getCache()
    const keys = ['__adaptive:legacy-barrier', redisPrefix + '__adaptive:barrier']
    const controls = await cache.mGet(keys, { bypassL1: true })
    const values = await Promise.all(keys.map((key) => controls.get(key) || this.generation(key)))
    return values.join(':')
  }

  private async advanceBarrier(redisPrefix?: string) {
    const key = redisPrefix === undefined ? '__adaptive:legacy-barrier' : redisPrefix + '__adaptive:barrier'
    await this.setGeneration(key)
  }

  private invalidate<T>(redisPrefix: string | undefined, cleanup: () => Promise<T>) {
    // Order barrier changes against all earlier mutations and token captures.
    // Subsequent captures only need the new barrier, not the full cleanup.
    const previous = mutationQueues.get(this.namespace)
    const barrier = this.serialize(async () => {
      await Promise.allSettled([previous])
      await this.advanceBarrier(redisPrefix)
    }, barrierQueues)
    return this.serialize(async () => {
      await barrier
      return cleanup()
    })
  }

  public async invalidateNamespace(redisPrefix: string) {
    const key = redisPrefix + '__adaptive:namespace'
    this.assertGenerationFits(key)
    return this.invalidate(redisPrefix, () => this.setGeneration(key))
  }

  constructor(options: AdaptiveCacheLruOptions | undefined, logger: Logger) {
    this.options = options || {}
    this.logger = logger
    this.maxSizeBytes = this.options.maxSizeBytes ?? DEFAULT_LRU_MAX_SIZE_BYTES
    this.maxEntrySizeBytes = this.options.maxEntrySizeBytes ?? Math.floor(this.maxSizeBytes * 0.1)
    validateByteLimit('lru.maxSizeBytes', this.maxSizeBytes)
    validateByteLimit('lru.maxEntrySizeBytes', this.maxEntrySizeBytes)
    if (this.maxEntrySizeBytes > this.maxSizeBytes)
      throw new RangeError('lru.maxEntrySizeBytes must not exceed lru.maxSizeBytes')
  }

  public async fetch(
    input: AdaptiveCacheBackendFetchInput,
  ): Promise<(AdaptiveCacheFetchResult & { writeToken?: string; revision?: string; freshUntil?: number }) | null> {
    assertUserKeys(input.redisPrefix, input.key, input.dataKey, input.metaKey)
    const cache = await this.getCache()
    const envelope = (await cache.get(input.dataKey)) as LruEnvelope | undefined
    if (!envelope || envelope.expiresAt <= Date.now()) return null
    const controls = new Set<string>()
    addLruControlKeys(controls, envelope, input)
    if (controls.size) {
      const epochs = await cache.mGet([...controls], { bypassL1: true })
      if (!validateLruControls(envelope, input, epochs)) return null
    }
    return lruFetchResult(envelope, input)
  }

  public async fetchMany(inputs: AdaptiveCacheBackendFetchInput[]) {
    for (const input of inputs) assertUserKeys(input.redisPrefix, input.key, input.dataKey, input.metaKey)
    return fetchLruMany(await this.getCache(), inputs)
  }

  public async update(input: AdaptiveCacheBackendUpdateInput): Promise<AdaptiveCacheUpdateResult> {
    assertUserKeys(input.redisPrefix, input.key, input.dataKey, input.metaKey)
    input = { ...input, tags: normalizeCacheTags(input.tags, 'Clustered LRU cache write').tags }
    return this.serialize(async () => {
      // Read epochs before checking the loader's barrier. An invalidation after this
      // check leaves the old envelope unreadable even if its store arrives late.
      const epochKeys = [
        input.redisPrefix + '__adaptive:namespace',
        input.dataKey + ':epoch',
        ...input.tags.map((tag) => input.redisPrefix + '__adaptive:tag-epoch:' + tag),
      ]
      const epochs = Object.fromEntries(
        await Promise.all(epochKeys.map(async (key) => [key, await this.generation(key)])),
      )
      if (input.writeToken && input.writeToken !== (await this.readWriteToken(input.redisPrefix)))
        return ['INVALIDATED', 0]
      const cache = await this.getCache()
      if (input.lockKey && (await cache.get(input.lockKey, { bypassL1: true })) !== input.lockValue)
        return ['INVALIDATED', 0]
      const previous = (await cache.get(input.metaKey, { bypassL1: true })) as AdaptiveCacheMetadata | undefined
      const next = calculateNextMetadata(
        previous,
        input.responseHash,
        input.initialTTL,
        input.maxTTL,
        input.ttlScaling,
        input.ttlPolicy,
        Date.now(),
        epochs[input.redisPrefix + '__adaptive:namespace'],
      )

      const envelope = createEnvelope(input, {
        ...next,
        namespaceGeneration: epochs[input.redisPrefix + '__adaptive:namespace'],
        hash: input.responseHash,
      })

      envelope.epochs = epochs
      await this.removeTags(input.key, input.dataKey)
      if (!(await this.storeEnvelope(input.dataKey, envelope, false))) {
        await Promise.all([cache.delete(input.metaKey), cache.delete(input.dataKey + ':epoch')])
        await this.reportEvictions(cache)
        return ['INVALIDATED', 0]
      }
      const metadata = metadataFromEnvelope(envelope)
      await cache.set(input.metaKey, metadata, {
        ttl: toLruTtlMs(input.metaTTL * 1000),
        size: entrySize(input.metaKey, Buffer.byteLength(JSON.stringify(metadata)) + METADATA_SIZE_OVERHEAD_BYTES),
        updateL1: true,
      })
      await this.storeTags(input.redisPrefix, input.key, input.tags, envelope.expiresAt)
      await this.reportEvictions(cache)

      return ['CACHED', next.dataTTL, next.lastChanged, next.changeCount, input.responseHash, next.changed ? 1 : 0]
    })
  }

  public async storeConservative(input: AdaptiveCacheBackendUpdateInput) {
    assertUserKeys(input.redisPrefix, input.key, input.dataKey, input.metaKey)
    input = { ...input, tags: normalizeCacheTags(input.tags, 'Clustered LRU cache write').tags }
    const envelope = createEnvelope(input, {
      dataTTL: input.initialTTL,
      lastChanged: Math.floor(Date.now() / 1000),
      changeCount: 0,
      hash: input.responseHash,
    })
    envelope.namespaceGeneration = await this.generation(input.redisPrefix + '__adaptive:namespace')
    if (await this.storeEnvelope(input.dataKey, envelope))
      await this.storeTags(input.redisPrefix, input.key, input.tags, envelope.expiresAt)
  }

  public async hydrateFromFetch(
    input: AdaptiveCacheBackendFetchInput,
    result: AdaptiveCacheFetchResult & { revision?: string; freshUntil?: number },
    writeToken?: string,
  ) {
    assertUserKeys(input.redisPrefix, input.key, input.dataKey, input.metaKey)
    const dataTTL = Math.max(0, result.ttl)
    const expiresAt = result.freshUntil ?? Date.now() + dataTTL * 1000
    if (expiresAt <= Date.now()) return
    const metadata = result.metadata || {}
    const envelope: LruEnvelope = {
      encodedData: result.encodedData,
      revision: result.revision,
      writeToken,
      hash: typeof metadata.hash === 'string' ? metadata.hash : '',
      dataTTL: toFiniteNumber(metadata.dataTTL, dataTTL),
      lastChanged: toFiniteNumber(metadata.lastChanged, 0),
      changeCount: toFiniteNumber(metadata.changeCount, 0),
      tags: [],
      prefix: input.redisPrefix,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      expiresAt,
    }

    await this.storeEnvelope(input.dataKey, envelope)
  }

  public async hydrateFromUpdate(input: AdaptiveCacheBackendUpdateInput, result: AdaptiveCacheUpdateResult) {
    assertUserKeys(input.redisPrefix, input.key, input.dataKey, input.metaKey)
    input = { ...input, tags: normalizeCacheTags(input.tags, 'Clustered LRU cache write').tags }
    const [, dataTTL, lastChanged, changeCount, hash] = result
    const effectiveTTL = Math.max(1, toFiniteNumber(dataTTL, input.initialTTL))
    const envelope = createEnvelope(input, {
      dataTTL: effectiveTTL,
      lastChanged: toFiniteNumber(lastChanged, Math.floor(Date.now() / 1000)),
      changeCount: toFiniteNumber(changeCount, 0),
      hash: typeof hash === 'string' ? hash : input.responseHash,
    })
    if (result[0] === 'INVALIDATED') return
    envelope.namespaceGeneration = await this.generation(input.redisPrefix + '__adaptive:namespace')
    if (await this.storeEnvelope(input.dataKey, envelope))
      await this.storeTags(input.redisPrefix, input.key, input.tags, envelope.expiresAt)
  }

  private async removeTags(key: string, dataKey: string) {
    const cache = await this.getCache()
    const old = (await cache.get(dataKey, { bypassL1: true })) as LruEnvelope | undefined
    if (!old || !Array.isArray(old.tags)) return
    for (const tag of old.tags) {
      const tagKey = this.tagKey(old.prefix, tag)
      const next = await liveTagMembers(cache, tagKey)
      delete next[key]
      if (!Object.keys(next).length) await cache.delete(tagKey)
      else
        await cache.set(tagKey, next, {
          ttl: toLruTtlMs(await cache.getRemainingTTL(tagKey)),
          size: entrySize(tagKey, Buffer.byteLength(JSON.stringify(next)) + METADATA_SIZE_OVERHEAD_BYTES),
          updateL1: true,
        })
    }
  }

  public async clear(key: string, dataKey: string, metaKey: string, redisPrefix?: string) {
    assertUserKeys(redisPrefix ?? '', key, dataKey, metaKey)
    const epochKey = dataKey + ':epoch'
    this.assertGenerationFits(epochKey)
    return this.invalidate(redisPrefix, async () => {
      const cache = await this.getCache()
      await this.setGeneration(epochKey)
      await this.removeTags(key, dataKey)
      await Promise.all([cache.delete(dataKey), cache.delete(metaKey)])
    })
  }

  public async invalidateTags(tags: string[], redisPrefix: string) {
    tags = normalizeCacheTags(tags, 'Clustered LRU tag invalidation').tags
    if (tags.length === 0) return []
    for (const tag of tags) this.assertGenerationFits(redisPrefix + '__adaptive:tag-epoch:' + tag)
    return this.invalidate(redisPrefix, async () => {
      const cache = await this.getCache()
      const invalidatedKeys = new Set<string>()
      const invalidatedTags = new Set(tags)
      const otherIndexes = new Map<string, Set<string>>()
      for (const tag of invalidatedTags) {
        const epochKey = redisPrefix + '__adaptive:tag-epoch:' + tag
        await this.setGeneration(epochKey)
        const tagKey = this.tagKey(redisPrefix, tag)
        const legacyKey = redisPrefix + 'tag:' + tag
        const indexes = await cache.mGet([tagKey, legacyKey], { bypassL1: true })
        const [members, legacyMembers] = await Promise.all([
          liveTagMembers(cache, tagKey, indexes),
          liveTagMembers(cache, legacyKey, indexes),
        ])
        // Leave legacy indexes to expire. Mutating the old index key could
        // collide with an ordinary entry written by another worker.
        for (const key of new Set([...Object.keys(members), ...Object.keys(legacyMembers)])) {
          if (invalidatedKeys.has(key)) continue
          const envelope = (await cache.get(key + 'data', { bypassL1: true })) as LruEnvelope | undefined
          // An expired or overwritten entry must not be invalidated by obsolete membership.
          const currentTags = envelope?.tags
          if (envelope?.prefix !== undefined && envelope.prefix !== redisPrefix) continue
          if (Array.isArray(currentTags) && !currentTags.includes(tag)) continue
          if (
            !envelope &&
            !Object.prototype.hasOwnProperty.call(members, key) &&
            !(await cache.get(key + 'meta', { bypassL1: true }))
          )
            continue
          invalidatedKeys.add(key)
          // Drop the invalidated indexes once. Batch removals from every other
          // index so a shared tag is not read and rewritten for each member.
          if (envelope && Array.isArray(currentTags))
            for (const otherTag of currentTags) {
              if (envelope.prefix === redisPrefix && invalidatedTags.has(otherTag)) continue
              const otherKey = this.tagKey(envelope.prefix, otherTag)
              let removed = otherIndexes.get(otherKey)
              if (!removed) otherIndexes.set(otherKey, (removed = new Set()))
              removed.add(key)
            }
          await Promise.all([cache.delete(key + 'data'), cache.delete(key + 'meta')])
        }
        await cache.delete(tagKey)
      }
      for (const [tagKey, removed] of otherIndexes) {
        const next = await liveTagMembers(cache, tagKey)
        for (const key of removed) delete next[key]
        if (!Object.keys(next).length) await cache.delete(tagKey)
        else
          await cache.set(tagKey, next, {
            ttl: toLruTtlMs(await cache.getRemainingTTL(tagKey)),
            size: entrySize(tagKey, Buffer.byteLength(JSON.stringify(next)) + METADATA_SIZE_OVERHEAD_BYTES),
            updateL1: true,
          })
      }
      return [...invalidatedKeys]
    })
  }

  public async deleteKeys(keys: string[]) {
    const cache = await this.getCache()
    const unique = Array.from(new Set(keys))
    for (let index = 0; index < unique.length; index += 128) {
      const batch = unique.slice(index, index + 128)
      await Promise.all(batch.flatMap((key) => [cache.delete(key + 'data'), cache.delete(key + 'meta')]))
    }
  }

  public async shouldRefresh(
    lastUpdateKey: string,
    refreshThreshold: number,
    currentTime: number,
    force: boolean,
    lockExpirationSeconds: number,
    lockValue: string,
  ): Promise<ShouldRefreshCacheEXISTS | ShouldRefreshCacheUPDATING | ShouldRefreshCacheUPDATE> {
    const cache = await this.getCache()
    // L1 Redis uses this cache for payloads but delegates leases to Redis. Only
    // callers acquiring clustered leases need the adaptive primary handler.
    if (cluster.isWorker)
      await (this.lockHandlerReady ??= requestClusteredLock(
        {
          namespace: this.namespace,
          operation: 'ready',
          key: '',
          owner: '',
          currentTime: 0,
          recordRefresh: false,
        },
        this.options.timeout ?? 100,
      ).catch((error) => {
        this.lockHandlerReady = undefined
        throw error
      }))
    const lockKey = lastUpdateKey + '-lock'

    if (!force) {
      const lastUpdate = toFiniteNumber(await cache.get(lastUpdateKey, { bypassL1: true }), Number.NaN)
      if (currentTime - lastUpdate < refreshThreshold) {
        return ['EXISTS', refreshThreshold - (currentTime - lastUpdate)]
      }

      for (let attempt = 0; attempt < 3; attempt++) {
        const acquired = await cache.setIfAbsent(lockKey, lockValue, {
          ttl: toLruTtlMs(lockExpirationSeconds * 1000),
          size: entrySize(lockKey, Buffer.byteLength(lockValue)),
        })
        const existingLock = (await cache.get(lockKey, { bypassL1: true })) as string | undefined
        if (acquired && existingLock === lockValue) return ['UPDATE', lockValue]
        if (existingLock) return ['UPDATING', existingLock]
        // The owner released or expired after our claim failed. Try again.
      }
      throw new Error('Clustered LRU cannot retain refresh lock')
    } else {
      const stored = await cache.set(lockKey, lockValue, {
        ttl: toLruTtlMs(lockExpirationSeconds * 1000),
        size: entrySize(lockKey, Buffer.byteLength(lockValue)),
        updateL1: true,
      })
      const existingLock = (await cache.get(lockKey, { bypassL1: true })) as string | undefined
      if (!stored || existingLock !== lockValue) throw new Error('Clustered LRU cannot retain refresh lock')
    }

    return ['UPDATE', lockValue]
  }

  public async releaseLock(
    lastUpdateKey: string,
    currentTime: number,
    lockValue: string,
    recordRefresh = true,
  ): Promise<UpdateCacheAndReleaseLockUPDATED | UpdateCacheAndReleaseLockLOCK_MISMATCH> {
    const cache = await this.getCache()
    if (cluster.isPrimary)
      return releasePrimaryLock(cache.getCache(), lastUpdateKey, lockValue, currentTime, recordRefresh)
    const result = await requestClusteredLock(
      {
        namespace: this.namespace,
        operation: 'release',
        key: lastUpdateKey,
        owner: lockValue,
        currentTime,
        recordRefresh,
      },
      this.options.timeout ?? 100,
    )
    if (!result) throw new Error('Clustered LRU primary returned no lock result')
    return result
  }

  public async quit(preserveSharedCache = false) {
    if (this.closed) return undefined
    this.closed = true
    if (!this.cachePromise) return undefined
    // Initialization may reject or stall after allocating the cache and its subscriptions.
    let cache = this.cache
    if (!cache) cache = await this.cachePromise
    const shared = this.sharedLocalCache
    if (shared) shared.users--
    if (preserveSharedCache) {
      if (!shared || shared.users === 0) cache.clearLocal?.()
      return undefined
    }
    if (shared?.users === 0) sharedLocalCaches.delete(shared.key)
    return cache.destroy?.()
  }

  private async getCache() {
    if (this.closed) throw new Error('Clustered LRU backend is closed')
    if (!this.cachePromise) {
      this.cachePromise = this.createCache()
    }
    const cache = await this.cachePromise
    if (this.closed) throw new Error('Clustered LRU backend is closed')
    return cache
  }

  private async createCache(): Promise<ClusteredCache> {
    let mod: any
    try {
      mod = ClusteredLruAdaptiveCacheBackend.loadModule()
    } catch (err) {
      const error = new Error(
        'The clustered LRU backend requires optional peer dependency @0xdoublesharp/lru-cache-clustered and lru-cache.',
      )
      const errorWithCause = error as Error & { cause?: unknown }
      errorWithCause.cause = err
      throw error
    }

    const LRUCacheClustered = mod.LRUCacheClustered || mod.LRUCacheForClustersAsPromised || mod.default
    if (!LRUCacheClustered) {
      throw new Error('Could not find LRUCacheClustered export from @0xdoublesharp/lru-cache-clustered.')
    }

    LRUCacheClustered.bootstrap?.()

    const localL1 = this.options.localL1
    const cacheOptions = {
      namespace: this.namespace,
      maxSize: this.maxSizeBytes,
      maxEntrySize: this.maxEntrySizeBytes,
      timeout: this.options.timeout,
      failsafe: this.options.failsafe || 'reject',
      ...(typeof localL1 !== 'undefined' ? { localL1 } : {}),
    }
    const sharedKey =
      typeof localL1 === 'object' &&
      localL1.experimental &&
      localL1.enabled !== false &&
      localL1.invalidation !== 'ttl-only'
        ? JSON.stringify(cacheOptions, sortOptions)
        : undefined
    const shared = sharedKey === undefined ? undefined : sharedLocalCaches.get(sharedKey)
    const cache = shared?.cache ?? (new LRUCacheClustered(cacheOptions) as ClusteredCache)
    this.cache = cache
    if (sharedKey !== undefined) {
      this.sharedLocalCache = shared ?? { key: sharedKey, cache, users: 0 }
      this.sharedLocalCache.users++
      sharedLocalCaches.set(sharedKey, this.sharedLocalCache)
    }

    await cache.healthCheck?.()
    return cache
  }

  private async storeEnvelope(dataKey: string, envelope: LruEnvelope, reportEvictions = true) {
    const size = entrySize(dataKey, estimateEnvelopeSize(envelope))
    if (size > this.maxEntrySizeBytes) {
      this.logger.debug('Skipping clustered LRU entry because it exceeds maxEntrySizeBytes:', dataKey, size)
      const cache = await this.getCache()
      await cache.delete(dataKey)
      return false
    }

    const cache = await this.getCache()
    const stored = await cache.set(dataKey, envelope, {
      ttl: toLruTtlMs(envelope.expiresAt - Date.now()),
      size,
      updateL1: true,
    })
    if (reportEvictions) await this.reportEvictions(cache)
    return stored
  }

  private async storeTags(redisPrefix: string, key: string, tags: string[], expiresAt: number) {
    if (tags.length === 0) return

    const cache = await this.getCache()
    await Promise.all(
      tags.map(async (tag) => {
        const tagKey = this.tagKey(redisPrefix, tag)
        const next = { ...(await liveTagMembers(cache, tagKey)), [key]: expiresAt }
        const size = entrySize(tagKey, Buffer.byteLength(JSON.stringify(next), 'utf8') + METADATA_SIZE_OVERHEAD_BYTES)
        // Oversized indexes may be evicted; epoch fencing still invalidates payloads.
        if (size > this.maxEntrySizeBytes) {
          await cache.delete(tagKey)
          return
        }
        await cache.set(tagKey, next, {
          ttl: toLruTtlMs(Object.values(next).reduce((maximum, expiry) => Math.max(maximum, expiry), 0) - Date.now()),
          size,
          updateL1: true,
        })
      }),
    )
  }

  private tagKey(redisPrefix: string, tag: string) {
    return redisPrefix + '__adaptive:tag-index:' + tag
  }
}

// Importing adaptive-cache in the primary enables worker releases without
// loading the optional peer until it is actually needed.
installClusteredLockHandler((namespace) => {
  return ClusteredLruAdaptiveCacheBackend.loadModule().LRUCacheClustered.getAllCaches().get(namespace)
})

/** Initialize the clustered peer and atomic lock handler in the cluster primary. */
export const bootstrapClusteredLru = () => {
  if (!cluster.isPrimary) throw new Error('bootstrapClusteredLru() must run in the cluster primary')
  ClusteredLruAdaptiveCacheBackend.loadModule().LRUCacheClustered.bootstrap()
}
