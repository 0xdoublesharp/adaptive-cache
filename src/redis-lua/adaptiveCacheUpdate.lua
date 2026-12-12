local dataKey = KEYS[1]
local metaKey = KEYS[2]
local hash = ARGV[1]
local data = ARGV[2]
local initialTTL = tonumber(ARGV[3])
local maxTTL = tonumber(ARGV[4])
local ttlScaling = tonumber(ARGV[5])

if ARGV[13] and ARGV[13] ~= '' and redis.call('GET', ARGV[13]) ~= ARGV[14] then
  return {'INVALIDATED', 0}
end
local prefix = ARGV[8] or ''
local key = ARGV[9] or string.gsub(dataKey, 'data$', '')
local stateKey = dataKey .. ':state'
local legacy = redis.call('GET', '__adaptive:legacy-barrier')
local barrier = redis.call('GET', prefix .. '__adaptive:barrier')
local generation = redis.call('GET', prefix .. '__adaptive:namespace')
if ARGV[7] and ARGV[7] ~= '' then
  if not legacy or not barrier or not generation or ARGV[7] ~= legacy .. ':' .. barrier .. ':' .. generation then
    return {'INVALIDATED', 0}
  end
end
local uuid = ARGV[15] or redis.sha1hex(dataKey .. table.concat(redis.call('TIME'), ':') .. tostring(math.random()))
local tagsJson = ARGV[10] or '[]'
local tags = cjson.decode(tagsJson)
if type(tags) ~= 'table' or not string.match(tagsJson, '^%s*%[') then
  return redis.error_reply('Invalid adaptive cache tags: expected an array')
end
for _, tag in ipairs(tags) do
  if type(tag) ~= 'string' or #tag == 0 then
    return redis.error_reply('Invalid adaptive cache tags: expected non-empty strings')
  end
end

local namespaceMissing = not generation
generation = generation or uuid
local old = redis.call('HMGET', stateKey, 'prefix', 'tags', 'generation')
if not old[1] then
  local previousData = redis.call('GET', dataKey)
  local marker = '@ac-redis:1:'
  if previousData and string.sub(previousData, 1, #marker) == marker then
    local previous = cjson.decode(string.sub(previousData, #marker + 1))
    old = {previous.prefix, cjson.encode(previous.tags), previous.namespace}
  end
end
local resetMetadata = old[3] and old[3] ~= generation
local oldTags = old[1] and old[2] and cjson.decode(old[2]) or {}

-- Fetch only the fields used for TTL adaptation.
local metaData = resetMetadata and {} or redis.call('HMGET', metaKey, 'dataTTL', 'lastChanged', 'changeCount', 'hash', 'ttlPolicyState')
local clock = redis.call('TIME')
local nowMs = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local policy = ARGV[16] and ARGV[16] ~= '{"type":"adaptive"}' and cjson.decode(ARGV[16])
local kind = policy and policy.type or 'adaptive'
local policyState = metaData[5] and cjson.decode(metaData[5]) or nil
local nextPolicyState = nil

-- Initialize values
local dataTTL = tonumber(metaData[1]) or initialTTL
local isChanged = metaData[4] ~= hash
local now = isChanged and tonumber(clock[1]) or nil
local lastChanged = isChanged and now or tonumber(metaData[2]) or 0
local changeCount = tonumber(metaData[3] or "0")

if isChanged then changeCount = changeCount + 1 end

-- Match thousandths() in ttlCalculation.ts without rounding genuine fractions.
local function thousandths(value)
    local scaled = value * 1000
    local nearest = math.floor(scaled + 0.5)
    return nearest / 1000 == value and nearest or scaled
end

local function adaptiveTTL()
    if isChanged then return initialTTL end
    if dataTTL >= maxTTL then return maxTTL end
    -- Match the bounded two-epsilon correction in adaptiveTTL.
    local scaled = dataTTL * math.max(1, ttlScaling)
    local growth = scaled - dataTTL
    local whole = math.floor(growth + math.min(0.000001, scaled * 2^-51))
    local increase = whole == 0 and growth or math.ceil(whole * (100 - math.min(90, changeCount)) / 100)
    return math.max(initialTTL, math.min(dataTTL + increase, maxTTL))
end

if kind == 'adaptive' then
    dataTTL = policyState and initialTTL or adaptiveTTL()
else
    local mass = 0
    if kind == 'ewma' then
        local p = policy.targetChangeProbability
        -- log(1-p) loses small probabilities to cancellation.
        mass = p < 0.0001 and (p + p^2/2 + p^3/3 + p^4/4 + p^5/5) or -math.log(1-p)
    end
    if not policyState or policyState.signature ~= ARGV[16] then
        dataTTL = initialTTL
        nextPolicyState = {signature = ARGV[16], observedAt = nowMs, observedHash = hash, changeRate = mass / initialTTL}
        if kind == 'ewma' then nextPolicyState.observedChangeCount = changeCount end
    elseif kind == 'periodic' then
        local elapsedMs = nowMs - policyState.observedAt
        nextPolicyState = policyState
        if elapsedMs <= 0 then
            dataTTL = math.max(initialTTL, math.min(maxTTL, dataTTL))
            if isChanged then
                dataTTL = initialTTL
                nextPolicyState = {signature = ARGV[16], observedAt = nowMs, observedHash = hash, changeRate = 0}
            end
        else
            if isChanged then
                -- Estimate a change halfway between the observations bracketing it.
                local midpoint = policyState.observedAt + math.floor(elapsedMs / 2)
                if policyState.changeAtMs then
                    local interval = midpoint - policyState.changeAtMs
                    local period = policyState.periodMs
                    local agrees = period and math.abs(interval - period) <= period / 2
                    policyState.predictable = agrees and elapsedMs < period / 2 or false
                    policyState.periodMs = agrees and math.floor((interval + period + 1) / 2) or interval
                    policyState.changeRate = 1000 / policyState.periodMs
                end
                policyState.changeAtMs = midpoint
            end
            local deadline = policyState.growAfterMs or policyState.observedAt + dataTTL * 1000
            local previousTTL = dataTTL
            policyState.observedAt = nowMs
            policyState.observedHash = hash
            dataTTL = adaptiveTTL()
            local periodMs = policyState.periodMs or 0
            if policyState.predictable and periodMs >= 4 * thousandths(initialTTL) then
                local remainingMs = policyState.changeAtMs + periodMs - nowMs
                if remainingMs > 0 then
                    local scaled = math.min(16 * remainingMs, math.max(20 * thousandths(dataTTL), 5 * periodMs))
                    local unit = initialTTL < 1 and 1 or 1000
                    local roundedMs = math.floor((scaled + 10 * unit) / (20 * unit)) * unit
                    dataTTL = math.max(initialTTL, math.min(maxTTL, math.min(remainingMs, roundedMs) / 1000))
                end
            end
            if not isChanged and nowMs < deadline then
                policyState.growAfterMs = deadline
                dataTTL = math.min(dataTTL, math.max(initialTTL, previousTTL))
            else
                policyState.growAfterMs = nil
            end
        end
    else
        nextPolicyState = policyState
        local target = dataTTL
        local shouldRound = true
        if kind == 'aimd' then
            target = isChanged and dataTTL * policy.decreaseFactor or dataTTL + policy.increaseSeconds
        else
            local elapsed = (nowMs - policyState.observedAt) / 1000
            if elapsed > 0 then
                local x = math.log(2) * elapsed / policy.halfLifeSeconds
                local alpha = x < 0.0001 and (x - x^2/2 + x^3/6 - x^4/24 + x^5/120) or 1-math.exp(-x)
                local sawChange = isChanged or policyState.observedHash ~= hash or changeCount > (policyState.observedChangeCount or changeCount)
                local sample = sawChange and 1/elapsed or 0
                local rate = (1-alpha) * policyState.changeRate + alpha * sample
                nextPolicyState = {signature = ARGV[16], observedAt = nowMs, observedHash = hash, changeRate = rate, observedChangeCount = changeCount}
                target = rate > 0 and mass/rate or maxTTL
            else
                shouldRound = false
            end
        end
        -- AIMD uses exact ceil; EWMA tolerates only tiny, bounded cjson roundoff.
        target = math.max(initialTTL, math.min(maxTTL, target))
        local tolerance = kind == 'ewma' and math.min(0.0000001, math.abs(target) * 1e-12) or 0
        dataTTL = shouldRound and math.ceil(target - tolerance) or target
        dataTTL = math.max(initialTTL, math.min(maxTTL, dataTTL))
    end
end

dataTTL = math.min(dataTTL, maxTTL)
local factor = tonumber(ARGV[12] or '1')
local ttlMs = thousandths(dataTTL)
local retained = factor == 1 and ttlMs or ttlMs * thousandths(factor) / 1000
local staleSeconds = tonumber(ARGV[11] or '0')
if not (retained > -math.huge and staleSeconds and staleSeconds > -math.huge) then
  return redis.error_reply('Invalid adaptive cache data expiry')
end
retained = math.max(1, retained)
local freshMs = math.floor(retained)
local retentionMs = freshMs
if staleSeconds > 0 then
  local stale = thousandths(staleSeconds)
  local staleMs = math.floor(stale)
  retentionMs = freshMs + staleMs + math.floor(retained - freshMs + (stale - staleMs))
end
local metaPttlMs = math.floor((tonumber(ARGV[6]) or 0) * 1000)
local maxPttlMs = 2147483647000
if not (metaPttlMs >= 1 and metaPttlMs <= maxPttlMs) then
  return redis.error_reply('Invalid adaptive cache metadata expiry')
end
if not (retentionMs >= 1 and retentionMs <= maxPttlMs) then
  return redis.error_reply('Invalid adaptive cache data expiry')
end
local statePttlMs = math.max(retentionMs, metaPttlMs)
local freshUntil = nowMs + freshMs
if kind == 'periodic' then
    nextPolicyState.growAfterMs = math.min(nextPolicyState.growAfterMs or freshUntil, freshUntil)
end
local nextPolicyJson = nextPolicyState and cjson.encode(nextPolicyState)
-- Persist and return the same round-trippable TTL, independent of Lua's
-- conversion of numeric command arguments and RESP integer truncation.
local resultTTL = string.format('%.17g', dataTTL)

-- Complete validation before writing: Redis does not roll back failed scripts.
if namespaceMissing then redis.call('SET', prefix .. '__adaptive:namespace', generation) end
if resetMetadata then redis.call('DEL', metaKey) end
for _, tag in ipairs(oldTags) do
  local legacyKey = old[1] .. 'tag:' .. tag
  if redis.call('TYPE', legacyKey).ok == 'set' then redis.call('SREM', legacyKey, key) end
  redis.call('ZREM', old[1] .. '__adaptive:tag-index:' .. tag, key)
end
local epochs = {}
redis.call('HSET', stateKey, 'prefix', prefix, 'tags', tagsJson, 'generation', generation, 'freshUntil', freshUntil, 'revision', uuid)
redis.call('PEXPIRE', stateKey, statePttlMs)
for _, tag in ipairs(tags) do
  local epochKey = prefix .. '__adaptive:tag-epoch:' .. tag
  local epoch = redis.call('GET', epochKey)
  if not epoch then epoch = uuid; redis.call('SET', epochKey, epoch) end
  epochs[epochKey] = epoch
  local indexKey = prefix .. '__adaptive:tag-index:' .. tag
  -- Bound foreground pruning even when many members expired between writes.
  local expired = redis.call('ZRANGEBYSCORE', indexKey, '-inf', nowMs, 'LIMIT', 0, 100)
  if #expired > 0 then redis.call('ZREM', indexKey, unpack(expired)) end
  redis.call('ZADD', indexKey, nowMs + retentionMs, key)
  -- Index lifetime must never be shortened below another member's lifetime.
  if redis.call('PTTL', epochKey) < statePttlMs then redis.call('PEXPIRE', epochKey, statePttlMs) end
  if redis.call('PTTL', indexKey) < statePttlMs then
    redis.call('PEXPIRE', indexKey, statePttlMs)
  end
end
-- Write policy and public metadata together. Default writes only need HDEL
-- when returning from a stateful policy.
if nextPolicyState then
  redis.call('HSET', metaKey, 'hash', hash, 'dataTTL', resultTTL, 'lastChanged', lastChanged,
    'changeCount', changeCount, 'ttlPolicyState', nextPolicyJson)
else
  if metaData[5] then redis.call('HDEL', metaKey, 'ttlPolicyState') end
  redis.call('HSET', metaKey, 'hash', hash, 'dataTTL', resultTTL, 'lastChanged', lastChanged, 'changeCount', changeCount)
end
-- Set expiration for metadata
redis.call('PEXPIRE', metaKey, metaPttlMs)
-- Store actual data with updated TTL
redis.call('SET', dataKey .. ':revision', uuid, 'PX', retentionMs)
local envelope = {revision = uuid, data = data, prefix = prefix, namespace = generation, freshUntil = freshUntil, epochs = epochs, tags = tags}
redis.call('SET', dataKey, '@ac-redis:1:' .. cjson.encode(envelope), 'PX', retentionMs)

return {'CACHED', resultTTL, lastChanged, changeCount, hash, isChanged and 1 or 0}
