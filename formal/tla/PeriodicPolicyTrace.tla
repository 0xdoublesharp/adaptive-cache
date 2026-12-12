----------------------- MODULE PeriodicPolicyTrace -----------------------
EXTENDS PeriodicPolicy, TraceData, Sequences

\* Advance the specification from inputs alone. Observed states are used
\* only by the two invariants, never as inputs to the next prediction.
VARIABLES pc, expected
vars == <<pc, expected>>
Init == pc = 0 /\ expected = Cold
Replay ==
  /\ pc < Len(Trace)
  /\ pc' = pc + 1
  /\ LET e == Trace[pc + 1]
     IN expected' = Write(IF e.reset THEN Cold ELSE expected,
                          e.time, e.value, e.low, e.high, e.factor)

Spec == Init /\ [][Replay]_vars /\ WF_vars(Replay)
RedisMatches == pc = 0 \/ Trace[pc].redis = expected
LruMatches == pc = 0 \/ Trace[pc].lru = expected
Complete == <>(pc = Len(Trace))
=========================================================================
