--------------------------- MODULE PeriodicPolicy ---------------------------
EXTENDS Integers

\* Successful periodic writes, integral milliseconds, ttlScaling = 2.
\* The exhaustive model and both backend traces use these same operators.
\* -1 stands for an absent timestamp, 0 for an absent period.
Smaller(a, b) == IF a < b THEN a ELSE b
Larger(a, b) == IF a > b THEN a ELSE b
Clamp(x, low, high) == Larger(low, Smaller(x, high))
Distance(a, b) == Larger(a, b) - Smaller(a, b)

Blank == [point |-> -1, period |-> 0, confident |-> FALSE]
Cold == [at |-> -1, hash |-> -1, count |-> 0, history |-> Blank,
         ttl |-> 0, deadline |-> -1]

Learn(s, t, changed) ==
  LET h == s.history
      width == t - s.at
      middle == s.at + (width \div 2)
      sample == middle - h.point
      fits == h.period > 0 /\ 2 * Distance(h.period, sample) <= h.period
  IN IF ~changed THEN h
     ELSE IF s.at = -1 \/ width <= 0 THEN Blank
     ELSE IF h.point = -1 THEN [Blank EXCEPT !.point = middle]
     ELSE [point |-> middle,
           period |-> IF fits THEN (sample + h.period + 1) \div 2 ELSE sample,
           confident |-> fits /\ 2 * width < h.period]

Adaptive(s, changed, low, high) ==
  LET whole == s.ttl \div 1000
      damped == (whole * (100 - Smaller(s.count, 90)) + 99) \div 100
      increase == IF whole = 0 THEN s.ttl ELSE 1000 * damped
  IN IF changed THEN low ELSE Clamp(s.ttl + increase, low, high)

Remaining(h, t) == h.point + h.period - t
Active(h, t, low) == h.confident /\ h.period >= 4 * low /\ Remaining(h, t) > 0

Target(h, t, base, low, high) ==
  LET left == Remaining(h, t)
      unit == IF low < 1000 THEN 1 ELSE 1000
      \* Twenty times min(0.8 * left, max(base, period / 4)).
      scaled == Smaller(16 * left, Larger(20 * base, 5 * h.period))
      rounded == ((scaled + 10 * unit) \div (20 * unit)) * unit
  IN IF Active(h, t, low) THEN Clamp(Smaller(left, rounded), low, high) ELSE base

\* factor is the fraction of the learned TTL retained after jitter, in thousandths.
Write(s, t, value, low, high, factor) ==
  LET changed == value # s.hash
      h == Learn(s, t, changed)
      early == ~changed /\ t < s.deadline
      hold == ~changed /\ t <= s.at
      base == Adaptive(s, changed, low, high)
      target == Target(h, t, base, low, high)
      ttl == IF hold THEN Clamp(s.ttl, low, high)
             ELSE IF early THEN Smaller(target, Larger(low, s.ttl)) ELSE target
      expiry == t + Larger(1, (ttl * factor) \div 1000)
  IN [at |-> IF hold THEN s.at ELSE t,
      hash |-> value, count |-> IF changed THEN s.count + 1 ELSE s.count,
      history |-> h, ttl |-> ttl,
      deadline |-> IF early \/ hold THEN Smaller(s.deadline, expiry) ELSE expiry]
=============================================================================
