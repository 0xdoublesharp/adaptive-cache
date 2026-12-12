import AdaptiveCache.TtlPolicies

/- The integer clock and change estimator in periodicTTL and adaptiveCacheUpdate.lua.
   An observation bounds a change time, but gives no distribution inside that
   interval and no guarantee about the next change. -/
namespace AdaptiveCache.Prediction

def midpoint (lo hi : Nat) := lo + (hi - lo) / 2

def error (estimate actual : Nat) := max (estimate - actual) (actual - estimate)

def covers (lo hi estimate radius : Nat) : Prop :=
  ∀ actual, lo ≤ actual → actual ≤ hi → error estimate actual ≤ radius

/-- No other integer estimate covers the closed observation window with a
    smaller absolute error bound. The two endpoints alone force this cost. -/
theorem midpoint_minimax (lo hi : Nat) (ordered : lo ≤ hi) :
    covers lo hi (midpoint lo hi) ((hi - lo + 1) / 2) ∧
    ∀ guess radius, covers lo hi guess radius → (hi - lo + 1) / 2 ≤ radius := by
  constructor
  · intro actual left right
    unfold error midpoint
    omega
  · intro guess radius all
    have left := all lo (Nat.le_refl _) ordered
    have right := all hi ordered (Nat.le_refl _)
    unfold error at left right
    omega

-- Rounding a mean upward is the other minimax choice for an odd span.
def blend (old sample : Nat) := (old + sample + 1) / 2

theorem blend_minimax (old sample guess : Nat) :
    max (error (blend old sample) old) (error (blend old sample) sample) ≤
    max (error guess old) (error guess sample) := by
  unfold error blend
  omega

structure History where
  observed : Nat
  change : Option Nat := none
  period : Nat := 0  -- zero denotes no interval yet
  predictable : Bool := false

def valid (s : History) : Prop :=
  (s.predictable = true → 0 < s.period) ∧
  match s.change with
  | none => s.period = 0
  | some c => c < s.observed

def agrees (old sample : Nat) : Bool :=
  decide (0 < old ∧ 2 * error old sample ≤ old)

def observe (s : History) (now : Nat) (changed : Bool) : History :=
  if !changed then { s with observed := max s.observed now }
  else if now ≤ s.observed then { observed := now }
  else
    let point := midpoint s.observed now
    match s.change with
    | none => { observed := now, change := some point }
    | some prev =>
      let interval := point - prev
      let fit := agrees s.period interval
      { observed := now, change := some point
        period := if fit then blend s.period interval else interval
        predictable := fit && decide (2 * (now - s.observed) < s.period) }

theorem rollback_resets (s : History) (now : Nat) (back : now ≤ s.observed) :
    observe s now true = { observed := now } := by
  simp [observe, back]

/-- Every newly computed interval and rate denominator is positive, even
    with adjacent millisecond observations and changes after clock resets. -/
theorem positive_period (s : History) (now prev : Nat) (v : valid s)
    (last : s.change = some prev) (forward : s.observed < now) :
    0 < (observe s now true).period := by
  simp [valid, last] at v
  cases fit : agrees s.period (midpoint s.observed now - prev) <;>
    simp [observe, Nat.not_le.mpr forward, last, fit, blend] <;>
    unfold midpoint <;> omega

theorem preserves_history (s : History) (now : Nat) (changed : Bool) (v : valid s) :
    valid (observe s now changed) := by
  cases changed with
  | false =>
    cases last : s.change <;> simp [valid, observe, last] at v ⊢
    · exact v
    · exact ⟨v.1, Nat.lt_of_lt_of_le v.2 (Nat.le_max_left _ _)⟩
  | true =>
    by_cases back : now ≤ s.observed
    · rw [rollback_resets s now back]
      simp [valid]
    cases last : s.change with
    | none => simp [valid, observe, back, last, midpoint]; omega
    | some prev =>
      refine ⟨fun _ => positive_period s now prev v last (by omega), ?_⟩
      simp [observe, back, last, midpoint]
      omega

theorem history_invariant (start : History) (v : valid start) (events : List (Nat × Bool)) :
    valid (events.foldl (fun s e => observe s e.1 e.2) start) := by
  induction events generalizing start with
  | nil => exact v
  | cons e es ih => exact ih _ (preserves_history start e.1 e.2 v)

theorem cold_history_valid (first : Nat) (events : List (Nat × Bool)) :
    valid (events.foldl (fun s e => observe s e.1 e.2) { observed := first }) :=
  history_invariant _ (by simp [valid]) events

/-- A change can enable the forecast only after two agreeing intervals
    and a sufficiently short observation window. -/
theorem confidence_evidence (s : History) (now : Nat)
    (trusted : (observe s now true).predictable = true) :
    ∃ prev, s.change = some prev ∧ s.observed < now ∧
      2 * (now - s.observed) < s.period ∧
      2 * error s.period (midpoint s.observed now - prev) ≤ s.period := by
  by_cases back : now ≤ s.observed
  · rw [rollback_resets s now back] at trusted
    contradiction
  cases last : s.change with
  | none => simp [observe, back, last] at trusted
  | some prev =>
    simp [observe, back, last, agrees] at trusted
    exact ⟨prev, rfl, by omega, trusted.2, trusted.1.2⟩

def forecast (s : History) (now base initial cap : Nat) : Nat :=
  match s.change with
  | none => base
  | some point =>
    if s.predictable ∧ 4 * initial ≤ s.period ∧ now < point + s.period then
      TtlPolicies.periodicTarget (point + s.period - now) base s.period initial cap
        (if initial < 1000 then 1 else 1000)
    else base

-- Concrete activation witness shared with the Redis and LRU trace.
example :
    let observations := [(50000, false), (60000, true), (110000, false),
                         (120000, true), (170000, false), (180000, true)]
    let s := observations.foldl (fun h e => observe h e.1 e.2) { observed := 0 }
    forecast s 180000 5000 5000 100000 = 15000 := by decide

-- All three TTLs use the same units. A cap reduction may lower the TTL.
-- The new jittered expiry can shorten, but never postpone, an early deadline.
def publish (now deadline initial previous target freshUntil : Nat) : Nat × Nat :=
  if now < deadline then (min target (max initial previous), min deadline freshUntil)
  else (target, freshUntil)

theorem early_refresh (now deadline initial previous target freshUntil : Nat)
    (early : now < deadline) (floorOk : initial ≤ previous) :
    let result := publish now deadline initial previous target freshUntil
    result.1 ≤ previous ∧ result.2 ≤ deadline ∧ result.2 ≤ freshUntil := by
  simp [publish, early, Nat.max_eq_right floorOk]
  omega

theorem natural_expiry_allows_growth (now deadline initial previous target freshUntil : Nat)
    (due : deadline ≤ now) :
    publish now deadline initial previous target freshUntil = (target, freshUntil) := by
  simp [publish, Nat.not_lt.mpr due]

/-- On a forward unchanged observation, even early publication cannot push
    the learned lifetime past an active forecast if the minimum TTL fits. -/
theorem forecast_publication (s : History) (point now base initial cap deadline previous expiry : Nat)
    (last : s.change = some point) (trusted : s.predictable = true)
    (long : 4 * initial ≤ s.period) (room : now + initial ≤ point + s.period)
    (positive : 0 < initial) (bounds : initial ≤ cap) :
    let ttl := (publish now deadline initial previous (forecast s now base initial cap) expiry).1
    initial ≤ ttl ∧ ttl ≤ cap ∧ now + ttl ≤ point + s.period := by
  have future : now < point + s.period := by omega
  have safe := TtlPolicies.periodic_bounds (point + s.period - now) base s.period initial cap
    (if initial < 1000 then 1 else 1000) bounds
  have limit := TtlPolicies.periodic_before_deadline (point + s.period - now) base s.period initial cap
    (if initial < 1000 then 1 else 1000) (by omega)
  simp only [forecast, last, trusted, long, future, and_self, ↓reduceIte, publish]
  by_cases early : now < deadline <;> simp only [early, ↓reduceIte] <;> omega

theorem forecast_freshness (s : History) (point now base initial cap deadline previous expiry : Nat)
    (last : s.change = some point) (trusted : s.predictable = true)
    (long : 4 * initial ≤ s.period) (room : now + initial ≤ point + s.period)
    (positive : 0 < initial) (bounds : initial ≤ cap)
    (jitter scale : Nat) (denom : 0 < scale) (fraction : jitter ≤ scale) :
    let ttl := (publish now deadline initial previous (forecast s now base initial cap) expiry).1
    let freshUntil := now + TtlPolicies.storedFreshMs ttl jitter scale
    now < freshUntil ∧ freshUntil ≤ point + s.period := by
  have safe := forecast_publication s point now base initial cap deadline previous expiry
    last trusted long room positive bounds
  have fresh := TtlPolicies.stored_fresh_bounds _ jitter scale (Nat.lt_of_lt_of_le positive safe.1)
    denom fraction
  dsimp only at safe ⊢
  omega

end AdaptiveCache.Prediction
