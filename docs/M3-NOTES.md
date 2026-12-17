# M3 — Frontend: encrypted order ticket, masked board, settlement stepper

## 1. Stack (and the two documented deviations from SPEC §9)

`frontend/` — Vite 8 + React 19 + TypeScript + **viem** + `@fhevm/sdk` 0.14.9; hand-written CSS tokens (dark
trading-desk theme, mobile-first breakpoints at 960 / 640 / 360 px). No state library, no UI kit.

| Spec said | Shipped | Why |
|---|---|---|
| wagmi | small `src/wallet.tsx` context over EIP-1193 (`window.ethereum`) | one injected connector is all the app needs; avoids wagmi + react-query + connector deps; same features: connect, silent reconnect, `accountsChanged`/`chainChanged`, add/switch chain 97 |
| Tailwind | `src/styles.css` with CSS variables + utility-ish classes | zero build plugin, no purge surprises; the design tokens (`--accent`, `--line`, …) are the single source of palette |

Everything else follows the spec: HashRouter (works on GH Pages subpath and Vercel), `base: './'` (the same
`dist/` works at `/` or `/veilbatch/`), viem `publicClient` on a defineChain for 97, `@fhevm/sdk` for
encrypt / user-decrypt / public-decrypt.

## 2. Routes

| Route | What it does |
|---|---|
| `/` Board | live countdown (chain-time corrected, 250 ms tick re-synced to the latest block every 6 s), state chip, `N / 8 orders`, permissionless **Close batch** (when the window ended) and **Open next batch** buttons, masked order feed (trader short addr, `🔒 ••••` side, `••••••` size/limit, click-to-copy ciphertext handle chips, BscScan tx link per row), public-aggregate KPI strip once revealed, last-5-batches history table |
| `/trade` | connect / switch-network banner, faucet link, two shield panels (mint mock ERC-20 → approve → wrap into cUSDC / cWBNB, plaintext wallet balance + allowance + live ciphertext handle), **operator approval** on both tokens (`setOperator(VEILBATCH, 2_000_000_000)`, live `isOperator` chips), confidential-balance reveal (one EIP-712 permit covers both tokens), order ticket with BUY/SELL toggle, size + limit inputs (oracle default), client-side validation (bounds, revealed-balance check), 4-stage submit stepper, masked result card, plaintext inputs cleared after encryption |
| `/portfolio` | my orders from `OrderSubmitted` logs filtered by trader; local-note labels (this browser only) + ciphertext chips; cancel while Open; one button **Decrypt my fills** (single permit, all `outQuote`/`outBase` handles of distributed orders) → `+X cUSDC · +Y cWBNB` per order |
| `/batch/:id` | 4-step settlement stepper — ① Close at oracle price ② **Decrypt with KMS & reveal** (browser calls `decryptPublicValuesWithSignatures([encBuyVol, encSellVolQuote])`, shows KMS pause + clearvalues, submits proof to `revealBatch`, renders "proof verified ✔", buyVol / sellVol / matched / ratios) ③ Collect next / collect all ④ Distribute next / distribute all & finish → Settled; abort path after `revealTimeout`; sweepDust; open next batch; evidence tx links persisted in localStorage |
| `/under-the-hood` | lifecycle, the 10-row confidentiality table, bounds/dust, measured HCU + gas, links |

## 3. SDK wiring in the browser (and the three things that bit)

- `getFhevm()` **dynamically imports** `@fhevm/sdk/viem` + `/chains` on first use, calls
  `setFhevmRuntimeConfig({})`, then `createFhevmClient({ publicClient, chain: bscTestnet, options: { keyVerification: { chain: sepolia, client: sepoliaClient } } })`
  and awaits `.ready`. Board first paint does not wait for the ~1.8 MB WASM chunk.
- `vite.config.ts` sets `optimizeDeps.exclude: ['@fhevm/sdk', '@fhevm/sdk/viem', '@fhevm/sdk/chains']` — the SDK
  loads its wasm base64 chunks with dynamic imports relative to its own module URL; raw ESM in dev keeps that
  intact (the production build emits the base64 chunks as normal Vite chunks — verified in `dist/assets/`).
- Firefox-style threads warning (`Cross-Origin-Opener-Policy` …): the SDK falls back to single-threaded TFHE in
  headless Chrome. Encryption still works; it is a console *warning*, not an error.
- User decryption: `generateTransportKeyPair()` → `signLegacyDecryptionPermit({ contractAddresses: [...], durationSeconds: 86400, signer: { signTypedData } })`
  (duration must be whole days) → `decryptValues({ encryptedValues, contractAddress, transportKeyPair, signedPermit })`.
  For injected wallets `signTypedData` wraps `walletClient.signTypedData({ account, …typedData })`; the dev burner
  signs locally.
- Public decryption: `decryptPublicValuesWithSignatures({ encryptedValues: [encBuyVol, encSellVolQuote] })` →
  pass `checkSignaturesArgs.abiEncodedCleartexts` + `.decryptionProof` straight to `revealBatch`.

## 4. Wallet: injected + dev-only burner

- Injected path: `eth_requestAccounts` / `eth_chainId`, `wallet_switchEthereumChain` with `wallet_addEthereumChain`
  fallback, event listeners, silent reconnect.
- **Dev burner**: only when `import.meta.env.DEV` is true, from `VITE_DEV_BURNER_KEY` in
  `frontend/.env.development.local` (git-ignored). `?burner=1` auto-connects it for the headless gate.
  The filename matters: Vite loads `.env.local` in *all* modes, `.env.development.local` only in dev — so the
  production build never sees the key. The gate/notes check `grep` on `dist/` for the key confirms it is absent.

## 5. Deployment instance (BSC testnet, chain 97) — `frontend/src/deployment.json`

`scripts/m3-deploy.mjs` deploys MockOracle(600 USDC/WBNB, 30-day staleness) + VeilBatch(quote = registry
cUSDCMock, base = cWBNB, **batchDuration 180 s**, 8 orders, revealTimeout 1800 s), opens batch #1, copies the
ABIs into `frontend/src/abi/` and writes `frontend/src/deployment.json` (imported by `src/config.ts`; `VITE_VEILBATCH`
overrides). Latest run: VeilBatch `0x6316f003e9e207bf0b2373b9e9a7c7badee2af3a`, MockOracle
`0xc51dab1693fcbb732b61b78a76f259147fcde054`, deployBlock 148927514 (see `docs/frontend-deploy.json` for txs).

180 s was chosen after a 120 s instance expired mid-gate: the first browser encrypt pays the SDK handshake,
and 120 s was not enough for setup + two encrypted submits. The gate now does setup first and opens the batch
right before ordering.

## 6. Browser gate — `frontend/scripts/gate.mjs`

No dependencies: `scripts/cdp.mjs` launches headless Chrome (`--remote-debugging-port=0`,
throwaway `--user-data-dir` under the Windows temp dir, `--remote-allow-origins=*`), talks CDP over Node's
global `WebSocket`, subscribes to `Runtime.exceptionThrown` / `Log.entryAdded` / `Runtime.consoleAPICalled`
before navigation. `scripts/gate.mjs` drives the real UI and asserts on rendered DOM.

Run: `cd frontend && npm run dev` (dev server on 127.0.0.1:5173, `.env.development.local` present) then
`npm run gate` → writes `frontend/gate-out/gate-report.json` + screenshots.

Re-runnable: `ensureSettled()` first brings the current batch to Settled (close → KMS reveal → collect /
distribute if the previous run died mid-way).

Coverage (see the report for the exact list):

- boot, title, burner auto-connect
- operator approval on both tokens, mint + approve + shield on both shield panels (100 USDC, 1 WBNB)
- permit-based balance reveal in the browser
- permissionless `openBatch` from the board; countdown live; empty feed
- BUY 20 @620 and SELL 0.03 @580: encrypted in-browser, submitted, result card masked, inputs cleared,
  4-stage stepper done
- feed: 2 rows, side `🔒`, size/limit `••••••`, handle chips, BscScan tx links
- portfolio: 2 orders, local-note labels, Cancel visible while Open
- closeBatch → **KMS public decrypt + proof verified** → aggregates 20.00 / 18.00 / 18.00 and ratios
  90.00% (ceil) / 100.00% (floor)
- collect ×2 → distribute ×2 → finishBatch → Settled → sweepDust
- portfolio decrypt: BUY `+0.00 cUSDC / +0.03 cWBNB`, SELL `+18.00 cUSDC / +0.00 cWBNB`; Cancel gone
- under-the-hood table rows; board 390 px & 320 px and trade 390 px: zero element overflow (excluding the
  horizontal-scroll table/nav wrappers)
- zero uncaught exceptions, zero console errors

**Final run result (2026-12-17 03:26 UTC): 43 / 43 assertions passed — GATE GREEN, exit 0.**
`gate-out/gate-report.json` (batch #4): browser KMS public decrypt + reveal proof 8.3 s; aggregates 20.00 / 18.00 /
18.00 USDC, ratios 90.00% / 100.00%; 7 settlement evidence tx links; decrypted fills BUY `+0.03 cWBNB`, SELL
`+18.00 cUSDC`; mobile overflow probes: board@390 scrollW 375, board@320 305, trade@390 375 (zero offending
elements); zero uncaught exceptions, zero console errors. Screenshots: `gate-out/01…13-*.png`.
Production build: 19 files in `dist/`, zero occurrences of the dev burner key or `VITE_DEV_BURNER_KEY` in the bundle.

## 7. Bugs the gate caught (all fixed)

1. `data-testid="batch-state"` was passed to the `<Chip>` component; TypeScript does not check hyphenated JSX
   attributes, and `Chip` does not forward unknown props → the attribute never rendered → the batch page had no
   state chip for automation. Now a plain `<span data-testid="batch-state">`.
2. History table clipped its last column in the side card → removed the price column, `table-layout: fixed`
   with explicit column widths.
3. `collectRange` / `distributeRange` used the rendered batch snapshot for the next index; clicking
   "Collect all remaining" right after "Collect order #0" (before the next poll) re-called `collect(0)` →
   `AlreadyDone`. Handlers now `readBatchHeader(id)` fresh from chain before looping.
4. Chrome `DevToolsActivePort` EBUSY on launch (file still being written) → retry loop; plus a 3-attempt
   launch retry in the gate.
5. Feed tx-link assertion raced the log poll → explicit wait (gate-side).
6. Lone 🔒 glyph line in the feed note → inline paragraph.

## 8. Hosting

- **GitHub Pages**: `frontend/dist` built with `base: './'` and pushed to the `gh-pages` branch; Pages enabled
  from that branch; served URL verified by byte hash. HashRouter means no rewrite rules are needed.
- **Vercel** (judge-facing preferred per spec): `cd frontend && npx vercel login && npx vercel --prod`
  (framework preset Vite, output `dist`, root `frontend/`). No rewrite config needed thanks to HashRouter.
  Not run here because the CLI has no credentials on this machine.
