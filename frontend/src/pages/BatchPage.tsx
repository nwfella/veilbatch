import { useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { parseEventLogs, type Abi } from 'viem';
import { DEPLOY_BLOCK, VEILBATCH } from '../config';
import { veilbatchAbi } from '../abi';
import { publicClient } from '../chain';
import { EV } from '../events';
import { readBatchHeader, readBatchView, readVB, useChainNow, usePoll } from '../hooks';
import { fmtAmount, fmtCountdown, fmtPct, fmtPrice, shortTime, stateName } from '../format';
import { Chip, Notice, Spinner, TxLink, stateTone } from '../components/ui';
import { useWallet } from '../wallet';
import { mapError, writeAndWait } from '../tx';
import { getFhevm } from '../fhevm';
import { loadEvidence, saveEvidence } from '../notes';

function StepCard({
  n,
  title,
  status,
  children,
}: {
  n: number | string;
  title: string;
  status: 'done' | 'active' | 'blocked';
  children: ReactNode;
}) {
  return (
    <section className={`card stepcard ${status}`}>
      <div className="row between">
        <div className="row gap10">
          <span className={`stepnum ${status}`}>{status === 'done' ? '✓' : n}</span>
          <h2>{title}</h2>
        </div>
        {status === 'done' ? <Chip tone="ok">done</Chip> : status === 'active' ? <Chip tone="accent">ready</Chip> : null}
      </div>
      <div className="stepbody">{children}</div>
    </section>
  );
}

export default function BatchPage() {
  const params = useParams();
  let id: bigint | null = null;
  try {
    if (params.id && /^\d+$/.test(params.id)) id = BigInt(params.id);
  } catch {
    id = null;
  }
  if (id === null) {
    return (
      <section className="card">
        <h2>Invalid batch id</h2>
        <p className="muted">
          <Link to="/">Back to the board →</Link>
        </p>
      </section>
    );
  }
  return <BatchInner key={String(id)} id={id} />;
}

function BatchInner({ id }: { id: bigint }) {
  const w = useWallet();
  const nav = useNavigate();
  const now = useChainNow();
  const view = usePoll(() => readBatchView(id), [String(id)], 2500);
  const cid = usePoll(() => readVB<bigint>('currentBatchId'), [], 5000);
  const meta = usePoll(
    async () => ({
      revealTimeout: await readVB<bigint>('revealTimeout'),
      maxOrders: await readVB<number>('maxOrders'),
    }),
    [],
    20000,
  );
  const revealed = usePoll(
    async () => {
      const logs = await publicClient.getLogs({
        address: VEILBATCH,
        event: EV.BatchRevealed,
        args: { batchId: id } as never,
        fromBlock: DEPLOY_BLOCK,
        toBlock: 'latest',
      });
      return logs.length ? (logs[logs.length - 1].args as any) : null;
    },
    [String(id)],
    5000,
  );

  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<ReactNode>(null);
  const [evidence, setEvidence] = useState<Record<string, string[]>>(() => loadEvidence(String(id)));

  const addEv = (step: string, hash: string) => {
    setEvidence((prev) => {
      const next = { ...prev, [step]: [...(prev[step] ?? []), hash] };
      saveEvidence(String(id), next);
      return next;
    });
  };

  const v = view.data;
  if (!v) {
    return view.error ? (
      <Notice tone="err">Could not read batch #{String(id)}: {view.error}</Notice>
    ) : (
      <section className="card"><span className="small muted"><Spinner /> Loading batch #{String(id)}…</span></section>
    );
  }

  const b = v.batch;
  const st = b.state;
  const orderCount = b.orderCount;
  const closesAt = Number(b.closesAt);
  const isOpen = st === 1;
  const canClose = isOpen && now >= closesAt;
  const rv = revealed.data;
  const isCurrent = cid.data === id;

  async function close() {
    setBusy('close');
    setErr(null);
    setNote(null);
    try {
      const wc = await w.getWalletClient();
      const { hash, receipt } = await writeAndWait(wc, { address: VEILBATCH, abi: veilbatchAbi, functionName: 'closeBatch', args: [id] });
      addEv('close', hash);
      const evs = parseEventLogs({ abi: veilbatchAbi as Abi, logs: receipt.logs as any, eventName: 'BatchClosed' } as any) as any[];
      const price = evs[0]?.args?.price;
      setNote(<>Batch #{String(id)} closed at <b className="mono">{price !== undefined ? fmtPrice(price) : '—'}</b> USDC/WBNB · <TxLink hash={hash} /></>);
      view.reload();
      revealed.reload();
    } catch (e) {
      setErr(mapError(e));
    } finally {
      setBusy(null);
    }
  }

  async function revealAgg() {
    setBusy('reveal');
    setErr(null);
    setNote(null);
    try {
      const fhevm: any = await getFhevm();
      setNote(<>KMS is decrypting the two aggregate handles — typically a few seconds <Spinner /></>);
      const proof = await fhevm.decryptPublicValuesWithSignatures({ encryptedValues: [b.encBuyVol, b.encSellVolQuote] });
      const buyVol = BigInt(proof.clearValues[0].value);
      const sellVolQuote = BigInt(proof.clearValues[1].value);
      setNote(
        <>
          KMS returned: buyVol <b className="mono">{fmtAmount(buyVol)}</b> USDC · sellVol <b className="mono">{fmtAmount(sellVolQuote)}</b> USDC.
          Sending the signed proof on-chain… <Spinner />
        </>,
      );
      const wc = await w.getWalletClient();
      const { hash } = await writeAndWait(wc, {
        address: VEILBATCH,
        abi: veilbatchAbi,
        functionName: 'revealBatch',
        args: [id, proof.checkSignaturesArgs.abiEncodedCleartexts, proof.checkSignaturesArgs.decryptionProof],
      });
      addEv('reveal', hash);
      setNote(<>Proof verified on-chain ✔ · aggregates and pro-rata ratios are public · <TxLink hash={hash} /></>);
      view.reload();
      revealed.reload();
    } catch (e) {
      setErr(mapError(e));
      setNote(null);
    } finally {
      setBusy(null);
    }
  }

  async function collectRange(all: boolean) {
    setBusy('collect');
    setErr(null);
    try {
      // Re-read from chain: the rendered snapshot can lag one poll behind a just-mined tx, and a
      // stale index would re-call collect() on an order that is already collected (AlreadyDone).
      const fresh = await readBatchHeader(id);
      if (fresh.collected >= fresh.orderCount) {
        view.reload();
        return;
      }
      const wc = await w.getWalletClient();
      for (let i = fresh.collected; i < fresh.orderCount; i++) {
        const { hash } = await writeAndWait(wc, { address: VEILBATCH, abi: veilbatchAbi, functionName: 'collect', args: [id, i] });
        addEv('collect', hash);
        setNote(<>Collected order #{i} ({i + 1} / {fresh.orderCount}) · <TxLink hash={hash} /></>);
        if (!all) break;
      }
      view.reload();
    } catch (e) {
      setErr(mapError(e));
    } finally {
      setBusy(null);
    }
  }

  async function distributeRange(all: boolean, finish: boolean) {
    setBusy('distribute');
    setErr(null);
    try {
      // Re-read from chain for the same reason as collectRange: never trust a stale next-index.
      const fresh = await readBatchHeader(id);
      if (fresh.collected < fresh.orderCount) throw new Error('Collect every order first.');
      const wc = await w.getWalletClient();
      for (let i = fresh.distributed; i < fresh.orderCount; i++) {
        const { hash } = await writeAndWait(wc, { address: VEILBATCH, abi: veilbatchAbi, functionName: 'distribute', args: [id, i] });
        addEv('distribute', hash);
        setNote(<>Paid order #{i} ({i + 1} / {fresh.orderCount}) · <TxLink hash={hash} /></>);
        if (!all) break;
      }
      if (finish) {
        const { hash } = await writeAndWait(wc, { address: VEILBATCH, abi: veilbatchAbi, functionName: 'finishBatch', args: [id] });
        addEv('finish', hash);
        setNote(<>Batch #{String(id)} settled — payouts are encrypted to each trader · <TxLink hash={hash} /></>);
      }
      view.reload();
    } catch (e) {
      setErr(mapError(e));
    } finally {
      setBusy(null);
    }
  }

  async function finishOnly() {
    setBusy('finish');
    setErr(null);
    try {
      const wc = await w.getWalletClient();
      const { hash } = await writeAndWait(wc, { address: VEILBATCH, abi: veilbatchAbi, functionName: 'finishBatch', args: [id] });
      addEv('finish', hash);
      setNote(<>Batch #{String(id)} settled · <TxLink hash={hash} /></>);
      view.reload();
    } catch (e) {
      setErr(mapError(e));
    } finally {
      setBusy(null);
    }
  }

  async function abort() {
    setBusy('abort');
    setErr(null);
    try {
      const wc = await w.getWalletClient();
      const { hash } = await writeAndWait(wc, { address: VEILBATCH, abi: veilbatchAbi, functionName: 'abortBatch', args: [id] });
      addEv('abort', hash);
      setNote(<>Batch #{String(id)} aborted after the reveal timeout — no funds ever moved · <TxLink hash={hash} /></>);
      view.reload();
    } catch (e) {
      setErr(mapError(e));
    } finally {
      setBusy(null);
    }
  }

  async function sweep() {
    setBusy('sweep');
    setErr(null);
    try {
      const wc = await w.getWalletClient();
      const { hash } = await writeAndWait(wc, { address: VEILBATCH, abi: veilbatchAbi, functionName: 'sweepDust', args: [] });
      addEv('sweep', hash);
      setNote(<>Residual dust swept to the treasury (encrypted transfer) · <TxLink hash={hash} /></>);
    } catch (e) {
      setErr(mapError(e));
    } finally {
      setBusy(null);
    }
  }

  async function openNext() {
    setBusy('open');
    setErr(null);
    try {
      const wc = await w.getWalletClient();
      const { receipt } = await writeAndWait(wc, { address: VEILBATCH, abi: veilbatchAbi, functionName: 'openBatch', args: [] });
      const evs = parseEventLogs({ abi: veilbatchAbi as Abi, logs: receipt.logs as any, eventName: 'BatchOpened' } as any) as any[];
      const nid = evs[0]?.args?.batchId;
      cid.reload();
      if (nid !== undefined) nav(`/batch/${String(nid)}`);
      else view.reload();
    } catch (e) {
      setErr(mapError(e));
    } finally {
      setBusy(null);
    }
  }

  const evTxs = (keys: string[]) => {
    const hashes = keys.flatMap((k) => evidence[k] ?? []);
    if (hashes.length === 0) return null;
    return (
      <div className="row tight" aria-label="evidence transactions">
        {hashes.map((h) => (
          <TxLink key={h} hash={h} />
        ))}
      </div>
    );
  };

  return (
    <div className="stack">
      <section className="card">
        <div className="row between">
          <div>
            <div className="eyebrow">Settlement · batch #{String(id)}{isCurrent ? ' · current' : ''}</div>
            <div className="row gap8 mt8">
              <span data-testid="batch-state" className={`chip chip-${stateTone(st)}`} title="batch state">{stateName(st)}</span>
              <span className="small muted">
                {orderCount} orders · {b.collected} collected · {b.distributed} distributed
              </span>
            </div>
          </div>
          <div className="row">
            <Link to="/" className="btn ghost small">← Board</Link>
            <button type="button" className="btn ghost small" onClick={() => { view.reload(); revealed.reload(); cid.reload(); }}>Refresh</button>
          </div>
        </div>
        <p className="small muted" style={{ marginTop: 10 }}>
          Every step below is permissionless: a keeper normally drives them, but anyone can — the contract only accepts a valid KMS proof at
          step 2 and fixed amounts afterwards. 
        </p>
      </section>

      {err ? <Notice tone="err">{err}</Notice> : null}
      {note ? <Notice tone="info">{note}</Notice> : null}

      {/* 1 — CLOSE */}
      <StepCard n={1} title="Close — lock the book at the oracle price" status={st >= 2 ? 'done' : canClose ? 'active' : 'blocked'}>
        {isOpen ? (
          canClose ? (
            <>
              <p className="small muted">
                The order window ended at {shortTime(closesAt)}. Closing reads the oracle price and sums eligible volumes in ciphertext;
                the two aggregate handles become publicly decryptable.
              </p>
              <button type="button" className="btn" onClick={close} disabled={!!busy} data-testid="close-batch">
                {busy === 'close' ? <><Spinner /> Closing…</> : 'Close batch'}
              </button>
            </>
          ) : (
            <p className="small muted">
              Window closes in <b className="mono">{fmtCountdown(closesAt - now)}</b> (at {shortTime(closesAt)}). Closing unlocks when the
              window ends — this page refreshes itself.
            </p>
          )
        ) : (
          <>
            <div className="kvlist">
              <div className="kv"><span className="k">clearing price</span><span className="v mono">{fmtPrice(b.clearingPrice)} USDC/WBNB</span></div>
              {orderCount === 0 ? <div className="small muted">No orders were in this batch — it settled immediately at close.</div> : null}
            </div>
            {evTxs(['close'])}
          </>
        )}
      </StepCard>

      {/* 2 — REVEAL */}
      <StepCard
        n={2}
        title="Reveal aggregates — KMS public decrypt + on-chain proof"
        status={st === 3 || st === 4 ? 'done' : st === 2 ? 'active' : 'blocked'}
      >
        {st === 2 ? (
          <>
            <p className="small muted">
              Ask the relayer to publicly decrypt <span className="mono">[encBuyVol, encSellVolQuote]</span>, then submit the signed cleartext
              proof to <span className="mono">revealBatch</span>. Only those two aggregate volumes become public — never an individual order.
            </p>
            <button type="button" className="btn" onClick={revealAgg} disabled={!!busy} data-testid="reveal-agg">
              {busy === 'reveal' ? <><Spinner /> KMS decrypting…</> : 'Decrypt with KMS & reveal aggregates'}
            </button>
            <p className="tiny muted">
              Public decryption is asynchronous — the KMS is decrypting, typically a few seconds. The proof is bound to the handle order
              [buyVol, sellVolQuote] and the contract re-checks it with <span className="mono">FHE.checkSignatures</span>.
            </p>
          </>
        ) : (st === 3 || st === 4) && rv ? (
          <>
            <div className="kvlist">
              <div className="kv"><span className="k">buy volume</span><span className="v mono">{fmtAmount(rv.buyVol)} USDC</span></div>
              <div className="kv"><span className="k">sell volume (quote)</span><span className="v mono">{fmtAmount(rv.sellVolQuote)} USDC</span></div>
              <div className="kv"><span className="k">matched</span><span className="v mono">{fmtAmount(rv.matchedQuote)} USDC</span></div>
              <div className="kv"><span className="k">buy ratio (ceil)</span><span className="v mono">{fmtPct(rv.buyRatio)}</span></div>
              <div className="kv"><span className="k">sell ratio (floor)</span><span className="v mono">{fmtPct(rv.sellRatio)}</span></div>
            </div>
            {rv.matchedQuote === 0n ? <div className="small muted">Nothing crossed at the oracle price — no funds move; the batch is already Settled.</div> : null}
            <div className="row gap8"><Chip tone="ok">proof verified ✔</Chip></div>
            {evTxs(['reveal'])}
          </>
        ) : st === 5 ? (
          <p className="small muted">The reveal never landed and the batch was aborted after the timeout. No funds moved.</p>
        ) : (
          <p className="small muted">Available after the batch is closed.</p>
        )}
      </StepCard>

      {/* 3 — COLLECT */}
      <StepCard
        n={3}
        title="Collect (pass A) — pull each trader's owed leg"
        status={st === 4 || (st === 3 && b.collected >= orderCount) ? 'done' : st === 3 ? 'active' : 'blocked'}
      >
        {st === 3 ? (
          b.collected < orderCount ? (
            <>
              <p className="small muted">
                ERC-7984 <span className="mono">transferFrom</span> pulls the encrypted owed leg and measures the balance delta. Progress:{' '}
                <b className="mono">{b.collected} / {orderCount}</b>.
              </p>
              <div className="row">
                <button type="button" className="btn" onClick={() => collectRange(false)} disabled={!!busy} data-testid="collect-next">
                  {busy === 'collect' ? <><Spinner /> Collecting…</> : `Collect order #${b.collected}`}
                </button>
                <button type="button" className="btn ghost" onClick={() => collectRange(true)} disabled={!!busy} data-testid="collect-all">
                  Collect all remaining
                </button>
              </div>
            </>
          ) : (
            <p className="small muted">All {orderCount} orders collected ({b.collected} / {orderCount}). Pass B can start.</p>
          )
        ) : st === 4 ? (
          <p className="small muted">All orders collected.</p>
        ) : st === 5 ? (
          <p className="small muted">Aborted — nothing was collected.</p>
        ) : (
          <p className="small muted">Available once the aggregates are revealed (state Settling).</p>
        )}
        {evTxs(['collect'])}
      </StepCard>

      {/* 4 — DISTRIBUTE + FINISH */}
      <StepCard
        n={4}
        title="Distribute (pass B) & finish — pay the counter-leg"
        status={st === 4 ? 'done' : st === 3 && b.collected === orderCount ? 'active' : 'blocked'}
      >
        {st === 3 ? (
          b.collected < orderCount ? (
            <p className="small muted">Collect every order first ({b.collected} / {orderCount}).</p>
          ) : b.distributed < orderCount ? (
            <>
              <p className="small muted">
                Pass B pays the counter-leg from the measured deltas, capped by the pool balance, and grants each trader decryption rights on
                their payout handles. Progress: <b className="mono">{b.distributed} / {orderCount}</b>.
              </p>
              <div className="row">
                <button type="button" className="btn" onClick={() => distributeRange(false, false)} disabled={!!busy} data-testid="distribute-next">
                  {busy === 'distribute' ? <><Spinner /> Paying…</> : `Distribute order #${b.distributed}`}
                </button>
                <button type="button" className="btn ghost" onClick={() => distributeRange(true, true)} disabled={!!busy} data-testid="distribute-all">
                  Distribute all &amp; finish
                </button>
              </div>
            </>
          ) : (
            <>
              <p className="small muted">Every order is paid ({b.distributed} / {orderCount}). The last step marks the batch Settled.</p>
              <button type="button" className="btn" onClick={finishOnly} disabled={!!busy} data-testid="finish-batch">
                {busy === 'finish' ? <><Spinner /> Finishing…</> : 'Finish batch'}
              </button>
            </>
          )
        ) : st === 4 ? (
          <p className="small muted">Settled — {orderCount} payouts distributed. Traders can decrypt their own fills on the Portfolio page.</p>
        ) : st === 5 ? (
          <p className="small muted">Aborted — nothing was distributed.</p>
        ) : (
          <p className="small muted">Available once every order is collected.</p>
        )}
        {evTxs(['distribute', 'finish'])}
      </StepCard>

      {/* ABORT */}
      {st === 2 && meta.data && now >= closesAt + Number(meta.data.revealTimeout) ? (
        <section className="card stepcard active">
          <div className="row gap10">
            <span className="stepnum active">!</span>
            <h2>Reveal timed out — abort</h2>
          </div>
          <p className="small muted">
            No aggregate reveal landed within {Number(meta.data.revealTimeout)} s of close. Anyone can abort; nothing was ever escrowed, so
            no funds move.
          </p>
          <button type="button" className="btn ghost" onClick={abort} disabled={!!busy} data-testid="abort-batch">
            {busy === 'abort' ? <><Spinner /> Aborting…</> : 'Abort batch'}
          </button>
        </section>
      ) : null}
      {st === 2 && meta.data && now < closesAt + Number(meta.data.revealTimeout) ? (
        <div className="tiny muted">
          If the reveal never lands, abort unlocks at {shortTime(closesAt + Number(meta.data.revealTimeout))} (timeout{' '}
          {Number(meta.data.revealTimeout)} s).
        </div>
      ) : null}

      {/* NEXT */}
      {st === 4 || st === 5 ? (
        <section className="card" data-testid="batch-done">
          <div className="row between">
            <div>
              <h2>{st === 4 ? 'Batch settled' : 'Batch aborted'}</h2>
              <p className="small muted">
                {st === 4
                  ? 'Payout handles are encrypted to each trader. Residual dust can be swept to the treasury as an encrypted transfer.'
                  : 'The reveal timeout passed. Open the next batch to keep the auction running.'}
              </p>
            </div>
            <div className="row">
              {isCurrent ? (
                <button type="button" className="btn ghost" onClick={sweep} disabled={!!busy} data-testid="sweep-dust">
                  {busy === 'sweep' ? <><Spinner /> Sweeping…</> : 'Sweep dust → treasury'}
                </button>
              ) : null}
              {isCurrent ? (
                <button type="button" className="btn" onClick={openNext} disabled={!!busy} data-testid="open-next">
                  {busy === 'open' ? <><Spinner /> Opening…</> : 'Open next batch →'}
                </button>
              ) : (
                <Link className="btn" to="/">Board →</Link>
              )}
            </div>
          </div>
          {evTxs(['abort', 'sweep'])}
        </section>
      ) : null}
    </div>
  );
}
