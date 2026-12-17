// FHEVM SDK client for the browser: encrypt inputs, user-decrypt handles, public-decrypt aggregates.
// The SDK + TFHE WASM is dynamically imported on first use so the board paints fast.

let fhevmPromise: Promise<any> | null = null;

export function getFhevm(): Promise<any> {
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
      const { createPublicClient, http } = viem;
      if (!hasFhevmRuntimeConfig()) setFhevmRuntimeConfig({});
      // Chain 97 has no KMSGeneration of its own — verify the FHE key/CRS against Sepolia.
      const sep = createPublicClient({
        chain: viemChains.sepolia,
        transport: http(import.meta.env.VITE_SEPOLIA_RPC_URL ?? 'https://ethereum-sepolia-rpc.publicnode.com'),
      });
      const { publicClient } = await import('./chain');
      const client = createFhevmClient({
        publicClient,
        chain: zamaBscTestnet,
        options: { keyVerification: { chain: zamaSepolia, client: sep } },
      });
      await client.ready;
      return client;
    })();
    // If the handshake fails once, allow a retry on the next call.
    fhevmPromise.catch(() => {
      fhevmPromise = null;
    });
  }
  return fhevmPromise;
}
