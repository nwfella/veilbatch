#!/usr/bin/env node
// VeilBatch tape — posts 5–7 encrypted orders per batch from 4 funded testnet accounts so the
// board / masked feed / pro-rata clearing always have live data.
//
//   node tools/tape.mjs --once [--orders 5] [--seed 123] [--verbose]
//   env: TAPE_KEYS=0xkey1,0xkey2,0xkey3,0xkey4   (see tools/fund-tape.mjs)
//
// Stateless self-funding: each run ensures operator approval on both tokens, mints mock USDC/WBNB
// when the underlying balance is low, approves, and wraps a slice into cUSDC / cWBNB.
import { parseEventLogs } from 'viem';
import {
  ADDR,
  Q,
  appendJsonl,
  arg,
  erc20Abi,
  getFhevm,
  nowSec,
  oracleAbi,
  pub,
  readVB,
  veilbatchAbi,
  waitTx,
  walletFor,
  wrapperAbi,
} from './lib.mjs';

const verbose = process.argv.includes('--verbose');
const ordersWanted = Number(arg('orders', 5));
const logFile = arg('log', 'docs/tape-log.jsonl');

const keys = (process.env.TAPE_KEYS ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
if (keys.length === 0) {
  console.error('tape: missing TAPE_KEYS (run tools/fund-tape.mjs first, or set the secret)');
  process.exit(1);
}
const traders = keys.map((pk) => walletFor(pk));

function log(obj) {
  const line = { ts: new Date().toISOString(), ...obj };
  appendJsonl(logFile, line);
  if (verbose) console.log(JSON.stringify(line));
}

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (r, arr) => arr[Math.floor(r() * arr.length)];

function shortErr(e) {
  const c = e?.cause;
  return e?.shortMessage ?? c?.shortMessage ?? e?.message ?? String(e);
}

/* -------------------------------------------------------------------------------------------- */
/* Account hygiene: operator approvals + mock funding + wrap                                     */
/* -------------------------------------------------------------------------------------------- */

const PLAN = [
  { kind: 'usdc', underlying: ADDR.usdc, wrapper: ADDR.cusdc, sym: 'USDC', mintBelow: 1000n * Q, mintAmount: 2000n * Q, wrapAmount: 500n * Q, approve: 100_000n * Q },
  { kind: 'wbnb', underlying: ADDR.mwbnb, wrapper: ADDR.cwbnb, sym: 'WBNB', mintBelow: 2n * Q, mintAmount: 5n * Q, wrapAmount: 500_000n, approve: 100n * Q },
];

async function ensureAccount({ account, wallet }) {
  const addr = account.address;
  const out = { ops: [] };

  for (const token of [ADDR.cusdc, ADDR.cwbnb]) {
    const isOp = await pub.readContract({ address: token, abi: wrapperAbi, functionName: 'isOperator', args: [addr, ADDR.veilbatch] });
    if (!isOp) {
      const hash = await wallet.writeContract({
        address: token,
        abi: wrapperAbi,
        functionName: 'setOperator',
        args: [ADDR.veilbatch, 2_000_000_000],
      });
      const r = await waitTx(hash, 'setOperator');
      log({ action: 'setOperator', account: addr, token, hash, gasUsed: r.gasUsed, ok: true });
      out.ops.push('setOperator');
    }
  }

  for (const p of PLAN) {
    let bal = await pub.readContract({ address: p.underlying, abi: erc20Abi, functionName: 'balanceOf', args: [addr] });
    if (bal < p.mintBelow) {
      const hash = await wallet.writeContract({ address: p.underlying, abi: erc20Abi, functionName: 'mint', args: [addr, p.mintAmount] });
      const r = await waitTx(hash, `mint ${p.sym}`);
      log({ action: 'mint', account: addr, sym: p.sym, amount: p.mintAmount.toString(), hash, gasUsed: r.gasUsed, ok: true });
      out.ops.push(`mint:${p.sym}`);
      bal += p.mintAmount;
    }
    const wrapAmt = bal < p.wrapAmount ? bal : p.wrapAmount;
    if (wrapAmt > 0n) {
      const allow = await pub.readContract({ address: p.underlying, abi: erc20Abi, functionName: 'allowance', args: [addr, p.wrapper] });
      if (allow < wrapAmt) {
        const hash = await wallet.writeContract({ address: p.underlying, abi: erc20Abi, functionName: 'approve', args: [p.wrapper, p.approve] });
        const r = await waitTx(hash, `approve ${p.sym}`);
        log({ action: 'approve', account: addr, sym: p.sym, hash, gasUsed: r.gasUsed, ok: true });
        out.ops.push(`approve:${p.sym}`);
      }
      const hash = await wallet.writeContract({ address: p.wrapper, abi: wrapperAbi, functionName: 'wrap', args: [addr, wrapAmt] });
      const r = await waitTx(hash, `wrap ${p.sym}`);
      log({ action: 'wrap', account: addr, sym: p.sym, amount: wrapAmt.toString(), hash, gasUsed: r.gasUsed, ok: true });
      out.ops.push(`wrap:${p.sym}`);
    }
  }
  return out;
}

/* -------------------------------------------------------------------------------------------- */
/* Order generation                                                                              */
/* -------------------------------------------------------------------------------------------- */

const BID_SIZES = [20n * Q, 40n * Q, 60n * Q, 80n * Q, 100n * Q, 150n * Q]; // USDC (quote)
const ASK_SIZES = [40_000n, 60_000n, 80_000n, 120_000n, 180_000n, 250_000n]; // WBNB (base), 0.04–0.25

function buildOrders(count, priceTicks, r) {
  const sides = Array.from({ length: count }, (_, i) => (i % 2 === 0 ? 'buy' : 'sell'));
  for (let i = count - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [sides[i], sides[j]] = [sides[j], sides[i]];
  }
  const orders = [];
  for (let i = 0; i < count; i++) {
    const side = sides[i];
    const aggressive = r() < 0.8; // most orders cross the oracle price → partial pro-rata fills
    const edgePct = pick(r, ['4', '8', '15', '30']); // 0.4% .. 3.0% in thousandths
    const edge = (priceTicks * BigInt(edgePct)) / 1000n;
    const off = (priceTicks * 30n) / 1000n; // 3% away → never crosses
    if (side === 'buy') {
      orders.push({ side, amount: pick(r, BID_SIZES), limit: aggressive ? priceTicks + edge : priceTicks - off });
    } else {
      orders.push({ side, amount: pick(r, ASK_SIZES), limit: aggressive ? priceTicks - edge : priceTicks + off });
    }
  }
  return orders;
}

/* -------------------------------------------------------------------------------------------- */
/* Main                                                                                          */
/* -------------------------------------------------------------------------------------------- */

async function main() {
  let cid = await readVB('currentBatchId');
  let b = cid > 0n ? await readVB('getBatch', [cid]) : null;
  let now = await nowSec();

  // No batch yet, or the last one is finished → open a fresh batch (permissionless)
  if (!b || Number(b.state) === 4 || Number(b.state) === 5) {
    const tr = traders[0];
    const hash = await tr.wallet.writeContract({ address: ADDR.veilbatch, abi: veilbatchAbi, functionName: 'openBatch', args: [] });
    const r = await waitTx(hash, 'openBatch');
    log({ action: 'openBatch', hash, gasUsed: r.gasUsed, ok: true });
    cid = await readVB('currentBatchId');
    b = await readVB('getBatch', [cid]);
    now = await nowSec();
  }

  if (Number(b.state) !== 1 || now >= Number(b.closesAt)) {
    const summary = { idle: true, batchId: cid.toString(), state: Number(b.state), reason: 'no live open batch' };
    log({ action: 'idle', ...summary });
    console.log(JSON.stringify(summary));
    return;
  }

  // Don't stack a second tape pass on a batch that already has its orders (cron runs can land
  // twice in one window when GitHub delays a scheduled run).
  if (Number(b.orderCount) >= ordersWanted) {
    const summary = { idle: true, batchId: cid.toString(), reason: 'batch already has orders', orderCount: Number(b.orderCount) };
    log({ action: 'idle', ...summary });
    console.log(JSON.stringify(summary));
    return;
  }

  const maxOrders = Number(await readVB('maxOrders'));
  const remaining = maxOrders - Number(b.orderCount);
  const want = Math.min(ordersWanted - Number(b.orderCount), remaining);
  if (want <= 0) {
    const summary = { idle: true, batchId: cid.toString(), reason: 'batch full', orderCount: Number(b.orderCount) };
    log({ action: 'idle', ...summary });
    console.log(JSON.stringify(summary));
    return;
  }

  const priceTicks = await pub.readContract({ address: ADDR.oracle, abi: oracleAbi, functionName: 'readPriceTicks', args: [] });
  const seed = Number(arg('seed', 0)) || ((Number(cid) * 7919 + Math.floor(Date.now() / 1000)) % 2 ** 31);
  const r = rng(seed);

  // 1) account hygiene (operator approvals, mock mint, approve, wrap)
  for (const tr of traders) await ensureAccount(tr);

  // 2) encrypt + submit
  const fhevm = await getFhevm();
  const orders = buildOrders(want, priceTicks, r);
  const order = Array.from({ length: orders.length }, (_, i) => traders[i % traders.length]);
  const submitted = [];
  for (let k = 0; k < orders.length; k++) {
    const cur = await readVB('getBatch', [cid]);
    const t = await nowSec();
    if (Number(cur.state) !== 1 || t >= Number(cur.closesAt) || Number(cur.orderCount) >= maxOrders) {
      log({ action: 'skip', batchId: cid.toString(), reason: 'window closed / full', submitted: submitted.length });
      break;
    }
    const o = orders[k];
    const tr = order[k];
    const enc = await fhevm.encryptValues({
      values: [
        { type: 'ebool', value: o.side === 'buy' },
        { type: 'euint64', value: o.amount },
        { type: 'euint64', value: o.limit },
      ],
      contractAddress: ADDR.veilbatch,
      userAddress: tr.account.address,
    });
    const hash = await tr.wallet.writeContract({
      address: ADDR.veilbatch,
      abi: veilbatchAbi,
      functionName: 'submitOrder',
      args: [enc.encryptedValues[0], enc.encryptedValues[1], enc.encryptedValues[2], enc.inputProof],
    });
    const rc = await waitTx(hash, `submitOrder ${k}`);
    const evs = parseEventLogs({ abi: veilbatchAbi, logs: rc.receipt.logs, eventName: 'OrderSubmitted' });
    const index = evs[0] ? Number(evs[0].args.index) : null;
    log({
      action: 'order',
      batchId: cid.toString(),
      index,
      trader: tr.account.address,
      side: o.side,
      amount: o.amount.toString(),
      limit: o.limit.toString(),
      oracleTicks: priceTicks.toString(),
      hash,
      gasUsed: rc.gasUsed,
      ok: true,
    });
    submitted.push({ index, trader: tr.account.address, side: o.side, amount: o.amount.toString(), limit: o.limit.toString() });
  }

  const summary = {
    batchId: cid.toString(),
    state: 'Open',
    oracleTicks: priceTicks.toString(),
    submitted: submitted.length,
    orders: submitted.map((s) => ({ index: s.index, trader: `${s.trader.slice(0, 8)}…`, side: s.side })),
  };
  log({ action: 'pass', ...summary });
  console.log(JSON.stringify(summary));
}

try {
  await main();
  process.exit(0);
} catch (e) {
  const msg = shortErr(e);
  log({ action: 'error', error: msg });
  console.error('tape error:', msg);
  process.exit(1);
}
