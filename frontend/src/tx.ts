import { decodeErrorResult, type Abi, type WalletClient } from 'viem';
import { publicClient } from './chain';
import { veilbatchAbi } from './abi';

export interface TxCall {
  address: `0x${string}`;
  abi: Abi;
  functionName: string;
  args?: readonly unknown[];
}

/** Send a contract write through the wallet client and wait for the receipt. */
export async function writeAndWait(
  wc: WalletClient,
  call: TxCall,
): Promise<{ hash: `0x${string}`; receipt: Awaited<ReturnType<typeof publicClient.waitForTransactionReceipt>> }> {
  const hash = (await wc.writeContract(call as never)) as `0x${string}`;
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`Transaction reverted (${hash})`);
  return { hash, receipt };
}

const FRIENDLY: Record<string, string> = {
  NotOperator: 'Approve VeilBatch as operator on both tokens first (Operator panel on the Trade page).',
  TooLate: 'The batch window has closed — wait for the next batch.',
  BatchNotOpen: 'This batch is not open for orders.',
  TooManyOrders: 'This batch is full (8 / 8 orders). Try the next batch.',
  Paused: 'The auction is paused by the owner.',
  NoOpenBatch: 'No batch is open right now.',
  TooEarly: 'The batch window has not ended yet.',
  WrongState: 'This step is not available in the current batch state.',
  NotSettling: 'Settlement has not started — reveal the aggregates first.',
  CollectFirst: 'Every order must be collected (pass A) before any distribute (pass B).',
  NotComplete: 'Every order must be collected and distributed before finishing.',
  RevealNotTimedOut: 'The reveal timeout has not elapsed yet.',
  AlreadyDone: 'That step was already completed.',
  BadIndex: 'That order does not exist.',
  NotTrader: 'Only the order owner can cancel it.',
  AlreadyCancelled: 'That order is already cancelled.',
  StalePrice: 'The oracle price is stale.',
  PriceOutOfRange: 'The oracle price is out of range.',
  BadOraclePrice: 'The oracle price is invalid.',
  NotSettled: 'Nothing to sweep yet — settle (or abort) the current batch first.',
  NotOpen: 'This batch is not open.',
  ZeroAddress: 'Zero address rejected.',
  BadParam: 'Bad parameter.',
};

/** Map wallet / RPC / contract reverts to one actionable sentence. */
export function mapError(e: unknown): string {
  const err = e as any;
  const candidates: any[] = [err, err?.cause, err?.cause?.cause, err?.cause?.cause?.cause];
  for (const c of candidates) {
    if (c && typeof c === 'object' && c.data) {
      const data = typeof c.data === 'string' ? c.data : c.data?.data;
      if (typeof data === 'string' && data.startsWith('0x') && data.length >= 10) {
        try {
          const dec = decodeErrorResult({ abi: veilbatchAbi, data: data as `0x${string}` });
          if (dec.errorName) return FRIENDLY[dec.errorName] ?? `Contract error: ${dec.errorName}`;
        } catch {
          /* not a VeilBatch error */
        }
      }
    }
  }
  const msg = err?.shortMessage ?? err?.message ?? String(e);
  if (/insufficient funds|exceeds the balance/i.test(msg)) {
    return 'Not enough tBNB to pay for gas — top up from the BNB testnet faucet.';
  }
  if (/rejected|denied|User rejected/i.test(msg)) return 'Request rejected in your wallet.';
  if (/Failed to fetch|fetch failed|network/i.test(msg)) return 'RPC request failed — check your connection and retry.';
  return msg;
}
