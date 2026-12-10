# Frontend — Linear Vesting Vault

Minimal single-page frontend for the vesting vault. Vanilla TypeScript + Vite,
MeshJS `BrowserWallet` (CIP-30) for signing, and the off-chain library
(`cardano-vesting-vault-off-chain`) for transaction building.

## Run (preprod)

```bash
cp .env.example .env        # then set VITE_DEMETER_API_KEY (free at demeter.run)
cp ../off-chain/settings.json public/settings.json   # after `just settings-init`
just -f frontend/Justfile dev    # http://localhost:5173
```

The page reads its configuration from two places, and degrades gracefully
when either is missing:

- **`public/settings.json`** — the Settings deployment (`seedUtxo`,
  `authKeyHash`, `applyDelay`) produced by the off-chain
  `just settings-init`. Without it the page explains how to create it, and
  still shows nothing on chain.
- **`.env`** — `VITE_CARDANO_NETWORK` (default `preprod`) and
  `VITE_DEMETER_API_KEY`, the preprod provider key supplied by whoever runs
  the frontend. Without a key the page still derives and shows the vesting
  script address locally, but cannot read chain state or submit.

## What it does

1. **Connect wallet** — any CIP-30 wallet the browser offers (Eternl, Lace,
   Nami, …). The wallet pays, signs, and receives claimed funds.
2. **Lock** — beneficiary address, lovelace amount, start / end /
   recovery times. Submits the lock transaction; the link goes to Cardanoscan.
3. **List + Claim / Cancel** — vesting UTxOs at the script address, with the
   vested and remaining amounts at the chain's current time. Claim takes the
   vested portion (a continuation holds the remainder); Cancel recovers the
   remainder after `recovery_time`. Both fail while the protocol is paused
   (the pause badge at the top shows the Settings state).

No speaking, no backend: everything runs in the browser against preprod.
