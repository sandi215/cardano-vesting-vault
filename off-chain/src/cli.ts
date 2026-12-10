import { deserializeAddress } from "@meshsdk/core";

import {
  decodeVestingDatum,
  getBundledValidators,
  hasBundledBlueprint,
  remainderQuantity,
  vestedQuantity,
  type VestingDatumDecoded,
} from "./contract.js";
import { chainTime, launchSettings } from "./settings.js";
import {
  createVestingContractFromEnv,
  createWalletFromEnv,
  DEPLOYMENT_FILE,
  type VestingEnv,
  loadDeployment,
  loadEnv,
  resolveNetwork,
  saveDeployment,
  topupOnDevnet,
  waitForTx,
  waitUntil,
} from "./node.js";

// Runnable entry point for `just dev` / `npm start` and the Settings and
// vesting commands. It submits real transactions when the blueprint is bundled
// and the required environment variables are present, and degrades to guidance
// otherwise. The blueprint is bundled from ../blueprint/plutus.json before this
// runs (the npm "pre" hooks call scripts/bundle-blueprint.mjs).
//
//   npm start                                                # status
//   npx tsx src/cli.ts settings-init [delayMs]               # launch Settings
//   npx tsx src/cli.ts pause | unpause                      # propose + apply pause
//   npx tsx src/cli.ts lock <beneficiaryAddr> <lovelace> <startISO> <endISO> <recoveryISO>
//   npx tsx src/cli.ts claim <lockTxHash> [nowISO]          # claim vested so far
//   npx tsx src/cli.ts cancel <lockTxHash> [nowISO]         # recover after recovery_time
//   npx tsx src/cli.ts list                                 # vesting UTxOs at the script

function parseTime(value: string): number {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new Error(`"${value}" is not a valid ISO 8601 date/time`);
  }
  return ms;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function keyHashOf(address: string): string {
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) {
    throw new Error(`Address ${address} has no payment key (not a key address)`);
  }
  return pubKeyHash;
}

function shortHash(hash: string): string {
  return `${hash.slice(0, 8)}…${hash.slice(-6)}`;
}

function describeDatum(datum: VestingDatumDecoded, now: number): string {
  const ada = datum.vesting.find((a) => a.policy === "" && a.name === "");
  const total = ada?.total ?? 0n;
  const vested = vestedQuantity(total, datum.startTime, datum.endTime, now);
  const remaining = remainderQuantity(total, datum.startTime, datum.endTime, now);
  const lines = [
    `  beneficiary: ${datum.beneficiary.kind} ${shortHash(datum.beneficiary.hash)}`,
    `  locker:      ${datum.locker.kind} ${shortHash(datum.locker.hash)}`,
    `  schedule:    ${iso(datum.startTime)} → ${iso(datum.endTime)} (recovery ${iso(datum.recoveryTime)})`,
    `  ada locked:  ${total} lovelace (vested ${vested}, remaining ${remaining} at ${iso(now)})`,
  ];
  const others = datum.vesting.filter((a) => !(a.policy === "" && a.name === ""));
  for (const asset of others) {
    const v = vestedQuantity(asset.total, datum.startTime, datum.endTime, now);
    lines.push(
      `  token ${asset.policy.slice(0, 8)}…${asset.name}: total ${asset.total}, vested ${v}`,
    );
  }
  return lines.join("\n");
}

async function printStatus(): Promise<void> {
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled.");
    console.log(
      "Build the on-chain component first:  just -f ../on-chain/Justfile build",
    );
    return;
  }

  const { vesting } = getBundledValidators();
  console.log("Bundled on-chain blueprint:");
  console.log(`  vesting (spend): ${vesting.length} hex chars`);
  console.log("");

  const env = loadEnv();
  if (!env.ok) {
    console.log("To submit transactions, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
    return;
  }

  const deployment = loadDeployment();
  if (deployment === null) {
    console.log("Environment ready. No Settings instance yet; launch one with:");
    console.log("  npx tsx src/cli.ts settings-init");
    return;
  }
  const { contract, settings, provider } = await createVestingContractFromEnv({
    env: env.env,
    deployment,
  });
  try {
    const state = await settings.read();
    console.log(`Settings: pause_protocol = ${state.paused}`);
    if (state.pending) {
      const at = new Date(state.pending.applyAfter).toISOString();
      console.log(`  pending: pause_protocol = ${state.pending.paused} (apply after ${at})`);
    }
  } catch (err) {
    console.log(err instanceof Error ? err.message : String(err));
  }
  const { vestingAddress } = contract.getScripts();
  console.log(`Vesting script address: ${vestingAddress}`);
  try {
    const utxos = await contract.listVestingUtxos();
    console.log(`Vesting UTxOs at the script: ${utxos.length}`);
    const now = await chainTime(provider);
    for (const utxo of utxos) {
      if (utxo.output.plutusData === undefined) continue;
      console.log(`- ${utxo.input.txHash}#${utxo.input.outputIndex}`);
      console.log(describeDatum(decodeVestingDatum(utxo.output.plutusData), now));
    }
  } catch (err) {
    console.log(err instanceof Error ? err.message : String(err));
  }
}

function requireEnv(): VestingEnv {
  if (!hasBundledBlueprint()) {
    throw new Error(
      "No blueprint bundled. Build on-chain first: " +
        "just -f ../on-chain/Justfile build",
    );
  }
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(
      `Missing required configuration: ${env.missing.join(", ")}. ` +
        "See .env.example.",
    );
  }
  return env.env;
}

async function connect() {
  const env = requireEnv();
  const deployment = loadDeployment();
  if (deployment === null) {
    throw new Error(
      `No Settings instance (${DEPLOYMENT_FILE} missing). Launch one first: ` +
        "npx tsx src/cli.ts settings-init",
    );
  }
  return createVestingContractFromEnv({ env, deployment });
}

async function settingsInit(applyDelay: number): Promise<void> {
  const env = requireEnv();
  const { wallet, provider } = await createWalletFromEnv(env);

  // On a local devnet, top the wallet up from the faucet so a fresh wallet has
  // funds + collateral. Amount is in ADA. No-op (and not needed) on Blockfrost.
  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "10000")) {
    console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);
  }

  const { built, deployment } = await launchSettings({
    provider,
    wallet,
    network: await resolveNetwork(env, provider),
    applyDelay,
  });
  await built.sign();
  await built.submit();
  const { txHash } = built;
  await waitForTx(provider, txHash, address);
  saveDeployment(deployment);

  console.log("Settings launched with pause_protocol = false.");
  console.log(`  tx: ${txHash}`);
  console.log(`  saved to ${DEPLOYMENT_FILE}; vesting instances are bound to it.`);
}

async function setPaused(paused: boolean): Promise<void> {
  const { settings, provider, wallet } = await connect();
  const address = await wallet.getChangeAddress();

  // The settings validator rejects a proposal that doesn't change the value.
  const state = await settings.read();
  if (state.paused === paused && state.pending === null) {
    console.log(`Already pause_protocol = ${paused}; nothing to do.`);
    return;
  }

  let applyAfter: number;
  if (state.pending?.paused === paused) {
    applyAfter = state.pending.applyAfter;
    console.log(`pause_protocol = ${paused} is already proposed; applying it.`);
  } else {
    const proposal = await settings.proposePaused(paused);
    await proposal.built.sign();
    await proposal.built.submit();
    const proposeTx = proposal.built.txHash;
    console.log(`Proposed pause_protocol = ${paused}.`);
    console.log(`  tx: ${proposeTx}`);
    await waitForTx(provider, proposeTx, address);
    applyAfter = proposal.applyAfter;
  }

  console.log(`Waiting until ${new Date(applyAfter).toISOString()} to apply it…`);
  await waitUntil(provider, applyAfter);

  const apply = await settings.apply();
  await apply.sign();
  await apply.submit();
  const applyTx = apply.txHash;
  await waitForTx(provider, applyTx, address);
  console.log(`Applied: pause_protocol = ${paused}.`);
  console.log(`  tx: ${applyTx}`);
}

async function lock(
  beneficiaryAddress: string,
  lovelace: string,
  startIso: string,
  endIso: string,
  recoveryIso: string,
): Promise<void> {
  const { contract, provider, wallet } = await connect();

  const address = await wallet.getChangeAddress();
  const topped = await topupOnDevnet(provider, address, "10000"); // 10,000 ADA
  if (topped) console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);

  const amount = BigInt(lovelace);
  const startTime = parseTime(startIso);
  const endTime = parseTime(endIso);
  const recoveryTime = parseTime(recoveryIso);

  const built = await contract.lock({
    beneficiary: { kind: "key", hash: keyHashOf(beneficiaryAddress) },
    locker: { kind: "key", hash: keyHashOf(address) },
    vesting: [{ policy: "", name: "", total: amount }],
    startTime,
    endTime,
    recoveryTime,
  });
  await built.sign(); // the wallet signs
  await built.submit();
  const { txHash } = built;
  await waitForTx(provider, txHash, address);

  console.log(`Locked ${amount} lovelace for ${beneficiaryAddress}.`);
  console.log(`  schedule: ${iso(startTime)} → ${iso(endTime)} (recovery ${iso(recoveryTime)})`);
  console.log(`  tx: ${txHash}`);
  console.log("Claim it with:");
  console.log(`  npx tsx src/cli.ts claim ${txHash}`);
  console.log("Recover it (after recovery_time) with:");
  console.log(`  npx tsx src/cli.ts cancel ${txHash}`);
}

async function claim(lockTxHash: string, nowIso?: string): Promise<void> {
  const { contract, provider, wallet } = await connect();

  const vestingUtxo = await contract.getVestingUtxo(lockTxHash);
  if (vestingUtxo === undefined) {
    throw new Error(
      `No vesting UTxO (output with an inline datum) found in tx ${lockTxHash}.`,
    );
  }

  const now = nowIso === undefined ? await chainTime(provider) : parseTime(nowIso);
  const datum = decodeVestingDatum(vestingUtxo.output.plutusData!);
  const ada = datum.vesting.find((a) => a.policy === "" && a.name === "");
  const vested = ada
    ? vestedQuantity(ada.total, datum.startTime, datum.endTime, now)
    : 0n;
  if (vested === 0n) {
    console.log(`Nothing has vested yet at ${iso(now)} (start is ${iso(datum.startTime)}).`);
    return;
  }

  const built = await contract.claim(vestingUtxo, now);
  await built.sign();
  await built.submit();
  const { txHash } = built;
  await waitForTx(provider, txHash, await wallet.getChangeAddress());

  console.log(`Claimed ${vested} lovelace at ${iso(now)}.`);
  console.log(`  tx: ${txHash}`);
  if (now < datum.endTime) {
    console.log(
      `  ${ada!.total - vested} lovelace remains locked until ${iso(datum.endTime)}.`,
    );
  } else {
    console.log("  Fully vested; nothing remains locked.");
  }
}

async function cancel(lockTxHash: string, nowIso?: string): Promise<void> {
  const { contract, provider, wallet } = await connect();

  const vestingUtxo = await contract.getVestingUtxo(lockTxHash);
  if (vestingUtxo === undefined) {
    throw new Error(
      `No vesting UTxO (output with an inline datum) found in tx ${lockTxHash}.`,
    );
  }

  const now = nowIso === undefined ? await chainTime(provider) : parseTime(nowIso);
  const datum = decodeVestingDatum(vestingUtxo.output.plutusData!);
  if (!(now > datum.recoveryTime)) {
    throw new Error(
      `Too early to cancel: recovery_time is ${iso(datum.recoveryTime)}, ` +
        `and now is ${iso(now)}. Pass a time after recovery_time.`,
    );
  }

  const built = await contract.cancel(vestingUtxo, now);
  await built.sign();
  await built.submit();
  const { txHash } = built;
  await waitForTx(provider, txHash, await wallet.getChangeAddress());

  const ada = datum.vesting.find((a) => a.policy === "" && a.name === "");
  console.log(
    `Recovered the remainder${ada ? ` (${ada.total} lovelace locked, minus what was claimed)` : ""}.`,
  );
  console.log(`  tx: ${txHash}`);
}

async function list(): Promise<void> {
  const { contract, provider } = await connect();
  const utxos = await contract.listVestingUtxos();
  const now = await chainTime(provider);
  console.log(`Vesting UTxOs at the script: ${utxos.length}`);
  for (const utxo of utxos) {
    console.log(`- ${utxo.input.txHash}#${utxo.input.outputIndex}`);
    if (utxo.output.plutusData === undefined) {
      console.log("  (no inline datum)");
      continue;
    }
    console.log(describeDatum(decodeVestingDatum(utxo.output.plutusData), now));
  }
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);

  switch (command) {
    case undefined:
    case "status":
      await printStatus();
      break;
    case "settings-init": {
      const delay = Number(args[0] ?? "0");
      if (!Number.isSafeInteger(delay) || delay < 0) {
        throw new Error("usage: settings-init [applyDelayMs]");
      }
      await settingsInit(delay);
      break;
    }
    case "pause":
      await setPaused(true);
      break;
    case "unpause":
      await setPaused(false);
      break;
    case "lock":
      if (args.length < 5) {
        throw new Error(
          "usage: lock <beneficiaryAddress> <lovelace> <startISO> <endISO> <recoveryISO>",
        );
      }
      await lock(args[0]!, args[1]!, args[2]!, args[3]!, args[4]!);
      break;
    case "claim":
      if (args.length < 1) {
        throw new Error("usage: claim <lockTxHash> [nowISO]");
      }
      await claim(args[0]!, args[1]);
      break;
    case "cancel":
      if (args.length < 1) {
        throw new Error("usage: cancel <lockTxHash> [nowISO]");
      }
      await cancel(args[0]!, args[1]);
      break;
    case "list":
      await list();
      break;
    default:
      throw new Error(
        `Unknown command "${command}". ` +
          "Use: status | settings-init | pause | unpause | lock | claim | cancel | list",
      );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
