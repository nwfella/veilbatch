import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { parseEventLogs, type TransactionReceipt } from 'viem';

// 6-decimal base units
const Q = 1_000_000n; // 1 token at 6 dp
const PRICE = 600_000_000n; // 600.000000 quote per 1 base unit (1e6 ticks)
const BATCH_DURATION = 600n;
const REVEAL_TIMEOUT = 1800n;
const OPERATOR_UNTIL = 2_000_000_000n; // far-future unix timestamp (uint48)

void describe('VeilBatch — M1', async function () {
  const connection: any = await network.create();
  const { viem, fhevm, networkHelpers } = connection;
  const publicClient: any = await viem.getPublicClient();
  const wallets: any[] = await viem.getWalletClients();
  const [deployer, alice, bob, carol] = wallets;

  async function mined(p: Promise<any>): Promise<TransactionReceipt> {
    const res = await p;
    const hash = typeof res === 'string' ? res : res.hash;
    return publicClient.waitForTransactionReceipt({ hash });
  }

  /** Asserts that a write reverts — either at send time (thrown) or in the mined receipt. */
  async function expectRevert(p: Promise<any>, re?: RegExp): Promise<void> {
    let res: any;
    try {
      res = await p;
    } catch (e: any) {
      const msg = `${e?.name ?? ''} ${e?.shortMessage ?? ''} ${e?.message ?? ''}`;
      if (re && !re.test(msg)) assert.fail(`revert mismatch: wanted ${re}, got: ${msg}`);
      return;
    }
    const hash = typeof res === 'string' ? res : res?.hash;
    if (!hash) assert.fail('expected a revert but the call resolved without a transaction hash');
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, 'reverted', 'expected the transaction to revert');
  }

  async function deployAll(price: bigint = PRICE) {
    const quote = await viem.deployContract('MockERC20', ['USD Coin (Mock)', 'USDC', 6]);
    const base = await viem.deployContract('MockERC20', ['Mock Wrapped BNB', 'mWBNB', 6]);
    const quoteConf = await viem.deployContract('ConfWrapper', [quote.address, 'Confidential USD Coin', 'cUSDC']);
    const baseConf = await viem.deployContract('ConfWrapper', [base.address, 'Confidential Wrapped BNB', 'cWBNB']);
    const oracle = await viem.deployContract('MockOracle', [price, 86400n]);
    const veibatch = await viem.deployContract('VeilBatch', [
      quoteConf.address,
      baseConf.address,
      oracle.address,
      deployer.account.address,
      BATCH_DURATION,
      8,
      REVEAL_TIMEOUT,
    ]);
    return { quote, base, quoteConf, baseConf, oracle, veibatch };
  }

  async function shield(erc20: any, conf: any, wallet: any, amount: bigint) {
    const a = wallet.account.address;
    await mined(erc20.write.mint([a, amount], { account: wallet.account }));
    await mined(erc20.write.approve([conf.address, amount], { account: wallet.account }));
    await mined(conf.write.wrap([a, amount], { account: wallet.account }));
  }

  async function setOperators(veibatch: any, wallet: any, wrappers: any[]) {
    for (const w of wrappers) {
      await mined(w.write.setOperator([veibatch.address, OPERATOR_UNTIL], { account: wallet.account }));
    }
  }

  async function submitEncrypted(veibatch: any, wallet: any, isBuy: boolean, amount: bigint, limitPrice: bigint) {
    const enc: any = await fhevm.client.encryptValues({
      values: [
        { type: 'ebool', value: isBuy },
        { type: 'euint64', value: amount },
        { type: 'euint64', value: limitPrice },
      ],
      contractAddress: veibatch.address,
      userAddress: wallet.account.address,
    });
    const receipt = await mined(
      veibatch.write.submitOrder(
        [enc.encryptedValues[0], enc.encryptedValues[1], enc.encryptedValues[2], enc.inputProof],
        { account: wallet.account },
      ),
    );
    const ev: any = parseEventLogs({ abi: veibatch.abi, logs: receipt.logs, eventName: 'OrderSubmitted' })[0];
    return { receipt, index: ev.args.index as number };
  }

  async function openNewBatch(veibatch: any): Promise<bigint> {
    const receipt = await mined(veibatch.write.openBatch());
    const ev: any = parseEventLogs({ abi: veibatch.abi, logs: receipt.logs, eventName: 'BatchOpened' })[0];
    return ev.args.batchId as bigint;
  }

  async function closeAndReveal(veibatch: any, batchId: bigint) {
    const closeReceipt = await mined(veibatch.write.closeBatch([batchId]));
    const closed: any = parseEventLogs({ abi: veibatch.abi, logs: closeReceipt.logs, eventName: 'BatchClosed' })[0];
    const handles = [closed.args.buyVolHandle, closed.args.sellVolQuoteHandle];
    // Public decryption of the two aggregates, in handle order, with the KMS proof.
    const proof: any = await fhevm.client.decryptPublicValuesWithSignatures({ encryptedValues: handles });
    const revealReceipt = await mined(
      veibatch.write.revealBatch([
        batchId,
        proof.checkSignaturesArgs.abiEncodedCleartexts,
        proof.checkSignaturesArgs.decryptionProof,
      ]),
    );
    const revealed: any = parseEventLogs({ abi: veibatch.abi, logs: revealReceipt.logs, eventName: 'BatchRevealed' })[0];
    return { closed, proof, revealed };
  }

  /** Real user decryption via the mock KMS (ACL + permit path). */
  async function decryptHandle(contractAddress: string, handle: string, userAddress: string): Promise<bigint> {
    return fhevm.helpers.decryptUint64({ euint64: handle, contractAddress, userAddress });
  }

  async function cBalance(conf: any, holder: string): Promise<bigint> {
    const handle = await conf.read.confidentialBalanceOf([holder]);
    return decryptHandle(conf.address, handle, holder);
  }

  async function rawBalance(conf: any, holder: string): Promise<bigint> {
    const handle = await conf.read.confidentialBalanceOf([holder]);
    return fhevm.cleartextDb.readUint64({ euint64: handle });
  }

  // ---------------------------------------------------------------------------
  // M2 helpers: bigint reference model + zero-handle-safe cleartext reads
  // ---------------------------------------------------------------------------

  const SCALE = 1_000_000n;
  const MAX_AMOUNT = 1_000n * Q;
  const MAX_PRICE = 1_000n * Q;

  /** Test-only cleartext read (bypasses ACL via the mock cleartext DB); zero handle = 0. */
  async function handleVal(handle: string): Promise<bigint> {
    if (!handle || /^0x0+$/i.test(handle)) return 0n;
    return fhevm.cleartextDb.readUint64({ euint64: handle });
  }

  async function cBalRaw(conf: any, holder: string): Promise<bigint> {
    const handle = await conf.read.confidentialBalanceOf([holder]);
    return handleVal(handle);
  }

  type RefOrder = { trader: number; isBuy: boolean; amount: bigint; limit: bigint; cancelled: boolean };

  /** Reference implementation of closeBatch: range guard, eligibility, aggregates, ratios. */
  function refClose(price: bigint, orders: RefOrder[]) {
    const eff = orders.map((o) => {
      const inRange = !o.cancelled && o.amount <= MAX_AMOUNT && o.limit <= MAX_PRICE && o.limit > 0n;
      const size = inRange ? o.amount : 0n;
      const crosses =
        !o.cancelled && (o.isBuy ? o.limit >= price : o.limit <= price);
      return { ...o, size, crosses };
    });
    let buyVol = 0n;
    let sellVolBase = 0n;
    for (const o of eff) {
      if (o.cancelled) continue;
      if (o.isBuy && o.limit >= price) buyVol += o.size; // eligBuy -> size
      if (!o.isBuy && o.limit <= price) sellVolBase += o.size;
    }
    const sellVolQuote = (sellVolBase * price) / SCALE;
    const matched = buyVol < sellVolQuote ? buyVol : sellVolQuote;
    if (matched === 0n) return { eff, buyVol, sellVolQuote, matched, buyRatio: 0n, sellRatio: 0n };
    const buyRatio = (matched * SCALE + buyVol - 1n) / buyVol; // ceil
    const sellRatio = (matched * SCALE) / sellVolQuote; // floor
    return { eff, buyVol, sellVolQuote, matched, buyRatio, sellRatio };
  }

  /** Reference implementation of pass A (collect) + pass B (distribute), mirroring contract math
   *  exactly: floor divisions, all-or-nothing ERC-7984 pulls, and FHE.min(owed, contractBalance). */
  function refSettle(
    price: bigint,
    closed: ReturnType<typeof refClose>,
    balances: { q: bigint; b: bigint }[],
    contractStart: { q: bigint; b: bigint },
  ) {
    const contract = { ...contractStart };
    const out = closed.eff.map(() => ({ qRecv: 0n, bRecv: 0n, outQuote: 0n, outBase: 0n }));
    for (let i = 0; i < closed.eff.length; i++) {
      const o = closed.eff[i];
      if (o.cancelled) continue;
      const ratio = o.isBuy ? closed.buyRatio : closed.sellRatio;
      const fill = o.crosses ? (o.size * ratio) / SCALE : 0n;
      const quoteLeg = o.isBuy ? fill : 0n;
      const baseLeg = o.isBuy ? 0n : fill;
      const qRecv = balances[o.trader].q >= quoteLeg ? quoteLeg : 0n;
      const bRecv = balances[o.trader].b >= baseLeg ? baseLeg : 0n;
      balances[o.trader].q -= qRecv;
      balances[o.trader].b -= bRecv;
      contract.q += qRecv;
      contract.b += bRecv;
      out[i].qRecv = qRecv;
      out[i].bRecv = bRecv;
    }
    for (let i = 0; i < closed.eff.length; i++) {
      const o = closed.eff[i];
      if (o.cancelled) continue;
      const payBase = (out[i].qRecv * SCALE) / price;
      const payQuote = (out[i].bRecv * price) / SCALE;
      const owedQuote = o.isBuy ? 0n : payQuote;
      const owedBase = o.isBuy ? payBase : 0n;
      const outQuote = owedQuote < contract.q ? owedQuote : contract.q;
      const outBase = owedBase < contract.b ? owedBase : contract.b;
      contract.q -= outQuote;
      contract.b -= outBase;
      balances[o.trader].q += outQuote;
      balances[o.trader].b += outBase;
      out[i].outQuote = outQuote;
      out[i].outBase = outBase;
    }
    return { out, contract };
  }

  function tamper(hex: string): string {
    const last = parseInt(hex.slice(-2), 16) ^ 0xff;
    return hex.slice(0, -2) + last.toString(16).padStart(2, '0');
  }

  void it('settles a 2-order full cross at the oracle price', async function () {
    const { quote, base, quoteConf, baseConf, veibatch } = await deployAll();

    // Alice shields 1,000 USDC (bid side); Bob shields 2 WBNB (ask side).
    await shield(quote, quoteConf, alice, 1_000n * Q);
    await shield(base, baseConf, bob, 2n * Q);
    await setOperators(veibatch, alice, [quoteConf, baseConf]);
    await setOperators(veibatch, bob, [quoteConf, baseConf]);

    const batchId = await openNewBatch(veibatch);
    assert.equal(batchId, 1n);

    // Alice bids 600 USDC with limit 650; Bob asks 1 WBNB with limit 550. Oracle price 600 -> full cross.
    const a = await submitEncrypted(veibatch, alice, true, 600n * Q, 650_000_000n);
    const b = await submitEncrypted(veibatch, bob, false, 1n * Q, 550_000_000n);
    assert.equal(a.index, 0);
    assert.equal(b.index, 1);

    await networkHelpers.time.increase(601);

    const { proof, revealed } = await closeAndReveal(veibatch, batchId);
    assert.equal(proof.clearValues[0].value, 600n * Q, 'buyVol (quote units)');
    assert.equal(proof.clearValues[1].value, 600n * Q, 'sellVolQuote (quote units)');
    assert.equal(revealed.args.buyVol, 600n * Q);
    assert.equal(revealed.args.sellVolQuote, 600n * Q);
    assert.equal(revealed.args.matchedQuote, 600n * Q);
    assert.equal(revealed.args.buyRatio, 1_000_000n);
    assert.equal(revealed.args.sellRatio, 1_000_000n);

    // Batch is now Settling (state 3).
    const settlingBatch = await veibatch.read.getBatch([batchId]);
    assert.equal(Number(settlingBatch.state), 3);
    assert.equal(settlingBatch.clearingPrice, PRICE);

    // Pass A (collect) for both orders, then pass B (distribute), then finish.
    for (const i of [0, 1]) await mined(veibatch.write.collect([batchId, i]));
    for (const i of [0, 1]) await mined(veibatch.write.distribute([batchId, i]));
    await mined(veibatch.write.finishBatch([batchId]));

    const batch = await veibatch.read.getBatch([batchId]);
    assert.equal(Number(batch.state), 4, 'Settled');
    assert.equal(batch.collected, 2);
    assert.equal(batch.distributed, 2);

    // Confidential balances (user-decrypted through the permitted path).
    assert.equal(await cBalance(quoteConf, alice.account.address), 400n * Q, 'alice cUSDC');
    assert.equal(await cBalance(baseConf, alice.account.address), 1n * Q, 'alice cWBNB');
    assert.equal(await cBalance(quoteConf, bob.account.address), 600n * Q, 'bob cUSDC');
    assert.equal(await cBalance(baseConf, bob.account.address), 1n * Q, 'bob cWBNB');

    // Exact cross leaves no dust in the contract.
    assert.equal(await rawBalance(quoteConf, veibatch.address), 0n, 'contract cUSDC dust');
    assert.equal(await rawBalance(baseConf, veibatch.address), 0n, 'contract cWBNB dust');

    // Each trader decrypts their own fill handles.
    const o0 = await veibatch.read.getOrder([batchId, 0]);
    const o1 = await veibatch.read.getOrder([batchId, 1]);
    assert.equal(await decryptHandle(veibatch.address, o0.outBase, alice.account.address), 1n * Q, 'alice bought 1 cWBNB');
    assert.equal(await decryptHandle(veibatch.address, o0.outQuote, alice.account.address), 0n, 'alice paid no quote out');
    assert.equal(await decryptHandle(veibatch.address, o1.outQuote, bob.account.address), 600n * Q, 'bob received 600 cUSDC');
    assert.equal(await decryptHandle(veibatch.address, o1.outBase, bob.account.address), 0n, 'bob paid no base out');
  });

  void it('enforces the batch window, single open batch, and operator approval', async function () {
    const { quote, quoteConf, baseConf, veibatch } = await deployAll();
    await shield(quote, quoteConf, alice, 100n * Q);
    await setOperators(veibatch, alice, [quoteConf, baseConf]);

    const batchId = await openNewBatch(veibatch);

    // Carol never approved the auction as operator -> submitOrder refuses before doing anything.
    await expectRevert(submitEncrypted(veibatch, carol, true, 10n * Q, PRICE));

    // Alice can submit; a second openBatch while this one is Open is rejected.
    await submitEncrypted(veibatch, alice, true, 10n * Q, PRICE);
    await expectRevert(veibatch.write.openBatch());

    // closeBatch before closesAt is rejected.
    await expectRevert(veibatch.write.closeBatch([batchId]));

    // After the window: submits are rejected, closeBatch succeeds.
    await networkHelpers.time.increase(601);
    await expectRevert(submitEncrypted(veibatch, alice, true, 10n * Q, PRICE));
    await mined(veibatch.write.closeBatch([batchId]));
    const batch = await veibatch.read.getBatch([batchId]);
    assert.equal(Number(batch.state), 2, 'Closed');
  });

  void it('settles with zero matched volume when no order crosses, moving no funds', async function () {
    const { quote, base, quoteConf, baseConf, veibatch } = await deployAll();
    await shield(quote, quoteConf, alice, 100n * Q);
    await shield(base, baseConf, bob, 1n * Q);
    await setOperators(veibatch, alice, [quoteConf, baseConf]);
    await setOperators(veibatch, bob, [quoteConf, baseConf]);

    const batchId = await openNewBatch(veibatch);
    // Oracle price 600: bid limit 500 does not cross; ask limit 700 does not cross.
    await submitEncrypted(veibatch, alice, true, 50n * Q, 500_000_000n);
    await submitEncrypted(veibatch, bob, false, 1n * Q, 700_000_000n);
    await networkHelpers.time.increase(601);

    const { proof, revealed } = await closeAndReveal(veibatch, batchId);
    assert.equal(proof.clearValues[0].value, 0n, 'buyVol');
    assert.equal(proof.clearValues[1].value, 0n, 'sellVolQuote');
    assert.equal(revealed.args.matchedQuote, 0n);

    const batch = await veibatch.read.getBatch([batchId]);
    assert.equal(Number(batch.state), 4, 'Settled without collect/distribute');

    // Balances untouched.
    assert.equal(await cBalance(quoteConf, alice.account.address), 100n * Q);
    assert.equal(await cBalance(baseConf, bob.account.address), 1n * Q);

    // No settlement calls allowed once Settled.
    await expectRevert(veibatch.write.collect([batchId, 0]));
  });

  // ===========================================================================
  // M2 — hardening
  // ===========================================================================

  void it('M2 pro-rata partial cross: ceil buy ratio, exact seller payout, dust swept to treasury', async function () {
    const { quote, base, quoteConf, baseConf, veibatch } = await deployAll();
    await shield(quote, quoteConf, alice, 1_000n * Q);
    await shield(quote, quoteConf, carol, 300n * Q);
    await shield(base, baseConf, bob, 1n * Q);
    for (const w of [alice, bob, carol]) await setOperators(veibatch, w, [quoteConf, baseConf]);

    const batchId = await openNewBatch(veibatch);
    await submitEncrypted(veibatch, alice, true, 600n * Q, 650_000_000n); // idx 0, crosses
    await submitEncrypted(veibatch, bob, false, 1n * Q, 550_000_000n); // idx 1, crosses
    await submitEncrypted(veibatch, carol, true, 300n * Q, 600_000_000n); // idx 2, limit == price -> crosses
    await networkHelpers.time.increase(601);

    const { revealed } = await closeAndReveal(veibatch, batchId);
    assert.equal(revealed.args.buyVol, 900n * Q);
    assert.equal(revealed.args.sellVolQuote, 600n * Q);
    assert.equal(revealed.args.matchedQuote, 600n * Q);
    assert.equal(revealed.args.buyRatio, 666_667n, 'ceil(600/900 * 1e6)');
    assert.equal(revealed.args.sellRatio, 1_000_000n);

    for (const i of [0, 1, 2]) await mined(veibatch.write.collect([batchId, i]));
    for (const i of [0, 1, 2]) await mined(veibatch.write.distribute([batchId, i]));
    await mined(veibatch.write.finishBatch([batchId]));

    // reference numbers:
    //   alice fillQuote = floor(600e6 * 666667 / 1e6) = 400,000,200 -> base = floor(fillQuote / 600) = 666,667
    //   carol fillQuote = floor(300e6 * 666667 / 1e6) = 200,000,100 -> base = floor(...) = 333,333
    //   bob   baseRecv  = 1,000,000 -> quote = 600,000,000 (fully paid: collected 600,000,300 >= owed)
    assert.equal(await cBalRaw(quoteConf, alice.account.address), 1_000n * Q - 400_000_200n, 'alice cUSDC');
    assert.equal(await cBalRaw(baseConf, alice.account.address), 666_667n, 'alice cWBNB');
    assert.equal(await cBalRaw(quoteConf, carol.account.address), 300n * Q - 200_000_100n, 'carol cUSDC');
    assert.equal(await cBalRaw(baseConf, carol.account.address), 333_333n, 'carol cWBNB');
    assert.equal(await cBalRaw(quoteConf, bob.account.address), 600n * Q, 'bob cUSDC (full)');
    assert.equal(await cBalRaw(baseConf, bob.account.address), 0n, 'bob cWBNB');

    // rounding dust: 300 quote units stay in the pool; base dust is 0 here
    assert.equal(await cBalRaw(quoteConf, veibatch.address), 300n, 'contract cUSDC dust');
    assert.equal(await cBalRaw(baseConf, veibatch.address), 0n, 'contract cWBNB dust');

    // conservation before sweep: traders + pool == total shielded
    assert.equal(
      (await cBalRaw(quoteConf, alice.account.address))
        + (await cBalRaw(quoteConf, carol.account.address))
        + (await cBalRaw(quoteConf, bob.account.address))
        + (await cBalRaw(quoteConf, veibatch.address)),
      1_300n * Q,
      'quote conservation',
    );

    // sweep moves the dust to the treasury
    await mined(veibatch.write.sweepDust());
    assert.equal(await cBalRaw(quoteConf, veibatch.address), 0n);
    assert.equal(await cBalRaw(quoteConf, deployer.account.address), 300n, 'treasury cUSDC');
  });

  void it('M2 excludes cancelled orders; strangers and post-close cancels are rejected', async function () {
    const { quote, base, quoteConf, baseConf, veibatch } = await deployAll();
    await shield(quote, quoteConf, alice, 1_000n * Q);
    await shield(quote, quoteConf, carol, 500n * Q);
    await shield(base, baseConf, bob, 1n * Q);
    for (const w of [alice, bob, carol]) await setOperators(veibatch, w, [quoteConf, baseConf]);

    const batchId = await openNewBatch(veibatch);
    await submitEncrypted(veibatch, alice, true, 600n * Q, 650_000_000n); // 0
    await submitEncrypted(veibatch, carol, true, 500n * Q, 650_000_000n); // 1 -> cancelled
    await submitEncrypted(veibatch, bob, false, 1n * Q, 550_000_000n); // 2

    await expectRevert(veibatch.write.cancelOrder([batchId, 1], { account: alice.account })); // not the trader
    await mined(veibatch.write.cancelOrder([batchId, 1], { account: carol.account }));
    await expectRevert(veibatch.write.cancelOrder([batchId, 1], { account: carol.account })); // already cancelled

    await networkHelpers.time.increase(601);
    const { revealed } = await closeAndReveal(veibatch, batchId);
    assert.equal(revealed.args.buyVol, 600n * Q, 'cancelled bid excluded from the aggregate');
    assert.equal(revealed.args.matchedQuote, 600n * Q);
    assert.equal(revealed.args.buyRatio, 1_000_000n);

    await expectRevert(veibatch.write.cancelOrder([batchId, 0], { account: alice.account })); // closed

    for (const i of [0, 1, 2]) await mined(veibatch.write.collect([batchId, i]));
    for (const i of [0, 1, 2]) await mined(veibatch.write.distribute([batchId, i]));
    await mined(veibatch.write.finishBatch([batchId]));

    const batch = await veibatch.read.getBatch([batchId]);
    assert.equal(Number(batch.state), 4);
    assert.equal(Number(batch.collected), 3);
    assert.equal(Number(batch.distributed), 3);
    assert.equal(await cBalRaw(quoteConf, carol.account.address), 500n * Q, 'cancelled trader untouched');
    const o1 = await veibatch.read.getOrder([batchId, 1]);
    assert.equal(await handleVal(o1.outQuote), 0n);
    assert.equal(await handleVal(o1.outBase), 0n);
    assert.equal(await cBalRaw(quoteConf, alice.account.address), 400n * Q);
    assert.equal(await cBalRaw(baseConf, alice.account.address), 1n * Q);
    assert.equal(await cBalRaw(quoteConf, bob.account.address), 600n * Q);
  });

  void it('M2 aborts a batch whose reveal never lands, then reopens cleanly', async function () {
    const { quote, quoteConf, baseConf, veibatch } = await deployAll();
    await shield(quote, quoteConf, alice, 100n * Q);
    await setOperators(veibatch, alice, [quoteConf, baseConf]);

    const batchId = await openNewBatch(veibatch);
    await submitEncrypted(veibatch, alice, true, 50n * Q, 650_000_000n);
    await networkHelpers.time.increase(601);
    await mined(veibatch.write.closeBatch([batchId]));

    await expectRevert(veibatch.write.abortBatch([batchId])); // reveal timeout not reached yet
    await networkHelpers.time.increase(1801);
    await mined(veibatch.write.abortBatch([batchId]));
    assert.equal(Number((await veibatch.read.getBatch([batchId])).state), 5, 'Aborted');

    // nothing was ever escrowed; the aborted batch cannot be revealed or settled
    assert.equal(await cBalRaw(quoteConf, alice.account.address), 100n * Q);
    await expectRevert(veibatch.write.revealBatch([batchId, '0x', '0x']));
    await expectRevert(veibatch.write.collect([batchId, 0]));
    await expectRevert(veibatch.write.finishBatch([batchId]));

    // sweep is allowed on Aborted; a new batch can be opened
    await mined(veibatch.write.sweepDust());
    const next = await openNewBatch(veibatch);
    assert.equal(next, batchId + 1n);
  });

  void it('M2 binds the reveal proof to handle order and rejects tampering / replay', async function () {
    const { quote, base, quoteConf, baseConf, veibatch } = await deployAll();
    await shield(quote, quoteConf, alice, 1_000n * Q);
    await shield(base, baseConf, bob, 1n * Q);
    await setOperators(veibatch, alice, [quoteConf, baseConf]);
    await setOperators(veibatch, bob, [quoteConf, baseConf]);

    const batchId = await openNewBatch(veibatch);
    await submitEncrypted(veibatch, alice, true, 600n * Q, 650_000_000n);
    await submitEncrypted(veibatch, bob, false, 1n * Q, 550_000_000n);
    await networkHelpers.time.increase(601);

    const closeReceipt = await mined(veibatch.write.closeBatch([batchId]));
    const closed: any = parseEventLogs({ abi: veibatch.abi, logs: closeReceipt.logs, eventName: 'BatchClosed' })[0];
    const buyH = closed.args.buyVolHandle as string;
    const sellH = closed.args.sellVolQuoteHandle as string;

    // 1) proof over the swapped handle order [sell, buy] does not verify against [buy, sell]
    const swapped: any = await fhevm.client.decryptPublicValuesWithSignatures({ encryptedValues: [sellH, buyH] });
    await expectRevert(
      veibatch.write.revealBatch([
        batchId,
        swapped.checkSignaturesArgs.abiEncodedCleartexts,
        swapped.checkSignaturesArgs.decryptionProof,
      ]),
    );

    // 2) a tampered proof is rejected
    const good: any = await fhevm.client.decryptPublicValuesWithSignatures({ encryptedValues: [buyH, sellH] });
    await expectRevert(
      veibatch.write.revealBatch([
        batchId,
        good.checkSignaturesArgs.abiEncodedCleartexts,
        tamper(good.checkSignaturesArgs.decryptionProof),
      ]),
    );

    // 3) the valid proof works once, then replay is rejected
    await mined(
      veibatch.write.revealBatch([
        batchId,
        good.checkSignaturesArgs.abiEncodedCleartexts,
        good.checkSignaturesArgs.decryptionProof,
      ]),
    );
    await expectRevert(
      veibatch.write.revealBatch([
        batchId,
        good.checkSignaturesArgs.abiEncodedCleartexts,
        good.checkSignaturesArgs.decryptionProof,
      ]),
    );
    assert.equal(Number((await veibatch.read.getBatch([batchId])).state), 3, 'Settling after a single valid reveal');
  });

  void it('M2 fuzz: random batches match the bigint reference model (fills, dust, conservation)', async function () {
    const batches = Number(process.env.FUZZ_BATCHES ?? '30');
    const { quote, base, quoteConf, baseConf, oracle, veibatch } = await deployAll();
    const traders: any[] = wallets.slice(1, 6); // alice, bob, carol + dave, erin
    const N_TRADERS = traders.length;

    const START_Q = 20_000n * Q;
    const START_B = 200n * Q;
    const balances = traders.map(() => ({ q: 0n, b: 0n }));
    for (let i = 0; i < N_TRADERS; i++) {
      await shield(quote, quoteConf, traders[i], START_Q);
      await shield(base, baseConf, traders[i], START_B);
      await setOperators(veibatch, traders[i], [quoteConf, baseConf]);
      balances[i] = { q: START_Q, b: START_B };
    }
    let treasury = { q: 0n, b: 0n };
    let contractBal = { q: 0n, b: 0n };

    // reproducible PRNG (LCG over uint64) so any failure can be replayed with FUZZ_SEED
    let seed = BigInt(process.env.FUZZ_SEED ?? '42');
    const MASK = (1n << 64n) - 1n;
    const rand = () => {
      seed = (seed * 6364136223846793005n + 1442695040888963407n) & MASK;
      return seed;
    };
    const randInt = (lo: bigint, hi: bigint) => lo + (rand() % (hi - lo + 1n));

    let lastPrice = PRICE;
    for (let round = 0; round < batches; round++) {
      const batchId = await openNewBatch(veibatch);
      const n = Number(randInt(1n, 8n));
      const price = randInt(50n * Q, 1_000n * Q);
      lastPrice = price;
      const orders: RefOrder[] = [];

      for (let i = 0; i < n; i++) {
        const traderIdx = Number(rand() % BigInt(N_TRADERS));
        const isBuy = rand() % 2n === 0n;
        let amount = randInt(1n, MAX_AMOUNT);
        if (rand() % 10n === 0n) amount = randInt(MAX_AMOUNT + 1n, (MAX_AMOUNT * 3n) / 2n); // out of range -> zeroed
        let limit: bigint;
        const kind = rand() % 10n;
        if (kind === 0n) {
          limit = 0n; // guarded -> zero-size
        } else if (kind === 1n) {
          limit = MAX_PRICE + 1n; // guarded -> zero-size
        } else {
          const span = price / 4n + 1n;
          const lo = price > span + 1n ? price - span : 1n;
          const hi = price + span < MAX_PRICE ? price + span : MAX_PRICE;
          limit = randInt(lo, hi);
        }
        await submitEncrypted(veibatch, traders[traderIdx], isBuy, amount, limit);
        orders.push({ trader: traderIdx, isBuy, amount, limit, cancelled: false });
      }

      // occasionally cancel one order (cidx stays public in events; the fuzz verifies exclusion)
      if (n > 1 && rand() % 5n === 0n) {
        const ci = Number(rand() % BigInt(n));
        await mined(veibatch.write.cancelOrder([batchId, ci], { account: traders[orders[ci].trader].account }));
        orders[ci].cancelled = true;
      }

      await mined(oracle.write.setPrice([price]));
      await networkHelpers.time.increase(601);

      const ref = refClose(price, orders);
      const { revealed } = await closeAndReveal(veibatch, batchId);
      assert.equal(revealed.args.buyVol, ref.buyVol, `round ${round}: buyVol`);
      assert.equal(revealed.args.sellVolQuote, ref.sellVolQuote, `round ${round}: sellVolQuote`);
      assert.equal(revealed.args.matchedQuote, ref.matched, `round ${round}: matchedQuote`);
      assert.equal(revealed.args.buyRatio, ref.buyRatio, `round ${round}: buyRatio`);
      assert.equal(revealed.args.sellRatio, ref.sellRatio, `round ${round}: sellRatio`);

      if (ref.matched === 0n) {
        assert.equal(Number((await veibatch.read.getBatch([batchId])).state), 4, `round ${round}: settled on zero match`);
      } else {
        for (let i = 0; i < n; i++) await mined(veibatch.write.collect([batchId, i]));
        for (let i = 0; i < n; i++) await mined(veibatch.write.distribute([batchId, i]));
        await mined(veibatch.write.finishBatch([batchId]));
        const sim = refSettle(price, ref, balances, contractBal);
        contractBal = sim.contract;
        for (let i = 0; i < n; i++) {
          const onchain = await veibatch.read.getOrder([batchId, i]);
          assert.equal(await handleVal(onchain.outQuote), sim.out[i].outQuote, `round ${round}: order ${i} outQuote`);
          assert.equal(await handleVal(onchain.outBase), sim.out[i].outBase, `round ${round}: order ${i} outBase`);
        }
        assert.equal(Number((await veibatch.read.getBatch([batchId])).state), 4, `round ${round}: settled`);
      }

      // sweep dust so the next batch starts from a clean contract balance
      if (contractBal.q > 0n || contractBal.b > 0n) {
        await mined(veibatch.write.sweepDust());
        treasury = { q: treasury.q + contractBal.q, b: treasury.b + contractBal.b };
        contractBal = { q: 0n, b: 0n };
      }

      for (let t = 0; t < N_TRADERS; t++) {
        assert.equal(await cBalRaw(quoteConf, traders[t].account.address), balances[t].q, `round ${round}: trader ${t} cUSDC`);
        assert.equal(await cBalRaw(baseConf, traders[t].account.address), balances[t].b, `round ${round}: trader ${t} cWBNB`);
      }
      assert.equal(await cBalRaw(quoteConf, veibatch.address), 0n, `round ${round}: contract cUSDC`);
      assert.equal(await cBalRaw(baseConf, veibatch.address), 0n, `round ${round}: contract cWBNB`);
      assert.equal(await cBalRaw(quoteConf, deployer.account.address), treasury.q, `round ${round}: treasury cUSDC`);
      assert.equal(await cBalRaw(baseConf, deployer.account.address), treasury.b, `round ${round}: treasury cWBNB`);

      const totalQ = balances.reduce((s, b) => s + b.q, 0n) + treasury.q;
      const totalB = balances.reduce((s, b) => s + b.b, 0n) + treasury.b;
      assert.equal(totalQ, BigInt(N_TRADERS) * START_Q, `round ${round}: quote conservation`);
      assert.equal(totalB, BigInt(N_TRADERS) * START_B, `round ${round}: base conservation`);
    }
    assert.ok(lastPrice > 0n);
  });

  void it('M2 reports HCU for an 8-order batch (closeBatch / collect / distribute)', async function () {
    const fs = await import('node:fs');
    const { quote, base, quoteConf, baseConf, veibatch } = await deployAll();

    // 4 bids (100 USDC each) + 4 asks (0.1 WBNB each) -> buyVol 400e6, sellVolQuote 240e6, matched 240e6
    for (let i = 0; i < 4; i++) {
      await shield(quote, quoteConf, wallets[1 + i], 1_000n * Q);
      await setOperators(veibatch, wallets[1 + i], [quoteConf, baseConf]);
    }
    for (let i = 0; i < 4; i++) {
      await shield(base, baseConf, wallets[5 + i], 1n * Q);
      await setOperators(veibatch, wallets[5 + i], [quoteConf, baseConf]);
    }

    const batchId = await openNewBatch(veibatch);
    let submitReceipt: TransactionReceipt | undefined;
    for (let i = 0; i < 4; i++) {
      const r = await submitEncrypted(veibatch, wallets[1 + i], true, 100n * Q, 650_000_000n);
      submitReceipt ??= r.receipt;
    }
    for (let i = 0; i < 4; i++) {
      const r = await submitEncrypted(veibatch, wallets[5 + i], false, 100_000n, 550_000_000n);
      submitReceipt = r.receipt;
    }
    await networkHelpers.time.increase(601);

    const closeReceipt = await mined(veibatch.write.closeBatch([batchId]));
    const closed: any = parseEventLogs({ abi: veibatch.abi, logs: closeReceipt.logs, eventName: 'BatchClosed' })[0];
    const proof: any = await fhevm.client.decryptPublicValuesWithSignatures({
      encryptedValues: [closed.args.buyVolHandle, closed.args.sellVolQuoteHandle],
    });
    const revealReceipt = await mined(
      veibatch.write.revealBatch([batchId, proof.checkSignaturesArgs.abiEncodedCleartexts, proof.checkSignaturesArgs.decryptionProof]),
    );
    let collectReceipt: TransactionReceipt | undefined;
    for (let i = 0; i < 8; i++) {
      const r = await mined(veibatch.write.collect([batchId, i]));
      collectReceipt ??= r;
    }
    const distributeReceipt = await mined(veibatch.write.distribute([batchId, 0]));

    const hcuSubmit = await fhevm.computeTransactionHCU(submitReceipt!.transactionHash);
    const hcuClose = await fhevm.computeTransactionHCU(closeReceipt.transactionHash);
    const hcuReveal = await fhevm.computeTransactionHCU(revealReceipt.transactionHash);
    const hcuCollect = await fhevm.computeTransactionHCU(collectReceipt!.transactionHash);
    const hcuDistribute = await fhevm.computeTransactionHCU(distributeReceipt.transactionHash);

    const pick = (h: any) => ({ globalHCU: h.globalHCU, maxHCUDepth: h.maxHCUDepth });
    const report = {
      note: 'mock FHEVM stack, 8-order batch (4 crossing bids, 4 crossing asks)',
      gas: {
        submitOrder: Number(submitReceipt!.gasUsed),
        closeBatch: Number(closeReceipt.gasUsed),
        revealBatch: Number(revealReceipt.gasUsed),
        collect: Number(collectReceipt!.gasUsed),
        distribute: Number(distributeReceipt.gasUsed),
      },
      hcu: {
        submitOrder: pick(hcuSubmit),
        closeBatch: pick(hcuClose),
        revealBatch: pick(hcuReveal),
        collect: pick(hcuCollect),
        distribute: pick(hcuDistribute),
      },
      limits: { globalHCU: 20_000_000, maxHCUDepth: 5_000_000 },
    };
    fs.mkdirSync('docs', { recursive: true });
    fs.writeFileSync('docs/hcu-mock.json', JSON.stringify(report, null, 2));
    console.log('\n    HCU report:', JSON.stringify(report));

    assert.ok(hcuClose.globalHCU < 20_000_000, `closeBatch globalHCU ${hcuClose.globalHCU} < 20M`);
    assert.ok(hcuClose.maxHCUDepth < 5_000_000, `closeBatch maxHCUDepth ${hcuClose.maxHCUDepth} < 5M`);
    assert.ok(hcuCollect.globalHCU < 20_000_000);
    assert.ok(hcuDistribute.globalHCU < 20_000_000);
  });
});
