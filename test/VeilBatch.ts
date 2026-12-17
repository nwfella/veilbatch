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
});
