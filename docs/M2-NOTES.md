# M2 — Hardening, fuzz, HCU, live 8-order run

## 1. Two contract fixes found during M2 review

**ERC-7984 transfers are all-or-nothing, not clamping.** `@openzeppelin/confidential-contracts@0.5.3`
`ERC7984._update` computes `transferred = FHE.select(FHESafeMath.tryDecrease(balance, amount).success, amount, 0)`.
An insufficient balance moves **zero** (no revert, no partial fill). The M1 code relied on a wrong
"clamps to balance" assumption, so a dust-level shortfall at the last payout could have paid that
trader **zero**. Fixes in `VeilBatch.distribute` / `revealBatch`:

- `buyRatio = ceil(matched * 1e6 / buyVol)` — the pool collects at least `matched`;
- `sellRatio = floor(matched * 1e6 / sellVolQuote)` — total owed never exceeds what was collected;
- every payout is capped: `outQuote = FHE.min(owedQuote, _balanceOf(quoteToken))`,
  `outBase = FHE.min(owedBase, _balanceOf(baseToken))`. Sum of payouts ≤ sum collected by construction;
  sub-unit rounding dust stays in the pool and is swept to the treasury via `sweepDust()`.

**Contract size.** The template's default solidity profile had no optimizer: VeilBatch compiled to
24,871 bytes (EIP-170 limit 24,576). Enabled `optimizer { enabled: true, runs: 200 }` in the default
profile → **15,097 bytes**.

New helper `_balanceOf(token)` normalises an uninitialized `euint64` handle to `FHE.asEuint64(0)`
(an uninitialized handle behaves as 0 in the FHE library / OZ `FHESafeMath`).

## 2. Tests added (`test/VeilBatch.ts`, 9 total with M1)

| Test | What it proves |
|---|---|
| M2 pro-rata partial cross | buyVol 900e6 vs sellVolQuote 600e6 → buyRatio **666,667 (ceil)**, sellRatio 1e6; alice fills 400,000,200 quote → 666,667 base; carol 200,000,100 → 333,333 base; bob paid **full** 600e6; 300 quote dust in pool; conservation sum == 1,300e6; `sweepDust` credits treasury 300 |
| M2 cancel | cancelled bid excluded from aggregates; stranger cancel reverts; double cancel reverts; post-close cancel reverts; cancelled slot is skipped in collect/distribute but counters complete; trader's balance untouched; payout handles are zero |
| M2 abort | `abortBatch` reverts before `closesAt + revealTimeout`; succeeds after; state = Aborted; no funds ever moved; reveal/collect/finish rejected; `sweepDust` + new `openBatch` work |
| M2 proof binding | swapped handle-order proof reverts; 1-byte-tampered proof reverts; valid proof succeeds once; replay reverts; state = Settling |
| M2 fuzz | 200 random batches vs a bigint reference model (below) |
| M2 HCU | 8-order batch HCU + gas, written to `docs/hcu-mock.json` |

## 3. Fuzz campaign

`FUZZ_BATCHES=200 FUZZ_SEED=42 npx hardhat test test/VeilBatch.ts` → **9 passing**, fuzz step **188.9 s**.

Each round: random price in [50, 1000] ticks; N∈[1,8] orders; 5 funded traders (20,000 cUSDC + 200 cWBNB
each); random side; 10 % out-of-range amounts (up to 1.5× MAX_AMOUNT → zeroed by the ciphertext guard);
10 % limit = 0 or > MAX_PRICE (guarded); limits ±25 % around price; 20 % chance of cancelling one order;
`oracle.setPrice(price)` then `closeBatch → public reveal → collect(0..N-1) → distribute(0..N-1) → finish →
sweepDust` if residual > 0.

Per round, asserted on-chain vs the reference model (which mirrors floor semantics, all-or-nothing pulls,
and the `FHE.min` caps exactly):

- revealed `buyVol`, `sellVolQuote`, `matchedQuote`, `buyRatio`, `sellRatio`;
- every order's decrypted `outQuote` / `outBase` handles;
- every trader's cUSDC and cWBNB balance;
- contract residual == 0 after sweep, treasury balance == model;
- **conservation**: Σ trader balances + treasury == initial total for both assets;
- zero-match rounds settle directly with state = Settled.

Result: **200/200 rounds matched, no assertion failures.**

## 4. HCU budget (mock FHEVM, euint64) — `docs/hcu-mock.json`

| Tx | globalHCU | maxHCUDepth | gas (mock) | limit headroom (20M / 5M) |
|---|---|---|---|---|
| `submitOrder` | 460,032 | 224,000 | 1,189,020 | 43× / 22× |
| `closeBatch` (8 orders) | **7,024,592** | **2,575,000** | 6,473,741 | 2.8× / 1.9× |
| `revealBatch` | 0 | 0 | 300,462 | — |
| `collect` | 2,741,384 | 2,007,032 | 2,120,684 | 7.3× / 2.5× |
| `distribute` | 3,880,128 | 1,723,000 | 1,962,701 | 5.2× / 2.9× |

`closeBatch` is the peak: designed for 8 orders and fits with 2.8× headroom under the documented
20M / 5M limits. If BSC testnet's live `BNB_HCU_LIMIT` proves lower, drop `maxOrders` to 4
(closeBatch ≈ 4.1M) — see §5 for what the live chain actually accepted.

## 5. Live BSC testnet 8-order run — `docs/e2e-m2.json`, `docs/e2e-m2.log`

Run: 2026-12-16 16:44–16:52 local; deployer/treasury `0xF8403a95277CE4c77A699BBA842C703381a7c767`; batch duration 180 s.

| Contract | Address (chain 97) |
|---|---|
| MockWBNB (mWBNB, 6 dp) | `0xf916397a3bf5aefac292d4751d342a2c5bc542c5` |
| ConfWrapper (cWBNB) | `0xa7aab1578067d358488c30a1437dc9988744ed4c` |
| MockOracle (price 600e6, staleness 86400 s) | `0x26f5106d66c49e61a584be7fc5405bd551560cda` |
| **VeilBatch** (quote = registry `cUSDCMock 0xbD87…9e78`) | `0x2a81f081756541d8f6c7068cc7c4806aa7d0a505` |

Key txs: `openBatch 0x17876d19…`, `closeBatch 0x1c1a0bacd67102a981a6816a2d3065a2c1a9234103e115d29299cb08e9e87f69`,
`revealBatch 0x0dc450a0…`, `finishBatch 0x5ca6ad32…`, `sweepDust 0xfb9a2544…` (full list in the JSON).

**Aggregates after KMS public decryption** (oracle clearing price 600.000000):
`buyVol = 300,000,000` · `sellVolQuote = 222,000,000` · `matchedQuote = 222,000,000` ·
`buyRatio = 740,000` (ceil(222/300·1e6) exact) · `sellRatio = 1,000,000`.

**Per-order payouts, user-decrypted by the trader** (all 8 orders, one wallet self-crossing for the e2e):

| # | Order | outQuote (cUSDC) | outBase (cWBNB) |
|---|---|---|---|
| 0 | bid 120 @620 | 0 | 0.148 |
| 1 | bid 80 @605 | 0 | 0.098666 |
| 2 | bid 300 @590 (no cross) | 0 | 0 |
| 3 | bid 100 @650 | 0 | 0.123333 |
| 4 | ask 0.10 @580 | 60 | 0 |
| 5 | ask 0.15 @600 | 90 | 0 |
| 6 | ask 0.25 @640 (no cross) | 0 | 0 |
| 7 | ask 0.12 @550 | 72 | 0 |

Bids receive 0.369999 cWBNB (vs 0.37 delivered — 1 base-unit dust), asks receive 222 cUSDC exactly.
Balances after settle: **cUSDC 1000.000000, cWBNB 4999.999999**; after `sweepDust`: **cWBNB 5000.000000**
(the 0.000001 dust returns to the treasury). Batch state = 4 (`Settled`), `collected = 8`, `distributed = 8`.

**Live gas** (chain 97, ~0.1 gwei): `submitOrder` 630,912–630,948 · `closeBatch` (8 orders) **2,800,473** ·
`revealBatch` 418,641 · `collect` 1,153,909 (first 1,219,801) · `distribute` 1,074,437 (first 1,074,425) ·
`finishBatch` 28,388 · `sweepDust` 728,631 · deploys: mWBNB 534,726, cWBNB 2,484,954, oracle 382,335,
VeilBatch 3,552,635. Whole run spent **0.0034516834 tBNB**.

**HCU headroom confirmed live:** BSC testnet accepted `closeBatch` at ~7.02M global / 2.58M depth HCU, so
the live limit is at least that → `MAX_ORDERS = 8` stands; the N=4 fallback is not needed.

## 6. Gotchas learned

- **Live relayer encryption is slow**: `fhevm.encryptValues` took ~10–20 s per call (3 values per call).
  A 45 s batch window expired after 2 of 8 sequential encrypt+submit iterations (`TooLate` revert).
  Fix: encrypt all 8 inputs **before** `openBatch()`, then submit the pre-encrypted handles inside a
  180 s window (all 8 landed in ~15 blocks).
- `distribute` requires `collected == orderCount` (all pass-A pulls first) — calling it early reverts
  `CollectFirst()`.
- `fhevm.client.encryptValues` / `decryptPublicValuesWithSignatures` are the only batched/multi-handle
  paths on the mock; the single-value helpers cannot build a two-handle reveal proof.
- Deploy gas on chain 97 (at 0.1 gwei): mWBNB 0.53M, cWBNB 2.48M, oracle 0.38M, VeilBatch 3.55M;
  each `submitOrder` ≈ 0.63M; collect/distribute ≈ 1–2M (gasUsed from the live run).
