import {
  BlockfrostProvider,
  BrowserWallet,
  deserializeAddress,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";
import {
  chainTime,
  decodeVestingDatum,
  ProtocolSettings,
  remainderQuantity,
  settingsRefFor,
  vestedQuantity,
  VestingContract,
  vestingScriptsFor,
  type SettingsDeployment,
} from "cardano-vesting-vault-off-chain";

// Minimal frontend for the Linear Vesting Vault (preprod). No framework:
// plain DOM + the off-chain library (VestingContract / ProtocolSettings) +
// Mesh BrowserWallet (CIP-30). Configuration comes from Vite env vars (see
// .env.example) and from public/settings.json, which is copied there after
// `just settings-init` (see README.md).

const NETWORK = (import.meta.env.VITE_CARDANO_NETWORK ?? "preprod") as
  | "preview"
  | "preprod"
  | "mainnet";
const API_KEY = (import.meta.env.VITE_DEMETER_API_KEY ?? "").trim();
const NETWORK_ID = NETWORK === "mainnet" ? 1 : 0;
const EXPLORER =
  NETWORK === "mainnet"
    ? "https://cardanoscan.io/transaction/"
    : `https://${NETWORK}.cardanoscan.io/transaction/`;

const demeterUrl = (network: string, apiKey: string) =>
  `https://${apiKey}.cardano-${network}.blockfrost-m1.demeter.run/api/v0`;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const logEl = $("log");
function log(message: string) {
  logEl.textContent += `\n${new Date().toISOString()}  ${message}`;
  logEl.scrollTop = logEl.scrollHeight;
}
function showSetup(html: string) {
  $("setup").classList.remove("hidden");
  $("setup-text").innerHTML = html;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}
function short(s: string): string {
  return s.length > 18 ? `${s.slice(0, 10)}…${s.slice(-8)}` : s;
}

let provider: BlockfrostProvider | null = null;
let wallet: BrowserWallet | null = null;
let contract: VestingContract | null = null;
let settings: ProtocolSettings | null = null;
let deployment: SettingsDeployment | null = null;

async function loadDeployment(): Promise<SettingsDeployment | null> {
  try {
    const res = await fetch("/settings.json");
    if (!res.ok) return null;
    const data = (await res.json()) as SettingsDeployment;
    if (!data?.seedUtxo?.txHash || !data?.authKeyHash) return null;
    // The shipped placeholder uses an all-zero seed; it is not a deployment.
    if (/^0+$/.test(data.seedUtxo.txHash)) return null;
    return data;
  } catch {
    return null;
  }
}

function keyHashOf(address: string): string {
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) throw new Error("Address has no payment key");
  return pubKeyHash;
}

async function refreshPause() {
  if (!settings) return;
  try {
    const state = await settings.read();
    const badge = $("pause-badge");
    badge.textContent = state.paused ? "PAUSED" : "live";
    badge.classList.toggle("paused", state.paused);
    if (state.pending) {
      log(
        `Settings: pause_protocol = ${state.paused} (pending ${state.pending.paused} after ${iso(state.pending.applyAfter)})`,
      );
    } else {
      log(`Settings: pause_protocol = ${state.paused}`);
    }
  } catch (err) {
    log(`Could not read Settings: ${err instanceof Error ? err.message : err}`);
  }
}

async function refreshUtxos() {
  const list = $("utxo-list");
  if (!contract || !provider) {
    list.textContent = "Connect a wallet to list vesting UTxOs.";
    return;
  }
  list.innerHTML = "Loading…";
  try {
    const now = await chainTime(provider);
    const utxos = await contract.listVestingUtxos();
    if (utxos.length === 0) {
      list.textContent = "No vesting UTxOs at the script yet. Lock one above.";
      return;
    }
    list.innerHTML = "";
    for (const utxo of utxos) {
      const div = document.createElement("div");
      div.className = "utxo";
      if (utxo.output.plutusData === undefined) {
        div.textContent = `${short(utxo.input.txHash)}#${utxo.input.outputIndex} (no inline datum)`;
        list.appendChild(div);
        continue;
      }
      const datum = decodeVestingDatum(utxo.output.plutusData);
      const ada = datum.vesting.find((a) => a.policy === "" && a.name === "");
      const total = ada?.total ?? 0n;
      const vested = vestedQuantity(total, datum.startTime, datum.endTime, now);
      const remaining = remainderQuantity(total, datum.startTime, datum.endTime, now);
      div.innerHTML = `
        <div><strong>${short(utxo.input.txHash)}#${utxo.input.outputIndex}</strong></div>
        <div>beneficiary ${datum.beneficiary.kind} ${short(datum.beneficiary.hash)}</div>
        <div>schedule ${iso(datum.startTime)} → ${iso(datum.endTime)}</div>
        <div>recovery ${iso(datum.recoveryTime)}</div>
        <div>ada ${total} lovelace · vested ${vested} · remaining ${remaining}</div>
        <div class="actions"></div>`;
      const actions = div.querySelector(".actions") as HTMLDivElement;
      const claimBtn = document.createElement("button");
      claimBtn.textContent = `Claim vested (${vested})`;
      claimBtn.disabled = vested === 0n;
      claimBtn.onclick = () => doClaim(utxo);
      const cancelBtn = document.createElement("button");
      cancelBtn.textContent = "Cancel (locker)";
      cancelBtn.disabled = !(now > datum.recoveryTime);
      cancelBtn.onclick = () => doCancel(utxo);
      actions.append(claimBtn, " ", cancelBtn);
      list.appendChild(div);
    }
  } catch (err) {
    list.textContent = `Failed to list: ${err instanceof Error ? err.message : err}`;
  }
}

async function doClaim(utxo: UTxO) {
  if (!contract || !provider || !wallet) return;
  try {
    const now = await chainTime(provider);
    log(`Claiming at ${iso(now)}… (wallet will ask to sign)`);
    const built = await contract.claim(utxo, now);
    await built.sign();
    await built.submit();
    log(`Claim submitted: ${EXPLORER}${built.txHash}`);
    await refreshUtxos();
  } catch (err) {
    log(`Claim failed: ${err instanceof Error ? err.message : err}`);
  }
}

async function doCancel(utxo: UTxO) {
  if (!contract || !provider || !wallet) return;
  try {
    const datum = decodeVestingDatum(utxo.output.plutusData!);
    const now = Math.max(await chainTime(provider), datum.recoveryTime + 1);
    log(`Cancelling at ${iso(now)}… (wallet will ask to sign)`);
    const built = await contract.cancel(utxo, now);
    await built.sign();
    await built.submit();
    log(`Cancel submitted: ${EXPLORER}${built.txHash}`);
    await refreshUtxos();
  } catch (err) {
    log(`Cancel failed: ${err instanceof Error ? err.message : err}`);
  }
}

async function connect() {
  const select = $("wallet-select") as HTMLSelectElement;
  const name = select.value;
  if (!name) {
    log("Pick a wallet first.");
    return;
  }
  if (!provider || !deployment) return;
  try {
    wallet = await BrowserWallet.enable(name);
    const address = await wallet.getChangeAddress();
    const networkId = await wallet.getNetworkId();
    if (networkId !== NETWORK_ID) {
      log(
        `Warning: wallet is on network ${networkId}, this page targets ${NETWORK} (${NETWORK_ID}).`,
      );
    }
    const settingsRef = settingsRefFor(deployment, NETWORK_ID);
    settings = new ProtocolSettings({
      provider,
      wallet: wallet as unknown as TxWallet,
      network: NETWORK,
      deployment,
    });
    contract = new VestingContract({
      provider,
      network: NETWORK,
      wallet: wallet as unknown as TxWallet,
      settings: settingsRef,
    });
    $("wallet-status").textContent = `Connected: ${address}`;
    $<HTMLButtonElement>("lock-btn").disabled = false;
    ($("lock-beneficiary") as HTMLInputElement).value = address;
    log(`Connected ${name}: ${address}`);
    await refreshPause();
    await refreshUtxos();
  } catch (err) {
    log(`Connect failed: ${err instanceof Error ? err.message : err}`);
  }
}

async function main() {
  $("network-badge").textContent = NETWORK;
  const wallets = await BrowserWallet.getAvailableWallets();
  const select = $("wallet-select") as HTMLSelectElement;
  for (const w of wallets) {
    const opt = document.createElement("option");
    opt.value = w.name;
    opt.textContent = w.name;
    select.appendChild(opt);
  }
  if (wallets.length === 0) {
    log("No CIP-30 wallets found in this browser (try Eternl / Lace / Nami).");
  }

  deployment = await loadDeployment();
  if (!deployment) {
    showSetup(
      `<p>No <code>public/settings.json</code> yet. Launch the Settings instance first, then copy it here:</p>
       <pre>just -f ../off-chain/Justfile settings-init
cp ../off-chain/settings.json public/settings.json</pre>`,
    );
    $("pause-badge").textContent = "no settings";
    return;
  }
  const settingsRef = settingsRefFor(deployment, NETWORK_ID);
  $("settings-ref").textContent = `${settingsRef.policyId} · ${settingsRef.tokenName}`;
  const scripts = vestingScriptsFor(settingsRef, NETWORK);
  $("vesting-address").textContent = scripts.vestingAddress;

  if (!API_KEY) {
    showSetup(
      `<p>No provider key. Copy <code>.env.example</code> to <code>.env</code> and set
       <code>VITE_DEMETER_API_KEY</code> (free at demeter.run), then restart the dev server.
       The script address above is derived locally and needs no key.</p>`,
    );
    $("pause-badge").textContent = "no provider key";
    return;
  }
  provider = new BlockfrostProvider(demeterUrl(NETWORK, API_KEY));
  log(`Provider ready (${NETWORK} via Demeter).`);

  // Sensible defaults: vesting starts in 5 min, ends in 65 min, recovery in 2 h.
  const now = Date.now();
  const toLocal = (ms: number) => {
    const d = new Date(ms - new Date().getTimezoneOffset() * 60_000);
    return d.toISOString().slice(0, 16);
  };
  ($("lock-start") as HTMLInputElement).value = toLocal(now + 5 * 60_000);
  ($("lock-end") as HTMLInputElement).value = toLocal(now + 65 * 60_000);
  ($("lock-recovery") as HTMLInputElement).value = toLocal(now + 2 * 60 * 60_000);

  $("connect-btn").onclick = connect;
  $("refresh-btn").onclick = refreshUtxos;
  $("lock-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!contract || !wallet) {
      log("Connect a wallet first.");
      return;
    }
    try {
      const beneficiary = ($("lock-beneficiary") as HTMLInputElement).value.trim();
      const lovelace = BigInt(($("lock-lovelace") as HTMLInputElement).value);
      const start = new Date(($("lock-start") as HTMLInputElement).value).getTime();
      const end = new Date(($("lock-end") as HTMLInputElement).value).getTime();
      const recovery = new Date(($("lock-recovery") as HTMLInputElement).value).getTime();
      const locker = await wallet.getChangeAddress();
      log(`Locking ${lovelace} lovelace for ${short(beneficiary)}… (wallet will ask to sign)`);
      const built = await contract.lock({
        beneficiary: { kind: "key", hash: keyHashOf(beneficiary) },
        locker: { kind: "key", hash: keyHashOf(locker) },
        vesting: [{ policy: "", name: "", total: lovelace }],
        startTime: start,
        endTime: end,
        recoveryTime: recovery,
      });
      await built.sign();
      await built.submit();
      log(`Locked: ${EXPLORER}${built.txHash}`);
      await refreshUtxos();
    } catch (err) {
      log(`Lock failed: ${err instanceof Error ? err.message : err}`);
    }
  });
}

main().catch((err) => log(`Startup failed: ${err instanceof Error ? err.message : err}`));
