import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { parseEventLogs, type Abi } from 'viem';
import {
  CUSDC,
  CWBNB,
  FAUCET_URL,
  MAX_AMOUNT,
  MAX_PRICE,
  MWBNB,
  OPERATOR_UNTIL,
  USDCMOCK,
  VEILBATCH,
} from '../config';
import { erc20Abi, veilbatchAbi, wrapperAbi } from '../abi';
import { useWallet } from '../wallet';
import { getFhevm } from '../fhevm';
import {
  readAllowance,
  readConfHandle,
  readCurrentBatch,
  readErc20Balance,
  readIsOperator,
  readOracle,
  useChainNow,
  usePoll,
  type CurrentView,
} from '../hooks';
import { fmtAmount, fmtCountdown, fmtPrice, parseUnitsStrict, stateName } from '../format';
import { mapError, writeAndWait } from '../tx';
import { Chip, HandleChip, Notice, Spinner, Stepper, TxLink, type StepDef, type StepState } from '../components/ui';
import { saveNote } from '../notes';
import { publicClient } from '../chain';

type Balances = { quote?: bigint; base?: bigint };
type Tone = 'ok' | 'err' | 'info';
type Msg = { tone: Tone; text: ReactNode };

export default function Trade() {
  const w = useWallet();
  const now = useChainNow();
  const cur = usePoll(readCurrentBatch, [], 2500);

  const [revealed, setRevealed] = useState<Balances>({});
  const [revealBusy, setRevealBusy] = useState(false);
  const [revealMsg, setRevealMsg] = useState<Msg | null>(null);

  useEffect(() => {
    setRevealed({});
    setRevealMsg(null);
  }, [w.address]);

  async function revealBalances() {
    if (!w.address) return;
    setRevealBusy(true);
    setRevealMsg(null);
    try {
      const fhevm: any = await getFhevm();
      const [hq, hb] = await Promise.all([readConfHandle(CUSDC, w.address), readConfHandle(CWBNB, w.address)]);
      const tkp = await fhevm.generateTransportKeyPair();
      const permit = await fhevm.signLegacyDecryptionPermit({
        contractAddresses: [CUSDC, CWBNB],
        startTimestamp: Math.floor(Date.now() / 1000) - 120,
        durationSeconds: 86400,
        signerAddress: w.address,
        signer: { signTypedData: (d: any) => w.signTypedData(d) },
        transportKeyPair: tkp,
      });
      const [vq, vb] = await Promise.all([
        fhevm.decryptValues({ encryptedValues: [hq], contractAddress: CUSDC, transportKeyPair: tkp, signedPermit: permit }),
        fhevm.decryptValues({ encryptedValues: [hb], contractAddress: CWBNB, transportKeyPair: tkp, signedPermit: permit }),
      ]);
      setRevealed({ quote: BigInt(vq[0].value), base: BigInt(vb[0].value) });
      setRevealMsg({ tone: 'ok', text: 'Decrypted in your browser with your transport key — the permit covered both tokens.' });
    } catch (e) {
      setRevealMsg({ tone: 'err', text: mapError(e) });
    } finally {
      setRevealBusy(false);
    }
  }

  return (
    <div className="stack">
      <section className="card">
        <div className="row between">
          <div>
            <div className="eyebrow">Trade</div>
            <h1>Encrypted order ticket</h1>
          </div>
          <span className="small muted">chain 97 · BNB Smart Chain testnet</span>
        </div>
        {!w.address ? (
          <Notice>
            Connect a wallet to trade (button in the header). Need tBNB for gas?{' '}
            <a href={FAUCET_URL} target="_blank" rel="noreferrer">BNB testnet faucet ↗</a>. Mock USDC and WBNB are minted from the
            shield panels below.
          </Notice>
        ) : null}
        {w.address && !w.chainOk ? (
          <Notice tone="warn">
            Your wallet is on chain {w.chainId ?? '?'} — VeilBatch lives on BNB Smart Chain testnet (chain 97).{' '}
            <button type="button" className="btn small" onClick={() => w.switchChain()}>Switch network</button>
          </Notice>
        ) : null}
      </section>

      <div className="grid2">
        <OrderTicket view={cur.data ?? null} loading={cur.loading} viewError={cur.error} now={now} revealed={revealed} />
        <div className="stack">
          <BalancesCard revealed={revealed} busy={revealBusy} msg={revealMsg} onReveal={revealBalances} />
          <OperatorPanel />
        </div>
      </div>

      <div className="grid2">
        <ShieldPanel kind="quote" />
        <ShieldPanel kind="base" />
      </div>

      <section className="card">
        <div className="row between">
          <h2>Testnet faucets &amp; mock assets</h2>
          <Chip tone="info">chain 97</Chip>
        </div>
        <p className="small muted">
          This demo runs on BNB Smart Chain testnet with mock tokens — everything is free. Gas needs a little tBNB; the mock ERC-20s
          (<span className="mono">USDCMock</span>, <span className="mono">MockWBNB</span>) have an open <span className="mono">mint()</span>{' '}
          so you can mint from the shield panels above.
        </p>
        <div className="row">
          <a className="btn ghost small" href={FAUCET_URL} target="_blank" rel="noreferrer">tBNB faucet ↗</a>
          <span className="small muted">Faucets are CAPTCHA-gated by BNB Chain — there is no scriptable API.</span>
        </div>
      </section>
    </div>
  );
}

/* ---------------------------------------------------------------------------------------------- */
/* Order ticket                                                                                    */
/* ---------------------------------------------------------------------------------------------- */

function OrderTicket({
  view,
  loading,
  viewError,
  now,
  revealed,
}: {
  view: CurrentView | null;
  loading: boolean;
  viewError?: string;
  now: number;
  revealed: Balances;
}) {
  const w = useWallet();
  const [side, setSide] = useState<'buy' | 'sell'>('buy');
  const [amountStr, setAmountStr] = useState('');
  const [limitStr, setLimitStr] = useState('');
  const oracle = usePoll(readOracle, [], 12000);

  useEffect(() => {
    if (oracle.data && limitStr === '') setLimitStr(fmtPrice(oracle.data.price).replace(/,/g, ''));
  }, [oracle.data, limitStr]);

  const ops = usePoll(
    async () => {
      if (!w.address) return null;
      const [q, b] = await Promise.all([readIsOperator(CUSDC, w.address, VEILBATCH), readIsOperator(CWBNB, w.address, VEILBATCH)]);
      return { q, b };
    },
    [w.address],
    4000,
  );
  const opsOk = !!ops.data?.q && !!ops.data?.b;

  const [steps, setSteps] = useState<Record<string, StepState>>({ validate: 'idle', encrypt: 'idle', sign: 'idle', done: 'idle' });
  const [details, setDetails] = useState<Record<string, ReactNode>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [result, setResult] = useState<{ batchId: bigint; index: number; amountHandle: string; limitHandle: string; hash: string } | null>(null);

  const st = view?.batch.state ?? 0;
  const live = !!view && st === 1 && now < Number(view.batch.closesAt);
  const full = !!view && view.batch.orderCount >= view.maxOrders;

  async function submit() {
    setErr(null);
    setResult(null);
    setBusy(true);
    setDetails({});
    setSteps({ validate: 'active', encrypt: 'idle', sign: 'idle', done: 'idle' });
    try {
      if (!w.address) throw new Error('Connect a wallet first.');
      if (!w.chainOk) throw new Error('Wrong network — switch to BNB Smart Chain testnet (chain 97).');
      if (!view) throw new Error('No batch exists yet — open one from the board.');
      if (st !== 1) throw new Error(`This batch is ${stateName(st)} — not accepting orders.`);
      if (!live) throw new Error('The batch window has closed — wait for the next batch.');
      if (full) throw new Error('This batch is full (8 / 8 orders). Try the next batch.');
      if (!opsOk) throw new Error('Approve VeilBatch as operator on both confidential tokens first (Operator panel → Approve).');
      const amt = parseUnitsStrict(amountStr);
      const lim = parseUnitsStrict(limitStr);
      if (amt === null || amt <= 0n) throw new Error('Enter a valid size (> 0, at most 6 decimals).');
      if (amt > MAX_AMOUNT) throw new Error('Size exceeds the 1,000-token per-order cap.');
      if (lim === null || lim <= 0n) throw new Error('Enter a valid limit price (> 0).');
      if (lim > MAX_PRICE) throw new Error('Limit price exceeds 1,000.000000.');
      if (side === 'buy' && revealed.quote !== undefined && amt > revealed.quote) {
        throw new Error(`Revealed cUSDC balance (${fmtAmount(revealed.quote)}) is lower than the order size (${fmtAmount(amt)}).`);
      }
      if (side === 'sell' && revealed.base !== undefined && amt > revealed.base) {
        throw new Error(`Revealed cWBNB balance (${fmtAmount(revealed.base)}) is lower than the order size (${fmtAmount(amt)}).`);
      }

      setSteps({ validate: 'done', encrypt: 'active', sign: 'idle', done: 'idle' });
      const fhevm: any = await getFhevm();
      const enc = await fhevm.encryptValues({
        values: [
          { type: 'ebool', value: side === 'buy' },
          { type: 'euint64', value: amt },
          { type: 'euint64', value: lim },
        ],
        contractAddress: VEILBATCH,
        userAddress: w.address,
      });
      setSteps({ validate: 'done', encrypt: 'done', sign: 'active', done: 'idle' });
      setDetails((d) => ({ ...d, encrypt: `${enc.encryptedValues.length} ciphertexts + input proof — plaintext never left this tab` }));

      const wc = await w.getWalletClient();
      const hash = (await wc.writeContract({
        address: VEILBATCH,
        abi: veilbatchAbi,
        functionName: 'submitOrder',
        args: [enc.encryptedValues[0], enc.encryptedValues[1], enc.encryptedValues[2], enc.inputProof],
      } as never)) as `0x${string}`;
      setDetails((d) => ({ ...d, sign: <>Confirm in wallet · sent <TxLink hash={hash} /> — waiting for the receipt…</> }));
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status !== 'success') throw new Error('submitOrder reverted.');

      const evs = parseEventLogs({ abi: veilbatchAbi as Abi, logs: receipt.logs as any, eventName: 'OrderSubmitted' } as any) as any[];
      const ev = evs[0]?.args;
      const batchId: bigint = ev?.batchId ?? view.id;
      const index: number = ev ? Number(ev.index) : -1;
      const amountHandle: string = ev?.amountHandle ?? enc.encryptedValues[1];
      const limitHandle: string = ev?.limitHandle ?? enc.encryptedValues[2];
      if (index >= 0) saveNote(batchId, index, { side, amount: amountStr, limit: limitStr });

      setSteps({ validate: 'done', encrypt: 'done', sign: 'done', done: 'done' });
      setDetails((d) => ({ ...d, sign: <>Mined in block {Number(receipt.blockNumber)} · <TxLink hash={hash} /></> }));
      setResult({ batchId, index, amountHandle, limitHandle, hash });
      // The plaintext inputs are never shown again after encryption.
      setAmountStr('');
      setLimitStr('');
    } catch (e) {
      setErr(mapError(e));
      setSteps((s) => {
        const next = { ...s };
        for (const k of ['validate', 'encrypt', 'sign'] as const) if (next[k] === 'active') next[k] = 'error';
        return next;
      });
    } finally {
      setBusy(false);
    }
  }

  const stepDefs: StepDef[] = [
    { key: 'validate', label: 'Validate order (balance, batch window, operator)', state: steps.validate, detail: details.validate },
    { key: 'encrypt', label: 'Encrypt in your browser (WASM FHE)', state: steps.encrypt, detail: details.encrypt },
    { key: 'sign', label: 'Confirm in wallet — submitOrder', state: steps.sign, detail: details.sign },
    { key: 'done', label: 'Submitted — masked on the board', state: steps.done, detail: details.done },
  ];

  return (
    <section className="card" aria-label="Order ticket">
      <div className="row between">
        <h2>Order ticket</h2>
        <span className="small muted">settles at the oracle clearing price</span>
      </div>

      {loading && !view ? <div className="small muted">Reading the live batch… <Spinner /></div> : null}
      {viewError ? <Notice tone="err">{viewError}</Notice> : null}
      {view ? (
        st === 1 ? (
          <div className={`notice ${live ? '' : 'warn'}`}>
            Batch <b>#{String(view.id)}</b> · {view.batch.orderCount} / {view.maxOrders} orders ·{' '}
            {live ? (
              <>closes in <b className="mono">{fmtCountdown(Number(view.batch.closesAt) - now)}</b></>
            ) : (
              <>window ended — <Link to={`/batch/${String(view.id)}`}>close &amp; settle →</Link></>
            )}
          </div>
        ) : (
          <Notice tone="warn">
            Batch #{String(view.id)} is <b>{stateName(st)}</b> — not accepting orders.{' '}
            <Link to={`/batch/${String(view.id)}`}>Settlement view →</Link>
          </Notice>
        )
      ) : !loading ? (
        <Notice tone="warn">
          No batch is open. <Link to="/">Open one from the board →</Link>
        </Notice>
      ) : null}

      <div className="seg" role="group" aria-label="Side">
        <button type="button" data-testid="side-buy" className={`segbtn ${side === 'buy' ? 'on buy' : ''}`} aria-pressed={side === 'buy'} onClick={() => setSide('buy')}>
          BUY cWBNB
        </button>
        <button type="button" data-testid="side-sell" className={`segbtn ${side === 'sell' ? 'on sell' : ''}`} aria-pressed={side === 'sell'} onClick={() => setSide('sell')}>
          SELL cWBNB
        </button>
      </div>
      <p className="small muted">
        {side === 'buy'
          ? 'Bid: pay cUSDC, receive cWBNB. Limit = the most you will pay per WBNB.'
          : 'Ask: sell cWBNB, receive cUSDC. Limit = the least you will accept per WBNB.'}
      </p>

      <div className="grid-fields">
        <div className="field">
          <label htmlFor="amount">{side === 'buy' ? 'Size — cUSDC to spend' : 'Size — cWBNB to sell'}</label>
          <input
            id="amount"
            className="input mono"
            inputMode="decimal"
            autoComplete="off"
            placeholder={side === 'buy' ? 'e.g. 120' : 'e.g. 0.10'}
            value={amountStr}
            onChange={(e) => setAmountStr(e.target.value)}
            disabled={busy}
          />
        </div>
        <div className="field">
          <label htmlFor="limit">Limit price — USDC per WBNB</label>
          <input
            id="limit"
            className="input mono"
            inputMode="decimal"
            autoComplete="off"
            placeholder="e.g. 600"
            value={limitStr}
            onChange={(e) => setLimitStr(e.target.value)}
            disabled={busy}
          />
          {oracle.data ? <div className="small muted">oracle price: {fmtPrice(oracle.data.price)} USDC/WBNB</div> : null}
        </div>
      </div>

      {w.address && !opsOk ? (
        <Notice tone="warn">
          Operator not approved yet — settlement pulls the owed leg via ERC-7984 <span className="mono">transferFrom</span>.{' '}
          <button
            type="button"
            className="btn ghost small"
            onClick={() => document.getElementById('operator')?.scrollIntoView({ behavior: 'smooth', block: 'center' })}
          >
            Go to operator approval
          </button>
        </Notice>
      ) : null}

      <button type="button" className="btn wide" onClick={submit} disabled={busy || !w.address} data-testid="submit-order">
        {busy ? <><Spinner /> Encrypting / submitting…</> : 'Encrypt & submit order'}
      </button>
      <p className="tiny muted">
        Encryption happens in your browser before anything is sent — your side, size and limit never leave this device in plaintext.
        After submission the ciphertexts live on-chain; only the two batch aggregates are ever revealed.
      </p>

      {err ? <Notice tone="err">{err}</Notice> : null}

      {steps.validate !== 'idle' ? <Stepper steps={stepDefs} /> : null}

      {result ? (
        <div className="result card" data-testid="order-result">
          <div className="row between">
            <strong>Order submitted — masked</strong>
            <Chip tone="ok">submitted</Chip>
          </div>
          <p className="small" style={{ margin: '8px 0' }}>
            Order <b className="mono">#{result.index}</b> in batch <b className="mono">#{String(result.batchId)}</b>. Side, size and limit are
            now ciphertexts — your plaintext inputs were cleared and are not shown again.
          </p>
          <div className="kvlist">
            <div className="kv"><span className="k">side</span><span className="v"><span className="masked">🔒 ••••</span></span></div>
            <div className="kv"><span className="k">amount ciphertext</span><span className="v"><HandleChip value={result.amountHandle} /></span></div>
            <div className="kv"><span className="k">limit ciphertext</span><span className="v"><HandleChip value={result.limitHandle} /></span></div>
            <div className="kv"><span className="k">transaction</span><span className="v"><TxLink hash={result.hash} /></span></div>
          </div>
          <div className="row mt8">
            <Link className="btn ghost small" to="/">View it masked on the board →</Link>
            <Link className="btn ghost small" to="/portfolio">Portfolio →</Link>
          </div>
        </div>
      ) : null}
    </section>
  );
}

/* ---------------------------------------------------------------------------------------------- */
/* Confidential balances                                                                           */
/* ---------------------------------------------------------------------------------------------- */

function BalancesCard({
  revealed,
  busy,
  msg,
  onReveal,
}: {
  revealed: Balances;
  busy: boolean;
  msg: Msg | null;
  onReveal: () => void;
}) {
  const w = useWallet();
  const handles = usePoll(
    async () => {
      if (!w.address) return null;
      const [q, b] = await Promise.all([readConfHandle(CUSDC, w.address), readConfHandle(CWBNB, w.address)]);
      return { q, b };
    },
    [w.address],
    3500,
  );

  return (
    <section className="card" id="balances">
      <div className="row between">
        <h2>Your confidential balances</h2>
        <Chip tone="default">ERC-7984</Chip>
      </div>
      {!w.address ? (
        <p className="muted small">Connect a wallet to see your ciphertext balance handles.</p>
      ) : (
        <>
          <div className="kvlist">
            <div className="kv">
              <span className="k">cUSDC · quote</span>
              <span className="v">
                {revealed.quote !== undefined ? <b className="mono" data-testid="bal-quote">{fmtAmount(revealed.quote)}</b> : <span className="masked">••••••</span>}{' '}
                <HandleChip value={handles.data?.q} label="cUSDC balance handle" />
              </span>
            </div>
            <div className="kv">
              <span className="k">cWBNB · base</span>
              <span className="v">
                {revealed.base !== undefined ? <b className="mono" data-testid="bal-base">{fmtAmount(revealed.base)}</b> : <span className="masked">••••••</span>}{' '}
                <HandleChip value={handles.data?.b} label="cWBNB balance handle" />
              </span>
            </div>
          </div>
          <button type="button" className="btn ghost small" onClick={onReveal} disabled={busy} data-testid="reveal-balances">
            {busy ? <><Spinner /> Decrypting…</> : 'Reveal my balances (1 permit signature)'}
          </button>
          <p className="tiny muted">
            Balances are encrypted on-chain. Decryption asks for one EIP-712 permit covering both tokens and happens in this tab.
          </p>
          {msg ? <div data-testid="balances-msg"><Notice tone={msg.tone === 'ok' ? 'ok' : 'err'}>{msg.text}</Notice></div> : null}
        </>
      )}
    </section>
  );
}

/* ---------------------------------------------------------------------------------------------- */
/* Operator approval                                                                               */
/* ---------------------------------------------------------------------------------------------- */

function OperatorPanel() {
  const w = useWallet();
  const op = usePoll(
    async () => {
      if (!w.address) return null;
      const [q, b] = await Promise.all([readIsOperator(CUSDC, w.address, VEILBATCH), readIsOperator(CWBNB, w.address, VEILBATCH)]);
      return { q, b };
    },
    [w.address],
    4000,
  );
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<Msg | null>(null);
  const both = !!op.data?.q && !!op.data?.b;

  async function approveBoth() {
    if (!w.address) return;
    setBusy(true);
    setMsg(null);
    try {
      const wc = await w.getWalletClient();
      const h1 = await writeAndWait(wc, { address: CUSDC, abi: wrapperAbi, functionName: 'setOperator', args: [VEILBATCH, OPERATOR_UNTIL] });
      const h2 = await writeAndWait(wc, { address: CWBNB, abi: wrapperAbi, functionName: 'setOperator', args: [VEILBATCH, OPERATOR_UNTIL] });
      setMsg({ tone: 'ok', text: <>Operator approved on both tokens · <TxLink hash={h1.hash} /> <TxLink hash={h2.hash} /></> });
      op.reload();
    } catch (e) {
      setMsg({ tone: 'err', text: mapError(e) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card" id="operator">
      <div className="row between">
        <h2>Operator approval</h2>
        <Chip tone={both ? 'ok' : op.data ? 'warn' : 'default'}>{both ? 'approved' : op.data ? 'missing' : '—'}</Chip>
      </div>
      <p className="small muted">
        VeilBatch is escrow-less: at settlement it pulls the owed leg via ERC-7984 <span className="mono">transferFrom</span>. Approve it as
        operator on both tokens — one tx per token, revocable by setting a shorter <span className="mono">validUntil</span>.
      </p>
      {w.address ? (
        <>
          <div className="row gap8">
            <Chip tone={op.data?.q ? 'ok' : 'danger'}>cUSDC {op.data?.q ? 'approved ✔' : 'not approved'}</Chip>
            <Chip tone={op.data?.b ? 'ok' : 'danger'}>cWBNB {op.data?.b ? 'approved ✔' : 'not approved'}</Chip>
          </div>
          <button type="button" className="btn small" onClick={approveBoth} disabled={busy || both} data-testid="approve-operator">
            {busy ? <><Spinner /> Approving…</> : both ? 'Both tokens approved' : 'Approve VeilBatch on both tokens'}
          </button>
        </>
      ) : (
        <p className="small muted">Connect a wallet first.</p>
      )}
      {msg ? <div data-testid="operator-msg"><Notice tone={msg.tone === 'ok' ? 'ok' : 'err'}>{msg.text}</Notice></div> : null}
    </section>
  );
}

/* ---------------------------------------------------------------------------------------------- */
/* Shield panels (mock ERC-20 → ERC-7984 wrapper)                                                  */
/* ---------------------------------------------------------------------------------------------- */

const TOKEN_CFG = {
  quote: {
    title: 'Test USDC → cUSDC',
    underlying: USDCMOCK,
    wrapper: CUSDC,
    sym: 'USDC',
    csym: 'cUSDC',
    mintDefault: '1000',
    shieldDefault: '100',
  },
  base: {
    title: 'Mock WBNB → cWBNB',
    underlying: MWBNB,
    wrapper: CWBNB,
    sym: 'WBNB',
    csym: 'cWBNB',
    mintDefault: '10',
    shieldDefault: '1',
  },
} as const;

function ShieldPanel({ kind }: { kind: 'quote' | 'base' }) {
  const cfg = TOKEN_CFG[kind];
  const w = useWallet();
  const [mintStr, setMintStr] = useState<string>(cfg.mintDefault);
  const [shieldStr, setShieldStr] = useState<string>(cfg.shieldDefault);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<Msg | null>(null);

  const bal = usePoll(
    async () => {
      if (!w.address) return null;
      const [u, a] = await Promise.all([
        readErc20Balance(cfg.underlying, w.address),
        readAllowance(cfg.underlying, w.address, cfg.wrapper),
      ]);
      return { u, a };
    },
    [w.address],
    4000,
  );
  const handle = usePoll(async () => (w.address ? readConfHandle(cfg.wrapper, w.address) : null), [w.address, busy], 4000);

  async function doMint() {
    if (!w.address) return;
    setMsg(null);
    setBusy('mint');
    try {
      const amt = parseUnitsStrict(mintStr);
      if (amt === null || amt <= 0n) throw new Error('Enter a valid mint amount.');
      const wc = await w.getWalletClient();
      const { hash } = await writeAndWait(wc, { address: cfg.underlying, abi: erc20Abi, functionName: 'mint', args: [w.address, amt] });
      setMsg({ tone: 'ok', text: <>Minted {fmtAmount(amt)} {cfg.sym} · <TxLink hash={hash} /></> });
      bal.reload();
    } catch (e) {
      setMsg({ tone: 'err', text: mapError(e) });
    } finally {
      setBusy(null);
    }
  }

  async function doApprove() {
    if (!w.address) return;
    setMsg(null);
    setBusy('approve');
    try {
      const amt = parseUnitsStrict(shieldStr);
      if (amt === null || amt <= 0n) throw new Error('Enter a valid shield amount.');
      const wc = await w.getWalletClient();
      const { hash } = await writeAndWait(wc, { address: cfg.underlying, abi: erc20Abi, functionName: 'approve', args: [cfg.wrapper, amt] });
      setMsg({ tone: 'ok', text: <>Approved the {cfg.csym} wrapper for {fmtAmount(amt)} {cfg.sym} · <TxLink hash={hash} /></> });
      bal.reload();
    } catch (e) {
      setMsg({ tone: 'err', text: mapError(e) });
    } finally {
      setBusy(null);
    }
  }

  async function doShield() {
    if (!w.address) return;
    setMsg(null);
    setBusy('shield');
    try {
      const amt = parseUnitsStrict(shieldStr);
      if (amt === null || amt <= 0n) throw new Error('Enter a valid shield amount.');
      const wc = await w.getWalletClient();
      const { hash } = await writeAndWait(wc, { address: cfg.wrapper, abi: wrapperAbi, functionName: 'wrap', args: [w.address, amt] });
      setMsg({ tone: 'ok', text: <>Shielded {fmtAmount(amt)} {cfg.sym} → {cfg.csym}. Your encrypted balance handle is updated below. · <TxLink hash={hash} /></> });
      bal.reload();
      handle.reload();
    } catch (e) {
      setMsg({ tone: 'err', text: mapError(e) });
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="card" aria-label={cfg.title}>
      <div className="row between">
        <h2>{cfg.title}</h2>
        <Chip tone="default">ERC-7984 wrapper</Chip>
      </div>
      <p className="small muted">
        Wrap an ERC-20 into a confidential token. The wrapper keeps the same 6-dp granularity; on-chain balances become encrypted
        <span className="mono"> euint64 </span>handles.
      </p>

      <div className="field">
        <label htmlFor={`mint-${kind}`}>Mint mock {cfg.sym} (open faucet)</label>
        <div className="row nowrap">
          <input
            id={`mint-${kind}`}
            className="input mono grow"
            inputMode="decimal"
            value={mintStr}
            onChange={(e) => setMintStr(e.target.value)}
            disabled={!!busy}
          />
          <button type="button" data-testid={`mint-btn-${kind}`} className="btn ghost small" onClick={doMint} disabled={!w.address || !!busy}>
            {busy === 'mint' ? <Spinner /> : 'Mint'}
          </button>
        </div>
      </div>

      <div className="field">
        <label htmlFor={`shield-${kind}`}>Shield into {cfg.csym} — approve, then wrap</label>
        <div className="row nowrap">
          <input
            id={`shield-${kind}`}
            className="input mono grow"
            inputMode="decimal"
            value={shieldStr}
            onChange={(e) => setShieldStr(e.target.value)}
            disabled={!!busy}
          />
          <button type="button" data-testid={`approve-btn-${kind}`} className="btn ghost small" onClick={doApprove} disabled={!w.address || !!busy}>
            {busy === 'approve' ? <Spinner /> : 'Approve'}
          </button>
          <button type="button" data-testid={`shield-btn-${kind}`} className="btn small" onClick={doShield} disabled={!w.address || !!busy}>
            {busy === 'shield' ? <Spinner /> : 'Shield'}
          </button>
        </div>
      </div>

      <div className="kvlist">
        <div className="kv">
          <span className="k">wallet {cfg.sym}</span>
          <span className="v mono">{w.address && bal.data ? fmtAmount(bal.data.u) : '—'}</span>
        </div>
        <div className="kv">
          <span className="k">allowance → {cfg.csym}</span>
          <span className="v mono">{w.address && bal.data ? fmtAmount(bal.data.a) : '—'}</span>
        </div>
        <div className="kv">
          <span className="k">{cfg.csym} ciphertext</span>
          <span className="v"><HandleChip value={handle.data ?? undefined} label={`${cfg.csym} balance handle`} /></span>
        </div>
      </div>

      {!w.address ? <p className="small muted">Connect a wallet first.</p> : null}
      {msg ? <div data-testid={`shield-msg-${kind}`}><Notice tone={msg.tone === 'ok' ? 'ok' : 'err'}>{msg.text}</Notice></div> : null}
    </section>
  );
}
