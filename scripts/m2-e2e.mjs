#!/usr/bin/env node
// M2 live end-to-end on BSC testnet (chain 97):
//   deploy mWBNB (6dp mock) + cWBNB (ERC-7984 wrapper) + MockOracle + VeilBatch (quote = registry cUSDCMock)
//   -> set operators -> openBatch -> 8 encrypted orders -> wait window -> closeBatch
//   -> public decrypt aggregates (KMS proof) -> revealBatch -> collect x8 -> distribute x8 -> finishBatch
//   -> sweepDust -> decrypt balances + per-order payouts -> docs/e2e-m2.json
import fs from 'node:fs';
import { createPublicClient, createWalletClient, http, parseAbi, parseEventLogs, formatUnits, defineChain } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { bscTestnet as viemBscTestnet, sepolia as viemSepolia } from 'viem/chains';
import { bscTestnet as zamaBscTestnet, sepolia as zamaSepolia } from '@fhevm/sdk/chains';
import { createFhevmClient, setFhevmRuntimeConfig, hasFhevmRuntimeConfig } from '@fhevm/sdk/viem';

try {
  process.loadEnvFile('.env');
} catch {}

const RPC = process.env.BSC_TESTNET_RPC_URL ?? 'https://bsc-testnet-rpc.publicnode.com';
const SEP_RPC = process.env.SEPOLIA_RPC_URL ?? 'https://ethereum-sepolia-rpc.publicnode.com';
const PK = process.env.BSC_TESTNET_PRIVATE_KEY;
if (!PK) { console.error('missing BSC_TESTNET_PRIVATE_KEY in .env'); process.exit(1); }

const Q = 1_000_000n; // 6 dp
const PRICE = 600_000_000n; // 600.000000 USDC per WBNB (ticks 1e6)
const BATCH_DURATION = 180n;
const OPERATOR_UNTIL = 2_000_000_000n;
const CUSDC = '0xbD875FBC6048461f703691793049Da082CeF9e78';
const EXPLORER = 'https://testnet.bscscan.com';

const chain = defineChain({ ...viemBscTestnet, rpcUrls: { default: { http: [RPC] } } });
const account = privateKeyToAccount(PK);
const pub = createPublicClient({ chain, transport: http(RPC) });
const wallet = createWalletClient({ account, chain, transport: http(RPC) });

const art = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const ART = {
  MockERC20: art('artifacts/contracts/mocks/MockERC20.sol/MockERC20.json'),
  ConfWrapper: art('artifacts/contracts/ConfWrapper.sol/ConfWrapper.json'),
  MockOracle: art('artifacts/contracts/MockOracle.sol/MockOracle.json'),
  VeilBatch: art('artifacts/contracts/VeilBatch.sol/VeilBatch.json'),
};
const erc20Abi = parseAbi([
  'function mint(address to, uint256 amount)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function balanceOf(address) view returns (uint256)',
]);
const wrapperAbi = parseAbi([
  'function wrap(address to, uint256 amount)',
  'function setOperator(address operator, uint48 until)',
  'function confidentialBalanceOf(address account) view returns (bytes32)',
  'function isOperator(address holder, address spender) view returns (bool)',
]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { startedAt: new Date().toISOString(), network: 'bsc-testnet (97)', address: account.address, contracts: {}, txs: {}, gas: {}, results: {} };

async function waitTx(hash, label) {
  const r = await pub.waitForTransactionReceipt({ hash });
  out.gas[label.replace(/\s+/g, '_')] = Number(r.gasUsed);
  out.txs[label.replace(/\s+/g, '_')] = hash;
  console.log(`  ${label}: ${r.status} gas=${r.gasUsed} block=${r.blockNumber}  ${EXPLORER}/tx/${hash}`);
  if (r.status !== 'success') throw new Error(`${label} reverted`);
  return r;
}

async function deploy(label, a, args) {
  const hash = await wallet.deployContract({ abi: a.abi, bytecode: a.bytecode, args, account });
  const r = await pub.waitForTransactionReceipt({ hash });
  out.gas[`deploy_${label}`] = Number(r.gasUsed);
  out.txs[`deploy_${label}`] = hash;
  console.log(`  deploy ${label}: ${r.status} gas=${r.gasUsed} -> ${r.contractAddress}  ${EXPLORER}/address/${r.contractAddress}`);
  if (r.status !== 'success' || !r.contractAddress) throw new Error(`deploy ${label} failed`);
  return r.contractAddress;
}

async function main() {
  const tbnbStart = await pub.getBalance({ address: account.address });
  console.log(`account ${account.address}  tBNB ${formatUnits(tbnbStart, 18)}`);

  // --- deploy suite ---------------------------------------------------------
  console.log('\n[1] deploy');
  const mwbnb = await deploy('mWBNB', ART.MockERC20, ['Mock Wrapped BNB', 'mWBNB', 6]);
  out.contracts.mwbnb = mwbnb;
  const cwbnb = await deploy('cWBNB', ART.ConfWrapper, [mwbnb, 'Confidential Wrapped BNB', 'cWBNB']);
  out.contracts.cwbnb = cwbnb;
  const oracle = await deploy('oracle', ART.MockOracle, [PRICE, 86400n]);
  out.contracts.oracle = oracle;
  const veibatch = await deploy('veilbatch', ART.VeilBatch, [CUSDC, cwbnb, oracle, account.address, BATCH_DURATION, 8, 1800n]);
  out.contracts.veibatch = veibatch;

  // --- fund + shield base asset --------------------------------------------
  console.log('\n[2] mint + wrap mWBNB -> cWBNB');
  await waitTx(await wallet.writeContract({ address: mwbnb, abi: erc20Abi, functionName: 'mint', args: [account.address, 10_000n * Q], account }), 'mint_10k_mWBNB');
  await waitTx(await wallet.writeContract({ address: mwbnb, abi: erc20Abi, functionName: 'approve', args: [cwbnb, 5_000n * Q], account }), 'approve_mWBNB');
  await waitTx(await wallet.writeContract({ address: cwbnb, abi: wrapperAbi, functionName: 'wrap', args: [account.address, 5_000n * Q], account }), 'wrap_5k_mWBNB');

  // --- operator approvals ---------------------------------------------------
  console.log('\n[3] operator approvals (cUSDC + cWBNB -> VeilBatch)');
  await waitTx(await wallet.writeContract({ address: CUSDC, abi: wrapperAbi, functionName: 'setOperator', args: [veibatch, OPERATOR_UNTIL], account }), 'setOperator_cUSDC');
  await waitTx(await wallet.writeContract({ address: cwbnb, abi: wrapperAbi, functionName: 'setOperator', args: [veibatch, OPERATOR_UNTIL], account }), 'setOperator_cWBNB');

  // --- FHEVM client (relayer + key verification via Sepolia KMSGeneration) --
  console.log('\n[4] FHEVM client ready ...');
  if (!hasFhevmRuntimeConfig()) setFhevmRuntimeConfig({});
  const sep = createPublicClient({ chain: viemSepolia, transport: http(SEP_RPC) });
  const fhevm = createFhevmClient({ publicClient: pub, chain: zamaBscTestnet, options: { keyVerification: { chain: zamaSepolia, client: sep } } });
  await fhevm.ready;
  console.log(`  protocol ${fhevm.protocolVersion.version}  tfhe ${fhevm.tfheVersion}  tkms ${fhevm.tkmsVersion}`);

  // --- encrypt inputs BEFORE opening the batch (relayer encryption takes ~10-20s each) -----
  // crossing at price 600: bids 120@620, 80@605, 100@650 (bid 300@590 does not cross)
  //                       asks 0.10@580, 0.15@600, 0.12@550 (ask 0.25@640 does not cross)
  const orders = [
    { isBuy: true, amount: 120n * Q, limit: 620_000_000n, tag: 'bid 120 @620' },
    { isBuy: true, amount: 80n * Q, limit: 605_000_000n, tag: 'bid 80 @605' },
    { isBuy: true, amount: 300n * Q, limit: 590_000_000n, tag: 'bid 300 @590 (no cross)' },
    { isBuy: true, amount: 100n * Q, limit: 650_000_000n, tag: 'bid 100 @650' },
    { isBuy: false, amount: 100_000n, limit: 580_000_000n, tag: 'ask 0.10 @580' },
    { isBuy: false, amount: 150_000n, limit: 600_000_000n, tag: 'ask 0.15 @600' },
    { isBuy: false, amount: 250_000n, limit: 640_000_000n, tag: 'ask 0.25 @640 (no cross)' },
    { isBuy: false, amount: 120_000n, limit: 550_000_000n, tag: 'ask 0.12 @550' },
  ];
  console.log('\n[5a] encrypting 8 order inputs (before opening the batch window) ...');
  const encs = [];
  for (let i = 0; i < orders.length; i++) {
    const o = orders[i];
    const enc = await fhevm.encryptValues({
      values: [
        { type: 'ebool', value: o.isBuy },
        { type: 'euint64', value: o.amount },
        { type: 'euint64', value: o.limit },
      ],
      contractAddress: veibatch,
      userAddress: account.address,
    });
    encs.push(enc);
    console.log(`    encrypted order ${i}: ${o.tag}`);
  }

  // --- open batch + submit the 8 pre-encrypted orders -------------------------
  console.log('\n[5b] openBatch + 8 submitOrder txs');
  const openR = await waitTx(await wallet.writeContract({ address: veibatch, abi: ART.VeilBatch.abi, functionName: 'openBatch', args: [], account }), 'openBatch');
  const opened = parseEventLogs({ abi: ART.VeilBatch.abi, logs: openR.logs, eventName: 'BatchOpened' })[0];
  const batchId = opened.args.batchId;
  const closesAt = opened.args.closesAt;
  console.log(`  batchId ${batchId} closesAt ${closesAt}`);
  for (let i = 0; i < orders.length; i++) {
    const enc = encs[i];
    await waitTx(
      await wallet.writeContract({
        address: veibatch, abi: ART.VeilBatch.abi, functionName: 'submitOrder',
        args: [enc.encryptedValues[0], enc.encryptedValues[1], enc.encryptedValues[2], enc.inputProof],
        account,
      }),
      `submit_${i}_${orders[i].tag.split(' ').join('_')}`,
    );
    console.log(`    order ${i}: ${orders[i].tag}`);
  }

  // --- wait for the batch window to close -----------------------------------
  console.log(`\n[6] waiting for closesAt ${closesAt} ...`);
  for (;;) {
    const blk = await pub.getBlock({ blockTag: 'latest' });
    if (BigInt(blk.timestamp) >= closesAt) break;
    await sleep(3000);
  }
  console.log(`  chain time ${(await pub.getBlock({ blockTag: 'latest' })).timestamp} >= closesAt ${closesAt}`);

  // --- close -> public decrypt -> reveal ------------------------------------
  console.log('\n[7] closeBatch -> public decrypt -> revealBatch');
  const closeR = await waitTx(await wallet.writeContract({ address: veibatch, abi: ART.VeilBatch.abi, functionName: 'closeBatch', args: [batchId], account }), 'closeBatch');
  const closed = parseEventLogs({ abi: ART.VeilBatch.abi, logs: closeR.logs, eventName: 'BatchClosed' })[0];
  console.log(`  clearingPrice ${closed.args.price}  handles ${closed.args.buyVolHandle.slice(0, 10)}… ${closed.args.sellVolQuoteHandle.slice(0, 10)}…`);

  const proof = await fhevm.decryptPublicValuesWithSignatures({
    encryptedValues: [closed.args.buyVolHandle, closed.args.sellVolQuoteHandle],
  });
  const [clearBuyVol, clearSellVolQuote] = proof.clearValues.map((v) => v.value);
  console.log(`  KMS public decrypt: buyVol=${clearBuyVol} sellVolQuote=${clearSellVolQuote}`);

  const revealR = await waitTx(
    await wallet.writeContract({
      address: veibatch, abi: ART.VeilBatch.abi, functionName: 'revealBatch',
      args: [batchId, proof.checkSignaturesArgs.abiEncodedCleartexts, proof.checkSignaturesArgs.decryptionProof],
      account,
    }),
    'revealBatch',
  );
  const revealed = parseEventLogs({ abi: ART.VeilBatch.abi, logs: revealR.logs, eventName: 'BatchRevealed' })[0];
  console.log(`  matched=${revealed.args.matchedQuote} buyRatio=${revealed.args.buyRatio} sellRatio=${revealed.args.sellRatio}`);
  out.results.aggregates = {
    buyVol: clearBuyVol.toString(),
    sellVolQuote: clearSellVolQuote.toString(),
    matchedQuote: revealed.args.matchedQuote.toString(),
    buyRatio: revealed.args.buyRatio.toString(),
    sellRatio: revealed.args.sellRatio.toString(),
  };

  // --- pass A / pass B ------------------------------------------------------
  console.log('\n[8] collect x8 then distribute x8, finishBatch');
  for (let i = 0; i < orders.length; i++) {
    await waitTx(await wallet.writeContract({ address: veibatch, abi: ART.VeilBatch.abi, functionName: 'collect', args: [batchId, i], account }), `collect_${i}`);
  }
  for (let i = 0; i < orders.length; i++) {
    await waitTx(await wallet.writeContract({ address: veibatch, abi: ART.VeilBatch.abi, functionName: 'distribute', args: [batchId, i], account }), `distribute_${i}`);
  }
  await waitTx(await wallet.writeContract({ address: veibatch, abi: ART.VeilBatch.abi, functionName: 'finishBatch', args: [batchId], account }), 'finishBatch');

  // --- decrypt balances + fills ---------------------------------------------
  console.log('\n[9] decrypt balances + per-order payouts (user decryption permits)');
  const transportKeyPair = await fhevm.generateTransportKeyPair();
  const signedPermit = await fhevm.signLegacyDecryptionPermit({
    contractAddresses: [CUSDC, cwbnb, veibatch],
    startTimestamp: Math.floor(Date.now() / 1000) - 120,
    durationSeconds: 86400,
    signerAddress: account.address,
    signer: { signTypedData: (d) => account.signTypedData(d) },
    transportKeyPair,
  });

  const cusdcHandle = await pub.readContract({ address: CUSDC, abi: wrapperAbi, functionName: 'confidentialBalanceOf', args: [account.address] });
  const cwbnbHandle = await pub.readContract({ address: cwbnb, abi: wrapperAbi, functionName: 'confidentialBalanceOf', args: [account.address] });
  const qv = await fhevm.decryptValues({ encryptedValues: [cusdcHandle], contractAddress: CUSDC, transportKeyPair, signedPermit });
  const bv = await fhevm.decryptValues({ encryptedValues: [cwbnbHandle], contractAddress: cwbnb, transportKeyPair, signedPermit });
  console.log(`  cUSDC balance: ${formatUnits(qv[0].value, 6)}   cWBNB balance: ${formatUnits(bv[0].value, 6)}`);

  const payouts = [];
  const handles = [];
  for (let i = 0; i < orders.length; i++) {
    const o = await pub.readContract({ address: veibatch, abi: ART.VeilBatch.abi, functionName: 'getOrder', args: [batchId, i] });
    handles.push(o.outQuote, o.outBase);
  }
  const dec = await fhevm.decryptValues({ encryptedValues: handles, contractAddress: veibatch, transportKeyPair, signedPermit });
  for (let i = 0; i < orders.length; i++) {
    payouts.push({
      index: i,
      order: orders[i].tag,
      outQuote: formatUnits(dec[2 * i].value, 6),
      outBase: formatUnits(dec[2 * i + 1].value, 6),
    });
  }
  console.log('  order payouts:', JSON.stringify(payouts, null, 1));
  out.results.orderPayouts = payouts;
  out.results.balancesAfterSettle = { cUSDC: formatUnits(qv[0].value, 6), cWBNB: formatUnits(bv[0].value, 6) };

  // --- sweep dust and confirm treasury credit -------------------------------
  console.log('\n[10] sweepDust + balance after sweep');
  await waitTx(await wallet.writeContract({ address: veibatch, abi: ART.VeilBatch.abi, functionName: 'sweepDust', args: [], account }), 'sweepDust');
  const cwbnbHandle2 = await pub.readContract({ address: cwbnb, abi: wrapperAbi, functionName: 'confidentialBalanceOf', args: [account.address] });
  const bv2 = await fhevm.decryptValues({ encryptedValues: [cwbnbHandle2], contractAddress: cwbnb, transportKeyPair, signedPermit });
  console.log(`  cWBNB balance after sweep: ${formatUnits(bv2[0].value, 6)}`);
  out.results.cWBNBAfterSweep = formatUnits(bv2[0].value, 6);

  const batch = await pub.readContract({ address: veibatch, abi: ART.VeilBatch.abi, functionName: 'getBatch', args: [batchId] });
  out.results.batchState = Number(batch.state);
  out.results.clearingPrice = batch.clearingPrice.toString();
  out.results.collected = Number(batch.collected);
  out.results.distributed = Number(batch.distributed);

  const tbnbEnd = await pub.getBalance({ address: account.address });
  out.results.tbnbSpent = formatUnits(tbnbStart - tbnbEnd, 18);
  out.timing = { batchId: batchId.toString(), closesAt: closesAt.toString(), finishedAt: new Date().toISOString() };

  fs.mkdirSync('docs', { recursive: true });
  fs.writeFileSync('docs/e2e-m2.json', JSON.stringify(out, null, 2));
  console.log(`\nDONE. tBNB spent ${out.results.tbnbSpent}; evidence written to docs/e2e-m2.json`);
}

try {
  await main();
  process.exit(0);
} catch (e) {
  console.error('\nERROR:', e.shortMessage ?? e.message);
  if (e.details) console.error('details:', e.details);
  if (e.cause) console.error('cause:', e.cause?.shortMessage ?? e.cause?.message ?? e.cause);
  if (e.cause?.data) console.error('data:', e.cause.data);
  process.exit(1);
}
