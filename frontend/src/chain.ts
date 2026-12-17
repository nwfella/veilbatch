import { createPublicClient, defineChain, http } from 'viem';
import { CHAIN_ID, EXPLORER, RPC_URL } from './config';

export const bscTestnet = defineChain({
  id: CHAIN_ID,
  name: 'BNB Smart Chain Testnet',
  nativeCurrency: { name: 'tBNB', symbol: 'tBNB', decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
  blockExplorers: { default: { name: 'BscScan (testnet)', url: EXPLORER } },
  testnet: true,
});

export const publicClient = createPublicClient({
  chain: bscTestnet,
  transport: http(RPC_URL),
});
