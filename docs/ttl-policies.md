# TTL policies

Choose a TTL policy when constructing a cache or an Express/Fastify adapter.

| Source behavior | Policy |
| --- | --- |
| Unknown, bursty, or mostly stable | `adaptive` (default) resets quickly after a change. |
| Regularly updated feeds, reports, or snapshots | `periodic` learns when the next change is likely. |
| Growth needs to follow a fixed step | `aimd` increases by a fixed amount and decreases proportionally. |
| Recent changes should carry more weight | `ewma` estimates a change rate over elapsed time. |

```typescript
const cache = new AdaptiveCache({
  initialTTL: 10,
  maxTTL: 300,
  ttlPolicy: { type: 'aimd', increaseSeconds: 5, decreaseFactor: 0.5 },
})
```

Policies operate on successful writes, comparing content fingerprints. Reading a hit does not update the observations. The effective maximum still comes from `maxTTL`, including dynamic and per-write limits. Negative entries retain their shorter cap. Jitter shortens the fresh lifetime after policy calculation and does not alter the learned TTL. Redis and clustered LRU round the resulting duration down to whole milliseconds with a one-millisecond minimum. Stale retention remains a separate setting.

## When the source can notify the cache

If you know exactly when the requested version changes, invalidate the key before the next read. For a fixed age limit in whole milliseconds, set `initialTTL` and `maxTTL` to that limit in seconds and leave jitter off. For a cache that keeps only the most recently loaded value per key, this minimizes source reads while returning the current version within that age limit. The guarantee assumes sequential requests, successful loads, and no extra invalidations or evictions.

Without a change signal, the cache can only learn about a new version on a source read. An unexpired value can already be outdated. Choose an age limit you can tolerate and use a learning policy to decide how often to check within that limit. The [formal guide](https://github.com/0xdoublesharp/adaptive-cache/blob/main/formal/README.md#what-is-optimal) gives the exact assumptions and proof.

## Default adaptive policy

Omit `ttlPolicy` or select `{ type: 'adaptive' }` for multiplicative growth. Unchanged content grows according to `ttlScaling`. An increase below one second keeps its fractional value, so a 250 ms TTL with scaling 2 grows to 500 ms, then one second. Larger increases are damped by the accumulated change count. Changed content resets to `initialTTL`. The [README](../README.md#default-adaptive-ttl-formula) gives the formula.

## Periodic sources

```typescript
const reports = new AdaptiveCache({
  initialTTL: 5,
  maxTTL: 60,
  ttlPolicy: { type: 'periodic' },
})
```

Use this when a source publishes on a schedule and traffic samples each version several times. Start with an `initialTTL` shorter than a quarter of the expected interval. Set `maxTTL` to the longest fresh lifetime you can accept. The cache refreshes on demand. It starts no polling jobs.

The first observed value starts at `initialTTL`. The cache estimates each change time halfway between the last observation of the old value and the first observation of the new one. Three detected changes give it two intervals to compare. If the new interval is within 50% of the previous estimate, it averages the two. Otherwise it starts over with the new interval. The latest change window must be shorter than half the previous estimate, and the estimated period must cover at least four initial TTLs.

With a reliable estimate, the cache can skip early checks after a change and shorten the TTL near the next expected update. For example, a learned 60-second cycle allows a 15-second first step. With 10 seconds left to the predicted update, the next step is at most eight seconds before applying the TTL bounds.

```text
target = min(0.8 * secondsUntilPredictedChange, max(adaptiveTTL, periodSeconds / 4))
```

The target rounds to the nearest second, or millisecond for sub-second initial TTLs. It stays within the configured bounds and cannot round past the predicted update unless the initial TTL requires it. Early unchanged writes narrow the change window without repeatedly increasing the TTL. Growth resumes at the original expiry, including any shortening from jitter. A change at the same or an earlier timestamp discards the estimate. The ordinary adaptive formula applies during warmup, when timing is uncertain, and after a predicted update passes without a change.

A correction immediately after publication can remain hidden for roughly a quarter of the estimated period, up to `maxTTL`. For a 15-minute cycle that first check could be 225 seconds away. Sparse requests can miss entire cycles. Sudden bursts can make a learned period misleading. Prefer the default policy for those sources and invalidate explicitly when you know a value changed.

## Additive increase, multiplicative decrease

```typescript
const cache = new AdaptiveCache({
  initialTTL: 10,
  maxTTL: 40,
  ttlPolicy: {
    type: 'aimd',
    increaseSeconds: 5,
    decreaseFactor: 0.5,
  },
})
```

The first observation uses the initial TTL. Each subsequent unchanged write adds `increaseSeconds`; a changed write multiplies the previous TTL by `decreaseFactor`. For example, the configuration above produces `10 → 15 → 20 → 10` for an initial value, two unchanged writes, and one changed write.

The result rounds up to seconds and stays between the effective initial and maximum TTLs. A factor close to one can round back to the previous TTL, so a decrease is not guaranteed to remove a whole second.

| Option            | Default | Constraint                           |
| ----------------- | ------- | ------------------------------------ |
| `increaseSeconds` | `5`     | Positive finite number.              |
| `decreaseFactor`  | `0.5`   | Greater than zero and less than one. |

This policy ignores `ttlScaling` and historical change-count damping. It is useful when gradual growth is easier to tune than multiplicative growth.

## Time-aware EWMA

```typescript
const cache = new AdaptiveCache({
  initialTTL: 10,
  maxTTL: 300,
  ttlPolicy: {
    type: 'ewma',
    halfLifeSeconds: 300,
    targetChangeProbability: 0.1,
  },
})
```

EWMA weights recent observations more heavily while reducing the influence of older observations. The cache stores an estimated rate of observed fingerprint changes, the last observation time, and its fingerprint.

For a positive elapsed interval `dt` in seconds:

```text
sampleRate = fingerprintChanged ? 1 / dt : 0
weight = 1 - exp(-ln(2) * dt / halfLifeSeconds)
changeRate = (1 - weight) * previousRate + weight * sampleRate
suggestedTTL = -ln(1 - targetChangeProbability) / changeRate
```

The first observation starts at `initialTTL` and seeds the rate to match that TTL. Settings that would make this seed zero or non-finite are rejected before writing, including when a per-write cap reduces the effective initial TTL. Later suggestions round up to seconds and stay within the TTL bounds. A zero estimated rate selects the maximum TTL. Equal or earlier timestamps preserve the timed observation. The next positive interval counts one changed sample if any intervening write changed the fingerprint, even when the value reverted.

Redis uses its server clock and computes updates atomically in Lua. Clustered LRU uses the process clock. Callers do not provide observation timestamps.

| Option                    | Default | Constraint                                                                   |
| ------------------------- | ------- | ---------------------------------------------------------------------------- |
| `halfLifeSeconds`         | `300`   | Positive finite number. Larger values forget older observations more slowly. |
| `targetChangeProbability` | `0.1`   | Greater than zero and less than one. Smaller values favor shorter TTLs.      |

This is a heuristic based on sampled changes, not a guarantee about the source's actual change probability. Several source updates can occur between observations, including a change and reversal that leave the same fingerprint. A change observed after a long quiet interval can still increase the suggested TTL. For example, with the settings above, an initial observation followed by an unchanged observation after 300 seconds and a changed observation another 300 seconds later produces TTLs of `10`, `20`, and `25` seconds.

EWMA uses neither `ttlScaling` nor the lifetime change count to choose TTLs. Change-count metadata remains available for diagnostics.

## State and backends

Learning state expires with `metaTTL`, so it can survive payload expiry. Choose a metadata lifetime longer than the expected interval between refreshes. Clearing a key, invalidating its namespace, or losing metadata resets learning. Switching policies or changing AIMD or EWMA parameters resets the policy state. The diagnostic change count survives policy switches. Keep policy settings consistent across writers.

All four policies are supported by `redis`, `l1-redis`, and `clustered-lru`. In L1 Redis mode, Redis owns the policy state and authoritative TTL. Optimistic L1 writes retain a short initial lifetime until Redis reconciliation. An injected cache determines the policy used by an HTTP adapter.

Custom backends must declare `supportsTtlPolicies: true` and implement the selected `ttlPolicy` received in update inputs. The cache rejects periodic, AIMD, and EWMA on backends without that capability. The default adaptive policy does not require that capability flag.

Policies do not change loader locks, write fencing, HTTP eligibility, eviction policy, or resource ownership. See [loading, freshness, and cache policy](cache-features.md) for those behaviors.
