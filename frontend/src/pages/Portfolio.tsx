import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { VEILBATCH, isZeroHandle } from '../config';
import { veilbatchAbi } from '../abi';
import { useWallet } from '../wallet';
import { getFhevm } from '../fhevm';
import { readBatchHeader, readOrderLogs, readVB, usePoll, type BatchT, type OrderT } from '../hooks';
import { fmtAmount, stateName } from '../format';
import { getNotes, noteKey } from '../notes';
import { mapError, writeAndWait } from '../tx';
import { Chip, HandleChip, Notice, Spinner, TxLink, stateTone } from '../components/ui';

export interface MyOrder {
  batchId: bigint;
  index: number;
  order: OrderT;
  batch: BatchT;
  txHash: `0x${string}`;
  blockNumber: bigint;
}

async function readMyOrders(trader: `0x${string}`): Promise<MyOrder[]> {
  const logs = await readOrderLogs(undefined, trader);
  logs.sort((a, b) => (a.batchId === b.batchId ? b.index - a.index : a.batchId < b.batchId ? 1 : -1));
  const cache = new Map<string, BatchT>();
  const out: MyOrder[] = [];
  for (const l of logs) {
    const key = String(l.batchId);
    let b = cache.get(key);
    if (!b) {
      b = await readBatchHeader(l.batchId);
      cache.set(key, b);
    }
    const order = await readVB<OrderT>('getOrder', [l.batchId, l.index]);
    out.push({ batchId: l.batchId, index: l.index, order, batch: b, txHash: l.txHash, blockNumber: l.blockNumber });
  }
  return out;
}

export default function Portfolio() {
  const w = useWallet();
  const orders = usePoll(async () => (w.address ? readMyOrders(w.address) : []), [w.address], 5000);
  const [decrypted, setDecrypted] = useState<Record<string, bigint>>({});
  const [decrypting, setDecrypting] = useState(false);
  const [msg, setMsg] = useState<{ tone: 'ok' | 'err' | 'info'; text: ReactNode } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    setDecrypted({});
    setMsg(null);
  }, [w.address]);

  const notes = useMemo(() => getNotes(), [orders.data]);

  const list = orders.data ?? [];

  async function decryptFills() {
    if (!w.address || !orders.data) return;
    setMsg(null);
    setDecrypting(true);
    try {
      const entries: { key: string; handle: `0x${string}` }[] = [];
      for (const it of orders.data) {
        if (!it.order.distributed) continue;
        if (!isZeroHandle(it.order.outQuote)) entries.push({ key: `${String(it.batchId)}:${it.index}:quote`, handle: it.order.outQuote });
        if (!isZeroHandle(it.order.outBase)) entries.push({ key: `${String(it.batchId)}:${it.index}:base`, handle: it.order.outBase });
      }
      if (entries.length === 0) {
        setMsg({ tone: 'info', text: 'No settled payouts yet — fill decryption unlocks after a batch settles and pays you.' });
        return;
      }
      const fhevm: any = await getFhevm();
      const tkp = await fhevm.generateTransportKeyPair();
      const permit = await fhevm.signLegacyDecryptionPermit({
        contractAddresses: [VEILBATCH],
        startTimestamp: Math.floor(Date.now() / 1000) - 120,
        durationSeconds: 86400,
        signerAddress: w.address,
        signer: { signTypedData: (d: any) => w.signTypedData(d) },
        transportKeyPair: tkp,
      });
      const vals = await fhevm.decryptValues({
        encryptedValues: entries.map((e) => e.handle),
        contractAddress: VEILBATCH,
        transportKeyPair: tkp,
        signedPermit: permit,
      });
      const next: Record<string, bigint> = {};
      entries.forEach((e, i) => {
        next[e.key] = BigInt(vals[i].value);
      });
      setDecrypted(next);
      setMsg({
        tone: 'ok',
        text: `Decrypted ${entries.length} payout handle${entries.length === 1 ? '' : 's'} in your browser — one EIP-712 permit covered them all.`,
      });
    } catch (e) {
      setMsg({ tone: 'err', text: mapError(e) });
    } finally {
      setDecrypting(false);
    }
  }

  async function cancel(batchId: bigint, index: number) {
    setBusy(`c:${String(batchId)}:${index}`);
    setMsg(null);
    try {
      const wc = await w.getWalletClient();
      const { hash } = await writeAndWait(wc, { address: VEILBATCH, abi: veilbatchAbi, functionName: 'cancelOrder', args: [batchId, index] });
      setMsg({ tone: 'ok', text: <>Order #{index} in batch #{String(batchId)} cancelled · <TxLink hash={hash} /></> });
      orders.reload();
    } catch (e) {
      setMsg({ tone: 'err', text: mapError(e) });
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="stack">
      <section className="card">
        <div className="row between">
          <div>
            <div className="eyebrow">Portfolio</div>
            <h1>My encrypted orders</h1>
          </div>
          <button type="button" className="btn" onClick={decryptFills} disabled={decrypting || !w.address} data-testid="decrypt-fills">
            {decrypting ? <><Spinner /> Decrypting…</> : 'Decrypt my fills'}
          </button>
        </div>
        <p className="small muted">
          One EIP-712 permit signs for all of your payout handles; the relayer re-encrypts the values to a transport key that never leaves
          this tab. Only the trader's own <span className="mono">outQuote</span> / <span className="mono">outBase</span> handles are
          decryptable this way.
        </p>
        {msg ? <Notice tone={msg.tone === 'ok' ? 'ok' : msg.tone === 'info' ? 'info' : 'err'}>{msg.text}</Notice> : null}
      </section>

      {!w.address ? (
        <section className="card">
          <p className="muted">Connect a wallet to see your orders.</p>
        </section>
      ) : orders.loading && list.length === 0 ? (
        <section className="card"><span className="small muted"><Spinner /> Reading your orders from chain…</span></section>
      ) : orders.error ? (
        <Notice tone="err">{orders.error}</Notice>
      ) : list.length === 0 ? (
        <section className="card">
          <h2>No orders yet</h2>
          <p className="muted small">Your encrypted orders will appear here, masked, with a one-click cancel while the batch is open.</p>
          <Link className="btn" to="/trade">Place your first encrypted order →</Link>
        </section>
      ) : (
        <div className="stack" data-testid="my-orders">
          {list.map((it) => {
            const n = notes[noteKey(it.batchId, it.index)];
            const keyQ = `${String(it.batchId)}:${it.index}:quote`;
            const keyB = `${String(it.batchId)}:${it.index}:base`;
            const decQ = decrypted[keyQ];
            const decB = decrypted[keyB];
            const canCancel = it.batch.state === 1 && !it.order.cancelled;
            const hasDecrypted = decQ !== undefined || decB !== undefined;
            return (
              <article key={`${String(it.batchId)}:${it.index}`} className="card order" data-testid="my-order">
                <div className="row between">
                  <div className="row gap8">
                    <Link to={`/batch/${String(it.batchId)}`} className="mono"><b>Batch #{String(it.batchId)}</b></Link>
                    <span className="muted">·</span>
                    <span className="mono">order #{it.index}</span>
                    <Chip tone={stateTone(it.batch.state)}>{stateName(it.batch.state)}</Chip>
                    {it.order.cancelled ? <Chip tone="danger">cancelled</Chip> : null}
                    {it.order.distributed && !it.order.cancelled ? <Chip tone="ok">paid</Chip> : null}
                  </div>
                  <TxLink hash={it.txHash} />
                </div>

                <div className="masked-row">
                  <div>
                    <div className="k">side</div>
                    <div>{n ? <Chip tone={n.side === 'buy' ? 'accent' : 'info'}>{n.side.toUpperCase()}</Chip> : <span className="masked">🔒 ••••</span>}</div>
                  </div>
                  <div>
                    <div className="k">size</div>
                    <div>{n ? <span className="mono">{n.amount} {n.side === 'buy' ? 'USDC' : 'WBNB'}</span> : <span className="masked">••••••</span>}</div>
                  </div>
                  <div>
                    <div className="k">limit</div>
                    <div>{n ? <span className="mono">{n.limit} USDC/WBNB</span> : <span className="masked">••••••</span>}</div>
                  </div>
                  <div>
                    <div className="k">amount ciphertext</div>
                    <HandleChip value={it.order.amount} label="amount handle" />
                  </div>
                </div>
                {n ? (
                  <div className="tiny muted">side / size / limit shown from your local note (this browser only) — the chain stores ciphertexts</div>
                ) : null}

                {hasDecrypted ? (
                  <div className="payout" data-testid="fill-decrypted">
                    <span className="k">decrypted fill</span>{' '}
                    <span className="mono ok">+{fmtAmount(decQ ?? 0n)} cUSDC</span>{' '}
                    <span className="mono ok">+{fmtAmount(decB ?? 0n)} cWBNB</span>
                  </div>
                ) : it.order.distributed && !it.order.cancelled ? (
                  <div className="small muted">Your payout is encrypted to you — press “Decrypt my fills”.</div>
                ) : null}

                <div className="row">
                  {canCancel ? (
                    <button
                      type="button"
                      className="btn ghost small"
                      onClick={() => cancel(it.batchId, it.index)}
                      disabled={!!busy}
                    >
                      {busy === `c:${String(it.batchId)}:${it.index}` ? <><Spinner /> Cancelling…</> : 'Cancel order'}
                    </button>
                  ) : null}
                  {it.batch.state >= 2 && it.batch.state <= 4 ? (
                    <Link className="btn ghost small" to={`/batch/${String(it.batchId)}`}>Settlement steps →</Link>
                  ) : null}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
