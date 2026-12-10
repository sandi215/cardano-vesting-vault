import { defineConfig } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

// MeshJS (@meshsdk/core-cst) imports Node built-ins (crypto.pbkdf2Sync,
// stream, buffer, …) that browsers don't have. The polyfill plugin supplies
// browser implementations so the bundle builds and runs.
export default defineConfig({
  plugins: [nodePolyfills()],
  resolve: {
    // One copy of each Mesh package: the off-chain library (file:../off-chain)
    // brings its own node_modules, and without dedupe the polyfill shims
    // injected into that copy cannot be resolved.
    dedupe: [
      "@meshsdk/core",
      "@meshsdk/core-cst",
      "@meshsdk/common",
      "@meshsdk/provider",
      "@meshsdk/transaction",
      "@meshsdk/wallet",
      "@contracts-library/meshjs",
      "cardano-vesting-vault-off-chain",
    ],
  },
  server: {
    port: 5173,
  },
  preview: {
    port: 4173,
  },
});
