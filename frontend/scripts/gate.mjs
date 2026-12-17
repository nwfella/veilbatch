// M3 browser gate — drives the real app in headless Chrome over CDP (dev server + dev burner).
// Covers: settled-slate cleanup, operator approval, shield panels, balance reveal, permissionless
// openBatch, BUY + SELL encrypted order submission inside the live window, masked feed, portfolio,
// closeBatch → KMS public reveal → pass A / pass B settlement → sweep, fill decryption,
// under-the-hood page, mobile layout (390 / 320), console cleanliness.
//
// Run:  node scripts/gate.mjs   (expects `npm run dev` on 127.0.0.1:5173 and frontend/.env.local burner)
import fs from 'node:fs';
import { launch } from './cdp.mjs';

const RAW = process.env.GATE_URL || 'http://127.0.0.1:5173/';
const BASE = RAW.replace(/\/?$/, '/');
const OUT = 'gate-out';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
function check(name, ok, detail = '') {
  const pass = !!ok;
  results.push({ name, ok: pass, detail: String(detail) });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + String(detail).slice(0, 220) : ''}`);
  return pass;
}

let cdp;
for (let attempt = 1; attempt <= 3 && !cdp; attempt++) {
  try {
    cdp = await launch({ width: 1280, height: 900 });
  } catch (e) {
    console.log(`chrome launch attempt ${attempt} failed: ${e.message}`);
    await sleep(2000);
  }
}
if (!cdp) {
  console.error('could not launch Chrome after 3 attempts');
  process.exit(1);
}
const txt = (sel) => cdp.eval(`document.querySelector(${JSON.stringify(sel)})?.innerText ?? ''`, false);
const setInput = (sel, value) =>
  cdp.eval(
    `(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; setter.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`,
    false,
  );
const bodyText = () => cdp.eval('document.body.innerText', false);

let batchId = 0;

/** Bring the chain to "current batch Settled/Aborted" (no open batch) so the gate is re-runnable. */
async function ensureSettled() {
  for (let round = 0; round < 5; round++) {
    await cdp.navigate(`${BASE}?burner=1#/`);
    await cdp.waitFor(`!!document.querySelector('[data-testid="hero-state"]')`, 45000, 'board hero (cleanup)');
    await sleep(2000);
    const st = await txt('[data-testid="hero-state"]');
    const heroTxt = await cdp.eval(`document.querySelector('.hero')?.innerText ?? ''`, false);
    const id = Number(((heroTxt.match(/#(\d+)/) || [])[1]) || 0);
    console.log(`  cleanup round ${round}: state=${st} batch=#${id}`);
    if (st === 'Settled' || st === 'Aborted') return;
    if (st === 'Open') {
      // wait for the window (bounded: 180 s batch + margin) then close from the board
      await cdp.waitFor(`document.querySelector('[data-testid="countdown"]')?.innerText === '00:00'`, 220000, 'window end (cleanup)');
      await cdp.click('[data-testid="close-batch-board"]');
      await cdp.waitFor(`document.querySelector('[data-testid="hero-state"]')?.innerText !== 'Open'`, 60000, 'close (cleanup)');
      continue;
    }
    if (st === 'Closed') {
      await cdp.navigate(`${BASE}?burner=1#/batch/${id}`);
      await cdp.waitFor(`!!document.querySelector('[data-testid="reveal-agg"]')`, 30000, 'cleanup reveal button');
      await cdp.click('[data-testid="reveal-agg"]');
      await cdp.waitFor(
        `(() => { const t = document.querySelector('[data-testid="batch-state"]')?.innerText; return t === 'Settled' || t === 'Settling' || t === 'Aborted'; })()`,
        150000,
        'cleanup reveal',
      );
      continue;
    }
    if (st === 'Settling') {
      await cdp.navigate(`${BASE}?burner=1#/batch/${id}`);
      await cdp.waitFor(`!!document.querySelector('[data-testid="batch-state"]')`, 30000, 'cleanup batch page');
      await sleep(1500);
      if (await cdp.eval(`!!document.querySelector('[data-testid="collect-all"]')`, false)) {
        await cdp.click('[data-testid="collect-all"]');
        await cdp.waitFor(`!document.querySelector('[data-testid="collect-next"]')`, 120000, 'cleanup collect');
      }
      await cdp.waitFor(`!!document.querySelector('[data-testid="distribute-all"]') || !!document.querySelector('[data-testid="finish-batch"]')`, 30000, 'cleanup distribute');
      if (await cdp.eval(`!!document.querySelector('[data-testid="distribute-all"]')`, false)) await cdp.click('[data-testid="distribute-all"]');
      else await cdp.click('[data-testid="finish-batch"]');
      await cdp.waitFor(`document.querySelector('[data-testid="batch-state"]')?.innerText === 'Settled'`, 150000, 'cleanup settle');
      continue;
    }
  }
  throw new Error('cleanup: could not reach a settled batch');
}

try {
  fs.mkdirSync(OUT, { recursive: true });
  await cdp.viewport(1280, 900);

  /* ================= A. boot + clean slate ================= */
  await cdp.navigate(`${BASE}?burner=1#/`);
  await cdp.waitFor(`document.querySelector('#root')?.innerText?.includes('LIVE BATCH')`, 45000, 'board root');
  const title = await cdp.eval('document.title', false);
  check('board boots — title', title.includes('VeilBatch'), title);
  await cdp.waitFor(`document.querySelector('.wallet')?.innerText?.includes('burner')`, 15000, 'dev burner connected');
  check('dev burner auto-connected in header', (await txt('.wallet')).includes('0xF840…c767'), (await txt('.wallet')).replace(/\n/g, ' '));

  await ensureSettled();
  check('clean slate reached (current batch Settled/Aborted)', true);

  /* ================= B. Trade setup (no open batch needed) ================= */
  await cdp.navigate(`${BASE}?burner=1#/trade`);
  await cdp.waitFor(`document.querySelector('#root')?.innerText?.includes('Encrypted order ticket')`, 45000, 'trade page');
  await cdp.waitFor(`document.querySelector('.wallet')?.innerText?.includes('burner')`, 15000, 'burner on trade page');
  await cdp.waitFor(`!!document.querySelector('[data-testid="approve-operator"]')`, 15000, 'operator panel');
  await sleep(1500);
  if (!(await cdp.eval(`document.querySelector('[data-testid="approve-operator"]')?.disabled`, false))) {
    await cdp.click('[data-testid="approve-operator"]');
    await cdp.waitFor(
      `(() => { const b = document.querySelector('[data-testid="approve-operator"]'); return !!b && b.disabled && b.innerText.includes('Both tokens approved'); })()`,
      90000,
      'operator approved on both tokens',
    );
  }
  check('operator approved on cUSDC + cWBNB (setOperator)', (await txt('#operator')).includes('Both tokens approved'));

  await cdp.click('[data-testid="mint-btn-quote"]');
  await cdp.waitFor(`document.querySelector('[data-testid="shield-msg-quote"]')?.innerText?.includes('Minted')`, 60000, 'mint USDCMock');
  check('mint mock USDC (open faucet)', true);
  await cdp.click('[data-testid="approve-btn-quote"]');
  await cdp.waitFor(`document.querySelector('[data-testid="shield-msg-quote"]')?.innerText?.includes('Approved the cUSDC wrapper')`, 60000, 'approve USDCMock');
  check('approve USDCMock → cUSDC wrapper', true);
  await cdp.click('[data-testid="shield-btn-quote"]');
  await cdp.waitFor(`document.querySelector('[data-testid="shield-msg-quote"]')?.innerText?.includes('Shielded 100.00 USDC')`, 60000, 'shield 100 USDC');
  check('shield 100 USDC → cUSDC (wrap)', true);

  await cdp.click('[data-testid="mint-btn-base"]');
  await cdp.waitFor(`document.querySelector('[data-testid="shield-msg-base"]')?.innerText?.includes('Minted')`, 60000, 'mint mWBNB');
  await cdp.click('[data-testid="approve-btn-base"]');
  await cdp.waitFor(`document.querySelector('[data-testid="shield-msg-base"]')?.innerText?.includes('Approved the cWBNB wrapper')`, 60000, 'approve mWBNB');
  await cdp.click('[data-testid="shield-btn-base"]');
  await cdp.waitFor(`document.querySelector('[data-testid="shield-msg-base"]')?.innerText?.includes('Shielded 1.00 WBNB')`, 60000, 'shield 1 WBNB');
  check('shield 1 WBNB → cWBNB (wrap)', true);

  check('confidential balance handles shown as ciphertext chips', (await cdp.eval(`document.querySelectorAll('#balances .handle').length`, false)) >= 2);
  await cdp.click('[data-testid="reveal-balances"]');
  await cdp.waitFor(`!!document.querySelector('[data-testid="bal-quote"]')`, 150000, 'revealed cUSDC balance');
  await cdp.waitFor(`!!document.querySelector('[data-testid="bal-base"]')`, 10000, 'revealed cWBNB balance');
  const balQ = await txt('[data-testid="bal-quote"]');
  const balB = await txt('[data-testid="bal-base"]');
  check('reveal balances via one EIP-712 permit (browser decryption)', /^[\d,]+\.\d{2}$/.test(balQ) && /^[\d,]+\.\d{2}$/.test(balB), `cUSDC=${balQ} cWBNB=${balB}`);
  await cdp.screenshot(`${OUT}/02-trade-shield-reveal.png`, { full: true });

  /* ================= C. Open a fresh batch right before ordering ================= */
  await cdp.navigate(`${BASE}?burner=1#/`);
  await cdp.waitFor(`!!document.querySelector('[data-testid="hero-state"]')`, 45000, 'board before open');
  await sleep(1800);
  const preSt = await txt('[data-testid="hero-state"]');
  if (preSt === 'Settled' || preSt === 'Aborted') {
    await cdp.click('[data-testid="open-next-board"]');
    await cdp.waitFor(
      `(() => { const t = document.querySelector('[data-testid="hero-state"]')?.innerText; const cd = document.querySelector('[data-testid="countdown"]')?.innerText; return t === 'Open' && !!cd && cd !== '00:00'; })()`,
      45000,
      'open next batch',
    );
    check('openBatch from the board (permissionless) → live window', true);
  } else if (preSt !== 'Open') {
    throw new Error(`unexpected state before open: ${preSt}`);
  }
  const eyebrow = await txt('.hero .eyebrow');
  batchId = Number((eyebrow.match(/#(\d+)/) || [])[1] || 0);
  const cdTxt = await txt('[data-testid="countdown"]');
  check('live batch id + running countdown', batchId > 0 && /^\d{2}:\d{2}$/.test(cdTxt) && cdTxt !== '00:00', `${eyebrow} · ${cdTxt}`);
  check('feed starts empty for the fresh batch', (await cdp.eval(`document.querySelector('table')?.innerText?.includes('No orders yet')`, false)) === true);
  await cdp.screenshot(`${OUT}/01-board-open.png`);

  /* ================= D. Orders inside the window ================= */
  await cdp.navigate(`${BASE}?burner=1#/trade`);
  await cdp.waitFor(`document.querySelector('#root')?.innerText?.includes('Encrypted order ticket')`, 45000, 'trade page for orders');
  await cdp.waitFor(`document.querySelector('.wallet')?.innerText?.includes('burner')`, 15000, 'burner on trade page (orders)');
  await cdp.waitFor(`document.body.innerText.includes('Batch #${batchId}')`, 25000, 'ticket shows live batch');
  check('trade page shows the live batch in the ticket', true, `batch #${batchId}`);

  await setInput('#amount', '20');
  await setInput('#limit', '620');
  check('ticket inputs bound (controlled)', (await cdp.eval(`document.querySelector('#amount').value === '20' && document.querySelector('#limit').value === '620'`, false)) === true);
  await cdp.click('[data-testid="submit-order"]');
  await cdp.waitFor(`!!document.querySelector('[data-testid="order-result"]')`, 180000, 'BUY order submitted');
  const resTxt = await txt('[data-testid="order-result"]');
  check('BUY order submitted — masked result card (order #0)', resTxt.includes('Order #0') && resTxt.includes(`batch #${batchId}`), resTxt.replace(/\n/g, ' ').slice(0, 140));
  check('plaintext inputs cleared after encryption', (await cdp.eval(`document.querySelector('#amount').value === ''`, false)) === true);
  const stepperTxt = await cdp.eval(`document.querySelector('.stepper')?.innerText ?? ''`, false);
  check('submit stepper shows the 4 stages done', ['Validate', 'Encrypt in your browser', 'Confirm in wallet', 'Submitted'].every((s) => stepperTxt.includes(s)), stepperTxt.replace(/\n/g, ' | ').slice(0, 200));
  await cdp.screenshot(`${OUT}/03-trade-buy-submitted.png`);

  await cdp.click('[data-testid="side-sell"]');
  await setInput('#amount', '0.03');
  await setInput('#limit', '580');
  await cdp.click('[data-testid="submit-order"]');
  await cdp.waitFor(`(() => { const el = document.querySelector('[data-testid="order-result"]'); return !!el && el.innerText.includes('Order #1'); })()`, 180000, 'SELL order submitted');
  check('SELL order submitted — masked result card (order #1)', true);
  await cdp.screenshot(`${OUT}/04-trade-sell-submitted.png`);

  /* ================= E. Board: masked feed ================= */
  await cdp.navigate(`${BASE}?burner=1#/`);
  await cdp.waitFor(`document.body.innerText.includes('2 / 8 orders')`, 45000, 'board shows 2 / 8 orders');
  const feedRows = await cdp.eval(`[...document.querySelectorAll('table')][0]?.querySelectorAll('tbody tr').length ?? 0`, false);
  check('board feed shows 2 order rows', feedRows === 2, `rows=${feedRows}`);
  const maskedOk = await cdp.eval(
    `(() => { const rows = [...document.querySelectorAll('table')][0]?.querySelectorAll('tbody tr') ?? []; return rows.length === 2 && [...rows].every(r => { const c = r.querySelectorAll('td'); return c[2]?.innerText.includes('🔒') && c[3]?.innerText.trim() === '••••••' && c[4]?.innerText.trim() === '••••••'; }); })()`,
    false,
  );
  check('feed cells are masked (side 🔒, size ••••••, limit ••••••)', maskedOk === true);
  check('feed shows ciphertext handle chips', (await cdp.eval(`document.querySelectorAll('table .handle').length`, false)) >= 2);
  await cdp.waitFor(`document.querySelectorAll('table .txlink').length >= 2`, 20000, 'feed tx links');
  check('feed links submit txs to BscScan', (await cdp.eval(`document.querySelectorAll('table .txlink').length`, false)) >= 2);
  await cdp.screenshot(`${OUT}/05-board-masked-feed.png`, { full: true });

  /* ================= F. Portfolio (pre-settlement) ================= */
  await cdp.navigate(`${BASE}?burner=1#/portfolio`);
  await cdp.waitFor(`document.querySelectorAll('[data-testid="my-order"]').length >= 2`, 45000, 'portfolio lists orders');
  const pfTxt = await cdp.eval(`document.querySelector('[data-testid="my-orders"]')?.innerText ?? ''`, false);
  check('portfolio lists my 2 orders (masked + local note labels)', pfTxt.includes('order #0') && pfTxt.includes('order #1') && pfTxt.includes('BUY') && pfTxt.includes('SELL'));
  check('portfolio shows Cancel while batch is Open', (await cdp.eval(`[...document.querySelectorAll('[data-testid="my-order"] button')].some(b => b.innerText.includes('Cancel'))`, false)) === true);
  await cdp.screenshot(`${OUT}/06-portfolio-open.png`, { full: true });

  /* ================= G. Batch page: close → KMS reveal → settle ================= */
  await cdp.navigate(`${BASE}?burner=1#/batch/${batchId}`);
  await cdp.waitFor(`!!document.querySelector('[data-testid="batch-state"]')`, 30000, 'batch page');
  await cdp.waitFor(`!!document.querySelector('[data-testid="close-batch"]')`, 220000, 'window ended — close available');
  check('batch page shows Close enabled once the window ends', true, `batch #${batchId}`);
  await cdp.screenshot(`${OUT}/07-batch-awaiting-close.png`, { full: true });

  await cdp.click('[data-testid="close-batch"]');
  await cdp.waitFor(`document.querySelector('[data-testid="batch-state"]')?.innerText === 'Closed'`, 60000, 'batch Closed');
  check('closeBatch → Closed (oracle price locked)', true);

  await cdp.waitFor(`!!document.querySelector('[data-testid="reveal-agg"]')`, 20000, 'reveal button');
  const tRev = Date.now();
  await cdp.click('[data-testid="reveal-agg"]');
  await cdp.waitFor(`document.body.innerText.includes('proof verified ✔')`, 120000, 'KMS reveal + proof');
  check('KMS public decrypt + on-chain proof verified', true, `${Math.round((Date.now() - tRev) / 100) / 10}s`);
  const bTxt = await bodyText();
  check('revealed aggregates (buyVol 20.00 · sellVol 18.00 · matched 18.00)', bTxt.includes('20.00 USDC') && (bTxt.match(/18\.00 USDC/g) || []).length >= 2);
  check('revealed pro-rata ratios (buy 90.00% ceil · sell 100.00% floor)', bTxt.includes('90.00%') && bTxt.includes('100.00%'));
  await cdp.screenshot(`${OUT}/08-batch-revealed.png`, { full: true });

  await cdp.waitFor(`!!document.querySelector('[data-testid="collect-next"]')`, 20000, 'collect button');
  await cdp.click('[data-testid="collect-next"]');
  await cdp.waitFor(`document.body.innerText.includes('Collected order #0 (1 / 2)')`, 60000, 'collect #0');
  await cdp.click('[data-testid="collect-all"]');
  await cdp.waitFor(`document.body.innerText.includes('All 2 orders collected')`, 90000, 'collect remaining');
  check('pass A — collect 2 / 2 (measured balance deltas)', true);

  await cdp.waitFor(`!!document.querySelector('[data-testid="distribute-next"]')`, 20000, 'distribute button');
  await cdp.click('[data-testid="distribute-next"]');
  await cdp.waitFor(`document.body.innerText.includes('Paid order #0 (1 / 2)')`, 60000, 'distribute #0');
  await cdp.click('[data-testid="distribute-all"]');
  await cdp.waitFor(`document.querySelector('[data-testid="batch-state"]')?.innerText === 'Settled'`, 90000, 'batch Settled');
  check('pass B — distribute 2 / 2 + finishBatch → Settled', true);
  const evLinks = await cdp.eval(`document.querySelectorAll('.stepcard .txlink').length`, false);
  check('settlement evidence tx links rendered (close, reveal, 2 collect, 2 distribute, finish)', evLinks >= 7, `txlinks=${evLinks}`);
  await cdp.screenshot(`${OUT}/09-batch-settled.png`, { full: true });

  await cdp.waitFor(`!!document.querySelector('[data-testid="sweep-dust"]')`, 15000, 'sweep button');
  await cdp.click('[data-testid="sweep-dust"]');
  await cdp.waitFor(`document.body.innerText.includes('Residual dust swept')`, 60000, 'sweep dust');
  check('sweepDust → treasury (encrypted)', true);

  /* ================= H. Portfolio: decrypt my fills ================= */
  await cdp.navigate(`${BASE}?burner=1#/portfolio`);
  await cdp.waitFor(`document.querySelectorAll('[data-testid="my-order"]').length >= 2`, 45000, 'portfolio after settle');
  await cdp.waitFor(`document.body.innerText.includes('Settled')`, 20000, 'settled chip in portfolio');
  await cdp.click('[data-testid="decrypt-fills"]');
  await cdp.waitFor(`document.querySelectorAll('[data-testid="fill-decrypted"]').length >= 2`, 150000, 'fills decrypted');
  const rows = await cdp.eval(`[...document.querySelectorAll('[data-testid="my-order"]')].map(c => c.innerText.replace(/\\n/g, ' | '))`, false);
  const buyRow = rows.find((r) => r.includes('BUY')) || '';
  const sellRow = rows.find((r) => r.includes('SELL')) || '';
  check('BUY fill decrypted: +0.00 cUSDC / +0.03 cWBNB', buyRow.includes('+0.00 cUSDC') && buyRow.includes('+0.03 cWBNB'), buyRow.slice(0, 180));
  check('SELL fill decrypted: +18.00 cUSDC / +0.00 cWBNB', sellRow.includes('+18.00 cUSDC') && sellRow.includes('+0.00 cWBNB'), sellRow.slice(0, 180));
  check('portfolio no longer offers Cancel on a settled batch', (await cdp.eval(`[...document.querySelectorAll('[data-testid="my-order"] button')].some(b => b.innerText.includes('Cancel'))`, false)) === false);
  await cdp.screenshot(`${OUT}/10-portfolio-decrypted.png`, { full: true });

  /* ================= I. Under the hood ================= */
  await cdp.navigate(`${BASE}?burner=1#/under-the-hood`);
  await cdp.waitFor(`document.body.innerText.includes('What stays encrypted')`, 30000, 'under the hood');
  const confRows = await cdp.eval(`document.querySelectorAll('.conftable tbody tr').length`, false);
  check('under-the-hood: confidentiality table has 10 rows', confRows === 10, `rows=${confRows}`);
  await cdp.screenshot(`${OUT}/11-under-the-hood.png`, { full: true });

  /* ================= J. Mobile layout ================= */
  const overflowProbe = `(() => {
    const vw = window.innerWidth; const bad = [];
    for (const el of document.querySelectorAll('body *')) {
      if (el.closest('.tablewrap') || el.closest('.nav')) continue;
      const cs = getComputedStyle(el); if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      const r = el.getBoundingClientRect(); if (r.width <= 0 || r.height <= 0) continue;
      if (r.right > vw + 1 || r.left < -1) bad.push(el.tagName + '.' + String(el.className || '').split(' ')[0] + ':' + Math.round(r.left) + '-' + Math.round(r.right));
    }
    return { vw, innerW: window.innerWidth, scrollW: document.documentElement.scrollWidth, count: bad.length, sample: bad.slice(0, 5) };
  })()`;

  for (const [w, h, name] of [
    [390, 844, '390'],
    [320, 568, '320'],
  ]) {
    await cdp.viewport(w, h);
    await cdp.navigate(`${BASE}?burner=1#/`);
    await cdp.waitFor(`document.querySelector('#root')?.innerText?.includes('LIVE BATCH')`, 45000, `board @${name}`);
    await sleep(2500);
    const ov = await cdp.eval(overflowProbe, false);
    check(`board: no layout overflow at ${name}px`, ov.count === 0 && ov.vw === w && ov.scrollW <= w + 1, JSON.stringify(ov));
    await cdp.screenshot(`${OUT}/12-board-${name}.png`, { full: true });
  }

  await cdp.viewport(390, 844);
  await cdp.navigate(`${BASE}?burner=1#/trade`);
  await cdp.waitFor(`document.querySelector('#root')?.innerText?.includes('Encrypted order ticket')`, 45000, 'trade @390');
  await sleep(2500);
  const ovT = await cdp.eval(overflowProbe, false);
  check('trade: no layout overflow at 390px', ovT.count === 0 && ovT.vw === 390 && ovT.scrollW <= 391, JSON.stringify(ovT));
  await cdp.screenshot(`${OUT}/13-trade-390.png`, { full: true });

  /* ================= K. Console cleanliness ================= */
  check('zero uncaught exceptions across the whole run', cdp.errors.length === 0, cdp.errors.slice(0, 3).join(' | '));
  check('zero console errors across the whole run', cdp.consoleErrors.length === 0, cdp.consoleErrors.slice(0, 3).join(' | '));
} catch (e) {
  check(`gate aborted: ${e.message}`, false);
  console.error('exceptions:', cdp.errors.slice(0, 5));
  console.error('consoleErrors:', cdp.consoleErrors.slice(0, 5));
  console.error('console tail:', cdp.consoleAll.slice(-12));
  try {
    await cdp.screenshot(`${OUT}/99-abort.png`, { full: true });
  } catch {}
} finally {
  await cdp.close();
}

const passed = results.filter((r) => r.ok).length;
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(
  `${OUT}/gate-report.json`,
  JSON.stringify({ when: new Date().toISOString(), base: BASE, batchId, passed, total: results.length, results }, null, 1),
);
console.log(`\n${passed} / ${results.length} assertions passed${passed === results.length ? ' — GATE GREEN' : ' — GATE RED'}`);
if (passed !== results.length) process.exitCode = 1;
