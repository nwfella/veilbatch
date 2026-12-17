#!/usr/bin/env node
// Generates the 4 tape accounts (if missing) and tops up their tBNB from the keeper account.
//   node tools/fund-tape.mjs [--generate 4] [--topup 0.0012] [--threshold 0.0005]
// Keys are written to .env as TAPE_KEYS=... (never printed). Addresses and balances are printed.
import fs from 'node:fs';
import path from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { ROOT, arg, pub, walletFor, waitTx } from './lib.mjs';

const ENV_PATH = path.join(ROOT, '.env');
let envText = fs.existsSync(ENV_PATH) ? fs.readFileSync(ENV_PATH, 'utf8') : '';

let keys = (process.env.TAPE_KEYS ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const want = Number(arg('generate', 4));
if (keys.length < want) {
  const before = keys.length;
  while (keys.length < want) keys.push(generatePrivateKey());
  const line = `TAPE_KEYS=${keys.join(',')}`;
  if (/^TAPE_KEYS=.*$/m.test(envText)) envText = envText.replace(/^TAPE_KEYS=.*$/m, line);
  else envText += (envText === '' || envText.endsWith('\n') ? '' : '\n') + line + '\n';
  fs.writeFileSync(ENV_PATH, envText);
  console.log(`generated ${keys.length - before} tape key(s) → .env TAPE_KEYS (${keys.length} total)`);
}

const PK = process.env.BSC_TESTNET_PRIVATE_KEY;
if (!PK) {
  console.error('fund-tape: missing BSC_TESTNET_PRIVATE_KEY');
  process.exit(1);
}
const { account: keeper, wallet } = walletFor(PK);

const topupWei = BigInt(Math.round(Number(arg('topup', 0.0012)) * 1e6)) * 10n ** 12n;
const thresholdWei = BigInt(Math.round(Number(arg('threshold', 0.0005)) * 1e6)) * 10n ** 12n;

const keeperBal = await pub.getBalance({ address: keeper.address });
console.log(`keeper ${keeper.address}  ${(Number(keeperBal) / 1e18).toFixed(6)} tBNB`);

let spent = 0n;
for (const pk of keys) {
  const a = privateKeyToAccount(pk);
  const bal = await pub.getBalance({ address: a.address });
  console.log(`${a.address}  ${(Number(bal) / 1e18).toFixed(6)} tBNB`);
  if (bal < thresholdWei) {
    const value = topupWei - bal;
    const hash = await wallet.sendTransaction({ to: a.address, value });
    await waitTx(hash, 'topup');
    spent += value;
    console.log(`  → topped up to ${(Number(topupWei) / 1e18).toFixed(4)} tBNB  (${hash})`);
  }
}
console.log(`done — spent ${(Number(spent) / 1e18).toFixed(6)} tBNB`);
process.exit(0);
