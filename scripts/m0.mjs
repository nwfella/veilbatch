#!/usr/bin/env node
// M0 platform proof for BSC testnet (chain 97):
//   status | mint | shield | deploy | increment | decrypt | all
// Uses @fhevm/sdk (viem) directly for encryption / user decryption on a live network —
// the Hardhat plugin's fhevm helpers only work on development networks.
import fs from 'node:fs';
import { createPublicClient, createWalletClient, http, parseAbi, parseEventLogs, formatUnits, formatEther, defineChain } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { bscTestnet as viemBscTestnet, sepolia as viemSepolia } from 'viem/chains';
import { bscTestnet as zamaBscTestnet, sepolia as zamaSepolia } from '@fhevm/sdk/chains';
import { createFhevmClient, setFhevmRuntimeConfig, hasFhevmRuntimeConfig } from '@fhevm/sdk/viem';

try {
  process.loadEnvFile('.env');
} catch {
  /* no .env */
}

const RPC = process.env.BSC_TESTNET_RPC_URL ?? 'https://bsc-testnet-rpc.publicnode.com';
const SEP_RPC = process.env.SEPOLIA_RPC_URL ?? 'https://ethereum-sepolia-rpc.publicnode.com';
const PK = process.env.BSC_TESTNET_PRIVATE_KEY;
if (!PK) {
  console.error('Missing BSC_TESTNET_PRIVATE_KEY in .env');
  process.exit(1);
}

const ADDR = {
  usdc: '0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC',
  cusdc: '0xbD875FBC6048461f703691793049Da082CeF9e78',
  registry: '0x84c5B9669b1BA109D31096c64AFEF1473Ac4Db43',
};
const EXPLORER = 'https://testnet.bscscan.com';

const STATE_PATH = 'deployments/m0.json';
const readState = () => {
  try {
    return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
  } catch {
    return {};
  }
};
const writeState = (s) => {
  fs.mkdirSync('deployments', { recursive: true });
  fs.writeFileSync(STATE_PATH, JSON.stringify(s, null, 2));
};

const chain = defineChain({ ...viemBscTestnet, rpcUrls: { default: { http: [RPC] } } });
const account = privateKeyToAccount(PK);
const pub = createPublicClient({ chain, transport: http(RPC) });
const wallet = createWalletClient({ account, chain, transport: http(RPC) });

const erc20Abi = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function mint(address to, uint256 amount)',
]);
const wrapperAbi = parseAbi([
  'function wrap(address to, uint256 amount)',
  'function confidentialBalanceOf(address) view returns (bytes32)',
  'event Wrap(address indexed to, uint256 roundedAmount, bytes32 encryptedWrappedAmount)',
]);
const counterAbi = parseAbi([
  'function getCount() view returns (bytes32)',
  'function increment(bytes32 inputEuint32, bytes inputProof)',
]);

async function waitTx(hash, label) {
  const r = await pub.waitForTransactionReceipt({ hash });
  console.log(`${label}: ${r.status}  gasUsed=${r.gasUsed}  block=${r.blockNumber}\n  ${EXPLORER}/tx/${hash}`);
  if (r.status !== 'success') throw new Error(`${label} reverted`);
  return r;
}

async function getFhevm() {
  // The SDK refuses to build a client until a runtime config is set (the Hardhat plugin does this for you).
  if (!hasFhevmRuntimeConfig()) setFhevmRuntimeConfig({});
  // BSC testnet has no KMSGeneration contract of its own: key material is verified
  // against the KMSGeneration contract recorded on Sepolia (same testnet KMS).
  const sep = createPublicClient({ chain: viemSepolia, transport: http(SEP_RPC) });
  const fhevm = createFhevmClient({
    publicClient: pub,
    chain: zamaBscTestnet,
    options: { keyVerification: { chain: zamaSepolia, client: sep } },
  });
  await fhevm.ready;
  return fhevm;
}

async function decryptHandle(fhevm, contractAddress, handle) {
  const transportKeyPair = await fhevm.generateTransportKeyPair();
  const signedPermit = await fhevm.signLegacyDecryptionPermit({
    contractAddresses: [contractAddress],
    startTimestamp: Math.floor(Date.now() / 1000) - 120,
    durationSeconds: 86400, // SDK requires a whole number of days
    signerAddress: account.address,
    signer: { signTypedData: (data) => account.signTypedData(data) },
    transportKeyPair,
  });
  const values = await fhevm.decryptValues({
    encryptedValues: [handle],
    contractAddress,
    transportKeyPair,
    signedPermit,
  });
  return values[0];
}

async function cmdStatus() {
  const state = readState();
  const tbnb = await pub.getBalance({ address: account.address });
  const usdc = await pub.readContract({ address: ADDR.usdc, abi: erc20Abi, functionName: 'balanceOf', args: [account.address] });
  let cHandle;
  try {
    cHandle = await pub.readContract({ address: ADDR.cusdc, abi: wrapperAbi, functionName: 'confidentialBalanceOf', args: [account.address] });
  } catch (e) {
    cHandle = `(read failed: ${e.shortMessage ?? e.message})`;
  }
  console.log(JSON.stringify({
    network: 'BSC testnet (chain 97)',
    throwawayAddress: account.address,
    tBNB: formatEther(tbnb),
    USDCMock: formatUnits(usdc, 6),
    cUSDC_balance_handle: cHandle,
    counter: state.counter ?? null,
    txs: state.txs ?? {},
  }, null, 2));
  if (tbnb === 0n) {
    console.log('\n>> No tBNB yet. Fund this address from a faucet (see docs/FAUCET.md), then re-run: node scripts/m0.mjs all');
  }
}

async function cmdMint(amountWhole = 10000) {
  const hash = await wallet.writeContract({
    address: ADDR.usdc, abi: erc20Abi, functionName: 'mint', args: [account.address, BigInt(amountWhole) * 1_000_000n],
  });
  await waitTx(hash, `mint ${amountWhole} USDCMock`);
  const s = readState(); s.txs = { ...(s.txs ?? {}), mint: hash }; writeState(s);
}

async function cmdShield(amountWhole = 1000) {
  const amount = BigInt(amountWhole) * 1_000_000n;
  const allowance = await pub.readContract({ address: ADDR.usdc, abi: erc20Abi, functionName: 'allowance', args: [account.address, ADDR.cusdc] });
  if (allowance < amount) {
    const h = await wallet.writeContract({ address: ADDR.usdc, abi: erc20Abi, functionName: 'approve', args: [ADDR.cusdc, amount] });
    await waitTx(h, `approve ${amountWhole} USDCMock -> cUSDCMock wrapper`);
  }
  const hash = await wallet.writeContract({ address: ADDR.cusdc, abi: wrapperAbi, functionName: 'wrap', args: [account.address, amount] });
  const r = await waitTx(hash, `wrap ${amountWhole} USDCMock -> cUSDCMock`);
  const evs = parseEventLogs({ abi: wrapperAbi, logs: r.logs });
  const w = evs.find((e) => e.eventName === 'Wrap');
  console.log('  Wrap event:', w ? `to=${w.args.to} roundedAmount=${w.args.roundedAmount} handle=${w.args.encryptedWrappedAmount}` : '(not decoded)');
  const s = readState(); s.txs = { ...(s.txs ?? {}), shield: hash }; writeState(s);
  const cHandle = await pub.readContract({ address: ADDR.cusdc, abi: wrapperAbi, functionName: 'confidentialBalanceOf', args: [account.address] });
  console.log('  cUSDC balance handle:', cHandle);
  try {
    const fhevm = await getFhevm();
    const v = await decryptHandle(fhevm, ADDR.cusdc, cHandle);
    console.log('  cUSDC balance (user-decrypted):', v.value, '(type', v.type + ')');
  } catch (e) {
    console.log('  cUSDC balance user-decryption failed:', e.shortMessage ?? e.message);
  }
}

async function cmdDeploy() {
  const art = JSON.parse(fs.readFileSync('artifacts/contracts/FHECounter.sol/FHECounter.json', 'utf8'));
  const hash = await wallet.deployContract({ abi: art.abi, bytecode: art.bytecode, args: [] });
  const r = await waitTx(hash, 'deploy FHECounter');
  const s = readState(); s.counter = r.contractAddress; s.txs = { ...(s.txs ?? {}), deploy: hash }; writeState(s);
  console.log('  FHECounter:', r.contractAddress);
}

async function cmdIncrement(value = 7) {
  const state = readState();
  if (!state.counter) throw new Error('No counter deployed — run: node scripts/m0.mjs deploy');
  const fhevm = await getFhevm();
  console.log('  encrypting euint32', value, 'for', state.counter, '...');
  const { encryptedValues, inputProof } = await fhevm.encryptValues({
    values: [{ type: 'euint32', value: BigInt(value) }],
    contractAddress: state.counter,
    userAddress: account.address,
  });
  const hash = await wallet.writeContract({
    address: state.counter, abi: counterAbi, functionName: 'increment', args: [encryptedValues[0], inputProof],
  });
  await waitTx(hash, `increment(${value}) [encrypted]`);
  const s = readState(); s.txs = { ...(s.txs ?? {}), increment: hash }; writeState(s);
}

async function cmdCbalance() {
  const cHandle = await pub.readContract({ address: ADDR.cusdc, abi: wrapperAbi, functionName: 'confidentialBalanceOf', args: [account.address] });
  console.log('  cUSDC balance handle:', cHandle);
  const fhevm = await getFhevm();
  const v = await decryptHandle(fhevm, ADDR.cusdc, cHandle);
  console.log('  cUSDC balance (6dp, user-decrypted):', formatUnits(v.value, 6), 'cUSDC  [raw', v.value + ']');
}

async function cmdDecrypt() {
  const state = readState();
  if (!state.counter) throw new Error('No counter deployed');
  const handle = await pub.readContract({ address: state.counter, abi: counterAbi, functionName: 'getCount' });
  console.log('  on-chain handle:', handle);
  const fhevm = await getFhevm();
  const v = await decryptHandle(fhevm, state.counter, handle);
  console.log('  decrypted count:', v.value, '(type', v.type + ')');
}

const [cmd = 'status', arg1] = process.argv.slice(2);
const n = arg1 !== undefined ? Number(arg1) : undefined;
try {
  if (cmd === 'status') await cmdStatus();
  else if (cmd === 'mint') await cmdMint(n ?? 10000);
  else if (cmd === 'shield') await cmdShield(n ?? 1000);
  else if (cmd === 'deploy') await cmdDeploy();
  else if (cmd === 'increment') await cmdIncrement(n ?? 7);
  else if (cmd === 'decrypt') await cmdDecrypt();
  else if (cmd === 'cbalance') await cmdCbalance();
  else if (cmd === 'all') {
    await cmdStatus();
    const tbnb = await pub.getBalance({ address: account.address });
    if (tbnb === 0n) { console.log('Cannot continue: zero tBNB.'); process.exit(2); }
    await cmdMint(10000);
    await cmdShield(1000);
    await cmdDeploy();
    await cmdIncrement(7);
    await cmdDecrypt();
    await cmdStatus();
  } else {
    console.log('usage: node scripts/m0.mjs [status|mint [n]|shield [n]|deploy|increment [v]|decrypt|all]');
  }
} catch (e) {
  console.error('\nERROR:', e.shortMessage ?? e.message);
  if (e.cause) console.error('cause:', e.cause?.shortMessage ?? e.cause?.message ?? e.cause);
  process.exit(1);
}
// The FHEVM SDK keeps worker threads/WASM runtimes alive; exit explicitly when the command is done.
process.exit(0);
