# Linear Vesting Vault — Specification

> Status: Draft · Contract: `vesting/linear` (contracts-library v0.1.0) +
> Settings pause gate · This document defines *what* the vault does. The
> on-chain validator (`on-chain/validators/vesting.ak`) wraps the library's
> `validate_claim` / `validate_cancel` and adds the pause gate; the off-chain
> code (`off-chain/src/contract.ts`) builds the transactions. If the code and
> this spec disagree, flag it rather than silently picking one.

## 1. Summary

A **Linear Vesting Vault** locks a bundle of assets (ada and/or native
tokens) on behalf of a single **beneficiary** and releases it continuously
between `start_time` and `end_time`. At any instant the beneficiary may
withdraw whatever portion has vested so far; the rest stays locked under the
same terms. Before `start_time` nothing is claimable; at or after `end_time`
everything is. The schedule is fixed at lock time and never changes. After a
configurable `recovery_time` (always strictly after `end_time`), the
**locker** may recover whatever the beneficiary left unclaimed.

On top of the library contract, the vault is gated by the contracts-library
**Settings** protocol: while its `pause_protocol` flag is `True`, no `Claim`
and no `Cancel` can go through (emergency brake). Locking needs no script
run, so creating a vesting instance works while paused — only spending is
gated.

## 2. Roles

- **Locker** (grantor): creates the vesting UTxO. After `recovery_time` the
  locker may recover the remaining bundle (`Cancel`). The locker has no power
  over *vested* funds and cannot recover anything before `recovery_time`.
- **Beneficiary**: the party authorized to claim. Identified by a `Credential`
  (key, multisig, DAO, or smart wallet). The only party who can withdraw on
  the vesting schedule.

## 3. State model

### 3.1 Datum (on-chain state)

A vesting UTxO carries an **inline** datum (CIP-32; datum hashes are
rejected):

| Field | Type | Meaning |
|---|---|---|
| `beneficiary` | `Credential` | Who may `Claim` starting at `start_time`. |
| `locker` | `Credential` | Who may `Cancel` after `recovery_time`. |
| `vesting` | list of `(policy_id, asset_name, total_quantity)` | The **original** locked bundle. Entries strictly ascending by `(policy_id, asset_name)`; every `total_quantity >= 0`. |
| `start_time` | POSIX time, **milliseconds** | When vesting begins. |
| `end_time` | POSIX time, **milliseconds** | When vesting completes. |
| `recovery_time` | POSIX time, **milliseconds** | When the locker may recover the remainder. Must be `> end_time`. |

The datum is **immutable**: written once at lock time; every continuing
output must reproduce it byte-for-byte.

### 3.2 Redeemer (actions on state)

| Redeemer | Action |
|---|---|
| `Claim` | Beneficiary withdraws up to the currently-vested amount. |
| `Cancel` | Locker recovers the remainder once `recovery_time` has passed. |

Neither redeemer carries fields; everything each needs is derivable from the
transaction and the datum.

### 3.3 The vesting function

For a single asset with original total `T`, given the schedule
`[start, end]` and a reference time `now`:

```
vested(T, start, end, now) =
    0                                  if now <= start
    T                                  if now >= end
    floor( T * (now - start) / (end - start) )   otherwise
```

`now` is the **lower bound of the transaction validity range**. A well-formed
schedule satisfies `start_time < end_time < recovery_time`.

## 4. Action set (off-chain transaction shapes)

### 4.1 Lock

Creates a new vesting instance. Pure off-chain construction; no script runs.

- **Inputs:** any wallet UTxOs funding the bundle + fees.
- **Outputs:** one contract output at the vesting script address whose value
  covers the bundle to vest (the same ada counts toward min-UTxO) and whose
  **inline datum** is the `VestingDatum`. The output address may carry any
  stake credential; it is fixed for the life of the instance.
- **Constraints the builder upholds:** `start_time < end_time <
  recovery_time`; `vesting` strictly ascending with every `total_quantity >=
  0`; the output value contains at least `total_quantity` of every asset
  listed in `vesting`; datum is inline; no unlisted assets (except the ada
  needed for min-UTxO).

### 4.2 Claim

- **Partial claim** (`now < end_time`): for each spent instance, a
  **continuing contract output** at the **same full address** (same payment
  *and* stake credential), with the **same datum**, holding at least `total -
  vested(now)` of every asset in `vesting`. A continuation holds **only** ada
  and assets listed in `vesting`, and carries **no reference script**. The
  claimed remainder may go anywhere (typically the beneficiary).
- **Full claim** (`now >= end_time`): no continuing output required; the
  entire bundle may be taken.
- **Validity range:** lower bound finite and set to a time `>= start_time`
  for any non-zero claim. The off-chain sets the lower bound to the desired
  "now".
- **Authorization:** beneficiary key in `extra_signatories`, or script
  beneficiary invoked via a withdrawal in the same transaction.
- **Pause gate:** the Settings UTxO is attached as a reference input; the
  spend fails while `pause_protocol` is `True`.

### 4.3 Cancel

- **Inputs:** one or more contract inputs. Locker's own UTxOs for fees.
- **Outputs:** no continuing output; the remainder flows to the locker.
- **Validity range:** lower bound finite and **strictly** after
  `recovery_time` (`now > recovery_time`; set it to `recovery_time + 1` ms
  or later).
- **Authorization:** the `locker` credential, exactly as for the beneficiary
  in §4.2.
- **Pause gate:** same as §4.2 — the spend fails while paused.

## 5. Invariants

- **I1 — Claim authorization.** A `Claim` is valid only if the
  `beneficiary` credential is satisfied.
- **I2 — No over-release.** After a `Claim` at reference time `now`, for
  every asset in the datum there are at least `k` continuations carrying that
  datum, each holding at least `T - vested(T, start, end, now)`, where `k`
  is the number of contract inputs sharing that datum. Preserving the count
  stops instances from being merged into fewer UTxOs.
- **I3 — Schedule integrity.** A continuation reproduces the datum exactly
  and sits at the spent input's full address. Neither the schedule nor the
  delegation can be edited mid-flight.
- **I4 — Full vesting ⇒ free.** When `now >= end_time`, the required
  remainder is zero, so the bundle may be fully withdrawn.
- **I5 — Cancel authorization & timing.** A `Cancel` is valid only if the
  `locker` credential is satisfied and `now > recovery_time`, with
  `start_time < end_time < recovery_time`.
- **I6 — Pause.** While the bound Settings instance has `pause_protocol =
  True`, neither `Claim` nor `Cancel` validates, regardless of authorization
  or timing. Locking is unaffected (no script runs).
- **I7 — Well-formed instance.** A correctly locked instance has an inline
  datum with `start_time < end_time < recovery_time`, a `vesting` list
  strictly ascending with every `T >= 0`, and a value covering each `T`.
  (Off-chain responsibility; the on-chain code defends the spending rules
  regardless.)

## 6. Threat model (summary)

Defended: early/excessive withdrawal (floored `vested(now)` + validity lower
bound), schedule tampering (verbatim datum + full address), unauthorized claim
or cancel (pluggable credentials), premature recovery (strict `now >
recovery_time` + schedule ordering), double satisfaction and instance
merging (count-preserving continuations), datum-hash substitution (inline
only), delegation hijack (full address preserved), token spam / reference
script bloat (clean continuations). Out of scope: lock-time datum/value
consistency (off-chain builder's job); min-ada surplus above the schedule is
not schedule-protected.
