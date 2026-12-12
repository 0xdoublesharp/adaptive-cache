import {
  getDeclaredHeaderNames,
  HttpResponseLike,
  normalizeHeaderName,
  normalizeHttpBody,
  snapshotHttpResponse,
} from './httpPolicy'

export type CachedHttpHeaders = Record<string, string | string[]>

type DecodedHttpResponse = {
  body: any
  statusCode?: number
  contentType?: string
  headers?: CachedHttpHeaders
  policyHeaders?: CachedHttpHeaders
}

export type HttpResponseTransport = {
  headersSent?: boolean
  writableEnded: boolean
  writableFinished?: boolean
  closed?: boolean
  destroyed?: boolean
  prependOnceListener: (event: string, listener: () => void) => unknown
  removeListener: (event: string, listener: () => void) => unknown
}

export const watchHttpResponse = (
  transport: HttpResponseTransport,
  response: HttpResponseLike,
  timeoutMs?: number,
  accept?: (snapshot: HttpResponseLike) => boolean,
): { completion: Promise<ReturnType<typeof snapshotHttpResponse> | undefined>; signal: AbortSignal } => {
  const controller = new AbortController()
  let resolve!: (value?: ReturnType<typeof snapshotHttpResponse>) => void
  let timer: ReturnType<typeof setTimeout> | undefined
  const completion = new Promise<ReturnType<typeof snapshotHttpResponse> | undefined>((done) => (resolve = done))
  const finish = () => settle(true)
  const close = () => settle(false)
  const settle = (finished: boolean) => {
    clearTimeout(timer)
    transport.removeListener('finish', finish)
    transport.removeListener('close', close)
    transport.removeListener('error', close)
    if (!finished && !transport.writableEnded) controller.abort()
    // Run policies that need the framework response before other finish
    // listeners can change it. Persist only the snapshot taken at finish.
    const snapshot = finished ? snapshotHttpResponse(response) : undefined
    resolve(snapshot && accept?.(snapshot) === false ? undefined : snapshot)
  }
  if (transport.writableFinished) finish()
  else if (transport.destroyed || transport.closed) close()
  else {
    transport.prependOnceListener('finish', finish)
    transport.prependOnceListener('close', close)
    transport.prependOnceListener('error', close)
    if (timeoutMs !== undefined) {
      timer = setTimeout(close, timeoutMs)
      timer.unref()
    }
  }
  return { completion, signal: controller.signal }
}

// Coalesced loads share their result, but framework hooks may mutate a body.
// Keep each response independent while preserving nested buffers and undefined.
export const cloneHttpBody = (body: any): any => {
  if (Buffer.isBuffer(body)) return Buffer.from(body)
  if (Array.isArray(body)) return body.map(cloneHttpBody)
  if (body && typeof body === 'object')
    return Object.fromEntries(Object.entries(body).map(([key, value]) => [key, cloneHttpBody(value)]))
  return body
}

const REPLAYABLE_HEADERS = new Set([
  'cache-control',
  'content-disposition',
  'content-encoding',
  'content-language',
  'content-type',
  'etag',
  'last-modified',
  'vary',
])

const SENSITIVE_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'set-cookie2'])

const normalizeHeaders = (headers: Record<string, unknown> = {}, names: Set<string>): CachedHttpHeaders => {
  const normalized: CachedHttpHeaders = Object.create(null)
  for (const [name, value] of Object.entries(headers)) {
    const lowerName = normalizeHeaderName(name)
    if (!names.has(lowerName) || value === undefined) continue
    normalized[lowerName] = Array.isArray(value) ? value.map(String) : String(value)
  }
  return normalized
}

export const getReplayableHttpHeaders = (headers: Record<string, unknown> | undefined, contentType: unknown) => {
  const normalized = normalizeHeaders(headers, REPLAYABLE_HEADERS)
  if (typeof contentType === 'string') normalized['content-type'] = contentType
  return normalized
}

const normalizePolicyHeaders = (
  headers: Record<string, unknown> | undefined,
  declaredNames: string[] | undefined,
  stored = false,
) => {
  if (!declaredNames?.length) return {}
  const names = getDeclaredHeaderNames(declaredNames)
  // Preserve policy metadata from older envelopes when a header becomes replayable.
  const allowed = new Set(
    names.filter((name) => (stored || !REPLAYABLE_HEADERS.has(name)) && !SENSITIVE_HEADERS.has(name)),
  )
  const policyHeaders = normalizeHeaders(headers, allowed)
  return Object.keys(policyHeaders).length ? { policyHeaders } : {}
}

const encodedHttpResponses = new WeakSet<object>()

export const isEncodedHttpResponse = (value: unknown): value is Record<string, any> =>
  Boolean(value && typeof value === 'object' && encodedHttpResponses.has(value))

// HTTP metadata belongs to the cached response, not to debug headers.
export const encodeHttpResponse = (
  body: any,
  statusCode: number,
  contentType: unknown,
  headers: Record<string, unknown> = {},
  policyHeaders?: string[],
) => {
  body = normalizeHttpBody(body)
  const envelope = {
    __adaptiveCacheHttpResponse: 1,
    statusCode,
    contentType: typeof contentType === 'string' ? contentType : undefined,
    headers: getReplayableHttpHeaders(headers, contentType),
    ...normalizePolicyHeaders(headers, policyHeaders),
    isBuffer: Buffer.isBuffer(body),
    body: Buffer.isBuffer(body) ? body.toString('base64') : body,
  }
  encodedHttpResponses.add(envelope)
  return envelope
}

export const decodeHttpResponse = (data: any): DecodedHttpResponse => {
  if (!data || data.__adaptiveCacheHttpResponse !== 1) return { body: data }
  return {
    body: data.isBuffer ? Buffer.from(data.body, 'base64') : data.body,
    statusCode: data.statusCode as number,
    contentType: data.contentType as string | undefined,
    headers: getReplayableHttpHeaders(data.headers, data.contentType),
    ...normalizePolicyHeaders(data.policyHeaders, Object.keys(data.policyHeaders ?? {}), true),
  }
}

export const cachedPolicyResponse = (response: DecodedHttpResponse) => {
  const headers: CachedHttpHeaders = Object.assign(Object.create(null), response.policyHeaders, response.headers)
  return {
    statusCode: response.statusCode || 200,
    headers,
    getHeaders: () => headers,
    getHeader: (name: string) => headers[normalizeHeaderName(name)],
  }
}
