import AdaptiveCache.TtlPolicies

/- Sequential demand for one key. Both schedules load the first request.
   After every correct answer both hold the version at that request. A change
   means the next requested version differs from that version. The competing
   schedule supplies an arbitrary read decision at each request, even one
   chosen with knowledge of the whole future. A hit never extends the TTL. -/
namespace AdaptiveCache.ReadOptimality

structure Cache where
  loadedAt : Nat
  reads : Nat

structure Request where
  time : Nat
  changed : Bool
  competitorReads : Bool

def canHit (cap : Nat) (s : Cache) (r : Request) : Prop :=
  r.changed = false ∧ r.time < s.loadedAt + cap

def greedy (cap : Nat) (s : Cache) (r : Request) : Bool :=
  r.changed || decide (s.loadedAt + cap ≤ r.time)

theorem greedy_hit_iff (cap : Nat) (s : Cache) (r : Request) :
    greedy cap s r = false ↔ canHit cap s r := by
  simp [greedy, canHit]

def advance (s : Cache) (r : Request) (read : Bool) : Cache :=
  if read then ⟨r.time, s.reads + 1⟩ else s

-- If the two schedules have spent the same number of reads, the greedy
-- cache is at least as recent. A lead of one read can pay for a later miss.
def ahead (g c : Cache) : Prop :=
  g.reads < c.reads ∨ (g.reads = c.reads ∧ c.loadedAt ≤ g.loadedAt)

theorem step (cap : Nat) (g c : Cache) (r : Request)
    (order : c.loadedAt ≤ r.time) (h : ahead g c)
    (ok : r.competitorReads = true ∨ canHit cap c r) :
    ahead (advance g r (greedy cap g r)) (advance c r r.competitorReads) := by
  unfold ahead at *
  cases hg : greedy cap g r <;> cases hc : r.competitorReads <;>
    simp [advance, hc, canHit] at ok ⊢
  · omega
  · omega
  · have miss : ¬canHit cap g r := by rw [← greedy_hit_iff, hg]; decide
    have expired : g.loadedAt + cap ≤ r.time :=
      Nat.le_of_not_gt (fun fresh => miss ⟨ok.1, fresh⟩)
    omega
  · omega

abbrev Policy := Cache → Request → Bool

def competing : Policy := fun _ r => r.competitorReads

def run (p : Policy) (s : Cache) : List Request → Cache
  | [] => s
  | r :: rs => run p (advance s r (p s r)) rs

def correct (cap : Nat) (p : Policy) (now : Nat) (s : Cache) : List Request → Prop
  | [] => True
  | r :: rs =>
    now ≤ r.time ∧ (p s r = true ∨ canHit cap s r) ∧
    correct cap p r.time (advance s r (p s r)) rs

theorem dominates (cap : Nat) (rs : List Request) (now : Nat) (g c : Cache)
    (order : c.loadedAt ≤ now) (h : ahead g c)
    (ok : correct cap competing now c rs) :
    correct cap (greedy cap) now g rs ∧ ahead (run (greedy cap) g rs) (run competing c rs) := by
  induction rs generalizing now g c with
  | nil => exact ⟨trivial, h⟩
  | cons r rs ih =>
    obtain ⟨time, valid, rest⟩ := ok
    have next := step cap g c r (Nat.le_trans order time) h valid
    have last : (advance c r (competing c r)).loadedAt ≤ r.time := by
      unfold advance
      split
      · exact Nat.le_refl _
      · exact Nat.le_trans order time
    obtain ⟨safe, best⟩ := ih r.time _ _ last next rest
    have serve : greedy cap g r = true ∨ canHit cap g r := by
      rw [← greedy_hit_iff]
      cases greedy cap g r <;> simp
    exact ⟨⟨time, serve, safe⟩, best⟩

/-- For any finite trace and any feasible assignment of reads, on-demand
    reuse until a change or exclusive expiry serves every request correctly
    with no more source reads. No assumption about the arrival distribution. -/
theorem minimum_reads (cap first : Nat) (rs : List Request)
    (ok : correct cap competing first ⟨first, 1⟩ rs) :
    correct cap (greedy cap) first ⟨first, 1⟩ rs ∧
    (run (greedy cap) ⟨first, 1⟩ rs).reads ≤ (run competing ⟨first, 1⟩ rs).reads := by
  obtain ⟨safe, best⟩ := dominates cap rs first ⟨first, 1⟩ ⟨first, 1⟩
    (Nat.le_refl _) (Or.inr ⟨rfl, Nat.le_refl _⟩) ok
  unfold ahead at best
  exact ⟨safe, by omega⟩

/-- With equal initial and maximum lifetimes the adaptive branch always
    publishes the cap. With prompt invalidation and no jitter this supplies
    exactly the expiry used by the greedy decision. -/
theorem fixed_cap (prev cap count num den : Nat) (changed : Bool) :
    TtlPolicies.nextAdaptiveTTL prev cap cap count num den changed = cap := by
  have h := TtlPolicies.adaptive_bounds_any prev cap cap count num den changed
  omega

/-- Two indistinguishable futures before expiry. Reusing misses a change.
    Reading again spends more than the minimum on an unchanged source. -/
theorem no_uninformed_optimum (s : Cache) (t cap : Nat)
    (fresh : t < s.loadedAt + cap) (read : Bool) :
    let same : Request := ⟨t, false, false⟩
    let different : Request := ⟨t, true, true⟩
    ¬ ((read = true ∨ canHit cap s different) ∧
        (advance s same read).reads ≤ (advance s same (greedy cap s same)).reads) := by
  dsimp only
  have hit : greedy cap s ⟨t, false, false⟩ = false :=
    (greedy_hit_iff ..).mpr ⟨rfl, fresh⟩
  rw [hit]
  cases read <;> simp [canHit, advance]

end AdaptiveCache.ReadOptimality
