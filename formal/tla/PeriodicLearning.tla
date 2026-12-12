-------------------------- MODULE PeriodicLearning --------------------------
EXTENDS PeriodicPolicy
CONSTANTS Times, Factors, Low, High, MaxWrites
VARIABLES s, writes, checks
vars == <<s, writes, checks>>

\* Keep only the truth values of transition checks so histories that reach
\* the same learner state can be explored together.
Checks(old, new, t, factor) ==
  LET changed == old.hash # new.hash
      h == new.history
      prev == old.history
      window == t - old.at
      gap == h.point - prev.point
      left == Remaining(h, t)
      due == t >= old.deadline /\ t > old.at
  IN [clock |-> (changed /\ window <= 0 => h = Blank /\ new.ttl = Low /\ new.at = t),
      midpoint |-> (changed /\ old.at >= 0 /\ window > 0 =>
                    old.at <= h.point /\ h.point < t /\
                    Larger(t - h.point, h.point - old.at) = (window + 1) \div 2),
      evidence |-> (changed /\ h.confident =>
                    prev.point >= 0 /\ 2 * window < prev.period /\
                    2 * gap >= prev.period /\ 2 * gap <= 3 * prev.period),
      expiry |-> (new.deadline <= t + Larger(1, (new.ttl * factor) \div 1000) /\
                  (changed \/ window > 0 => new.deadline > t)),
      early |-> (~changed /\ t < old.deadline =>
                 new.ttl <= old.ttl /\ new.deadline <= old.deadline),
      growth |-> (~changed /\ due /\ old.ttl < High /\ ~Active(h, t, Low) =>
                  new.ttl > old.ttl),
      damping |-> (~changed /\ due /\ ~Active(h, t, Low) /\
                   (old.ttl \div 1000) * Smaller(old.count, 90) >= 100 =>
                   new.ttl < 2 * old.ttl),
      rounding |-> (Low >= 1000 /\ window > 0 /\ (changed \/ due) /\ Active(h, t, Low) /\
                    new.ttl # Low /\ new.ttl # High /\ new.ttl # left => new.ttl % 1000 = 0),
      prediction |-> (window > 0 /\ Active(h, t, Low) /\ Low <= left => new.ttl <= left)]

Init ==
  /\ \E factor \in Factors :
       /\ s = Write(Cold, 0, 0, Low, High, factor)
       /\ checks = Checks(Cold, s, 0, factor)
  /\ writes = 1

Observe ==
  /\ writes < MaxWrites
  /\ writes' = writes + 1
  /\ \E t \in Times, value \in {0, 1}, factor \in Factors :
       /\ s' = Write(s, t, value, Low, High, factor)
       /\ checks' = Checks(s, s', t, factor)

Spec == Init /\ [][Observe]_vars
ValidHistory ==
  /\ s.at \in Times /\ s.hash \in {0, 1} /\ s.count \in 1..writes
  /\ s.ttl \in Low..High /\ s.deadline >= 0
  /\ s.history.point >= -1 /\ s.history.point < s.at
  /\ s.history.period >= 0
  /\ (s.history.period > 0 => s.history.point >= 0 /\ s.count >= 3)
  /\ (s.history.confident => s.history.period > 0 /\ s.count >= 4)
SoundTiming == checks.clock /\ checks.midpoint /\ checks.evidence /\ checks.prediction /\ checks.rounding
SoundGrowth == checks.expiry /\ checks.early /\ checks.growth /\ checks.damping
=============================================================================
