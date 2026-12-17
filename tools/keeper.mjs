#!/usr/bin/env node
// VeilBatch keeper — permissionless settlement driver (the contract pays it nothing; it only
// advances state anyone could advance: close → KMS reveal → collect → distribute → finish → sweep → open).
//
//   node tools/keeper.mjs --once                 one pass; exits when the current batch is Open & live
//   node tools/keeper.mjs --loop [--interval 30000]
//   options: --log docs/keeper-log.jsonl  --verbose
//
// Each pass reads the chain and performs ONE action per iteration until nothing is left to do.
// Idempotent: re-reads state every iteration, so it can be killed at any point and resumed.
import { parseEventLogs } from 'viem';
import {
  ADDR,
  appendJsonl,
  arg,
  getFhevm,
  nowSec,
  pub,
  readVB,
  veilbatchAbi,
  waitTx,
  walletFor,
} from './lib.mjs';

const loop = process.argv.includes('--loop');
const intervalMs = Number(arg('interval', 30000));
const logFile = arg('log', 'docs/keeper-log.jsonl');
const verbose = process.argv.includes('--verbose');
const maxWaitSec = Number(arg('max-wait', 150));
const noWait = process.argv.includes('--no-wait');

const PK = process.env.BSC_TESTNET_PRIVATE_KEY;
if (!PK) {
  console.error('keeper: missing BSC_TESTNET_PRIVATE_KEY');
  process.exit(1);
}
const { account, wallet } = walletFor(PK);

function log(obj) {
  const line = { ts: new Date().toISOString(), ...obj };
  appendJsonl(logFile, line);
  if (verbose) console.log(JSON.stringify(line));
}

async function send(functionName, args, label) {
  const hash = await wallet.writeContract({ address: ADDR.veilbatch, abi: veilbatchAbi, functionName, args });
  return waitTx(hash, label);
}

/** Advance the state machine as far as possible; stop when the current batch is Open and live. */
async function pass() {
  const summary = { actions: [] };
  let swept = false;

  for (let step = 0; step < 80; step++) {
    const cid = await readVB('currentBatchId');
    if (cid === 0n) {
      const r = await send('openBatch', [], 'openBatch');
      log({ action: 'openBatch', batchId: null, hash: r.hash, gasUsed: r.gasUsed, ok: true });
      summary.actions.push('openBatch');
      return { ...summary, idle: false, opened: true };
    }
    const b = await readVB('getBatch', [cid]);
    const state = Number(b.state);
    const now = await nowSec();
    const id = cid.toString();

    if (state === 1) {
      // Open
      if (now < Number(b.closesAt)) {
        const remaining = Number(b.closesAt) - now;
        // A cron run can land seconds before closesAt (the batch is opened mid-run by the previous
        // cycle). If the window ends within max-wait, sleep it out and settle in the same pass
        // instead of idling until the next run and skipping a cycle.
        if (!noWait && remaining <= maxWaitSec) {
          log({ action: 'wait', batchId: id, seconds: remaining + 3, closesAt: Number(b.closesAt) });
          await new Promise((r) => setTimeout(r, (remaining + 3) * 1000));
          continue;
        }
        return {
          ...summary,
          idle: true,
          batchId: id,
          state: 'Open',
          orderCount: Number(b.orderCount),
          closesAt: Number(b.closesAt),
          now,
          keeper: account.address,
        };
      }
      const r = await send('closeBatch', [cid], 'closeBatch');
      const evs = parseEventLogs({ abi: veilbatchAbi, logs: r.receipt.logs, eventName: 'BatchClosed' });
      const price = evs[0]?.args?.price;
      log({
        action: 'closeBatch',
        batchId: id,
        hash: r.hash,
        gasUsed: r.gasUsed,
        ok: true,
        orderCount: Number(b.orderCount),
        price: price !== undefined ? price.toString() : null,
      });
      summary.actions.push('closeBatch');
      continue;
    }

    if (state === 2) {
      // Closed → public decrypt + reveal, or abort once the reveal timeout passed
      const timeoutAt = Number(b.closesAt) + Number(await readVB('revealTimeout'));
      if (now >= timeoutAt) {
        const r = await send('abortBatch', [cid], 'abortBatch');
        log({ action: 'abortBatch', batchId: id, hash: r.hash, gasUsed: r.gasUsed, ok: true, reason: 'reveal timed out' });
        summary.actions.push('abortBatch');
        continue;
      }
      const fhevm = await getFhevm();
      const proof = await fhevm.decryptPublicValuesWithSignatures({
        encryptedValues: [b.encBuyVol, b.encSellVolQuote],
      });
      const buyVol = String(proof.clearValues[0].value);
      const sellVolQuote = String(proof.clearValues[1].value);
      const r = await send(
        'revealBatch',
        [cid, proof.checkSignaturesArgs.abiEncodedCleartexts, proof.checkSignaturesArgs.decryptionProof],
        'revealBatch',
      );
      log({ action: 'revealBatch', batchId: id, hash: r.hash, gasUsed: r.gasUsed, ok: true, buyVol, sellVolQuote });
      summary.actions.push('revealBatch');
      continue;
    }

    if (state === 3) {
      // Settling → collect all, then distribute all, then finish
      if (Number(b.collected) < Number(b.orderCount)) {
        const idx = Number(b.collected);
        const r = await send('collect', [cid, idx], `collect(${idx})`);
        log({ action: 'collect', batchId: id, index: idx, hash: r.hash, gasUsed: r.gasUsed, ok: true });
        summary.actions.push(`collect:${idx}`);
        continue;
      }
      if (Number(b.distributed) < Number(b.orderCount)) {
        const idx = Number(b.distributed);
        const r = await send('distribute', [cid, idx], `distribute(${idx})`);
        log({ action: 'distribute', batchId: id, index: idx, hash: r.hash, gasUsed: r.gasUsed, ok: true });
        summary.actions.push(`distribute:${idx}`);
        continue;
      }
      const r = await send('finishBatch', [cid], 'finishBatch');
      log({ action: 'finishBatch', batchId: id, hash: r.hash, gasUsed: r.gasUsed, ok: true });
      summary.actions.push('finishBatch');
      continue;
    }

    if (state === 4 || state === 5) {
      // Settled / Aborted → sweep residual dust (settled only), then open the next batch
      if (state === 4 && !swept) {
        try {
          const r = await send('sweepDust', [], 'sweepDust');
          log({ action: 'sweepDust', batchId: id, hash: r.hash, gasUsed: r.gasUsed, ok: true });
          summary.actions.push('sweepDust');
        } catch (e) {
          log({ action: 'sweepDust', batchId: id, ok: false, error: shortErr(e) });
        }
        swept = true;
      }
      const r = await send('openBatch', [], 'openBatch');
      log({ action: 'openBatch', batchId: id, hash: r.hash, gasUsed: r.gasUsed, ok: true, afterBatch: id });
      summary.actions.push('openBatch');
      return { ...summary, idle: false, opened: true };
    }

    throw new Error(`unexpected batch state ${state}`);
  }
  throw new Error('pass did not converge in 80 steps');
}

function shortErr(e) {
  return e?.shortMessage ?? e?.message ?? String(e);
}

async function runOnce() {
  const t0 = Date.now();
  try {
    // Graceful dry-run guard: an unfunded keeper idles with a warning instead of failing the cron.
    const minBal = BigInt(Math.round(Number(arg('min-balance', 0.001)) * 1e6)) * 10n ** 12n;
    const balance = await pub.getBalance({ address: account.address });
    if (balance < minBal) {
      const res = { idle: true, reason: 'keeper balance below --min-balance', balanceTbnb: (Number(balance) / 1e18).toFixed(6) };
      appendJsonl(logFile, { ts: new Date().toISOString(), action: 'low-balance', ...res });
      console.log(`::warning::keeper ${account.address} has ${res.balanceTbnb} tBNB (min ${(Number(minBal) / 1e18).toFixed(4)}) — top up from the BNB testnet faucet`);
      console.log(JSON.stringify(res));
      return res;
    }
    const res = await pass();
    const line = { ts: new Date().toISOString(), action: 'pass', ...res, ms: Date.now() - t0 };
    appendJsonl(logFile, line);
    console.log(JSON.stringify(res));
    return res;
  } catch (e) {
    const msg = shortErr(e);
    appendJsonl(logFile, { ts: new Date().toISOString(), action: 'error', error: msg });
    console.error('keeper error:', msg);
    process.exitCode = 1;
    return null;
  }
}

if (loop) {
  let stop = false;
  process.on('SIGINT', () => {
    stop = true;
  });
  while (!stop) {
    await runOnce();
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  process.exit(0);
} else {
  await runOnce();
  process.exit(process.exitCode ?? 0);
}
