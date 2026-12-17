// Shared helpers for the VeilBatch keeper + tape bots (BSC testnet, chain 97).
// Addresses come from frontend/src/deployment.json (written by scripts/m3-deploy.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createWalletClient, defineChain, http, parseAbi } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
try {
  process.loadEnvFile(path.join(ROOT, '.env'));
} catch {
  /* no .env (CI provides env vars) */
}

export const RPC = process.env.RPC_URL ?? process.env.BSC_TESTNET_RPC_URL ?? 'https://bsc-testnet-rpc.publicnode.com';
export const EXPLORER = 'https://testnet.bscscan.com';
export const Q = 1_000_000n;

const DEPLOYMENT = JSON.parse(fs.readFileSync(path.join(ROOT, 'frontend/src/deployment.json'), 'utf8'));

export const ADDR = {
  veilbatch: process.env.VEILBATCH ?? DEPLOYMENT.veilbatch,
  oracle: DEPLOYMENT.oracle,
  cusdc: DEPLOYMENT.quoteToken,
  cwbnb: DEPLOYMENT.baseToken,
  usdc: DEPLOYMENT.usdcMock,
  mwbnb: DEPLOYMENT.mockWbnb,
};

export const veilbatchAbi = JSON.parse(fs.readFileSync(path.join(ROOT, 'frontend/src/abi/veilbatch.json'), 'utf8'));

export const erc20Abi = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function mint(address to, uint256 amount)',
]);

export const wrapperAbi = parseAbi([
  'function wrap(address to, uint256 amount)',
  'function confidentialBalanceOf(address account) view returns (bytes32)',
  'function setOperator(address operator, uint48 until)',
  'function isOperator(address holder, address spender) view returns (bool)',
]);

export const oracleAbi = parseAbi([
  'function readPriceTicks() view returns (uint64)',
  'function latest() view returns (uint64 price, uint256 updatedAt)',
]);

export const chain = defineChain({
  id: 97,
  name: 'BNB Smart Chain Testnet',
  nativeCurrency: { name: 'tBNB', symbol: 'tBNB', decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
  blockExplorers: { default: { name: 'BscScan (testnet)', url: EXPLORER } },
  testnet: true,
});

export const pub = createPublicClient({ chain, transport: http(RPC) });

export function walletFor(pk) {
  const account = privateKeyToAccount(pk);
  const wallet = createWalletClient({ account, chain, transport: http(RPC) });
  return { account, wallet };
}

export async function waitTx(hash, label) {
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`${label} reverted (${hash})`);
  return { hash, gasUsed: Number(receipt.gasUsed), receipt };
}

export async function readVB(functionName, args = []) {
  return pub.readContract({ address: ADDR.veilbatch, abi: veilbatchAbi, functionName, args });
}

export async function nowSec() {
  const b = await pub.getBlock({ blockTag: 'latest' });
  return Number(b.timestamp);
}

export function appendJsonl(file, obj) {
  const p = path.isAbsolute(file) ? file : path.join(ROOT, file);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.appendFileSync(p, JSON.stringify(obj) + '\n');
  return p;
}

export function arg(name, dflt) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return dflt;
  const v = process.argv[i + 1];
  return v === undefined || String(v).startsWith('--') ? true : v;
}

export const BATCH_STATES = ['None', 'Open', 'Closed', 'Settling', 'Settled', 'Aborted'];

let fhevmPromise = null;
/** Lazy FHEVM SDK client for the node relayer path (public decrypt + encrypt). */
export function getFhevm() {
  if (!fhevmPromise) {
    fhevmPromise = (async () => {
      const [sdk, zamaChains, viem, viemChains] = await Promise.all([
        import('@fhevm/sdk/viem'),
        import('@fhevm/sdk/chains'),
        import('viem'),
        import('viem/chains'),
      ]);
      const { createFhevmClient, hasFhevmRuntimeConfig, setFhevmRuntimeConfig } = sdk;
      const { bscTestnet: zamaBscTestnet, sepolia: zamaSepolia } = zamaChains;
      if (!hasFhevmRuntimeConfig()) setFhevmRuntimeConfig({});
      const sep = viem.createPublicClient({
        chain: viemChains.sepolia,
        transport: viem.http(process.env.SEPOLIA_RPC_URL ?? 'https://ethereum-sepolia-rpc.publicnode.com'),
      });
      const client = createFhevmClient({
        publicClient: pub,
        chain: zamaBscTestnet,
        options: { keyVerification: { chain: zamaSepolia, client: sep } },
      });
      await client.ready;
      return client;
    })();
  }
  return fhevmPromise;
}
