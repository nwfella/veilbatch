import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createWalletClient, custom, http, type WalletClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { bscTestnet } from './chain';
import { CHAIN_HEX, EXPLORER, RPC_URL } from './config';

/* eslint-disable @typescript-eslint/no-explicit-any */
type EthereumProvider = {
  request(args: { method: string; params?: unknown[] | object }): Promise<any>;
  on?(event: string, handler: (...args: any[]) => void): void;
  removeListener?(event: string, handler: (...args: any[]) => void): void;
};

function getEthereum(): EthereumProvider | undefined {
  const eth = (window as any).ethereum as EthereumProvider | undefined;
  return eth && typeof eth.request === 'function' ? eth : undefined;
}

// Dev-only burner: enabled ONLY when the Vite dev server runs with VITE_DEV_BURNER_KEY in
// frontend/.env.local (git-ignored). import.meta.env.DEV is false in `vite build`, so the key is
// never read or bundled into a production build.
const DEV_BURNER_KEY = import.meta.env.DEV ? import.meta.env.VITE_DEV_BURNER_KEY : undefined;
const burnerAccount = DEV_BURNER_KEY ? privateKeyToAccount(DEV_BURNER_KEY as `0x${string}`) : null;

export type WalletKind = 'injected' | 'burner';

export interface WalletContextValue {
  address?: `0x${string}`;
  kind?: WalletKind;
  chainId?: number;
  chainOk: boolean;
  connecting: boolean;
  error?: string;
  burnerAvailable: boolean;
  burnerAddress?: `0x${string}`;
  connectInjected: () => Promise<void>;
  connectBurner: () => void;
  disconnect: () => void;
  switchChain: () => Promise<void>;
  getWalletClient: () => Promise<WalletClient>;
  signTypedData: (d: any) => Promise<`0x${string}`>;
}

const WalletContext = createContext<WalletContextValue | null>(null);

export function WalletProvider({ children }: { children: ReactNode }) {
  const [address, setAddress] = useState<`0x${string}` | undefined>();
  const [kind, setKind] = useState<WalletKind | undefined>();
  const [chainId, setChainId] = useState<number | undefined>();
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const kindRef = useRef<WalletKind | undefined>(undefined);
  kindRef.current = kind;

  const connectInjected = useCallback(async () => {
    const eth = getEthereum();
    if (!eth) {
      setError('No EIP-1193 wallet found in this browser. Install MetaMask / Trust Wallet, or use the dev burner on a local build.');
      return;
    }
    setConnecting(true);
    setError(undefined);
    try {
      const accounts = (await eth.request({ method: 'eth_requestAccounts' })) as string[];
      if (!accounts?.[0]) throw new Error('No account authorised');
      const ch = (await eth.request({ method: 'eth_chainId' })) as string;
      setAddress(accounts[0] as `0x${string}`);
      setKind('injected');
      setChainId(parseInt(ch, 16));
    } catch (e: any) {
      setError(e?.message ?? 'Wallet connection rejected');
    } finally {
      setConnecting(false);
    }
  }, []);

  const connectBurner = useCallback(() => {
    if (!burnerAccount) return;
    setAddress(burnerAccount.address);
    setKind('burner');
    setChainId(bscTestnet.id);
    setError(undefined);
  }, []);

  const disconnect = useCallback(() => {
    setAddress(undefined);
    setKind(undefined);
    setChainId(undefined);
  }, []);

  const switchChain = useCallback(async () => {
    const eth = getEthereum();
    if (!eth) return;
    setError(undefined);
    try {
      await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: CHAIN_HEX }] });
      setChainId(bscTestnet.id);
    } catch (e: any) {
      if (e?.code === 4902 || e?.code === -32603) {
        try {
          await eth.request({
            method: 'wallet_addEthereumChain',
            params: [
              {
                chainId: CHAIN_HEX,
                chainName: 'BNB Smart Chain Testnet',
                nativeCurrency: { name: 'tBNB', symbol: 'tBNB', decimals: 18 },
                rpcUrls: [RPC_URL],
                blockExplorerUrls: [EXPLORER],
              },
            ],
          });
          setChainId(bscTestnet.id);
        } catch (e2: any) {
          setError(e2?.message ?? 'Could not add BNB testnet to your wallet');
        }
      } else {
        setError(e?.message ?? 'Could not switch network');
      }
    }
  }, []);

  // Auto-connect: dev burner when ?burner is present, else a previously authorised injected account.
  useEffect(() => {
    if (burnerAccount && new URLSearchParams(window.location.search).has('burner')) {
      connectBurner();
      return;
    }
    const eth = getEthereum();
    if (!eth) return;
    let alive = true;
    (async () => {
      try {
        const accounts = (await eth.request({ method: 'eth_accounts' })) as string[];
        if (alive && accounts?.[0]) {
          const ch = (await eth.request({ method: 'eth_chainId' })) as string;
          setAddress(accounts[0] as `0x${string}`);
          setKind('injected');
          setChainId(parseInt(ch, 16));
        }
      } catch {
        /* not authorised yet */
      }
    })();
    const onAccounts = (accs: string[]) => {
      if (!accs || accs.length === 0) {
        if (kindRef.current === 'injected') disconnect();
      } else if (kindRef.current === 'injected') {
        setAddress(accs[0] as `0x${string}`);
      }
    };
    const onChain = (ch: string) => {
      if (kindRef.current === 'injected') setChainId(parseInt(ch, 16));
    };
    eth.on?.('accountsChanged', onAccounts);
    eth.on?.('chainChanged', onChain);
    return () => {
      alive = false;
      eth.removeListener?.('accountsChanged', onAccounts);
      eth.removeListener?.('chainChanged', onChain);
    };
  }, [connectBurner, disconnect]);

  const getWalletClient = useCallback(async (): Promise<WalletClient> => {
    if (kind === 'burner' && burnerAccount) {
      return createWalletClient({ account: burnerAccount, chain: bscTestnet, transport: http(RPC_URL) });
    }
    if (kind === 'injected' && address) {
      const eth = getEthereum();
      if (!eth) throw new Error('Wallet provider disappeared — reconnect');
      return createWalletClient({ account: address, chain: bscTestnet, transport: custom(eth as any) });
    }
    throw new Error('Connect a wallet first');
  }, [kind, address]);

  const signTypedData = useCallback(
    async (d: any): Promise<`0x${string}`> => {
      if (kind === 'burner' && burnerAccount) {
        return burnerAccount.signTypedData(d);
      }
      const wc = await getWalletClient();
      return wc.signTypedData({
        account: address as `0x${string}`,
        domain: d.domain,
        types: d.types,
        primaryType: d.primaryType,
        message: d.message,
      } as any) as Promise<`0x${string}`>;
    },
    [kind, address, getWalletClient],
  );

  const value = useMemo<WalletContextValue>(
    () => ({
      address,
      kind,
      chainId,
      chainOk: kind === 'burner' ? true : chainId === bscTestnet.id,
      connecting,
      error,
      burnerAvailable: !!burnerAccount,
      burnerAddress: burnerAccount?.address,
      connectInjected,
      connectBurner,
      disconnect,
      switchChain,
      getWalletClient,
      signTypedData,
    }),
    [address, kind, chainId, connecting, error, connectInjected, connectBurner, disconnect, switchChain, getWalletClient, signTypedData],
  );

  return <WalletContext.Provider value={value}>{children}</WalletContext.Provider>;
}

export function useWallet(): WalletContextValue {
  const ctx = useContext(WalletContext);
  if (!ctx) throw new Error('useWallet must be used inside <WalletProvider>');
  return ctx;
}
