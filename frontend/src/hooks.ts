import { useEffect, useRef, useState } from 'react';
import { publicClient } from './chain';
import { DEPLOY_BLOCK, ORACLE, VEILBATCH } from './config';
import { erc20Abi, oracleAbi, veilbatchAbi, wrapperAbi } from './abi';
import { EV } from './events';

export interface BatchT {
  openedAt: bigint;
  closesAt: bigint;
  state: number;
  orderCount: number;
  collected: number;
  distributed: number;
  clearingPrice: bigint;
  buyRatio: bigint;
  sellRatio: bigint;
  encBuyVol: `0x${string}`;
  encSellVolBase: `0x${string}`;
  encSellVolQuote: `0x${string}`;
}

export interface OrderT {
  trader: `0x${string}`;
  isBuy: `0x${string}`;
  amount: `0x${string}`;
  limitPrice: `0x${string}`;
  crosses: `0x${string}`;
  cancelled: boolean;
  collected: boolean;
  distributed: boolean;
  quoteRecv: `0x${string}`;
  baseRecv: `0x${string}`;
  outQuote: `0x${string}`;
  outBase: `0x${string}`;
}

export interface BatchView {
  id: bigint;
  batch: BatchT;
  orders: OrderT[];
}

export interface CurrentView extends BatchView {
  paused: boolean;
  maxOrders: number;
}

export interface RevealT {
  batchId: bigint;
  buyVol: bigint;
  sellVolQuote: bigint;
  matchedQuote: bigint;
  buyRatio: bigint;
  sellRatio: bigint;
}

export interface OrderLog {
  batchId: bigint;
  index: number;
  trader: `0x${string}`;
  sideHandle: `0x${string}`;
  amountHandle: `0x${string}`;
  limitHandle: `0x${string}`;
  txHash: `0x${string}`;
  blockNumber: bigint;
}

export async function readVB<T>(functionName: string, args: readonly unknown[] = []): Promise<T> {
  return (await publicClient.readContract({ address: VEILBATCH, abi: veilbatchAbi, functionName, args } as never)) as T;
}

export async function readBatchHeader(id: bigint): Promise<BatchT> {
  return readVB<BatchT>('getBatch', [id]);
}

export async function readBatchView(id: bigint): Promise<BatchView> {
  const batch = await readBatchHeader(id);
  const orders: OrderT[] = [];
  for (let i = 0; i < batch.orderCount; i++) orders.push(await readVB<OrderT>('getOrder', [id, i]));
  return { id, batch, orders };
}

export async function readCurrentBatch(): Promise<CurrentView | null> {
  const cid = await readVB<bigint>('currentBatchId');
  if (cid === 0n) return null;
  const [view, paused, maxOrders] = await Promise.all([
    readBatchView(cid),
    readVB<boolean>('paused'),
    readVB<number>('maxOrders'),
  ]);
  return { ...view, paused, maxOrders };
}

export async function readReveals(): Promise<Record<string, RevealT>> {
  const logs = await publicClient.getLogs({
    address: VEILBATCH,
    event: EV.BatchRevealed,
    fromBlock: DEPLOY_BLOCK,
    toBlock: 'latest',
  });
  const out: Record<string, RevealT> = {};
  for (const l of logs) {
    const a = l.args as unknown as RevealT;
    out[String(a.batchId)] = {
      batchId: a.batchId,
      buyVol: a.buyVol,
      sellVolQuote: a.sellVolQuote,
      matchedQuote: a.matchedQuote,
      buyRatio: a.buyRatio,
      sellRatio: a.sellRatio,
    };
  }
  return out;
}

export async function readOrderLogs(batchId?: bigint, trader?: `0x${string}`): Promise<OrderLog[]> {
  const args: Record<string, unknown> = {};
  if (batchId !== undefined) args.batchId = batchId;
  if (trader !== undefined) args.trader = trader;
  const logs = (await publicClient.getLogs({
    address: VEILBATCH,
    event: EV.OrderSubmitted,
    args: args as never,
    fromBlock: DEPLOY_BLOCK,
    toBlock: 'latest',
  })) as unknown as {
    args: { batchId: bigint; index: number; trader: `0x${string}`; sideHandle: `0x${string}`; amountHandle: `0x${string}`; limitHandle: `0x${string}` };
    transactionHash: `0x${string}`;
    blockNumber: bigint;
  }[];
  return logs.map((l) => ({
    batchId: l.args.batchId,
    index: Number(l.args.index),
    trader: l.args.trader,
    sideHandle: l.args.sideHandle,
    amountHandle: l.args.amountHandle,
    limitHandle: l.args.limitHandle,
    txHash: l.transactionHash,
    blockNumber: l.blockNumber,
  }));
}

export async function readOracle(): Promise<{ price: bigint; updatedAt: bigint }> {
  const r = (await publicClient.readContract({
    address: ORACLE,
    abi: oracleAbi,
    functionName: 'latest',
    args: [],
  } as never)) as [bigint, bigint];
  return { price: r[0], updatedAt: r[1] };
}

export async function readErc20Balance(token: `0x${string}`, owner: `0x${string}`): Promise<bigint> {
  return (await publicClient.readContract({
    address: token,
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: [owner],
  } as never)) as bigint;
}

export async function readAllowance(token: `0x${string}`, owner: `0x${string}`, spender: `0x${string}`): Promise<bigint> {
  return (await publicClient.readContract({
    address: token,
    abi: erc20Abi,
    functionName: 'allowance',
    args: [owner, spender],
  } as never)) as bigint;
}

export async function readConfHandle(wrapper: `0x${string}`, owner: `0x${string}`): Promise<`0x${string}`> {
  return (await publicClient.readContract({
    address: wrapper,
    abi: wrapperAbi,
    functionName: 'confidentialBalanceOf',
    args: [owner],
  } as never)) as `0x${string}`;
}

export async function readIsOperator(wrapper: `0x${string}`, holder: `0x${string}`, spender: `0x${string}`): Promise<boolean> {
  return (await publicClient.readContract({
    address: wrapper,
    abi: wrapperAbi,
    functionName: 'isOperator',
    args: [holder, spender],
  } as never)) as boolean;
}

/** Simple polling hook: runs `fn` immediately and again after each completion. */
export function usePoll<T>(
  fn: () => Promise<T>,
  deps: readonly unknown[],
  ms = 3000,
): { data?: T; error?: string; loading: boolean; reload: () => void } {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const [tick, setTick] = useState(0);
  const fnRef = useRef(fn);
  fnRef.current = fn;

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = async () => {
      try {
        const d = await fnRef.current();
        if (alive) {
          setData(d);
          setError(undefined);
        }
      } catch (e: unknown) {
        if (alive) setError((e as any)?.shortMessage ?? (e as any)?.message ?? String(e));
      }
      if (alive) timer = setTimeout(run, ms);
    };
    run();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, ms, tick]);

  return { data, error, loading: data === undefined && error === undefined, reload: () => setTick((t) => t + 1) };
}

/** Wall-clock seconds corrected to chain time (re-synced against the latest block every 6 s). */
export function useChainNow(): number {
  const [now, setNow] = useState<number>(() => Math.floor(Date.now() / 1000));
  const offsetRef = useRef(0);
  useEffect(() => {
    let alive = true;
    const sync = async () => {
      try {
        const b = await publicClient.getBlock({ blockTag: 'latest' });
        if (alive) offsetRef.current = Number(b.timestamp) - Date.now() / 1000;
      } catch {
        /* keep last offset */
      }
    };
    sync();
    const a = setInterval(sync, 6000);
    const b = setInterval(() => {
      if (alive) setNow(Math.floor(Date.now() / 1000 + offsetRef.current));
    }, 250);
    return () => {
      alive = false;
      clearInterval(a);
      clearInterval(b);
    };
  }, []);
  return now;
}
