#!/usr/bin/env node
// M3: deploy the frontend-facing instance on BSC testnet (chain 97)
//   - MockOracle(600 USDC/WBNB, 30-day staleness)
//   - VeilBatch(quote = registry cUSDCMock, base = existing ConfWrapper cWBNB, 120 s batches, 8 orders, 1800 s reveal timeout)
//   - openBatch() so the board has a live batch immediately
//   - copy ABIs into frontend/src/abi/, write docs/frontend-deploy.json
import fs from 'node:fs';
import path from 'node:path';
import { createPublicClient, createWalletClient, http, parseAbi, parseEventLogs, formatUnits, defineChain } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { bscTestnet as viemBscTestnet } from 'viem/chains';

try { process.loadEnvFile('.env'); } catch {}

const RPC = process.env.BSC_TESTNET_RPC_URL ?? 'https://bsc-testnet-rpc.publicnode.com';
const PK = process.env.BSC_TESTNET_PRIVATE_KEY;
if (!PK) { console.error('missing BSC_TESTNET_PRIVATE_KEY'); process.exit(1); }

const Q = 1_000_000n;
const CUSDC = '0xbD875FBC6048461f703691793049Da082CeF9e78';
const CWBNB = '0xa7aab1578067d358488c30a1437dc9988744ed4c';
const MWBNB = '0xf916397a3bf5aefac292d4751d342a2c5bc542c5';
const USDC_MOCK = '0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC';
const EXPLORER = 'https://testnet.bscscan.com';
const BATCH_DURATION = 600n; // 10 min → aligns with the */10 keeper cron (settle previous, open next)
const MAX_ORDERS = 8;
const REVEAL_TIMEOUT = 1800n;
const ORACLE_PRICE = 600_000_000n;
const ORACLE_STALENESS = 2_592_000n; // 30 days

const chain = defineChain({ ...viemBscTestnet, rpcUrls: { default: { http: [RPC] } } });
const account = privateKeyToAccount(PK);
const pub = createPublicClient({ chain, transport: http(RPC) });
const wallet = createWalletClient({ account, chain, transport: http(RPC) });

const art = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const ART = {
  MockOracle: art('artifacts/contracts/MockOracle.sol/MockOracle.json'),
  VeilBatch: art('artifacts/contracts/VeilBatch.sol/VeilBatch.json'),
};

async function waitTx(hash, label) {
  const r = await pub.waitForTransactionReceipt({ hash });
  console.log(`  ${label}: ${r.status} gas=${r.gasUsed} ${EXPLORER}/tx/${hash}`);
  if (r.status !== 'success') throw new Error(`${label} reverted`);
  return r;
}
async function deploy(label, a, args) {
  const hash = await wallet.deployContract({ abi: a.abi, bytecode: a.bytecode, args, account });
  const r = await pub.waitForTransactionReceipt({ hash });
  console.log(`  deploy ${label}: ${r.status} gas=${r.gasUsed} -> ${r.contractAddress}`);
  if (r.status !== 'success' || !r.contractAddress) throw new Error(`deploy ${label} failed`);
  return { address: r.contractAddress, tx: hash, gas: Number(r.gasUsed) };
}

async function main() {
  const tbnbStart = await pub.getBalance({ address: account.address });
  console.log(`deployer ${account.address}  tBNB ${formatUnits(tbnbStart, 18)}`);

  const oracle = await deploy('MockOracle', ART.MockOracle, [ORACLE_PRICE, ORACLE_STALENESS]);
  const veibatch = await deploy('VeilBatch', ART.VeilBatch, [
    CUSDC, CWBNB, oracle.address, account.address, BATCH_DURATION, MAX_ORDERS, REVEAL_TIMEOUT,
  ]);

  const openR = await waitTx(
    await wallet.writeContract({ address: veibatch.address, abi: ART.VeilBatch.abi, functionName: 'openBatch', args: [], account }),
    'openBatch',
  );
  const opened = parseEventLogs({ abi: ART.VeilBatch.abi, logs: openR.logs, eventName: 'BatchOpened' })[0];

  // ABIs for the frontend
  fs.mkdirSync('frontend/src/abi', { recursive: true });
  fs.writeFileSync('frontend/src/abi/veilbatch.json', JSON.stringify(ART.VeilBatch.abi, null, 1));
  const wrappers = {
    erc20: parseAbi([
      'function name() view returns (string)', 'function symbol() view returns (string)',
      'function decimals() view returns (uint8)', 'function balanceOf(address) view returns (uint256)',
      'function allowance(address owner, address spender) view returns (uint256)',
      'function approve(address spender, uint256 amount) returns (bool)',
      'function mint(address to, uint256 amount)',
    ]),
    wrapper: parseAbi([
      'function wrap(address to, uint256 amount)',
      'function confidentialBalanceOf(address account) view returns (bytes32)',
      'function setOperator(address operator, uint48 until)',
      'function isOperator(address holder, address spender) view returns (bool)',
      'function underlying() view returns (address)',
      'function rate() view returns (uint256)',
      'function decimals() view returns (uint8)',
    ]),
    oracle: parseAbi([
      'function readPriceTicks() view returns (uint64)',
      'function latest() view returns (uint64 price, uint256 updatedAt)',
      'function maxStaleness() view returns (uint256)',
    ]),
  };
  fs.writeFileSync('frontend/src/abi/erc20.json', JSON.stringify(wrappers.erc20, null, 1));
  fs.writeFileSync('frontend/src/abi/wrapper.json', JSON.stringify(wrappers.wrapper, null, 1));
  fs.writeFileSync('frontend/src/abi/oracle.json', JSON.stringify(wrappers.oracle, null, 1));

  const tbnbEnd = await pub.getBalance({ address: account.address });
  const info = {
    network: 'bsc-testnet', chainId: 97, rpc: RPC, explorer: EXPLORER,
    deployedAt: new Date().toISOString(), deployer: account.address,
    quoteToken: CUSDC, baseToken: CWBNB, mockWbnb: MWBNB,
    oracle: oracle.address, veilbatch: veibatch.address,
    batchDuration: Number(BATCH_DURATION), maxOrders: MAX_ORDERS, revealTimeout: Number(REVEAL_TIMEOUT),
    oraclePrice: ORACLE_PRICE.toString(), oracleStaleness: ORACLE_STALENESS.toString(),
    deployBlock: Number(openR.blockNumber),
    batchId: opened.args.batchId.toString(),
    closesAt: opened.args.closesAt.toString(),
    txs: { oracle: oracle.tx, veilbatch: veibatch.tx, openBatch: openR.transactionHash },
    gas: { oracle: oracle.gas, veilbatch: veibatch.gas, openBatch: Number(openR.gasUsed) },
    tbnbSpent: formatUnits(tbnbStart - tbnbEnd, 18),
    tbnbRemaining: formatUnits(tbnbEnd, 18),
  };
  fs.mkdirSync('docs', { recursive: true });
  fs.writeFileSync('docs/frontend-deploy.json', JSON.stringify(info, null, 2));
  // single source of truth for the frontend (imported by src/config.ts)
  fs.writeFileSync(
    'frontend/src/deployment.json',
    JSON.stringify(
      {
        chainId: 97,
        veilbatch: veibatch.address,
        oracle: oracle.address,
        quoteToken: CUSDC,
        baseToken: CWBNB,
        usdcMock: USDC_MOCK,
        mockWbnb: MWBNB,
        deployBlock: Number(openR.blockNumber),
        batchDuration: Number(BATCH_DURATION),
        maxOrders: MAX_ORDERS,
        revealTimeout: Number(REVEAL_TIMEOUT),
        deployedAt: info.deployedAt,
      },
      null,
      2,
    ) + '\n',
  );
  console.log(JSON.stringify(info, null, 2));
}

try { await main(); process.exit(0); } catch (e) {
  console.error('ERROR:', e.shortMessage ?? e.message);
  if (e.cause) console.error('cause:', e.cause?.shortMessage ?? e.cause?.message ?? e.cause);
  process.exit(1);
}
