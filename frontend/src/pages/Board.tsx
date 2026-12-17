import { useState } from 'react';
import { Link } from 'react-router-dom';
import { parseEventLogs, type Abi } from 'viem';
import { VEILBATCH } from '../config';
import { veilbatchAbi } from '../abi';
import {
  readBatchHeader,
  readCurrentBatch,
  readOrderLogs,
  readReveals,
  readVB,
  useChainNow,
  usePoll,
  type BatchT,
  type RevealT,
} from '../hooks';
import { fmtAmount, fmtCountdown, fmtPct, fmtPrice, shortAddr, shortTime, stateName } from '../format';
import { Chip, HandleChip, Notice, Spinner, TxLink, stateTone } from '../components/ui';
import { useWallet } from '../wallet';
import { mapError, writeAndWait } from '../tx';

export default function Board() {
  const now = useChainNow();
  const w = useWallet();
  const cur = usePoll(readCurrentBatch, [], 2500);
  const reveals = usePoll(readReveals, [], 6000);
  const history = usePoll(async () => {
    const cid = await readVB<bigint>('currentBatchId');
    const out: { id: bigint; batch: BatchT }[] = [];
    for (let i = cid; i > 0n && out.length < 5; i--) out.push({ id: i, batch: await readBatchHeader(i) });
    return out;
  }, [], 6000);
  const feedLogs = usePoll(
    async () => {
      if (!cur.data) return {} as Record<number, string>;
      const logs = await readOrderLogs(cur.data.id);
      const m: Record<number, string> = {};
      for (const l of logs) m[l.index] = l.txHash;
      return m;
    },
    [cur.data?.id?.toString(), cur.data?.batch.orderCount],
    6000,
  );

  const [busy, setBusy] = useState<string | null>(null);
  const [action, setAction] = useState<{ tone: 'ok' | 'err'; text: string; hash?: string } | null>(null);

  const c = cur.data ?? null;
  const st = c?.batch.state ?? 0;
  const live = !!c && st === 1 && now < Number(c.batch.closesAt);
  const reveal: RevealT | undefined = c && reveals.data ? reveals.data[String(c.id)] : undefined;

  async function doClose() {
    if (!c) return;
    setBusy('close');
    setAction(null);
    try {
      const wc = await w.getWalletClient();
      const { hash } = await writeAndWait(wc, { address: VEILBATCH, abi: veilbatchAbi, functionName: 'closeBatch', args: [c.id] });
      setAction({ tone: 'ok', text: `Batch #${String(c.id)} closed at the oracle price.`, hash });
      cur.reload();
    } catch (e) {
      setAction({ tone: 'err', text: mapError(e) });
    } finally {
      setBusy(null);
    }
  }

  async function doOpenNext() {
    setBusy('open');
    setAction(null);
    try {
      const wc = await w.getWalletClient();
      const { hash, receipt } = await writeAndWait(wc, { address: VEILBATCH, abi: veilbatchAbi, functionName: 'openBatch', args: [] });
      const evs = parseEventLogs({ abi: veilbatchAbi as Abi, logs: receipt.logs as any, eventName: 'BatchOpened' } as any) as any[];
      const nid = evs[0]?.args?.batchId;
      setAction({ tone: 'ok', text: `Opened batch #${nid !== undefined ? String(nid) : '?'} — the order window is live.`, hash });
      cur.reload();
      history.reload();
    } catch (e) {
      setAction({ tone: 'err', text: mapError(e) });
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="stack">
      {cur.error ? <Notice tone="err">Could not read the batch from chain: {cur.error}</Notice> : null}

      <section className="card hero" aria-label="Live batch">
        <div className="row between hero-top">
          <div>
            <div className="eyebrow">Live batch{c ? ` #${String(c.id)}` : ''}</div>
            <div className="row gap8 mt8">
              {c ? <span data-testid="hero-state" className={`chip chip-${stateTone(st)}`} title="batch state">{stateName(st)}</span> : null}
              {c ? <span className="small muted">{c.orders.length} / {c.maxOrders} orders this batch</span> : null}
              {c?.paused ? <Chip tone="danger">paused</Chip> : null}
            </div>
          </div>
          <div className="hero-right">
            {c && st === 1 ? (
              <>
                <div className="countdown mono" data-testid="countdown">{live ? fmtCountdown(Number(c.batch.closesAt) - now) : '00:00'}</div>
                <div className="eyebrow">{live ? 'until window closes' : 'window ended'}</div>
              </>
            ) : null}
            {c && st !== 1 ? <div className="statebig mono" data-testid="state-big">{stateName(st)}</div> : null}
          </div>
        </div>

        <div className="hero-actions row">
          {!c && !cur.loading ? (
            <>
              <button type="button" className="btn" onClick={doOpenNext} disabled={busy === 'open'} data-testid="open-next-board">
                {busy === 'open' ? <><Spinner /> Opening…</> : 'Open the first batch'}
              </button>
              <span className="small muted">Permissionless — anyone can open a batch.</span>
            </>
          ) : null}
          {c && st === 1 && live ? (
            <>
              <Link className="btn" to="/trade">Place an encrypted order →</Link>
              <Link className="btn ghost" to={`/batch/${String(c.id)}`}>Settlement view</Link>
            </>
          ) : null}
          {c && st === 1 && !live ? (
            <>
              <button type="button" className="btn" onClick={doClose} disabled={busy === 'close'} data-testid="close-batch-board">
                {busy === 'close' ? <><Spinner /> Closing…</> : 'Close batch at oracle price'}
              </button>
              <Link className="btn ghost" to={`/batch/${String(c.id)}`}>Settlement stepper →</Link>
              <span className="small muted">Anyone can close once the window ends.</span>
            </>
          ) : null}
          {c && st === 2 ? (
            <>
              <Link className="btn" to={`/batch/${String(c.id)}`}>Reveal aggregates with KMS →</Link>
              <span className="small muted">Closed at {fmtPrice(c.batch.clearingPrice)} USDC/WBNB · awaits public decrypt</span>
            </>
          ) : null}
          {c && st === 3 ? (
            <>
              <Link className="btn" to={`/batch/${String(c.id)}`}>Continue settlement →</Link>
              <span className="small muted">collected {c.batch.collected} / {c.batch.orderCount} · distributed {c.batch.distributed} / {c.batch.orderCount}</span>
            </>
          ) : null}
          {c && (st === 4 || st === 5) ? (
            <>
              <button type="button" className="btn" onClick={doOpenNext} disabled={busy === 'open'} data-testid="open-next-board">
                {busy === 'open' ? <><Spinner /> Opening…</> : 'Open next batch'}
              </button>
              <Link className="btn ghost" to={`/batch/${String(c.id)}`}>Batch #{String(c.id)} receipt →</Link>
            </>
          ) : null}
          {cur.loading ? <span className="small muted"><Spinner /> Reading the chain…</span> : null}
        </div>

        {action ? (
          <Notice tone={action.tone === 'ok' ? 'ok' : 'err'}>
            {action.text} {action.hash ? <TxLink hash={action.hash} /> : null}
          </Notice>
        ) : null}
        {c && !w.address && st !== 0 ? (
          <div className="tiny muted">Connect a wallet to close / open batches — all settlement steps are permissionless.</div>
        ) : null}
      </section>

      {reveal ? (
        <section className="card" aria-label="Revealed aggregates">
          <div className="eyebrow">Public aggregates · batch #{String(c?.id)}</div>
          <div className="kpi mt8">
            <div className="cell"><div className="k">clearing price</div><div className="v">{fmtPrice(c!.batch.clearingPrice)}</div><div className="tiny muted">USDC / WBNB</div></div>
            <div className="cell"><div className="k">buy volume</div><div className="v">{fmtAmount(reveal.buyVol)}</div><div className="tiny muted">USDC eligible</div></div>
            <div className="cell"><div className="k">sell volume</div><div className="v">{fmtAmount(reveal.sellVolQuote)}</div><div className="tiny muted">USDC eligible</div></div>
            <div className="cell"><div className="k">matched</div><div className="v">{fmtAmount(reveal.matchedQuote)}</div><div className="tiny muted">USDC crossed</div></div>
            <div className="cell"><div className="k">buy ratio</div><div className="v">{fmtPct(reveal.buyRatio)}</div><div className="tiny muted">pro-rata · ceil</div></div>
            <div className="cell"><div className="k">sell ratio</div><div className="v">{fmtPct(reveal.sellRatio)}</div><div className="tiny muted">pro-rata · floor</div></div>
          </div>
          <p className="tiny muted mt8">These six numbers are the only public disclosure: the two aggregate volumes needed for pro-rata without an encrypted divisor. Individual sizes, sides and limits stay encrypted.</p>
        </section>
      ) : null}

      <div className="grid-board">
        <section className="card" aria-label="Masked order feed">
          <div className="row between">
            <h2>Masked order feed{c ? ` · batch #${String(c.id)}` : ''}</h2>
            <span className="small muted">side · size · limit are ciphertext</span>
          </div>
          <div className="tablewrap">
            <table>
              <thead>
                <tr>
                  <th>#</th>
                  <th>trader</th>
                  <th>side</th>
                  <th>size</th>
                  <th>limit</th>
                  <th>amount ciphertext</th>
                  <th>tx</th>
                </tr>
              </thead>
              <tbody>
                {c && c.orders.length > 0 ? (
                  c.orders.map((o, i) => (
                    <tr key={i}>
                      <td className="mono">{i}</td>
                      <td className="mono">{shortAddr(o.trader)}</td>
                      <td>
                        {o.cancelled ? <Chip tone="default">cancelled</Chip> : <span className="masked">🔒 ••••</span>}
                      </td>
                      <td><span className="masked">••••••</span></td>
                      <td><span className="masked">••••••</span></td>
                      <td><HandleChip value={o.amount} label={`order #${i} amount`} /></td>
                      <td><TxLink hash={feedLogs.data?.[i]} /></td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td colSpan={7} className="empty muted">
                      {c && st === 1 ? (
                        live ? (
                          <>No orders yet — be the first. <Link to="/trade">Encrypt an order in your browser →</Link></>
                        ) : (
                          <>No orders were placed in this batch.</>
                        )
                      ) : (
                        'No orders in this batch.'
                      )}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {c && c.orders.length > 0 ? (
            <p className="feednote small muted">
              <span className="masked">🔒</span> Every row is a real ciphertext handle on BNB Chain. Click a handle to copy it, or follow the
              tx to BscScan: the calldata carries only encrypted inputs and a proof — never the side, size or limit.
            </p>
          ) : null}
        </section>

        <section className="card" aria-label="Batch history">
          <div className="row between">
            <h2>Last batches</h2>
            <span className="small muted">on-chain, revealed</span>
          </div>
          <div className="tablewrap">
            <table className="histtable">
              <thead>
                <tr>
                  <th>#</th>
                  <th>state</th>
                  <th>matched</th>
                  <th>buy&nbsp;%</th>
                  <th>sell&nbsp;%</th>
                </tr>
              </thead>
              <tbody>
                {history.data && history.data.length > 0 ? (
                  history.data.map(({ id, batch }) => {
                    const rv = reveals.data?.[String(id)];
                    return (
                      <tr key={String(id)}>
                        <td><Link className="mono" to={`/batch/${String(id)}`}>#{String(id)}</Link></td>
                        <td><Chip tone={stateTone(batch.state)}>{stateName(batch.state)}</Chip></td>
                        <td className="mono">{rv ? fmtAmount(rv.matchedQuote) : '—'}</td>
                        <td className="mono">{rv ? fmtPct(rv.buyRatio) : '—'}</td>
                        <td className="mono">{rv ? fmtPct(rv.sellRatio) : '—'}</td>
                      </tr>
                    );
                  })
                ) : (
                  <tr><td colSpan={5} className="empty muted">No batches yet.</td></tr>
                )}
              </tbody>
            </table>
          </div>
          <div className="steps-mini small muted mt10">
            <div><b>1</b> submit encrypted orders</div>
            <div><b>2</b> window closes → <span className="mono">closeBatch</span> sums eligible volumes in ciphertext</div>
            <div><b>3</b> KMS public decrypt → <span className="mono">revealBatch</span> stores the pro-rata ratios</div>
            <div><b>4</b> two-pass ERC-7984 settlement → traders decrypt their own fills</div>
          </div>
          <div className="tiny muted mt8">Batch opened at {c ? shortTime(Number(c.batch.openedAt)) : '—'} · closes at {c ? shortTime(Number(c.batch.closesAt)) : '—'}</div>
        </section>
      </div>
    </div>
  );
}
