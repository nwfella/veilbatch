# VeilBatch — Build Spec (v1, Dec 16 2026)

**Track:** Zama — Confidential Onchain Finance (BNB Privacy Hackathon, HackQuest)
**Deployment target:** BNB Smart Chain testnet, chain ID 97
**Deadline:** Jan 15 2027, 23:59 UTC · Judging ends Jan 22 2027
**Prize pool:** 10,000 cUSDT across up to 5 winners (3,500 / 2,500 / 2,000 / 1,000 / 1,000)
**One-liner:** A sealed-batch dark pool for BNB Chain — every order's size, side and limit price stay encrypted, orders clear at one public price, only aggregate volume is revealed, and each trader decrypts only their own fill.

> Status: interface sketch + numbers below are grounded in the Zama docs (v0.12 Solidity guides, SDK v3 guides, testnet address pages, HCU table) as fetched Dec 16 2026. Nothing here is compiled yet. Re-verify symbol names and limits against the pinned package versions at first compile.

> **Corrections after implementation (M1/M2, see `docs/M2-NOTES.md`):**
> 1. **ERC-7984 (OZ 0.5.3) transfers are all-or-nothing, not clamping.** `_update` computes `transferred = FHE.select(balance >= amount, amount, 0)` — an insufficient balance moves **zero** (no revert, no partial fill). Settlement measures `balanceAfter - balanceBefore` per pull, and `distribute` caps every payout with `FHE.min(owed, contractBalance)` so a dust-level shortfall can never zero a trader's payout.
> 2. **Ratios are asymmetric by design:** `buyRatio = ceil(matched*1e6/buyVol)` (pool collects at least `matched`), `sellRatio = floor(matched*1e6/sellVolQuote)` (never owes more than collected). Sub-unit dust stays in the pool and is swept to the treasury.
> 3. **Wrapper is generic `ConfWrapper(underlying, name, symbol)`** (`contracts/ConfWrapper.sol`), used for both cWBNB and the local cUSDC stand-in; test tokens are `MockERC20(name, symbol, decimals)`.
> 4. Installed stack: `@fhevm/solidity 0.14.9`, `@fhevm/sdk 0.14.9`, `@fhevm/hardhat-plugin-v3 0.14.1`, Hardhat 3.20, `@openzeppelin/confidential-contracts 0.5.3` (installed with `--legacy-peer-deps`), optimizer enabled in the default profile (VeilBatch 15,097 bytes).
> 5. Measured mock HCU (`docs/hcu-mock.json`): `closeBatch` (8 orders) global **7,024,592** / depth **2,575,000**; `collect` 2,741,384 / 2,007,032; `distribute` 3,880,128 / 1,723,000; `submitOrder` 460,032. Under the 20M / 5M per-tx limits.

---

## 1. Why this wins (rubric mapping)

| Rubric criterion | VeilBatch answer |
|---|---|
| **Use case** — would break if public | A visible order book on BSC is farmed by sandwich/back-run bots; a dark book only functions if the book is actually dark. Encrypted limit + size + side is the product. |
| **Confidentiality design** | See §11: exact table of what stays encrypted, who can decrypt (trader only), and the deliberate, minimal aggregate disclosure required for pro-rata clearing. |
| **Functionality** | Full lifecycle on chain 97: shield → submit → close → KMS reveal → collect → distribute → settle, driven by a permissionless keeper and a live demo tape. |
| **UX** | Every hidden value rendered as a ciphertext chip with its handle; a 4-step settlement stepper that makes async KMS decryption legible; one-click personal fill decrypt. |
| **Mainnet readiness** | Property-tested math vs a reference model, conservation invariants, HCU budget measured, explicit trust model + escrow upgrade path, natspec, JUDGING.md evidence map. |

Originality vs prior winners: Season 2 had SealPad (sealed-bid token sale), Confidential Derivatives (encrypted perps CLOB), Zerk (encrypted prediction market). None did **uniform-price batch clearing with encrypted two-sided books, pro-rata fills computed from a public aggregate, and escrow-less measured-delta settlement**. That combination is the novelty.

---

## 2. Platform facts to build against

### 2.1 Testnet kit (BSC testnet, chain 97)
- Zama SDK preset: `bscTestnet` (from `@zama-fhe/sdk/chains`) with `web()` (browser) or `node()` (keeper). Hosted testnet relayer needs **no API key**.
- `cUSDCMock` (confidential wrapper): `0xbD875FBC6048461f703691793049Da082CeF9e78`
- `USDCMock` (underlying ERC-20): `0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC`
- Wrappers Registry: `0x84c5B9669b1BA109D31096c64AFEF1473Ac4Db43`
- Core (set automatically by the config base, listed for reference):
  `BNB_ACL_HOST 0x9Adac873Ae2f737AF011f0778305Cff0B220ac36` · `BNB_FHEVM_EXECUTOR 0x24f6bBCd97E2FE90E43cb9C32B89A9828d8Ece08` · `BNB_INPUT_VERIFIER 0xDd378841F0125656b97818d9d371e1027Df4c424` · `BNB_KMS_VERIFIER 0x1F7CAD0c05fDED5F988683AdfDB4F242b310cdcB` · `BNB_HCU_LIMIT 0x7bDfa66E82659de3e47C6bc69E97B82f7142441E`
- The registry only ships **one** confidential token on BSC testnet (cUSDC). The second asset (cWBNB) is ours: deploy `MockWBNB` (ERC-20, 6 dp, open mint) + `ConfWBNB` (subclass of OZ `ERC7984ERC20Wrapper`). Wrapper max decimals is 6, so keep the underlying at 6 dp to avoid scaling.
- If `USDCMock` has no open mint, fall back to deploying `MockUSDC` + our own wrapper pair and note it in the README.

### 2.2 Tooling & versions (pin exactly)
- Template: `git clone https://github.com/zama-ai/fhevm-hardhat-template` (bundles the in-process mock FHEVM for `npx hardhat test`).
- Template ships `@fhevm/solidity`, `@fhevm/hardhat-plugin`, `@fhevm/mock-utils`, `@zama-fhe/relayer-sdk` (pin exact, not caret). Add `@openzeppelin/contracts@^5.6.1` and `@openzeppelin/confidential-contracts` (v0.4.x line) for ERC-7984 + wrapper.
- Solidity `0.8.27`, `evmVersion: "cancun"` (transient storage is required).
- Frontend SDK: `@zama-fhe/sdk` v3 (`/viem` adapter, `web()` relayer, `bscTestnet` chain preset) — or the relayer-sdk directly; prefer v3, it matches the current docs.
- Env: Node 24 / npm 11 already on the machine.

### 2.3 FHEVM rules that will bite (design is shaped around these)
1. **No encrypted division.** `FHE.div`/`FHE.rem` take a **plaintext divisor only** → all pro-rata math must derive a *public* ratio from publicly-decrypted aggregates, then multiply ciphertexts by that public scalar.
2. **No branching on `ebool`.** Use `FHE.select(cond, a, b)` everywhere.
3. **ACL is explicit.** Every handle you compute and store needs `FHE.allowThis`; hand a handle to another contract (the ERC-7984 token) with `FHE.allowTransient`; give a user decryption rights on a result with `FHE.allow(handle, user)`. Missing ACL is the #1 failure source.
4. **Public reveal is async and 3-step:** `FHE.makePubliclyDecryptable(h)` → off-chain `sdk.decryption.decryptPublicValues([h...])` → on-chain `FHE.checkSignatures(handles, abiEncodedCleartexts, proof)`. Proof is bound to handle **order**. `checkSignatures` has **no replay protection** — the contract must guard with a state flag.
5. **Decryption latency is seconds, not ms** — UX must show a pending state.
6. **7-decimals / uint64 bounds:** confidential amounts are `euint64` (max 1.8447e19), wrapped tokens cap at 6 dp. Arithmetic **wraps** on overflow → range-guard encrypted inputs in-contract (§5).
7. **ERC-7984 transfers (OZ 0.5.x) are all-or-nothing** — an insufficient balance moves 0 instead of reverting or clamping (see correction #1 at the top). The settlement is built on measured `balanceAfter - balanceBefore` deltas and capped payouts regardless.
8. **Input proofs are bound to `(contractAddress, userAddress)`** — encrypt with the VeilBatch address and `msg.sender`, or `FHE.fromExternal` reverts.
9. **A contract cannot read `confidentialBalanceOf(msg.sender)` without ACL** → no on-chain solvency check at submit time; the SDK does a client-side balance check before submitting, and settlement tolerates shortfalls by construction (§10).
10. **HCU metering:** docs quote **20,000,000 HCU per tx** global and **5,000,000 HCU depth** per tx (from the devnet; BSC's live values sit in `BNB_HCU_LIMIT`). Budgets in §7 are designed for 20M/5M, with an N=4 fallback if BSC reads 5M global.

---

## 3. System overview

```
                    ┌──────────────────────────── BSC testnet (97) ───────────────────────────┐
 trader ──encrypt──▶  VeilBatch.sol ──confidentialTransferFrom / confidentialTransfer──▶ cUSDC (registry)
   │                    │  │  │                                                               cWBNB (ours)
   │                    │  │  └──▶ IPriceOracle (MockOracle testnet → Chainlink/Pyth mainnet)
   │                    │  └─────▶ FHEVM host (ACL, executor) + Gateway/KMS (off-chain)
   │                    ▼
   │              public handles / events
   │                    │
   └── decrypt own fill ◀──┴── keeper (tools/keeper.ts, node SDK): close → decryptPublicValues → reveal → collect×N → distribute×N
                              demo tape (tools/tape.ts): 3-4 funded accounts post scrambled orders each batch
```

**Actors:** traders (browser wallet, EIP-712 permits), keeper (permissionless; anyone can run each step, UI exposes manual buttons too), tape bot (demo liquidity, GH Actions cron), oracle (MockOracle on testnet).

**No operator, no admin keys in the hot path.** Owner scope: pause (guardian), set oracle address, set treasury for dust sweep, propose new batch params. Documented in the trust model.

---

## 4. Units, bounds, overflow math

| Quantity | Type | Scale | Bound |
|---|---|---|---|
| Base/quote amounts | `euint64` | 6 dp | order ≤ `MAX_AMOUNT = 1_000e6` (1,000 tokens) |
| Limit / clearing price | `euint64` (ticks) | `PRICE_SCALE = 1e6` (quote units per 1 base unit) | ≤ `MAX_PRICE = 1_000e6` |
| Ratios | `uint64` (public) | `RATIO_SCALE = 1e6` | ≤ 1e6 |
| Orders per batch | — | — | `MAX_ORDERS = 8` |

- quote = base × price / 1e6; base = quote × 1e6 / price.
- Worst-case products: single order `amount × price ≤ 1e9 × 1e9 = 1e18` ✓; aggregate sell volume 8 × 1e9 = 8e9 → `× price ≤ 8e18` < 1.8447e19 ✓; fill `amount × ratio ≤ 1e9 × 1e6 = 1e15` ✓.
- Because encrypted inputs can't be range-checked by the proof, **`submitOrder` zeroes out-of-range orders in ciphertext**: `ok = (amount ≤ MAX_AMOUNT) ∧ (limit ≤ MAX_PRICE) ∧ (limit > 0)`; store `amount = FHE.select(ok, amount, 0)`. Out-of-range orders become harmless no-ops.
- Rounding is always floor. Dust (≤ N units per order per leg) stays in the contract and is swept to treasury after `Settled`.

---

## 5. Contract interfaces (sketch — re-verify helper names at compile)

### 5.1 `VeilBatch.sol`

```solidity
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint64, externalEbool, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol"; // confirm chain-97 wiring in template
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";

contract VeilBatch is ZamaEthereumConfig {
    enum State { Open, Closed, Revealed, Settling, Settled, Aborted }

    struct Order {
        address trader;
        ebool   isBuy;        // encrypted side  (true = bid, pays quote, receives base)
        euint64 amount;       // encrypted size, in the trader's own unit (quote for bids, base for asks)
        euint64 limitPrice;   // encrypted limit, ticks (1e6 scale)
        ebool   crosses;      // set at close: eligible against clearing price
        bool    collected;    // pass A done
        bool    distributed;  // pass B done
        euint64 quoteRecv;    // measured quote pulled in pass A
        euint64 baseRecv;     // measured base pulled in pass A
    }

    struct Batch {
        uint64  openedAt;
        uint64  closesAt;         // openedAt + BATCH_DURATION (600s)
        uint64  orderCount;
        State   state;
        uint64  clearingPrice;    // ticks, set in closeBatch
        euint64 encBuyVol;        // Σ eligible bid amounts (quote units)
        euint64 encSellVolBase;   // Σ eligible ask amounts (base units)
        euint64 encSellVolQuote;  // encSellVolBase * price / 1e6
        uint64  buyRatio;         // matchedQuote / buyVol, 1e6 scale
        uint64  sellRatio;        // matchedQuote / sellVolQuote, 1e6 scale
        uint64  collected;        // pass-A counter
        uint64  distributed;      // pass-B counter
    }

    // ---- config
    constructor(address cQuote, address cBase, address oracle, address treasury, uint64 batchDuration);
    function setOracle(address o) external;                  // onlyOwner
    function setPaused(bool p) external;                     // onlyOwner / guardian
    function setParams(uint64 maxOrders, uint64 duration) external;

    // ---- batch lifecycle (all permissionless)
    function openBatch() external returns (uint64 batchId);          // lazily opened by first submit too
    function closeBatch(uint64 batchId) external;                    // requires now >= closesAt; reads oracle; computes aggregates; makePubliclyDecryptable
    function revealBatch(uint64 batchId, bytes calldata abiEncodedCleartexts, bytes calldata decryptionProof) external;
    function collect(uint64 batchId, uint16 index) external;         // pass A: pull owed legs from trader, measure deltas
    function distribute(uint64 batchId, uint16 index) external;      // pass B: pay counter-legs computed from measured deltas
    function abortBatch(uint64 batchId) external;                    // after REVEAL_TIMEOUT with no reveal → Aborted (no funds moved, escrow-less)
    function finishBatch(uint64 batchId) external;                   // all orders distributed → Settled
    function sweepDust() external;                                   // after Settled/Aborted: contract balances → treasury

    // ---- trader
    function submitOrder(externalEbool encIsBuy, externalEuint64 encAmount, externalEuint64 encLimitPrice, bytes calldata inputProof) external returns (uint16 index);
    function cancelOrder(uint64 batchId, uint16 index) external;     // only trader, only while Open

    // ---- views
    function currentBatch() external view returns (uint64);
    function getBatch(uint64 batchId) external view returns (Batch memory);
    function getOrder(uint64 batchId, uint16 index) external view returns (Order memory);
    function myFillHandle(uint64 batchId, uint16 index) external view returns (bytes32); // handle user decrypts (filled size in own unit)
    function previewClearing(uint64 batchId) external view returns (uint64 priceTicks);
}
```

Events: `BatchOpened`, `OrderSubmitted(batchId, index, trader, sideHandle, amountHandle, limitHandle)`, `OrderCancelled`, `BatchClosed(batchId, price, buyVolHandle, sellVolHandleQuote)`, `BatchRevealed(batchId, buyVol, sellVolQuote, matchedQuote, buyRatio, sellRatio)`, `OrderCollected(batchId, index, quoteRecvHandle, baseRecvHandle)`, `OrderDistributed(batchId, index, payQuoteHandle, payBaseHandle)`, `BatchAborted`, `BatchSettled`.

### 5.2 Supporting contracts
- `MockWBNB.sol` — ERC-20, 6 dp, `mint(address,uint256)` open faucet capped per call.
- `ConfWrapper.sol` — `contract ConfWrapper is ERC7984ERC20Wrapper, ZamaMultiChainConfig { constructor(IERC20 u, string memory n, string memory s) ERC7984ERC20Wrapper(u) ERC7984(n, s, "") {} }` — generic wrapper used for cWBNB and the local cUSDC stand-in (see correction #3).
- `MockOracle.sol` — Chainlink-shaped `latestRoundData()` + `setPrice(uint64 ticks)` (owner) + `updatedAt` freshness check used by `closeBatch`.
- `VeilBatchLens.sol` — optional view bundler for the UI (current batch + last N batches + order handles in one call).

### 5.3 Key function bodies (pseudocode with real FHE calls)

```solidity
// --- submitOrder (Open only, orderCount < MAX_ORDERS)
function submitOrder(externalEbool encIsBuy, externalEuint64 encAmount, externalEuint64 encLimitPrice, bytes calldata proof)
    external returns (uint16 idx)
{
    Batch storage b = batches[cur];
    require(b.state == State.Open && block.timestamp < b.closesAt && b.orderCount < MAX_ORDERS, "closed");
    ebool  isBuy = FHE.fromExternal(encIsBuy, proof);
    euint64 amt   = FHE.fromExternal(encAmount, proof);
    euint64 lim   = FHE.fromExternal(encLimitPrice, proof);

    // ciphertext range guard (overflow defense)
    ebool ok = FHE.and(
        FHE.and(FHE.le(amt, MAX_AMOUNT), FHE.le(lim, MAX_PRICE)),
        FHE.gt(lim, 0)
    );
    amt = FHE.select(ok, amt, FHE.asEuint64(0));

    Order storage o = orders[cur][b.orderCount];
    o.trader = msg.sender; o.isBuy = isBuy; o.amount = amt; o.limitPrice = lim;
    FHE.allowThis(o.isBuy); FHE.allowThis(o.amount); FHE.allowThis(o.limitPrice);
    emit OrderSubmitted(cur, b.orderCount, msg.sender, ebool.unwrap(isBuy), euint64.unwrap(amt), euint64.unwrap(lim));
    idx = b.orderCount++;
}

// --- closeBatch (anyone; now >= closesAt)
function closeBatch(uint64 id) external {
    Batch storage b = batches[id];
    require(b.state == State.Open && block.timestamp >= b.closesAt, "not ready");
    uint64 price = oracle.readPriceTicks();           // freshness-checked inside
    b.clearingPrice = price;

    euint64 buyVol = FHE.asEuint64(0);
    euint64 sellVolBase = FHE.asEuint64(0);
    for (uint16 i = 0; i < b.orderCount; i++) {
        Order storage o = orders[id][i];
        ebool crossBuy  = FHE.ge(o.limitPrice, price);      // scalar comparator: 116k HCU
        ebool crossSell = FHE.le(o.limitPrice, price);      // 119k HCU
        o.crosses = FHE.or(FHE.and(o.isBuy, crossBuy), FHE.and(FHE.not(o.isBuy), crossSell)); // store for pass A
        euint64 qC = FHE.select(FHE.and(o.isBuy, crossBuy), o.amount, FHE.asEuint64(0));
        euint64 bC = FHE.select(FHE.and(FHE.not(o.isBuy), crossSell), o.amount, FHE.asEuint64(0));
        buyVol      = FHE.add(buyVol, qC);
        sellVolBase = FHE.add(sellVolBase, bC);
        FHE.allowThis(o.crosses);
    }
    euint64 sellVolQuote = FHE.div(FHE.mul(sellVolBase, price), 1e6);
    b.encBuyVol = buyVol; b.encSellVolBase = sellVolBase; b.encSellVolQuote = sellVolQuote;
    FHE.allowThis(buyVol); FHE.allowThis(sellVolBase); FHE.allowThis(sellVolQuote);
    FHE.makePubliclyDecryptable(buyVol);
    FHE.makePubliclyDecryptable(sellVolQuote);
    b.state = State.Closed;
    emit BatchClosed(id, price, euint64.unwrap(buyVol), euint64.unwrap(sellVolQuote));
}

// --- revealBatch (anyone, once, with the KMS proof over [buyVol, sellVolQuote])
function revealBatch(uint64 id, bytes calldata abiEncodedCleartexts, bytes calldata proof) external {
    Batch storage b = batches[id];
    require(b.state == State.Closed, "state");
    bytes32[] memory handles = new bytes32[](2);
    handles[0] = FHE.toBytes32(b.encBuyVol);
    handles[1] = FHE.toBytes32(b.encSellVolQuote);
    FHE.checkSignatures(handles, abiEncodedCleartexts, proof);      // reverts if invalid; order matters
    (uint64 buyVol, uint64 sellVolQuote) = abi.decode(abiEncodedCleartexts, (uint64, uint64));
    uint64 matched = buyVol < sellVolQuote ? buyVol : sellVolQuote;
    if (matched == 0) { b.state = State.Settled; b.collected = b.orderCount; b.distributed = b.orderCount; emit BatchRevealed(id, buyVol, sellVolQuote, 0, 0, 0); return; }
    b.buyRatio  = uint64((uint256(matched) * RATIO_SCALE + buyVol - 1) / buyVol); // ceil (pool never short)
    b.sellRatio = uint64((uint256(matched) * RATIO_SCALE) / sellVolQuote);        // floor (never over-owe)
    b.state = State.Settling;
    emit BatchRevealed(id, buyVol, sellVolQuote, matched, b.buyRatio, b.sellRatio);
}

// --- collect (pass A, per order, permissionless)
function collect(uint64 id, uint16 i) external {
    Batch storage b = batches[id]; Order storage o = orders[id][i];
    require(b.state == State.Settling && !o.collected, "state");
    // effective ratio by encrypted side (avoids two mul/div chains)
    euint64 rEff = FHE.select(o.isBuy, FHE.asEuint64(b.buyRatio), FHE.asEuint64(b.sellRatio));
    euint64 fill = FHE.select(o.crosses, FHE.div(FHE.mul(o.amount, rEff), RATIO_SCALE), FHE.asEuint64(0)); // abs 1.42M HCU
    euint64 quoteLeg = FHE.select(o.isBuy, fill, FHE.asEuint64(0));
    euint64 baseLeg  = FHE.select(o.isBuy, FHE.asEuint64(0), fill);
    FHE.allowThis(quoteLeg); FHE.allowThis(baseLeg);

    euint64 q0 = IERC7984(cQuote).confidentialBalanceOf(address(this));
    euint64 b0 = IERC7984(cBase).confidentialBalanceOf(address(this));
    FHE.allowTransient(quoteLeg, cQuote);
    IERC7984(cQuote).confidentialTransferFrom(o.trader, address(this), quoteLeg);  // operator approved; zero for asks
    FHE.allowTransient(baseLeg, cBase);
    IERC7984(cBase).confidentialTransferFrom(o.trader, address(this), baseLeg);    // zero for bids
    euint64 qRecv = FHE.sub(IERC7984(cQuote).confidentialBalanceOf(address(this)), q0);
    euint64 bRecv = FHE.sub(IERC7984(cBase).confidentialBalanceOf(address(this)), b0);
    o.quoteRecv = qRecv; o.baseRecv = bRecv; o.collected = true;
    FHE.allowThis(qRecv); FHE.allowThis(bRecv);
    b.collected++;
    emit OrderCollected(id, i, euint64.unwrap(qRecv), euint64.unwrap(bRecv));
}

// --- distribute (pass B, per order)
function distribute(uint64 id, uint16 i) external {
    Batch storage b = batches[id]; Order storage o = orders[id][i];
    require(b.state == State.Settling && o.collected && !o.distributed, "state");
    euint64 payBase  = FHE.div(FHE.mul(o.quoteRecv, 1e6), b.clearingPrice);            // bids receive base
    euint64 payQuote = FHE.div(FHE.mul(o.baseRecv, b.clearingPrice), 1e6);             // asks receive quote
    euint64 outQuote = FHE.select(o.isBuy, FHE.asEuint64(0), payQuote);
    euint64 outBase  = FHE.select(o.isBuy, payBase, FHE.asEuint64(0));
    FHE.allow(outQuote, o.trader); FHE.allow(outBase, o.trader);   // so the trader can decrypt their fill
    FHE.allowThis(outQuote); FHE.allowThis(outBase);
    FHE.allowTransient(outQuote, cQuote);
    IERC7984(cQuote).confidentialTransfer(o.trader, outQuote);
    FHE.allowTransient(outBase, cBase);
    IERC7984(cBase).confidentialTransfer(o.trader, outBase);
    o.distributed = true; b.distributed++;
    emit OrderDistributed(id, i, euint64.unwrap(outQuote), euint64.unwrap(outBase));
}
```

Notes:
- `o.crosses` derivable-vs-recomputable: stored in `closeBatch` to keep `collect` cheap.
- `myFillHandle(id,i)` returns the handle the UI decrypts: for bids it's `outBase`, for asks `outQuote` — simplest: expose both handles and let the UI pick by the trader's own side (which the UI knows from local storage); or return the sum in quote-equivalent? Keep both.
- `FHE.asEuint64(0)` is trivial encryption (32 HCU); constant helpers can be cached per tx.

---

## 6. Batch state machine & timing

```
Open ──(now ≥ closesAt, closeBatch)──▶ Closed ──(revealBatch w/ proof)──▶ Settling ──(all distributed)──▶ Settled
  │                                                 │                                                        
  └─ cancelOrder allowed                            └─(REVEAL_TIMEOUT 30 min, no proof)──▶ Aborted ──▶ sweepDust
```

- `BATCH_DURATION = 600s`, `MAX_ORDERS = 8`, `REVEAL_TIMEOUT = 1800s`.
- One batch open at a time. `openBatch()` permissionless after previous `Settled/Aborted`; `submitOrder` lazily opens if none.
- `matched == 0` → straight to `Settled` (no funds move, nothing to pay).
- Abort is free: nothing is escrowed at submit, so a stuck reveal costs users nothing (they still hold their tokens). This is a deliberate design win — state it in the README.
- Zero-amount legs: when `crosses` is false, `fill = 0`; the two `confidentialTransferFrom` calls still execute with an encrypted zero and move nothing.

---

## 7. FHE call graph & HCU budget

Costs are euint64 from the v0.12 HCU table: add 162k (non-scalar) / 133k (scalar) · sub 162k · mul 596k (non-scalar) / 365k (scalar) · div 715k (plaintext divisor) · ge 152k / 116k scalar · le 149k / 119k scalar · select 55k · ebool and 25k · ebool or 24k · not 2 · trivial encrypt / cast 32.

| Tx | Ops (per unit) | HCU | Count | Total |
|---|---|---|---|---|
| `submitOrder` | le×2 (238k) + gt (117k) + and×2 (50k) + select (55k) | ≈ 0.46M | ×8 | 3.7M |
| `closeBatch` | ge (116k) + le (119k) + not (2k) + and×2 (50k) + or (24k) + select×2 (110k) + add×2 (324k) = **745k/order**; tail mul (365k) + div (715k) = 1.08M | ≈ 7.04M | ×1 | **7.04M** ✓ (limit 20M; depth chain of 8 adds 1.30M + tail 1.08M = 2.38M < 5M) |
| `revealBatch` | `checkSignatures` (ECDSA, not HCU) + public math | ≈ 0 | ×1 | 0 |
| `collect` | div+select for `rEff` (55k) + mul non-scalar (596k) + div (715k) + select (55k) + select×2 (110k) + 2× ERC-7984 transferFrom (≈0.9M each est.) + sub×2 (324k) + selects | ≈ 3.65M | ×8 | 29.2M across 8 txs |
| `distribute` | mul scalar (365k) + div (715k) ×2 = 2.16M + select×2 (110k) + 2× transfer (≈1.8M est.) | ≈ 4.07M | ×8 | 32.6M across 8 txs |
| `sweepDust` | 2 transfers | ≈ 1.8M | ×1 | 1.8M |

**Per-tx peak ≈ 7.0M (`closeBatch`)** — 2.8× headroom under 20M. **Fallback if BSC's `BNB_HCU_LIMIT` reads 5M global:** set `MAX_ORDERS = 4` (close ≈ 4.06M; depth 0.65M + 1.08M = 1.73M ✓) and keep 4-order batches — the demo still shows pro-rata. Measure real per-tx HCU on testnet in week 2 and record it in the README.

ERC-7984 transfer costs above are **estimates** (internal balance sub/add/select inside OZ's `_update`); confirm by instrumenting `collect` on testnet before freezing N.

---

## 8. Off-chain choreography (keeper / frontend / proofs)

```
t0  closeBatch(id)                         (keeper or any user; oracle price read on-chain)
    └─ emits BatchClosed(id, price, buyVolHandle, sellVolHandle)
t1  const r = await sdk.decryption.decryptPublicValues([buyVolHandle, sellVolHandle])
      → { clearValues, abiEncodedClearValues, decryptionProof }
t2  revealBatch(id, r.abiEncodedClearValues, r.decryptionProof)   (contract re-checks KMS proof; handles order = [buyVol, sellVolQuote])
t3  for i in 0..N-1: collect(id, i)
t4  for i in 0..N-1: distribute(id, i)
t5  finishBatch(id)  →  openBatch(); (optional) sweepDust()
```

- `revealBatch` must reject replay: `require(state == Closed)` then set `Settling` (or `Settled` if matched 0) before acting — mirrors the docs' `revealed` flag pattern.
- Pending reveal timeout: after `REVEAL_TIMEOUT`, anyone can `abortBatch` (state → `Aborted`); `finishBatch` and `sweepDust` accept `Settled` or `Aborted`.
- Manual buttons for every step live on `/batch/[id]` so a judge can drive a batch by hand if the keeper is down (resilience + shows the mechanism).
- `decryptPublicValues` returns `{ clearValues, abiEncodedClearValues, decryptionProof }` (SDK v3). If falling back to the relayer-sdk: `instance.publicDecrypt(handles)` → `results.abiEncodedClearValues`, `results.decryptionProof`.

---

## 9. Frontend flows

**Stack:** Vite + React + TypeScript, wagmi/viem (`@zama-fhe/sdk/viem` adapter, `web()` relayer, chain preset `bscTestnet`), Tailwind. Host on Vercel (SPA rewrite); a GH Pages static build also works (HashRouter + relative base) — remember IT env blocks XHR on github.io, prefer Vercel for the judge-facing demo.

**SDK wiring (exact shapes from the v3 docs):**
```ts
import { createConfig } from "@zama-fhe/sdk/viem";
import { ZamaSDK, indexedDBStorage, chromeSessionStorage } from "@zama-fhe/sdk";
import { web } from "@zama-fhe/sdk/web";
import { bscTestnet } from "@zama-fhe/sdk/chains";

const sdk = new ZamaSDK(createConfig({
  chains: [bscTestnet],
  publicClient, walletClient,
  storage: indexedDBStorage,
  permitStorage: chromeSessionStorage,
  relayers: { [bscTestnet.id]: web() },   // keyless testnet relayer
}));

// encrypt 3 values for one call (one proof)
const { encryptedValues, inputProof } = await sdk.encrypt({
  values: [
    { value: isBuy, type: "ebool" },
    { value: amount6dp, type: "euint64" },
    { value: limitTicks, type: "euint64" },
  ],
  contractAddress: VEILBATCH, userAddress,
});
await wallet.writeContract({ address: VEILBATCH, abi, functionName: "submitOrder",
  args: [encryptedValues[0], encryptedValues[1], encryptedValues[2], inputProof] });

// decrypt my fill (assembles transport key + EIP-712 permit, cached)
const dec = await sdk.decryption.decryptValues([
  { encryptedValue: outQuoteHandle, contractAddress: VEILBATCH },
  { encryptedValue: outBaseHandle,  contractAddress: VEILBATCH },
]);
```

**Routes**

| Route | Content | Key states |
|---|---|---|
| `/` Batch board | live countdown, state chip, "N / 8 orders this batch", ciphertext feed (each row: short trader, side `🔒`, amount `••••`, limit `••••`, truncated handle `0x7a3f…` → BscScan), last 5 batches table (price, aggregate buy/sell, matched, pro-rata %). | empty / open / closed-awaiting-reveal / settling / settled |
| `/trade` | wallet connect + chain-97 add/switch, faucet links (tBNB, "mint test USDC"), shield panels (USDCMock→cUSDCMock, MockWBNB→cWBNB) using `approve`+`wrap` or SDK token `shield()`, one-time "Approve auction as operator on both tokens" (`setOperator(VEILBATCH, validUntil)`), order ticket (BUY/SELL toggle, amount, limit with "oracle price: …" hint), submit stepper: `Encrypting locally (WASM)… → Confirm in wallet → Submitted → Order #k in batch #b (masked)`. | wallet disconnected / wrong chain / encrypting / pending / rejected (insufficient balance mapped from SDK error) |
| `/portfolio` | my orders across batches; masked rows; "Decrypt my fills" → one permit prompt → filled amount / avg price / receive + pay legs; cancel button while Open; tx links. | no orders / permit needed / decrypting / decrypted |
| `/batch/[id]` | 4-step settlement stepper with per-step buttons and evidence: ① Close (shows oracle price, tx) ② Reveal aggregates (KMS spinner, "proof verified ✔", shows `buyVol`, `sellVolQuote`, matched, ratio) ③ Collect N/8 ④ Distribute N/8 → Settled. Explains async decryption inline ("the KMS is decrypting — typically a few seconds"). | each step pending/done/failed, abort path after timeout |
| `/under-the-hood` | static: architecture diagram, "what stays encrypted / who can decrypt" table, bounds & dust notes, links to repo/tests/e2e json, video, X thread. | — |

**UX must-dos (rubric "UX"):** every hidden number rendered as a chip with the handle; never show a plaintext input value again after encryption; label encryption as "happens in your browser before anything is sent"; one wallet prompt per action; copy that explains the 3-step public reveal; toast on KMS waiting; mobile-first layout (trader ticket stacks above the feed); error map for `InsufficientConfidentialBalanceError`, `TransactionRevertedError`, wrong chain, rejected permit.

**Client-side balance check before submit:** use SDK `balanceOf`/confidential balance read for the trader's relevant token and block submit with a clear message (the contract cannot check `msg.sender`'s balance — no ACL).

---

## 10. Trust model, failure handling, mainnet-ready path

- **No operator/custodian.** Keeper is permissionless and unprivileged: it can only call `closeBatch` (reads the on-chain oracle), `revealBatch` (must present a valid KMS proof), `collect`/`distribute` (amounts are fixed by prior on-chain state), `abortBatch` (only after timeout).
- **Oracle trust:** testnet uses `MockOracle` with an owner-set price, freshness require (`now - updatedAt ≤ 60s`) and a ±20% sanity band vs the previous value. Mainnet path: Chainlink `AggregatorV3` (compose BNB/USD ÷ USDC/USD) or Pyth on BSC; same `IPriceOracle` interface. Documented as the only external trust assumption.
- **Solvency at settle:** escrow-less — if a trader moved funds after submit, pass A pulls what is there (all-or-nothing ERC-7984 transfer: 0 if short) and pass B computes payouts from **measured deltas**, capping each with `FHE.min(owed, contractBalance)` (see correction #1), so the contract never pays out more than it received; the shortfall stays as unconsumed base/quote and is swept to treasury after `Settled`. Accounting is conserved per leg. Document that this is "best-effort settlement like an AMM fill", and that production can add **hard escrow** using `confidentialTransferAndCall` + `onConfidentialTransferReceived` at submit (the receiver hook is how a contract accepts an encrypted deposit and can then measure `delta` at submit time) — listed as the mainnet upgrade, not built for the hackathon.
- **Bounds & overflow:** range guard in ciphertext (§4), N=8 cap, `MAX_PRICE`, `MAX_AMOUNT`; dust ≤ N units/order; `sweepDust` clears residue.
- **Replay:** state guards on `revealBatch`; `checkSignatures` is not replay-safe on its own (docs).
- **Pause:** owner/guardian pause blocks `submitOrder`/`closeBatch`; no admin path touches user funds (there are none held between batches).
- **Upgradeability:** immutable for the hackathon (simpler audit story); note UUPS path in README.
- **Known limitations to state loudly:** (1) clearing price is oracle-based, not discovered in an encrypted book; (2) side is encrypted but *timing/addresses/order count* are public (inherent to ERC-7984); (3) 8 orders/batch cap; (4) 6 dp; (5) no encrypted division → pro-rata via public aggregates.

---

## 11. What stays encrypted / who can decrypt (rubric #2)

| Data | Where | Encrypted? | Who can decrypt |
|---|---|---|---|
| Order side (bid/ask) | `Order.isBuy` (ebool) | Yes | Trader (it's their own input); contract via ACL |
| Order size | `Order.amount` (euint64) | Yes | Trader; contract via ACL |
| Limit price | `Order.limitPrice` (euint64) | Yes | Trader; contract via ACL |
| Per-order fill / payouts | `outQuote`, `outBase` (euint64) | Yes | **Only that trader** (`FHE.allow(handle, trader)`), contract via ACL |
| Amount pulled from trader in pass A | `quoteRecv`/`baseRecv` | Yes | Contract via ACL (not even the trader) |
| Aggregate eligible buy volume | `encBuyVol` → **made publicly decryptable** at close | Revealed | Everyone, via KMS proof (deliberate: needed for pro-rata) |
| Aggregate eligible sell volume (quote) | `encSellVolQuote` → publicly decryptable | Revealed | Everyone |
| Clearing price, matched volume, ratios | plaintext after reveal | Public | Everyone |
| Order count, trader addresses, timestamps, token contracts, tx existence | on-chain | Public by design (ERC-7984) | Everyone |
| Contract token balances (between passes) | ERC-7984 balances | Encrypted | Contract; treasury sweep is encrypted |

The **only** deliberate public disclosures are the two aggregate volumes after the batch closes — the minimum needed to compute a pro-rata ratio without an encrypted divisor. This trade-off paragraph belongs verbatim in the README under "Confidentiality design".

---

## 12. Keeper + demo tape

- `tools/keeper.ts` (Node, `node()` relayer + viem signer): every 30s, for the current batch — if `Open && now >= closesAt` → `closeBatch` → `decryptPublicValues` → `revealBatch` → loop `collect(i)` → loop `distribute(i)` → `finishBatch` → `openBatch` → optional `sweepDust`. Idempotent (re-reads state each loop), logs tx hashes to `docs/keeper-log.jsonl`.
- `tools/tape.ts`: 4 funded testnet accounts (keys in GH secrets / local `.env`), each batch posts 5–7 orders with scrambled sides, sizes (10–800 tokens), limits (oracle ± 0.5–3%). Tune so ~2/3 of batches have `matched > 0` and show non-trivial pro-rata.
- **Automation:** GH Actions cron `*/10 * * * *` runs keeper (and tape on the same schedule, 2 min later) so the board is alive for judges. Same pattern as the other live projects (hourly crons on GH Actions).
- Faucet hygiene: daily tBNB top-up for the 4 tape accounts + keeper; mint MockWBNB/USDC on demand (open mint).

---

## 13. Test plan

**A. Mock-node unit tests (`npx hardhat test`, `@fhevm/hardhat-plugin`):** inherit the template's `fhevm.createEncryptedInput`, `fhevm.userDecryptEuint`, `fhevm.publicDecrypt`.
1. `submitOrder`: rejects after close / when full / when paused; out-of-range amount (`>MAX_AMOUNT`), limit `>MAX_PRICE`, limit `0` → stored amount is 0 (decrypt and assert); event handles emitted.
2. `cancelOrder`: trader only, Open only.
3. `closeBatch`: too-early revert; oracle stale revert; aggregates match reference bigint math (decrypt `encBuyVol`, `encSellVolQuote` and compare); `crosses` flag per order matches reference for boundary `limit == price` (fills on both sides, no double count).
4. `revealBatch`: bad proof reverts; wrong handle order reverts; valid proof stores `matched`, ratios; second call reverts (replay).
5. `matched == 0` path → Settled immediately, all balances unchanged.
6. Full-cross and partial-cross: after `collect`+`distribute`, every trader's decrypted `outQuote`/`outBase` equals reference; conservation: `Σ quote pulled == Σ quote paid`, `Σ base pulled == Σ base paid` (exact, before dust); contract residual ≤ N units per leg.
7. Partial solvency: trader spends balance between submit and settle → pass A pulls less (clamped); pass B pays out only from measured deltas; no trader receives more than pulled; contract residual non-negative.
8. `abortBatch` after timeout → Aborted; `sweepDust` moves residual to treasury; cannot sweep before Settled/Aborted.
9. `ConfWBNB` wrapper: wrap/unwrap round-trip, decimals = 6, `confidentialTransfer` / `setOperator` behaviour.
10. HCU instrumentation: log gas per tx; add a `MAX_ORDERS = 8` close test near the cap.

**B. Property/fuzz (TypeScript, 200 random batches):** generator over N∈[1,8], random side, amount∈[0, 2·MAX_AMOUNT] (to hit the guard), limit∈[0, 2·MAX_PRICE], price∈[1e5, MAX_PRICE]. On-chain run on mock node vs a pure-bigint reference model (`reference.ts`). Assert: (i) per-order fills equal reference within 1 unit rounding; (ii) conservation exact; (iii) dust bound; (iv) never reverts for in-range inputs; (v) ratios reproduce `matched/buyVol` at 1e-6 resolution.

**C. Testnet e2e (`scripts/e2e.ts`, chain 97):** deploy suite → mint + shield for 4 accounts → `setOperator` on both tokens → 8 orders → wait close → close → publicDecrypt → reveal → collect×8 → distribute×8 → finish → assert decrypted balances per account within dust; write `docs/e2e-run.json` with all tx hashes + contract addresses + block numbers. Re-run 3 batches in a row to prove repeatability.

**D. CI:** GH Actions: `npm ci && npx hardhat compile && npx hardhat test` on push/PR (mock only, no secrets). Optional nightly `e2e.yml` with secrets. Keep the keeper on its own workflow.

**E. Manual/UX:** Chrome + mobile width; wrong-network flow; permit rejection; KMS wait states; a judge-style cold run: fresh wallet → faucet → shield → trade → decrypt fill in < 3 minutes.

---

## 14. Deliverables & submission checklist (mapped)

| Requirement | Artifact |
|---|---|
| Functioning app on BSC testnet | Live URL (Vercel) + contract addresses in README + tx hashes in `docs/e2e-run.json` |
| Smart contract + frontend codebase | Public GitHub repo (MIT), `contracts/`, `test/`, `frontend/`, `tools/` |
| Live demo website | The Vercel deployment, with keeper-driven live batches |
| Clear documentation | `README.md` (pitch, architecture diagram, **§11 table**, lifecycle, trust model, bounds, HCU numbers, setup, tests), `docs/JUDGING.md` (rubric line → evidence links) |
| 3-minute video | Real person on camera + screen demo (Season 5 barred AI video/voice — assume same): 0:00 problem (sandwiching on BSC), 0:20 the masked book, 0:50 submit + close + KMS reveal, 1:40 pro-rata fills + personal decrypt, 2:20 what stays hidden / who decrypts, 2:45 mainnet path |
| X thread/article | Thread tagging @zama @BNBCHAIN #ZamaDeveloperProgram with masked-book screenshot, explorer ciphertext tx, demo link |
| Extra points | BscScan-verified contracts (if testnet verification works at submission time), test count + coverage numbers, HCU table in README |

---

## 15. Four-week schedule (Dec 16 2026 → Jan 15 2027)

**M0 — Bootstrap & platform proof (Dec 16–17)**
- Clone `fhevm-hardhat-template`; pin versions; add OZ contracts + confidential-contracts; compile with `evmVersion: cancun`.
- Register on HackQuest (Zama track), join Telegram/office-hours calendar; confirm multi-track rule.
- Script: deploy a hello FHE contract to chain 97; shield USDCMock→cUSDCMock from a script wallet; confirm keyless `bscTestnet` relayer works; read `BNB_HCU_LIMIT` value on-chain.
- **Exit:** one shield tx + one encrypted-counter tx confirmed on testnet from a script.

**M1 — Core contract happy path (Dec 18–22)**
- Write `VeilBatch.sol` with the interface above + `MockOracle`, `MockWBNB`, `ConfWBNB`, deploy script for 97.
- Mock-node tests: submit / close / reveal / collect / distribute all-green for a 2-order full cross.
- **Dec 22:** attend Zama office hours (10:00 UTC). Ask: (a) multi-track submission allowed? (b) expected BSC testnet HCU limits? (c) any requirement on video format.
- **Exit:** 2-order batch settles end to end in mock tests.

**M2 — Hardening & math (Dec 23–27, lighter around Dec 25)**
- Range guards, overflow bounds, `crosses` boundary tests, `matched==0`, abort path, cancel, sweep.
- Fuzz harness + reference model (200 batches) green on mock node.
- HCU instrumentation: measure `closeBatch` (8 orders), `collect`, `distribute` on testnet for real. Set `MAX_ORDERS` to 8 or 4 based on the measured limit. Record numbers.
- **Exit:** contract frozen as v1 (ABI + storage layout), testnet deploy + first full 8-order e2e run passing.

**M3 — Frontend (Dec 28–Jan 2, lighter around Jan 1)**
- Vite+React scaffold, wagmi chain 97, wrong-network prompt, faucet links, shield panels, operator approval button, order ticket with `sdk.encrypt`, masked feed, batch board, history table.
- Deploy to Vercel early (even with stub data) to derisk DNS/hosting.
- **Exit:** from a browser I can shield, approve, submit an encrypted order, and see it masked on the board.

**M4 — Keeper, tape, settlement UX (Jan 3–6)**
- `tools/keeper.ts` + `tools/tape.ts`; GH Actions crons; `docs/keeper-log.jsonl`.
- `/batch/[id]` stepper with manual buttons + KMS spinner; `/portfolio` decrypt flow; `/under-the-hood` page.
- Polish: mobile layout, empty/error states, copy, toasts, remove dead ends; USD formatting.
- **Exit:** 3 consecutive batches settle autonomously on testnet with pro-rata visible; manual buttons also work.

**M5 — Docs, video, submission (Jan 7–12)**
- README (with §11 table, trust model, HCU numbers, bounds), `docs/JUDGING.md`, natspec on public functions, repo cleanup, final testnet redeploy + addresses locked, e2e JSON regenerated.
- Record 3-minute video (real voice, screen + camera), write + publish X thread, submit on HackQuest by **Jan 12**.
- **Exit:** submission filed with all four links; demo live; 3 days of buffer.

**M6 — Buffer (Jan 13–15)**
- Fix anything broken, top up tape accounts, monitor keeper, respond to office-hours/Telegram feedback, minor README edits. **Freeze by Jan 15 23:59 UTC.**

---

## 16. Risks & mitigations / scope-cut triage

| Risk | Mitigation |
|---|---|
| BSC `HCU_LIMIT` is lower than devnet 20M/5M | Measure on day 3; fallback `MAX_ORDERS = 4`; if needed split `closeBatch` into accumulate-4 + accumulate-4 + finalize (depth stays under limit) |
| ERC-7984 transfer internals cost more HCU than estimated | Instrument `collect`/`distribute` in M2; worst case one `collect` = one order fits even at 10M; reduce N |
| OZ wrapper / ERC7984 API drift vs docs | Pin version, read the pinned contract source; wrapper only needs `confidentialBalanceOf`, `confidentialTransfer`, `confidentialTransferFrom`, `setOperator`, `shield/wrap` |
| `ZamaEthereumConfig` vs chain-97 config base mismatch | Template ships chain wiring; verify at M0 that `FHE.getCoprocessor()` points at `BNB_FHEVM_EXECUTOR`; otherwise use the template's BSC config / `ZamaMultiChainConfig` |
| Public decrypt stalls / keeper down | Manual stepper buttons callable by anyone; abort timeout path; keeper logs |
| Faucet dry / tape accounts unfunded | Daily top-up cron, 4 accounts, mint MockWBNB/MockUSDC on demand |
| An encrypted-zero transfer reverts in some token version | Test in mock at M1; if it reverts, skip the zero leg by calling only the leg the trader owes — which needs plaintext side; fallback: make side public per order (documented compromise) — should not be needed |
| Scope creep | Cut list in priority order: `/portfolio` polish → history table → `/under-the-hood` (keep as README) → tape bot (keeper alone + manual orders still demo). **Never cut:** range guards, reveal proof check, fuzz tests, README confidentiality table, video. |

---

## 17. Open questions for the Dec 22 office hours / HackQuest rules
1. Can one project be submitted to more than one partner track (e.g., Zama + Flap/Four.meme)?
2. Current `HCU_LIMIT` values on BSC testnet — any headroom vs devnet 20M/5M?
3. Is the 3-minute video required to be a real-person pitch (Season 5 barred AI video/voice)?
4. Any preference for mainnet-readiness evidence (tests coverage, audit notes, upgrade path) in the Zama track?
5. Bonus pool matching is by GitHub username — confirm the same account must be used if we later submit in a future season.

---

## 18. Repo layout

```
veilbatch/
  contracts/  VeilBatch.sol  ConfWBNB.sol  MockWBNB.sol  MockOracle.sol  VeilBatchLens.sol
  test/       VeilBatch.t.ts  reference.ts  fuzz.t.ts  ConfWBNB.t.ts
  deploy/     00_deploy.ts (97 + localhost)
  scripts/    e2e.ts  read_hcu_limit.ts
  tools/      keeper.ts  tape.ts
  frontend/   (Vite + React + TS + wagmi + @zama-fhe/sdk)
  docs/       JUDGING.md  e2e-run.json  keeper-log.jsonl  architecture.md
  README.md
  .github/workflows/  ci.yml  keeper.yml  e2e-nightly.yml
```

---

*End of spec v1. Next action: M0 bootstrap — scaffold the repo from the FHEVM Hardhat template and prove a shield + encrypted call on BSC testnet.*
