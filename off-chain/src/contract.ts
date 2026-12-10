import {
  applyParamsToScript,
  type BuiltTx,
  type Data,
  deserializeDatum,
  type IFetcher,
  type ISubmitter,
  mConStr0,
  mConStr1,
  type NetworkInput,
  output,
  referenceInput,
  spend,
  TxBuilder,
  type TxWallet,
  type UTxO,
  validity,
} from "@meshsdk/core";

import { bundledBlueprint } from "./blueprint.generated.js";

// Core, framework-agnostic bindings for the Linear Vesting Vault, gated by
// the contracts-library Settings protocol (beta). This module has no Node-only
// dependencies (no `fs`), so it is safe to import in a browser frontend as
// well as a backend. The on-chain blueprint is bundled in at build time from
// ../blueprint/plutus.json (see scripts/bundle-blueprint.mjs), so the contract
// always knows its validators — consumers never supply them.
//
// The `vesting` validator reads the Settings UTxO (a reference input) and
// refuses to release anything while `pause_protocol` is true. Which Settings
// instance it reads is fixed by its parameters (`SettingsRef`).
//
// The vesting math mirrors the on-chain validator exactly (see
// `contracts_library/vesting/linear.vested_quantity`): floored, linear,
// read from the transaction validity range's lower bound ("now").

/** Plutus language version the on-chain validators are compiled to. */
export const LANGUAGE_VERSION = "V3" as const;

/**
 * Shape of the CIP-57 blueprint produced by the on-chain `aiken build`. Only
 * the fields this library reads are named; the index signatures tolerate the
 * many other fields a real plutus.json carries (preamble, redeemer, datum, …).
 */
export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

/** The compiled validator the vesting flow needs. */
export type VestingValidators = {
  /** Compiled code of the `vesting` spending validator. */
  vesting: string;
};

/**
 * The Settings instance the vesting vault is gated by: the settings NFT
 * (policy id + hex token name) and the address of the UTxO holding it. See
 * `settingsRefFor` in ./settings.ts.
 */
export type SettingsRef = {
  policyId: string;
  tokenName: string;
  address: string;
};

/**
 * The parameterised script and derived address for a vesting instance.
 * Useful on a frontend to display the script address without building a
 * transaction.
 */
export type VestingScripts = {
  vestingScript: string;
  vestingAddress: string;
};

// Aiken prefixes validator titles with their module name, e.g.
// "vesting.vesting.spend". We match on the "<validator>.<purpose>" suffix so
// the lookup is independent of the module (file) name.
export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(
      `Validator "${suffix}" not found in blueprint. Available: ${known}`,
    );
  }
  return validator.compiledCode;
}

/** Pull the vesting (spend) validator out of a blueprint. */
export function getVestingValidators(blueprint: Blueprint): VestingValidators {
  return {
    vesting: findValidator(blueprint, "vesting.spend"),
  };
}

/** The blueprint inlined at build time, or null if none was bundled. */
export { bundledBlueprint };

/**
 * Derive the parameterised vesting script and its address from a Settings
 * instance and a network, without a wallet or provider. Pure: safe to call
 * from a frontend before any wallet is connected (the address only needs
 * the script code and the network).
 */
export function vestingScriptsFor(
  settings: SettingsRef,
  network: NetworkInput,
): VestingScripts {
  const { vesting } = getBundledValidators();
  const vestingScript = applyParamsToScript(vesting, [
    settings.policyId,
    settings.tokenName,
  ]);
  const builder = new TxBuilder({ network, provider: undefined as never });
  return {
    vestingScript,
    vestingAddress: builder.scriptAddress({
      code: vestingScript,
      version: LANGUAGE_VERSION,
    }),
  };
}

/** Whether a blueprint was bundled into this build. */
export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/**
 * The vesting validator bundled at build time. Throws if none was bundled —
 * build the on-chain component and run the off-chain `just build`.
 */
export function getBundledValidators(): VestingValidators {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(its `just build` writes ../blueprint/plutus.json), then run the " +
        "off-chain `just build`.",
    );
  }
  return getVestingValidators(bundledBlueprint);
}

/**
 * Where the contracts read the chain and send transactions. Every Mesh
 * provider (BlockfrostProvider, YaciProvider, ...) is both. Give a MeshWallet
 * the same provider object: its UTxO reads are cached for 10 s, and a submit
 * clears that cache.
 */
export type VestingProvider = IFetcher & ISubmitter;

/** The UTxO holding the settings NFT, or undefined if it isn't on chain. */
export async function findSettingsUtxo(
  fetcher: IFetcher,
  settings: SettingsRef,
): Promise<UTxO | undefined> {
  const utxos = await fetcher.fetchAddressUTxOs(
    settings.address,
    settings.policyId + settings.tokenName,
  );
  return utxos.find((u) => u.output.plutusData !== undefined);
}

// ---------------------------------------------------------------------------
// Vesting datum (on-chain state) — mirrors
// `contracts_library/vesting/types.VestingDatum`.
// ---------------------------------------------------------------------------

/** One asset in a vesting bundle, paired with its original total. */
export type VestingAssetInput = {
  /** Policy id as hex; "" for ada. */
  policy: string;
  /** Asset name as hex; "" for ada. */
  name: string;
  total: bigint;
};

/** A credential: a key hash, or a script hash. */
export type CredentialInput =
  | { kind: "key"; hash: string }
  | { kind: "script"; hash: string };

/** Parameters for locking a new vesting instance. */
export type LockParams = {
  beneficiary: CredentialInput;
  locker: CredentialInput;
  /** Strictly ascending by (policy, name); every total >= 0. */
  vesting: VestingAssetInput[];
  /** POSIX ms; must satisfy start < end < recovery. */
  startTime: number;
  endTime: number;
  recoveryTime: number;
};

/** A decoded vesting datum, as read back from a UTxO. */
export type VestingDatumDecoded = {
  beneficiary: CredentialInput;
  locker: CredentialInput;
  vesting: VestingAssetInput[];
  startTime: number;
  endTime: number;
  recoveryTime: number;
};

/** Credential as Plutus data: key = Constr 0 [hash], script = Constr 1 [hash]. */
export function credentialData(credential: CredentialInput): Data {
  return credential.kind === "key"
    ? mConStr0([credential.hash])
    : mConStr1([credential.hash]);
}

/** `VestingDatum` as Mesh data (Constr 0 with six fields). */
export function vestingDatumData(params: LockParams): Data {
  return mConStr0([
    credentialData(params.beneficiary),
    credentialData(params.locker),
    params.vesting.map((asset) =>
      mConStr0([asset.policy, asset.name, asset.total]),
    ),
    params.startTime,
    params.endTime,
    params.recoveryTime,
  ]);
}

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  list?: PlutusJson[];
  int?: number | bigint;
  bytes?: string;
};

/**
 * A Plutus constructor index, or null for any other value. Every JS object
 * inherits a `constructor` property, so check its type, not its presence.
 */
function constrIndex(value: PlutusJson | undefined): number | null {
  const index = value?.constructor;
  return typeof index === "number" || typeof index === "bigint" ? Number(index) : null;
}

function decodeCredential(value: PlutusJson | undefined): CredentialInput {
  const index = constrIndex(value);
  const hash = value?.fields?.[0]?.bytes;
  if ((index !== 0 && index !== 1) || typeof hash !== "string") {
    throw new Error("Vesting datum has a malformed credential");
  }
  return index === 0 ? { kind: "key", hash } : { kind: "script", hash };
}

/** Decode a vesting UTxO's inline datum (CBOR hex) back to its fields. */
export function decodeVestingDatum(datumCbor: string): VestingDatumDecoded {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  if (constrIndex(json) !== 0) {
    throw new Error("Vesting datum is not a VestingDatum record");
  }
  const [beneficiary, locker, vesting, start, end, recovery] = json.fields ?? [];
  if (
    beneficiary === undefined ||
    locker === undefined ||
    vesting === undefined ||
    start?.int === undefined ||
    end?.int === undefined ||
    recovery?.int === undefined
  ) {
    throw new Error("Vesting datum is missing fields");
  }
  const assets = (vesting.list ?? []).map((entry) => {
    const [policy, name, total] = entry.fields ?? [];
    if (
      typeof policy?.bytes !== "string" ||
      typeof name?.bytes !== "string" ||
      total?.int === undefined
    ) {
      throw new Error("Vesting datum has a malformed asset entry");
    }
    return { policy: policy.bytes, name: name.bytes, total: BigInt(total.int) };
  });
  return {
    beneficiary: decodeCredential(beneficiary),
    locker: decodeCredential(locker),
    vesting: assets,
    startTime: Number(start.int),
    endTime: Number(end.int),
    recoveryTime: Number(recovery.int),
  };
}

// ---------------------------------------------------------------------------
// Vesting math + lock validation (pure; mirrors the on-chain validator).
// ---------------------------------------------------------------------------

/**
 * Quantity of an asset that has vested by `now`, given its original `total`
 * and the schedule `[start, end]`. Floored, so it never over-releases.
 * Mirrors `vested_quantity` in the on-chain library.
 */
export function vestedQuantity(
  total: bigint,
  start: number,
  end: number,
  now: number,
): bigint {
  if (now <= start) return 0n;
  if (now >= end) return total;
  return (total * BigInt(now - start)) / BigInt(end - start);
}

/** Quantity that must stay locked for an asset at `now`. */
export function remainderQuantity(
  total: bigint,
  start: number,
  end: number,
  now: number,
): bigint {
  return total - vestedQuantity(total, start, end, now);
}

function assetKeyLessThan(a: VestingAssetInput, b: VestingAssetInput): boolean {
  if (a.policy !== b.policy) return a.policy < b.policy;
  return a.name < b.name;
}

/**
 * Validate lock parameters the way a well-formed instance requires (spec I7).
 * Throws a plain error describing the first problem. The on-chain code defends
 * spending regardless, but a malformed lock can strand funds forever, so the
 * builder refuses to create one.
 */
export function validateLockParams(params: LockParams): void {
  if (!(params.startTime < params.endTime)) {
    throw new Error(
      `start_time (${params.startTime}) must be strictly before end_time (${params.endTime})`,
    );
  }
  if (!(params.endTime < params.recoveryTime)) {
    throw new Error(
      `end_time (${params.endTime}) must be strictly before recovery_time (${params.recoveryTime})`,
    );
  }
  for (let i = 0; i < params.vesting.length; i++) {
    const asset = params.vesting[i]!;
    if (asset.total < 0n) {
      throw new Error(`vesting total for ${asset.policy}.${asset.name} is negative`);
    }
    if (i > 0 && !assetKeyLessThan(params.vesting[i - 1]!, asset)) {
      throw new Error(
        "vesting list must be strictly ascending by (policy, name) with no duplicates",
      );
    }
  }
}

/** Value (Mesh format) of a vesting bundle. */
export function bundleValue(
  vesting: VestingAssetInput[],
): { lovelace?: bigint } & Record<string, bigint> {
  const value: { lovelace?: bigint } & Record<string, bigint> = {};
  for (const asset of vesting) {
    if (asset.policy === "" && asset.name === "") {
      value.lovelace = (value.lovelace ?? 0n) + asset.total;
    } else {
      value[asset.policy + asset.name] = asset.total;
    }
  }
  return value;
}

// ---------------------------------------------------------------------------
// Vesting contract.
// ---------------------------------------------------------------------------

export type VestingContractInput = {
  /** Reads chain state (UTxOs, protocol parameters, cost models) and submits. */
  provider: VestingProvider;
  /**
   * The network transactions are built for: "preview", "preprod", "mainnet",
   * or a devnet's `customNetwork(...)`. Every address is checked against it.
   */
  network: NetworkInput;
  /** The wallet that pays, gets the change, and signs. */
  wallet: TxWallet;
  /** The Settings instance that can pause claims and cancels. */
  settings: SettingsRef;
};

export class VestingContract {
  private readonly provider: VestingProvider;
  private readonly wallet: TxWallet;
  private readonly settings: SettingsRef;
  private readonly builder: TxBuilder;
  private readonly vestingCompiledCode: string;

  constructor(input: VestingContractInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.settings = input.settings;
    // One builder builds every vesting transaction. It reads protocol
    // parameters and cost models from the provider, and works out the scripts'
    // execution units with Mesh's local evaluator.
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    this.vestingCompiledCode = getBundledValidators().vesting;
  }

  /** Apply the (settings policy, settings token name) parameters to the script. */
  private vestingCbor(): string {
    // Default "Mesh" param encoding: plain hex strings become byte strings.
    return applyParamsToScript(this.vestingCompiledCode, [
      this.settings.policyId,
      this.settings.tokenName,
    ]);
  }

  /**
   * Derive the parameterised script and its address. Pure: no wallet or
   * network access, so it is safe to call from a frontend to preview an
   * address.
   */
  getScripts(): VestingScripts {
    const vestingScript = this.vestingCbor();
    return {
      vestingScript,
      vestingAddress: this.builder.scriptAddress({
        code: vestingScript,
        version: LANGUAGE_VERSION,
      }),
    };
  }

  /**
   * Build a transaction that locks a vesting bundle at the vesting script
   * address. Creating works while the protocol is paused; only spending is
   * gated. Returns the built, UNSIGNED transaction: `await built.sign()` then
   * `await built.submit()` (the wallet signs), or hand `built.tx` to your own
   * signer.
   */
  lock = async (params: LockParams): Promise<BuiltTx> => {
    validateLockParams(params);
    const { vestingAddress } = this.getScripts();
    return this.builder.build(
      [
        output({
          address: vestingAddress,
          value: bundleValue(params.vesting),
          datum: { type: "inline", data: vestingDatumData(params) },
          label: "vesting",
        }),
      ],
      { payer: this.wallet },
    );
  };

  /**
   * Build a transaction that claims the vested portion of a vesting UTxO.
   * `now` is the reference time in POSIX ms — the validity range's lower
   * bound, so the validator reads exactly this time. Pass the chain's current
   * time (see `chainTime` in ./settings.ts) or a chosen moment. Before
   * `end_time` a continuing output holds the unvested remainder at the same
   * address with the same datum; at or after `end_time` the whole bundle may
   * be taken and no continuation is built. The Settings UTxO is attached as a
   * reference input; the build fails script evaluation while the protocol is
   * paused. The claimed remainder flows to the wallet's change address.
   * Returns the built, UNSIGNED transaction, as `lock` does.
   */
  claim = async (vestingUtxo: UTxO, now: number): Promise<BuiltTx> => {
    const settingsUtxo = await findSettingsUtxo(this.provider, this.settings);
    if (settingsUtxo === undefined) {
      throw new Error(
        `Settings UTxO not found at ${this.settings.address}. ` +
          "Launch the Settings instance first (`just settings-init`).",
      );
    }
    const datum = decodeVestingDatum(vestingUtxo.output.plutusData!);
    const { vestingAddress } = this.getScripts();

    const remainder =
      now < datum.endTime
        ? datum.vesting.map((asset) => ({
            ...asset,
            total: remainderQuantity(asset.total, datum.startTime, datum.endTime, now),
          }))
        : null;

    return this.builder.build(
      [
        spend.plutus({
          utxo: vestingUtxo,
          script: { code: this.vestingCbor(), version: LANGUAGE_VERSION },
          redeemer: { data: mConStr0([]) },
          label: "vesting",
        }),
        referenceInput({ utxo: settingsUtxo, label: "settings" }),
        validity({ from: now }),
        ...(remainder === null
          ? []
          : [
              output({
                address: vestingAddress,
                value: bundleValue(remainder),
                datum: { type: "inline", data: vestingDatumData(datum) },
                label: "vestingContinuation",
              }),
            ]),
      ],
      { payer: this.wallet },
    );
  };

  /**
   * Build a transaction that recovers the remaining bundle to the locker.
   * `now` must be strictly after `recovery_time` (pass
   * `recovery_time + 1` or later); the validator rejects anything earlier.
   * No continuing output. The Settings UTxO is attached as a reference input;
   * the build fails script evaluation while the protocol is paused. Returns
   * the built, UNSIGNED transaction, as `lock` does.
   */
  cancel = async (vestingUtxo: UTxO, now: number): Promise<BuiltTx> => {
    const settingsUtxo = await findSettingsUtxo(this.provider, this.settings);
    if (settingsUtxo === undefined) {
      throw new Error(
        `Settings UTxO not found at ${this.settings.address}. ` +
          "Launch the Settings instance first (`just settings-init`).",
      );
    }
    const datum = decodeVestingDatum(vestingUtxo.output.plutusData!);
    if (!(now > datum.recoveryTime)) {
      throw new Error(
        `Cancel needs now (${now}) strictly after recovery_time (${datum.recoveryTime})`,
      );
    }
    return this.builder.build(
      [
        spend.plutus({
          utxo: vestingUtxo,
          script: { code: this.vestingCbor(), version: LANGUAGE_VERSION },
          redeemer: { data: mConStr1([]) },
          label: "vesting",
        }),
        referenceInput({ utxo: settingsUtxo, label: "settings" }),
        validity({ from: now }),
      ],
      { payer: this.wallet },
    );
  };

  /**
   * Find the vesting UTxO produced by a `lock` transaction: the output
   * carrying an inline datum at the vesting address.
   */
  getVestingUtxo = async (txHash: string): Promise<UTxO | undefined> => {
    const { vestingAddress } = this.getScripts();
    const utxos = await this.provider.fetchUTxOs(txHash);
    return utxos.find(
      (u) => u.output.address === vestingAddress && u.output.plutusData !== undefined,
    );
  };

  /** All vesting UTxOs currently sitting at the vesting address. */
  listVestingUtxos = async (): Promise<UTxO[]> => {
    const { vestingAddress } = this.getScripts();
    return this.provider.fetchAddressUTxOs(vestingAddress);
  };
}
