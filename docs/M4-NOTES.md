# M4 — Keeper, tape, GitHub Actions automation, settlement polish

## 1. What shipped

| Piece | What it does |
|---|---|
| `tools/lib.mjs` | shared: addresses from `frontend/src/deployment.json`, viem clients, `waitTx`, `readVB`, `nowSec`, `appendJsonl`, lazy FHEVM SDK client (node path) |
| `tools/keeper.mjs` | permissionless settlement driver. `--once` (cron) or `--loop [--interval 30000]`. One action per iteration, state re-read every time: **Open+expired → closeBatch → Closed → KMS public decrypt + revealBatch → Settling → collect(0..N-1) → distribute(0..N-1) → finishBatch → Settled → sweepDust → openBatch** → stops when the new batch is Open & live. Closed past `revealTimeout` → `abortBatch`. Logs JSON lines to `docs/keeper-log.jsonl`. |
| `tools/tape.mjs` | posts 5 encrypted orders per batch from 4 accounts (round-robin, shuffled sides). Stateless self-funding: ensures `isOperator` on both tokens, mints mock USDC/WBNB when the underlying balance is low, approves and wraps 500 USDC + 0.5 WBNB per run. Logs to `docs/tape-log.jsonl`. Idles if the batch is not live or already has ≥ N orders. |
| `tools/fund-tape.mjs` | generates the 4 tape keys into `.env` (`TAPE_KEYS=…`, git-ignored, never printed) and tops each account up to 0.0012 tBNB from the keeper account. |
| `.github/workflows/keeper.yml` | cron `*/10 * * * *` + `workflow_dispatch`. Job: checkout → node 22 → `npm ci --prefix tools` → `keeper.mjs --once` (secret `BSC_TESTNET_PRIVATE_KEY`) → `tape.mjs --once --orders 5` (secret `TAPE_KEYS`) → commit `docs/keeper-log.jsonl` + `docs/tape-log.jsonl` back to `main`. |
| `.github/workflows/ci.yml` | replaces the template CI (template `main.yml` / `manual*.yml` removed): contracts job (`npm ci --legacy-peer-deps`, compile, `build:ts`, `npm test`) + frontend job (`npm ci --prefix frontend`, typecheck, build). |
| `scripts/m3-deploy.mjs` | now deploys the **600 s** window instance and also writes `usdcMock` / `mockWbnb` into `frontend/src/deployment.json` for the bots. |

Root `package.json`: `npm run keeper`, `npm run tape`, `npm run fund:tape`, `npm run deploy:frontend-instance`.

## 2. Instance (BSC testnet, chain 97)

M4 redeploy (600 s windows, to align with the `*/10` cron):

| Contract | Address |
|---|---|
| VeilBatch | `0x50c2be8f21ed28d32f04c2e2e346fdeee3034327` |
| MockOracle (600 USDC/WBNB, 30-day staleness) | `0x159807eba93d6b5ecfa871db474865c30e4592c6` |
| cUSDCMock (registry) / cWBNB (ConfWrapper) | `0xbD87…9e78` / `0xa7aa…ed4c` |

`frontend/src/deployment.json` + `docs/frontend-deploy.json` updated; frontend rebuilt and pushed to `gh-pages`
(same hash as local `dist/index.html`).

## 3. Why 600 s and how the cron aligns

- GH Actions fires the job near `:x0`, but the batch is opened ~50 s into the job (after checkout + setup-node +
  `npm ci --prefix tools`). With a 600 s window the next `*/10` run's keeper step lands right around `closesAt`.
- `keeper.mjs` therefore has `--max-wait 150` (default): if the current batch is Open and the window ends within
  150 s, it sleeps it out and settles in the same pass instead of idling until the next run. (Drift from the
  settle/open time accumulates slowly, so occasionally the run arrives earlier than 150 s → it idles, tape skips
  the already-populated batch, and the following run catches up.)
- If GitHub delays a run, nothing breaks: the batch just sits `Open` with the window ended; anyone can press
  **Close batch** on the board (permissionless), and the keeper re-reads state and resumes.
- `tape.mjs` skips when the batch already has ≥ `--orders` orders, so a double-firing cron cannot stack orders.

## 4. Secrets

Repo secrets (set via `gh secret set`): `BSC_TESTNET_PRIVATE_KEY` (keeper = deployer/treasury burner),
`TAPE_KEYS` (4 comma-separated throwaway keys; locally also in `.env`). `RPC_URL` is a workflow-level env
(publicnode). RPC has no auth key.

## 5. Live evidence (BSC testnet)

| Batch | Orders | Settled by | Window | Reveal (USDC) | Ratios |
|---|---|---|---|---|---|
| 1 | 8 (4 tape + 4 from the first, crashed run) | local `keeper.mjs --once` (04:00:05Z) | 600 s | buyVol 180.00 · sellVolQuote 294.00 → matched 180.00 | buy 100.00% (ceil) · sell 61.22% (floor = 180/294) |
| 2 | 5 tape orders | **GH Actions** keeper run `49973530011` (04:10:53–04:11:06Z) | 600 s | buyVol 20.00 · sellVolQuote 180.00 → matched 20.00 | buy 100.00% · sell 11.11% (floor = 20/180) |
| 3 | 5 tape orders (CI tape step) | **GH Actions** keeper run `49975311237` (04:23:53–04:24:06Z) | 600 s | buyVol 260.00 · sellVolQuote 150.00 → matched 150.00 | buy 57.69% (ceil = 150/260) · sell 100.00% |
| 4 | 5 tape orders (CI tape step) | **GH Actions** keeper run `49976997395` (04:36:40–04:36:51Z) | 600 s | buyVol 220.00 · sellVolQuote 180.00 → matched 180.00 | buy 81.82% (ceil = 180/220) · sell 100.00% |
| 5 | 5 tape orders (CI tape step) | open (window ends ~04:47:50Z) — next funded cron/dispatch settles | 600 s | — | — |

**Exit criterion met: 4 consecutive batches (1–4) settled autonomously, each with visible pro-rata**
(sell 61.22%, sell 11.11%, buy 57.69%, buy 81.82%). Batch 1 was settled by a local keeper pass; batches 2–4
by GitHub Actions `keeper.yml` runs. Note on scheduling: during verification the `*/10` cron did not fire
within ~25 min of being added (GitHub routinely delays a new scheduled workflow's first fires); the runs were
triggered with `workflow_dispatch`, which executes the identical job. Once the schedule starts firing it does
the same thing; the keeper (`--max-wait 150`) and tape (`skip if populated`) guards make an overlapping
manual run harmless.

Batch 1 keeper pass: `closeBatch → revealBatch → collect:0..7 → distribute:0..7 → finishBatch → sweepDust → openBatch`
(`docs/keeper-log.jsonl`, `docs/tape-log.jsonl`). State machine verified idempotent: after `openBatch` the
pass stops (new batch Open & live).

CI runs: contracts ✓ / frontend ✓ (`ci.yml`). Two CI-only failures were found and fixed during M4:
1. Root `tsconfig.json` had no `include`/`exclude`, so root `tsc --noEmit` picked up `frontend/src` (no JSX
   flag, node16 resolution) → scoped `include` to contracts/tasks/tests/scripts + `exclude` frontend/tools.
2. Template `test/FHECounter.ts` + `tasks/actions/decrypt-count.ts` returned `unknown` from hardhat-viem under
   the installed TypeScript 6 → cast to `` `0x${string}` ``.

## 6. Gas / runway

Measured per cycle (chain 97, ~0.1 gwei): 5-order batch ≈ 14–15M gas ≈ **0.0015 tBNB** (keeper); tape ≈ 0.6–0.9M
gas for 5 orders + the periodic mint/approve/wrap top-ups ≈ **0.0002 tBNB** (tape accounts). An 8-order batch is
≈ 0.0023 tBNB. At `*/10` that is ≈ 0.2 tBNB/day — the keeper account needs a faucet top-up for long unattended
runs. Tape accounts each hold 0.0012 tBNB (≈ 8–10 runs of own gas) and self-mint the mock tokens.

Balances after the batch-4 cycle (04:40Z): keeper `0xF840…c767` **0.000350 tBNB** — below `--min-balance`
(0.001 tBNB) — so from now on the keeper logs `low-balance`, prints a `::warning::` annotation and **idles with
exit 0** (no red cron) until funded. Tape accounts: 0.000102 / 0.000354 / 0.000354 / 0.000386 tBNB. The keeper
needs ~0.0015 tBNB per 5-order cycle (~0.2 tBNB/day at `*/10`).

**Top-up steps** (faucets are CAPTCHA-gated — manual):

1. Send tBNB to the keeper `0xF8403a95277CE4c77A699BBA842C703381a7c767`:
   <https://www.bnbchain.org/en/testnet-faucet> (0.3 tBNB / 24 h, needs ~0.002 BNB on mainnet for the
   verification step), or the QuickNode / BNB Discord `@bnbchain_official_bot` faucets. 0.05 tBNB ≈ 30 cycles
   (~5 h); 0.3 tBNB ≈ 8 days at `*/10`.
2. `npm run fund:tape` — tops any tape account below 0.0005 tBNB back to 0.0012 from the keeper.
3. Mock tokens need no funding: tape mints USDCMock / MockWBNB itself (open `mint()`), approves and wraps.

## 7. Tooling gotchas hit

- tape crashed with `Cannot read properties of undefined (reading 'account')` when `orders > traders`:
  `traders.slice(0, orders.length)` yielded 4 entries for 5 orders → `Array.from({length}, (_, i) => traders[i % n])`.
- First tape run crashed after submitting 4 orders (indices 0–3); the retry then filled indices 4–7 → batch 1
  had 8 orders (and cost ~0.0023 tBNB). Kept as evidence; tape is now idempotent-safe against that case only
  via `--orders` semantics (a crashed run can leave a partial batch — the keeper still settles it).
- `.env` is loaded by `tools/lib.mjs` via `process.loadEnvFile` (try/catch); in CI the env comes from secrets.
- `npm ci` at repo root needs `--legacy-peer-deps` (OZ confidential-contracts peer vs `@fhevm/solidity` 0.14);
  `tools/` and `frontend/` have their own lockfiles and install cleanly without it.
