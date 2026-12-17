import { Link } from 'react-router-dom';
import { REPO_URL } from '../config';

export default function UnderTheHood() {
  return (
    <div className="stack">
      <section className="card">
        <div className="eyebrow">Under the hood</div>
        <h1>How a sealed batch clears without seeing your order</h1>
        <p className="muted">
          VeilBatch is a batch auction on BNB Smart Chain testnet. Traders submit <em>encrypted</em> orders (side, size, limit) using Zama's
          FHEVM. When the window closes, the contract sums eligible volumes <em>in ciphertext</em>, the KMS publicly decrypts only those two
          aggregate volumes, and every fill is computed homomorphically as a pro-rata fraction. No individual order is ever revealed.
        </p>
      </section>

      <section className="card">
        <h2>The lifecycle</h2>
        <ol className="flow">
          <li>
            <b>Encrypt in the browser.</b> The SDK runs TFHE-WASM locally: side → <span className="mono">ebool</span>, size and limit →{' '}
            <span className="mono">euint64</span>, plus an input proof bound to (contract, trader).
          </li>
          <li>
            <b>Submit.</b> <span className="mono">submitOrder</span> stores three ciphertext handles and applies an encrypted range guard
            (out-of-range → zero-size order). Calldata carries only ciphertexts.
          </li>
          <li>
            <b>Window closes → closeBatch.</b> The oracle price is read on-chain. Each non-cancelled order's encrypted limit is compared with
            the price via <span className="mono">FHE.select</span>; eligible bids and asks are summed into <span className="mono">encBuyVol</span>{' '}
            and <span className="mono">encSellVolQuote</span>, both made publicly decryptable.
          </li>
          <li>
            <b>KMS public reveal.</b> Off-chain, the relayer decrypts those two handles to cleartexts + a signed proof; anyone submits them to{' '}
            <span className="mono">revealBatch</span>, which re-checks the proof with <span className="mono">FHE.checkSignatures</span> and
            stores the plaintext ratios:{' '}
            <span className="mono">buyRatio = ceil(matched/buyVol)</span>, <span className="mono">sellRatio = floor(matched/sellVolQuote)</span>.
          </li>
          <li>
            <b>Pass A — collect.</b> For each order, <span className="mono">collect(id, i)</span> constructs the encrypted owed leg, calls
            ERC-7984 <span className="mono">transferFrom</span> (the trader pre-approved the contract as operator), and measures the balance
            delta on both tokens.
          </li>
          <li>
            <b>Pass B — distribute.</b> <span className="mono">distribute(id, i)</span> computes the counter-leg from the measured deltas,
            caps it at the pool balance with <span className="mono">FHE.min</span>, transfers it to the trader and grants the trader ACL on
            the payout handles. <span className="mono">finishBatch</span> marks the batch Settled; <span className="mono">sweepDust</span>{' '}
            sends rounding residue to the treasury, encrypted.
          </li>
        </ol>
        <div className="row">
          <Link className="btn ghost small" to="/batch/1">Open a batch receipt →</Link>
          <Link className="btn ghost small" to="/">Board →</Link>
        </div>
      </section>

      <section className="card">
        <h2>What stays encrypted / who can decrypt</h2>
        <div className="tablewrap">
          <table className="conftable">
            <thead>
              <tr>
                <th>Data</th>
                <th>Where</th>
                <th>Encrypted?</th>
                <th>Who can decrypt</th>
              </tr>
            </thead>
            <tbody>
              <tr><td>Order side (bid / ask)</td><td className="mono">Order.isBuy (ebool)</td><td>Yes</td><td>Trader (as input); contract via ACL</td></tr>
              <tr><td>Order size</td><td className="mono">Order.amount (euint64)</td><td>Yes</td><td>Trader; contract via ACL</td></tr>
              <tr><td>Limit price</td><td className="mono">Order.limitPrice (euint64)</td><td>Yes</td><td>Trader; contract via ACL</td></tr>
              <tr><td>Per-order fill / payouts</td><td className="mono">outQuote, outBase</td><td>Yes</td><td><b>Only that trader</b> — <span className="mono">FHE.allow(handle, trader)</span>; contract via ACL</td></tr>
              <tr><td>Amount pulled in pass A</td><td className="mono">quoteRecv / baseRecv</td><td>Yes</td><td>Contract only (not even the trader)</td></tr>
              <tr><td>Aggregate eligible buy volume</td><td className="mono">encBuyVol</td><td>Revealed at close</td><td>Everyone, via KMS proof — deliberate, needed for pro-rata</td></tr>
              <tr><td>Aggregate eligible sell volume (quote)</td><td className="mono">encSellVolQuote</td><td>Revealed at close</td><td>Everyone, via KMS proof</td></tr>
              <tr><td>Clearing price, matched, ratios</td><td>plaintext after reveal</td><td>Public</td><td>Everyone</td></tr>
              <tr><td>Order count, trader addresses, timestamps, tx existence</td><td>on-chain</td><td>Public by design</td><td>Everyone (inherent to ERC-7984)</td></tr>
              <tr><td>Contract token balances between passes</td><td>ERC-7984 balances</td><td>Encrypted</td><td>Contract; treasury sweep is encrypted</td></tr>
            </tbody>
          </table>
        </div>
        <p className="small muted">
          The <b>only</b> deliberate public disclosure is the two aggregate volumes after the batch closes — the minimum needed to compute a
          pro-rata ratio without an encrypted divisor.
        </p>
      </section>

      <div className="grid2">
        <section className="card">
          <h2>Bounds, rounding & dust</h2>
          <ul className="bullets small muted">
            <li>Order size and limit are ciphertext-range-guarded: <span className="mono">amount ≤ 1,000 tokens</span>,{' '}
              <span className="mono">0 &lt; limit ≤ 1,000</span>; anything out of range becomes a zero-size order (never a revert).</li>
            <li>Max 8 orders per batch (the HCU budget of <span className="mono">closeBatch</span> is designed for 8).</li>
            <li>ERC-7984 transfers are all-or-nothing (zero moved if short), so payouts are capped with{' '}
              <span className="mono">FHE.min(owed, balance)</span>; buy ratio rounds <b>up</b>, sell ratio rounds <b>down</b>, so the pool
              never over-owes.</li>
            <li>Sub-unit rounding dust (≤ 1 base unit per order) stays in the contract and is swept to the treasury encrypted.</li>
            <li>Settlement is escrow-less: pass A pulls what is actually there, measured by balance delta; a short trader cannot drain others.</li>
            <li>Clearing price comes from an oracle (MockOracle on testnet; Chainlink/Pyth path for mainnet) — the one external trust
              assumption.</li>
          </ul>
        </section>
        <section className="card">
          <h2>Measured numbers &amp; links</h2>
          <ul className="bullets small muted">
            <li><b>HCU (mock stack, 8 orders):</b> closeBatch 7.02M global / 2.58M depth; collect 2.74M / 2.01M; distribute 3.88M / 1.72M —
              under the 20M / 5M per-tx limits.</li>
            <li><b>Live gas (chain 97):</b> submitOrder ≈ 0.63M; closeBatch (8 orders) ≈ 2.80M; revealBatch ≈ 0.42M; collect ≈ 1.15M;
              distribute ≈ 1.07M; sweepDust ≈ 0.73M.</li>
            <li><b>Fuzz:</b> 200 random batches matched a bigint reference model (fills, dust, conservation) with 0 mismatches.</li>
          </ul>
          <div className="row">
            <a className="btn ghost small" href={REPO_URL} target="_blank" rel="noreferrer">GitHub repo ↗</a>
            <a className="btn ghost small" href={`${REPO_URL}/blob/main/docs/M2-NOTES.md`} target="_blank" rel="noreferrer">M2 notes ↗</a>
            <a className="btn ghost small" href={`${REPO_URL}/blob/main/docs/e2e-m2.json`} target="_blank" rel="noreferrer">Live e2e JSON ↗</a>
            <a className="btn ghost small" href={`${REPO_URL}/blob/main/docs/hcu-mock.json`} target="_blank" rel="noreferrer">HCU report ↗</a>
          </div>
          <p className="tiny muted">
            Testnet only. Known limits: oracle-based clearing price (not discovered in an encrypted book); side is encrypted but timing,
            addresses and order count are public; 8 orders per batch; 6-dp tokens; no encrypted division.
          </p>
        </section>
      </div>
    </div>
  );
}
