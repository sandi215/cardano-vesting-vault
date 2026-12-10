use aiken/collection/list
use aiken/interval
use cardano/address.{VerificationKey, from_script}
use cardano/assets.{AssetName, PolicyId, from_lovelace}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/vesting/linear.{validate_cancel, validate_claim}
use contracts_library/vesting/types.{
  VestedAsset, VestingDatum, VestingRedeemer, Claim, Cancel,
}
use helpers.{
  mock_output_reference, test_settings_policy,
  test_settings_token_name, with_settings,
}
use protocol_settings

// Linear vesting spend validator, gated by the contracts-library Settings
// protocol (beta). A vesting UTxO locks a bundle of assets for one
// beneficiary; the bundle vests linearly between `start_time` and `end_time`,
// and the locker may recover whatever is left after `recovery_time`.
//
// The validation itself lives in `contracts_library/vesting/linear`
// (`validate_claim` / `validate_cancel`); this validator only wires it up and
// adds the pause gate: while the Settings instance's `pause_protocol` flag is
// `True`, no `Claim` and no `Cancel` can go through. The Settings UTxO is
// read as a reference input, so the off-chain code must attach it (see
// `off-chain/src/contract.ts`). Locking needs no script run, so creating a
// vesting instance works while paused — only spending is gated.
//
// Parameters are the Settings deployment this instance is bound to: the
// settings NFT (policy id + token name). They fix the script address, so a
// vesting instance is always tied to one Settings instance.

validator vesting(settings_policy: PolicyId, settings_token_name: AssetName) {
  spend(
    datum: Option<VestingDatum>,
    redeemer: VestingRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    // The spent UTxO must carry an inline datum; a missing datum (or a datum
    // hash) fails closed.
    expect Some(datum) = datum

    // Pause gate: refuse everything while the protocol is paused.
    let settings =
      protocol_settings.read(tx, settings_policy, settings_token_name)
    expect !settings.pause_protocol

    // The input being spent, found by its reference.
    let Transaction { inputs, .. } = tx
    expect Some(own_input) =
      list.find(inputs, fn(input) { input.output_reference == own_ref })

    when redeemer is {
      Claim -> validate_claim(datum, own_input.output, tx)
      Cancel -> validate_cancel(datum, tx)
    }
  }

  else(_) {
    fail
  }
}

// --------------------------------- TESTS --------------------------------------
// ------------------------------------------------------------------------------

const own_script = #"99999999999999999999999999999999999999999999999999999999"

const beneficiary_key =
  #"11111111111111111111111111111111111111111111111111111111"

const locker_key = #"44444444444444444444444444444444444444444444444444444444"

const other_key = #"77777777777777777777777777777777777777777777777777777777"

// Single-asset (ada) schedule: 100 lovelace over [1000, 2000], recovery 3000.
fn datum() -> VestingDatum {
  VestingDatum {
    beneficiary: VerificationKey(beneficiary_key),
    locker: VerificationKey(locker_key),
    vesting: [
      VestedAsset {
        policy: "",
        name: "",
        total: 100,
      },
    ],
    start_time: 1000,
    end_time: 2000,
    recovery_time: 3000,
  }
}

fn vesting_input(value_lovelace: Int, index: Int) -> Input {
  Input {
    output_reference: mock_output_reference(index),
    output: Output {
      address: from_script(own_script),
      value: from_lovelace(value_lovelace),
      datum: InlineDatum(datum()),
      reference_script: None,
    },
  }
}

fn continuation(value_lovelace: Int) -> Output {
  Output {
    address: from_script(own_script),
    value: from_lovelace(value_lovelace),
    datum: InlineDatum(datum()),
    reference_script: None,
  }
}

fn spend_tx(
  now: Int,
  inputs: List<Input>,
  outputs: List<Output>,
  signatories: List<ByteArray>,
  paused: Bool,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs,
    outputs,
    validity_range: interval.after(now),
    extra_signatories: signatories,
  }
  |> with_settings(paused)
}

fn run_spend(redeemer: VestingRedeemer, tx: Transaction) -> Bool {
  vesting.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(datum()),
    redeemer,
    mock_output_reference(0),
    tx,
  )
}

// At now=1500 half has vested (50 of 100); the continuation must hold the
// other 50.
test success_claim_partial() {
  let tx =
    spend_tx(
      1500,
      [vesting_input(100, 0)],
      [continuation(50)],
      [beneficiary_key],
      False,
    )
  run_spend(Claim, tx)
}

// At now=2000 everything has vested; no continuation is required.
test success_claim_full() {
  let tx =
    spend_tx(
      2000,
      [vesting_input(100, 0)],
      [],
      [beneficiary_key],
      False,
    )
  run_spend(Claim, tx)
}

// Before start nothing has vested, so the full 100 must stay locked; with no
// continuation the claim fails.
test fail_claim_before_start() fail {
  let tx =
    spend_tx(
      500,
      [vesting_input(100, 0)],
      [],
      [beneficiary_key],
      False,
    )
  run_spend(Claim, tx)
}

// At now=1500 the continuation must hold 50; 40 is short.
test fail_claim_over_release() fail {
  let tx =
    spend_tx(
      1500,
      [vesting_input(100, 0)],
      [continuation(40)],
      [beneficiary_key],
      False,
    )
  run_spend(Claim, tx)
}

// Only the beneficiary may claim; the locker's signature is not enough.
test fail_claim_wrong_beneficiary() fail {
  let tx =
    spend_tx(
      1500,
      [vesting_input(100, 0)],
      [continuation(50)],
      [locker_key],
      False,
    )
  run_spend(Claim, tx)
}

// The pause gate freezes claims even for the right beneficiary.
test fail_claim_when_paused() fail {
  let tx =
    spend_tx(
      1500,
      [vesting_input(100, 0)],
      [continuation(50)],
      [beneficiary_key],
      True,
    )
  run_spend(Claim, tx)
}

// After recovery_time the locker recovers the remainder; no continuation.
test success_cancel_after_recovery() {
  let tx =
    spend_tx(
      3001,
      [vesting_input(100, 0)],
      [],
      [locker_key],
      False,
    )
  run_spend(Cancel, tx)
}

// Before recovery_time the locker cannot recover anything.
test fail_cancel_before_recovery() fail {
  let tx =
    spend_tx(
      2500,
      [vesting_input(100, 0)],
      [],
      [locker_key],
      False,
    )
  run_spend(Cancel, tx)
}

// Only the locker may cancel; the beneficiary's signature is not enough.
test fail_cancel_wrong_locker() fail {
  let tx =
    spend_tx(
      3001,
      [vesting_input(100, 0)],
      [],
      [beneficiary_key],
      False,
    )
  run_spend(Cancel, tx)
}

// The pause gate freezes cancels too.
test fail_cancel_when_paused() fail {
  let tx =
    spend_tx(
      3001,
      [vesting_input(100, 0)],
      [],
      [locker_key],
      True,
    )
  run_spend(Cancel, tx)
}

// A stranger's signature authorizes neither action.
test fail_claim_by_stranger() fail {
  let tx =
    spend_tx(
      1500,
      [vesting_input(100, 0)],
      [continuation(50)],
      [other_key],
      False,
    )
  run_spend(Claim, tx)
}
