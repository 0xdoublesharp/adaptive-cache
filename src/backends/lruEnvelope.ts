import type {
  AdaptiveCacheMetadata,
  AdaptiveCacheBackendUpdateInput,
  AdaptiveCacheTtlPolicy,
  AdaptiveCacheTtlPolicyState,
} from '../types'
import { calculatePolicyTTL, storageDurations } from '../ttlCalculation'

export const METADATA_SIZE_OVERHEAD_BYTES = 512
const ENVELOPE_STRUCTURE_OVERHEAD_BYTES = 256

export interface LruEnvelope {
  encodedData: string
  hash: string
  dataTTL: number
  ttlPolicyState?: AdaptiveCacheTtlPolicyState
  lastChanged: number
  changeCount: number
  tags: string[]
  createdAt: number
  updatedAt: number
  expiresAt: number
  freshUntil?: number
  namespaceGeneration?: string
  prefix: string
  revision?: string
  writeToken?: string
  epochs?: Record<string, string>
}

export const toFiniteNumber = (value: unknown, fallback: number) => {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN
  return Number.isFinite(parsed) ? parsed : fallback
}

export const calculateNextMetadata = (
  previous: (AdaptiveCacheMetadata & { namespaceGeneration?: string }) | undefined,
  hash: string,
  initialTTL: number,
  maxTTL: number,
  ttlScaling: number,
  ttlPolicy?: AdaptiveCacheTtlPolicy,
  nowMs = Date.now(),
  namespaceGeneration?: string,
) => {
  if (previous && namespaceGeneration !== undefined && previous.namespaceGeneration !== namespaceGeneration)
    previous = undefined
  const isChanged = !previous || previous.hash !== hash
  const changeCount = toFiniteNumber(previous?.changeCount, 0) + Number(isChanged)
  const lastChanged = previous && !isChanged ? toFiniteNumber(previous.lastChanged, 0) : Math.floor(nowMs / 1000)
  const { dataTTL, ttlPolicyState } = calculatePolicyTTL({
    previousTTL: toFiniteNumber(previous?.dataTTL, initialTTL),
    previousState: previous?.ttlPolicyState,
    changed: isChanged,
    changeCount,
    hash,
    initialTTL,
    maxTTL,
    ttlScaling,
    policy: ttlPolicy,
    nowMs,
  })
  return { dataTTL, lastChanged, changeCount, changed: isChanged, ...(ttlPolicyState ? { ttlPolicyState } : {}) }
}

export function metadataFromEnvelope(envelope: LruEnvelope): AdaptiveCacheMetadata & { namespaceGeneration?: string } {
  return {
    dataTTL: envelope.dataTTL,
    lastChanged: envelope.lastChanged,
    changeCount: envelope.changeCount,
    hash: envelope.hash,
    ...(envelope.namespaceGeneration ? { namespaceGeneration: envelope.namespaceGeneration } : {}),
    ...(envelope.ttlPolicyState ? { ttlPolicyState: envelope.ttlPolicyState } : {}),
  }
}

export function withPeriodicDeadline(state: AdaptiveCacheTtlPolicyState, freshUntil: number) {
  return { ...state, growAfterMs: Math.min(state.growAfterMs ?? Infinity, Math.floor(freshUntil)) }
}

export function createEnvelope(
  input: AdaptiveCacheBackendUpdateInput,
  metadata: Required<Pick<AdaptiveCacheMetadata, 'dataTTL' | 'lastChanged' | 'changeCount' | 'hash'>> &
    Pick<LruEnvelope, 'ttlPolicyState' | 'namespaceGeneration'>,
): LruEnvelope {
  const dataTTL = Math.min(input.maxTTL, toFiniteNumber(metadata.dataTTL, input.initialTTL))
  const factor = 1 - Math.random() * (input.ttlJitter || 0)
  const { freshMs, retentionMs } = storageDurations(dataTTL, factor, input.staleTTL || 0)
  const now = Date.now()
  const freshUntil = now + freshMs
  const ttlPolicyState =
    metadata.ttlPolicyState && input.ttlPolicy?.type === 'periodic'
      ? withPeriodicDeadline(metadata.ttlPolicyState, freshUntil)
      : metadata.ttlPolicyState

  return {
    encodedData: input.encodedData,
    writeToken: input.writeToken,
    hash: metadata.hash,
    ...(metadata.namespaceGeneration ? { namespaceGeneration: metadata.namespaceGeneration } : {}),
    ...(ttlPolicyState ? { ttlPolicyState } : {}),
    dataTTL,
    lastChanged: toFiniteNumber(metadata.lastChanged, 0),
    changeCount: toFiniteNumber(metadata.changeCount, 0),
    tags: input.tags,
    createdAt: now,
    updatedAt: now,
    expiresAt: now + retentionMs,
    freshUntil,
    prefix: input.redisPrefix,
  }
}

export function estimateEnvelopeSize(envelope: LruEnvelope) {
  const { encodedData, ...metadata } = envelope
  return (
    Buffer.byteLength(encodedData) + Buffer.byteLength(JSON.stringify(metadata)) + ENVELOPE_STRUCTURE_OVERHEAD_BYTES
  )
}
