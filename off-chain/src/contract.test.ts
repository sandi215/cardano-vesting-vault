import { mConStr1, serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  bundleValue,
  decodeVestingDatum,
  getBundledValidators,
  hasBundledBlueprint,
  validateLockParams,
  vestedQuantity,
  vestingDatumData,
  vestingScriptsFor,
  VestingContract,
  type LockParams,
  type SettingsRef,
} from "./contract.js";
import { settingsRefFor } from "./settings.js";

// The blueprint is bundled before tests run (the npm "pretest" hook calls
// scripts/bundle-blueprint.mjs), so these run only once the on-chain component
// has been built. They need no wallet or network — script parameterisation,
// datum encoding and the vesting math are pure.
const bundled = hasBundledBlueprint();

// A throwaway seed UTxO — script derivation is pure, so any well-formed
// reference works for an offline test.
const SEED_UTXO = {
  txHash: "0000000000000000000000000000000000000000000000000000000000000000",
  outputIndex: 0,
};

function settingsRef(outputIndex: number): SettingsRef {
  return settingsRefFor(
    {
      seedUtxo: { ...SEED_UTXO, outputIndex },
      authKeyHash: "00000000000000000000000000000000000000000000000000000000",
      applyDelay: 0,
    },
    0,
  );
}

function offlineContract(settings: SettingsRef): VestingContract {
  return new VestingContract({
    // Pure derivation does not touch these; cast for the offline test.
    provider: undefined as never,
    wallet: undefined as never,
    network: "preview",
    settings,
  });
}

const LOCK_PARAMS: LockParams = {
  beneficiary: {
    kind: "key",
    hash: "11111111111111111111111111111111111111111111111111111111",
  },
  locker: {
    kind: "key",
    hash: "44444444444444444444444444444444444444444444444444444444",
  },
  vesting: [{ policy: "", name: "", total: 100n }],
  startTime: 1000,
  endTime: 2000,
  recoveryTime: 3000,
};

describe("Linear Vesting Vault off-chain", () => {
  it.runIf(bundled)("bundles the vesting validator from the blueprint", () => {
    const { vesting } = getBundledValidators();
    expect(vesting.length).toBeGreaterThan(0);
  });

  it.runIf(bundled)(
    "derives a vesting script address from the bundled blueprint",
    () => {
      const scripts = offlineContract(settingsRef(0)).getScripts();

      // Preview/preprod script addresses are bech32 with the `addr_test` HRP.
      expect(scripts.vestingAddress.startsWith("addr_test")).toBe(true);
      expect(scripts.vestingScript.length).toBeGreaterThan(0);
    },
  );

  it.runIf(bundled)("binds the vesting address to the Settings instance", () => {
    const a = offlineContract(settingsRef(0)).getScripts();
    const b = offlineContract(settingsRef(1)).getScripts();
    // Same validator, different Settings parameters → different script address.
    expect(b.vestingAddress).not.toBe(a.vestingAddress);
  });

  it.runIf(bundled)("derives the same address without a wallet or provider", () => {
    const settings = settingsRef(0);
    const fromContract = offlineContract(settings).getScripts();
    const pure = vestingScriptsFor(settings, "preview");
    expect(pure.vestingAddress).toBe(fromContract.vestingAddress);
    expect(pure.vestingScript).toBe(fromContract.vestingScript);
  });

  it("round-trips a vesting datum through its on-chain encoding", () => {
    const cbor = serializeData(vestingDatumData(LOCK_PARAMS), "Mesh");
    expect(decodeVestingDatum(cbor)).toEqual(LOCK_PARAMS);
  });

  it("round-trips a multi-asset datum with a script beneficiary", () => {
    const params: LockParams = {
      ...LOCK_PARAMS,
      beneficiary: {
        kind: "script",
        hash: "22222222222222222222222222222222222222222222222222222222",
      },
      vesting: [
        { policy: "", name: "", total: 5_000_000n },
        {
          policy: "33333333333333333333333333333333333333333333333333333333",
          name: "746f6b656e",
          total: 42n,
        },
      ],
    };
    const cbor = serializeData(vestingDatumData(params), "Mesh");
    expect(decodeVestingDatum(cbor)).toEqual(params);
  });

  it("rejects a datum that is not a VestingDatum record", () => {
    // Constr 1 [] is not a VestingDatum (which is Constr 0 with six fields).
    const cbor = serializeData(mConStr1([]), "Mesh");
    expect(() => decodeVestingDatum(cbor)).toThrow(/not a VestingDatum record/);
  });

  it.each([
    [500, 0n], // before start: nothing vested
    [1000, 0n], // at start: still nothing
    [1500, 50n], // halfway: half
    [1333, 33n], // floored, never over-releases
    [1999, 99n],
    [2000, 100n], // at end: everything
    [3000, 100n], // after end: still everything
  ])("at now = %i, vests %i lovelace of 100", (now, expected) => {
    expect(vestedQuantity(100n, 1000, 2000, now)).toBe(expected);
  });

  it("accepts a well-formed lock", () => {
    expect(() => validateLockParams(LOCK_PARAMS)).not.toThrow();
  });

  it("rejects start_time >= end_time", () => {
    expect(() => validateLockParams({ ...LOCK_PARAMS, startTime: 2000 })).toThrow(
      /start_time.*before end_time/,
    );
  });

  it("rejects end_time >= recovery_time", () => {
    expect(() => validateLockParams({ ...LOCK_PARAMS, recoveryTime: 2000 })).toThrow(
      /end_time.*before recovery_time/,
    );
  });

  it("rejects a duplicate asset in the vesting list", () => {
    expect(() =>
      validateLockParams({
        ...LOCK_PARAMS,
        vesting: [
          { policy: "", name: "", total: 50n },
          { policy: "", name: "", total: 50n },
        ],
      }),
    ).toThrow(/strictly ascending/);
  });

  it("rejects a negative total", () => {
    expect(() =>
      validateLockParams({
        ...LOCK_PARAMS,
        vesting: [{ policy: "", name: "", total: -1n }],
      }),
    ).toThrow(/negative/);
  });

  it("builds a Mesh value from a bundle", () => {
    expect(
      bundleValue([
        { policy: "", name: "", total: 5_000_000n },
        {
          policy: "33333333333333333333333333333333333333333333333333333333",
          name: "746f6b656e",
          total: 42n,
        },
      ]),
    ).toEqual({
      lovelace: 5_000_000n,
      "33333333333333333333333333333333333333333333333333333333746f6b656e": 42n,
    });
  });
});
