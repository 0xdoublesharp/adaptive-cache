----------------------- MODULE FreshReadOptimality -----------------------
EXTENDS Naturals

\* Compare sequential, on-demand schedules for a single key. Both start cold
\* and pay for their first read. The cache is invalidated exactly when the
\* requested version changes. The rival may read early at any request.
CONSTANTS MaxTime, MaxRequests, Caps
VARIABLES now, version, requests, cap, cache, rival
vars == <<now, version, requests, cap, cache, rival>>

Load(t, v, n) == [stamp |-> t, value |-> v, reads |-> n + 1]
Usable(entry, t, v) == entry.value = v /\ t < entry.stamp + cap

Init ==
  /\ now = 0 /\ version = 0 /\ requests = 1
  /\ cap \in Caps
  /\ cache = Load(0, 0, 0) /\ rival = cache

Request ==
  /\ requests < MaxRequests
  /\ requests' = requests + 1
  /\ UNCHANGED cap
  /\ \E t \in now..MaxTime, v \in {0, 1} :
       /\ now' = t /\ version' = v
       /\ cache' = IF version # v \/ t - cache.stamp >= cap
                   THEN Load(t, v, cache.reads) ELSE cache
       /\ \/ rival' = Load(t, v, rival.reads)
          \/ /\ Usable(rival, t, v)
             /\ UNCHANGED rival

Spec == Init /\ [][Request]_vars /\ WF_vars(Request)

CurrentAnswers == Usable(cache, now, version) /\ Usable(rival, now, version)
MinimumReads == cache.reads <= rival.reads
EqualCostRecency == cache.reads = rival.reads => cache.stamp >= rival.stamp
Complete == <>(requests = MaxRequests)
=========================================================================
