// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint64, externalEbool, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaMultiChainConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";
import {IPriceOracle} from "./interfaces/IPriceOracle.sol";

/// @title VeilBatch — sealed-batch dark pool on BNB Chain (Zama Protocol / FHEVM).
///
/// @notice Orders carry an encrypted side, size and limit price. A batch collects up to `maxOrders`
///         orders while `Open`; once its window closes, `closeBatch` crosses every eligible order
///         against the oracle clearing price, accumulates the encrypted buy volume (quote units) and
///         sell volume (converted to quote units), and marks both aggregates publicly decryptable.
///         After the KMS proof is posted (`revealBatch`), the public totals yield public pro-rata
///         ratios; fills are then `amount * ratio` computed homomorphically. Settlement is
///         escrow-less and two-pass: `collect` pulls each trader's owed leg (measured as an
///         encrypted balance delta), `distribute` pays the counter-leg computed from the measured
///         deltas. Nobody learns an individual order's side, size, limit, or fill.
///
/// @dev FHE constraints honoured here:
///      - no branching on encrypted values (FHE.select everywhere);
///      - no encrypted divisor (pro-rata ratios are public after the aggregate reveal);
///      - euint64 arithmetic wraps, so encrypted inputs are range-guarded in ciphertext and
///        aggregate products are bounded by MAX_AMOUNT / MAX_ORDERS / MAX_PRICE.
contract VeilBatch is ZamaMultiChainConfig, Ownable {
    // ---------------------------------------------------------------------------------------------
    // Constants
    // ---------------------------------------------------------------------------------------------

    /// @notice Scale of pro-rata ratios and of prices (quote units per 1 base unit, 6 dp each).
    uint64 public constant SCALE = 1e6;
    /// @notice Largest admissible order size, in the trader's own unit (6 dp): 1,000 tokens.
    uint64 public constant MAX_AMOUNT = 1_000e6;
    /// @notice Largest admissible limit price, in ticks: 1,000.000000 quote per base.
    uint64 public constant MAX_PRICE = 1_000e6;
    /// @notice Hard cap on `maxOrders` (HCU budget of `closeBatch` is designed for 8).
    uint16 public constant MAX_ORDERS_CAP = 8;

    // ---------------------------------------------------------------------------------------------
    // Types
    // ---------------------------------------------------------------------------------------------

    enum State {
        None,
        Open,
        Closed,
        Settling,
        Settled,
        Aborted
    }

    struct Order {
        address trader;
        ebool isBuy; // encrypted side: true = bid (pays quote, receives base)
        euint64 amount; // encrypted size, in the trader's own unit
        euint64 limitPrice; // encrypted limit, in ticks
        ebool crosses; // set at close: eligible against the clearing price
        bool cancelled;
        bool collected;
        bool distributed;
        euint64 quoteRecv; // measured quote pulled in pass A
        euint64 baseRecv; // measured base pulled in pass A
        euint64 outQuote; // quote paid out in pass B (handle allowed to the trader)
        euint64 outBase; // base paid out in pass B (handle allowed to the trader)
    }

    struct Batch {
        uint64 openedAt;
        uint64 closesAt;
        State state;
        uint16 orderCount;
        uint16 collected;
        uint16 distributed;
        uint64 clearingPrice; // ticks, set by closeBatch
        uint64 buyRatio; // matchedQuote / buyVol, SCALE = 1e6
        uint64 sellRatio; // matchedQuote / sellVolQuote, SCALE = 1e6
        euint64 encBuyVol; // sum of eligible bid amounts (quote units)
        euint64 encSellVolBase; // sum of eligible ask amounts (base units)
        euint64 encSellVolQuote; // encSellVolBase * clearingPrice / SCALE
    }

    // ---------------------------------------------------------------------------------------------
    // Storage
    // ---------------------------------------------------------------------------------------------

    IERC7984 public immutable quoteToken; // cUSDC (pays bids, received by asks)
    IERC7984 public immutable baseToken; // cWBNB (pays asks, received by bids)
    IPriceOracle public oracle;
    address public treasury;

    uint64 public immutable batchDuration;
    uint64 public revealTimeout;
    uint16 public maxOrders;
    bool public paused;

    uint64 public currentBatchId;
    mapping(uint64 batchId => Batch) internal _batches;
    mapping(uint64 batchId => mapping(uint16 index => Order)) internal _orders;

    // ---------------------------------------------------------------------------------------------
    // Events & errors
    // ---------------------------------------------------------------------------------------------

    event BatchOpened(uint64 indexed batchId, uint64 opensAt, uint64 closesAt);
    event OrderSubmitted(
        uint64 indexed batchId,
        uint16 indexed index,
        address indexed trader,
        bytes32 sideHandle,
        bytes32 amountHandle,
        bytes32 limitHandle
    );
    event OrderCancelled(uint64 indexed batchId, uint16 indexed index);
    event BatchClosed(uint64 indexed batchId, uint64 price, bytes32 buyVolHandle, bytes32 sellVolQuoteHandle);
    event BatchRevealed(
        uint64 indexed batchId, uint64 buyVol, uint64 sellVolQuote, uint64 matchedQuote, uint64 buyRatio, uint64 sellRatio
    );
    event OrderCollected(uint64 indexed batchId, uint16 indexed index, bytes32 quoteRecvHandle, bytes32 baseRecvHandle);
    event OrderDistributed(
        uint64 indexed batchId, uint16 indexed index, bytes32 outQuoteHandle, bytes32 outBaseHandle
    );
    event BatchSettled(uint64 indexed batchId);
    event BatchAborted(uint64 indexed batchId);
    event DustSwept(address indexed to);
    event OracleSet(address indexed oracle);
    event TreasurySet(address indexed treasury);
    event ParamsSet(uint16 maxOrders, uint64 revealTimeout);
    event PausedSet(bool paused);

    error ZeroAddress();
    error BadParam();
    error Paused();
    error NoOpenBatch();
    error BatchNotOpen();
    error NotOpen();
    error TooEarly();
    error TooLate();
    error TooManyOrders();
    error BadIndex();
    error NotTrader();
    error AlreadyCancelled();
    error AlreadyDone();
    error NotOperator();
    error WrongState();
    error NotSettling();
    error CollectFirst();
    error NotComplete();
    error RevealNotTimedOut();
    error BadOraclePrice(uint64 price);
    error NotSettled();

    // ---------------------------------------------------------------------------------------------
    // Construction & admin
    // ---------------------------------------------------------------------------------------------

    constructor(
        IERC7984 quoteToken_,
        IERC7984 baseToken_,
        IPriceOracle oracle_,
        address treasury_,
        uint64 batchDuration_,
        uint16 maxOrders_,
        uint64 revealTimeout_
    ) Ownable(msg.sender) {
        if (
            address(quoteToken_) == address(0) || address(baseToken_) == address(0)
                || address(oracle_) == address(0) || treasury_ == address(0)
        ) revert ZeroAddress();
        if (
            batchDuration_ == 0 || revealTimeout_ == 0 || maxOrders_ == 0 || maxOrders_ > MAX_ORDERS_CAP
        ) revert BadParam();

        quoteToken = quoteToken_;
        baseToken = baseToken_;
        oracle = oracle_;
        treasury = treasury_;
        batchDuration = batchDuration_;
        maxOrders = maxOrders_;
        revealTimeout = revealTimeout_;
    }

    function setPaused(bool paused_) external onlyOwner {
        paused = paused_;
        emit PausedSet(paused_);
    }

    function setOracle(IPriceOracle oracle_) external onlyOwner {
        if (address(oracle_) == address(0)) revert ZeroAddress();
        oracle = oracle_;
        emit OracleSet(address(oracle_));
    }

    function setTreasury(address treasury_) external onlyOwner {
        if (treasury_ == address(0)) revert ZeroAddress();
        treasury = treasury_;
        emit TreasurySet(treasury_);
    }

    function setParams(uint16 maxOrders_, uint64 revealTimeout_) external onlyOwner {
        if (maxOrders_ == 0 || maxOrders_ > MAX_ORDERS_CAP || revealTimeout_ == 0) revert BadParam();
        maxOrders = maxOrders_;
        revealTimeout = revealTimeout_;
        emit ParamsSet(maxOrders_, revealTimeout_);
    }

    // ---------------------------------------------------------------------------------------------
    // Batch lifecycle (permissionless)
    // ---------------------------------------------------------------------------------------------

    /// @notice Opens the next batch. Allowed once the previous batch reached Settled or Aborted.
    function openBatch() public returns (uint64 id) {
        if (paused) revert Paused();
        if (currentBatchId != 0) {
            State s = _batches[currentBatchId].state;
            if (s != State.Settled && s != State.Aborted) revert WrongState();
        }
        id = ++currentBatchId;
        Batch storage b = _batches[id];
        b.openedAt = uint64(block.timestamp);
        b.closesAt = uint64(block.timestamp) + batchDuration;
        b.state = State.Open;
        emit BatchOpened(id, b.openedAt, b.closesAt);
    }

    /// @notice Closes an `Open` batch after its window ends, crossing orders against the oracle price.
    /// @dev Aggregates are made publicly decryptable; the next step is `revealBatch` with the KMS proof.
    function closeBatch(uint64 id) external {
        Batch storage b = _batches[id];
        if (b.state != State.Open) revert NotOpen();
        if (block.timestamp < b.closesAt) revert TooEarly();

        uint64 price = oracle.readPriceTicks();
        if (price == 0 || price > MAX_PRICE) revert BadOraclePrice(price);
        b.clearingPrice = price;

        if (b.orderCount == 0) {
            // Nothing to clear and nothing to reveal.
            b.state = State.Settled;
            emit BatchClosed(id, price, bytes32(0), bytes32(0));
            emit BatchRevealed(id, 0, 0, 0, 0, 0);
            emit BatchSettled(id);
            return;
        }

        euint64 buyVol = FHE.asEuint64(0);
        euint64 sellVolBase = FHE.asEuint64(0);
        for (uint16 i = 0; i < b.orderCount; i++) {
            Order storage o = _orders[id][i];
            if (o.cancelled) continue;
            (euint64 qContribution, euint64 bContribution) = _contributions(o, price);
            buyVol = FHE.add(buyVol, qContribution);
            sellVolBase = FHE.add(sellVolBase, bContribution);
            FHE.allowThis(buyVol);
            FHE.allowThis(sellVolBase);
        }

        euint64 sellVolQuote = FHE.div(FHE.mul(sellVolBase, price), SCALE);
        b.encBuyVol = buyVol;
        b.encSellVolBase = sellVolBase;
        b.encSellVolQuote = sellVolQuote;
        FHE.allowThis(sellVolQuote);
        FHE.makePubliclyDecryptable(buyVol);
        FHE.makePubliclyDecryptable(sellVolQuote);

        b.state = State.Closed;
        emit BatchClosed(id, price, FHE.toBytes32(buyVol), FHE.toBytes32(sellVolQuote));
    }

    /// @notice Verifies the KMS public-decryption proof over [encBuyVol, encSellVolQuote] and derives
    ///         the public pro-rata ratios. Marks the batch `Settling` (or `Settled` when nothing matches).
    /// @param abiEncodedCleartexts ABI encoding of (uint64 buyVol, uint64 sellVolQuote), in handle order.
    function revealBatch(uint64 id, bytes calldata abiEncodedCleartexts, bytes calldata decryptionProof) external {
        Batch storage b = _batches[id];
        if (b.state != State.Closed) revert WrongState();

        bytes32[] memory handles = new bytes32[](2);
        handles[0] = FHE.toBytes32(b.encBuyVol);
        handles[1] = FHE.toBytes32(b.encSellVolQuote);
        FHE.checkSignatures(handles, abiEncodedCleartexts, decryptionProof); // reverts on invalid proof

        (uint64 buyVol, uint64 sellVolQuote) = abi.decode(abiEncodedCleartexts, (uint64, uint64));
        uint64 matched = buyVol < sellVolQuote ? buyVol : sellVolQuote;

        if (matched == 0) {
            b.state = State.Settled;
            b.collected = b.orderCount;
            b.distributed = b.orderCount;
            emit BatchRevealed(id, buyVol, sellVolQuote, 0, 0, 0);
            emit BatchSettled(id);
            return;
        }

        // Buyers round UP so the pool always collects at least `matched`; sellers round DOWN so the
        // total owed never exceeds what was collected. Sub-unit dust stays in the contract (swept later).
        b.buyRatio = uint64((uint256(matched) * SCALE + buyVol - 1) / buyVol);
        b.sellRatio = uint64((uint256(matched) * SCALE) / sellVolQuote);
        b.state = State.Settling;
        emit BatchRevealed(id, buyVol, sellVolQuote, matched, b.buyRatio, b.sellRatio);
    }

    /// @notice Pass A — pulls the order's owed leg from the trader (encrypted zero for the other leg)
    ///         and records the measured encrypted balance deltas.
    function collect(uint64 id, uint16 index) external {
        Batch storage b = _batches[id];
        if (b.state != State.Settling) revert NotSettling();
        if (index >= b.orderCount) revert BadIndex();
        Order storage o = _orders[id][index];
        if (o.collected) revert AlreadyDone();

        if (o.cancelled) {
            o.collected = true;
            b.collected++;
            emit OrderCollected(id, index, bytes32(0), bytes32(0));
            return;
        }

        (euint64 quoteLeg, euint64 baseLeg) = _legs(o, b.buyRatio, b.sellRatio);
        FHE.allowThis(quoteLeg);
        FHE.allowThis(baseLeg);

        euint64 quoteRecv = _pullMeasured(quoteToken, o.trader, quoteLeg);
        euint64 baseRecv = _pullMeasured(baseToken, o.trader, baseLeg);

        o.quoteRecv = quoteRecv;
        o.baseRecv = baseRecv;
        FHE.allowThis(quoteRecv);
        FHE.allowThis(baseRecv);
        o.collected = true;
        b.collected++;

        emit OrderCollected(id, index, FHE.toBytes32(quoteRecv), FHE.toBytes32(baseRecv));
    }

    /// @notice Pass B — pays the counter-leg derived from what was actually pulled, and grants the
    ///         trader decryption rights on their payout handles.
    function distribute(uint64 id, uint16 index) external {
        Batch storage b = _batches[id];
        if (b.state != State.Settling) revert NotSettling();
        if (b.collected != b.orderCount) revert CollectFirst();
        if (index >= b.orderCount) revert BadIndex();
        Order storage o = _orders[id][index];
        if (o.distributed) revert AlreadyDone();

        if (o.cancelled) {
            o.distributed = true;
            b.distributed++;
            emit OrderDistributed(id, index, bytes32(0), bytes32(0));
            return;
        }

        // base owed to a bid = quote received * SCALE / price; quote owed to an ask = base received * price / SCALE
        euint64 payBase = FHE.div(FHE.mul(o.quoteRecv, SCALE), b.clearingPrice);
        euint64 payQuote = FHE.div(FHE.mul(o.baseRecv, b.clearingPrice), SCALE);
        euint64 owedQuote = FHE.select(o.isBuy, FHE.asEuint64(0), payQuote);
        euint64 owedBase = FHE.select(o.isBuy, payBase, FHE.asEuint64(0));
        // ERC-7984 transfers move the amount only when the whole amount is available (zero otherwise,
        // no partial fill). Cap each payout at the contract's current encrypted balance so rounding
        // dust can never silently zero a trader's payout: sum(payouts) <= sum(collected) by construction.
        euint64 outQuote = FHE.min(owedQuote, _balanceOf(quoteToken));
        euint64 outBase = FHE.min(owedBase, _balanceOf(baseToken));

        o.outQuote = outQuote;
        o.outBase = outBase;
        FHE.allowThis(outQuote);
        FHE.allowThis(outBase);
        FHE.allow(outQuote, o.trader);
        FHE.allow(outBase, o.trader);

        FHE.allowTransient(outQuote, address(quoteToken));
        quoteToken.confidentialTransfer(o.trader, outQuote);
        FHE.allowTransient(outBase, address(baseToken));
        baseToken.confidentialTransfer(o.trader, outBase);

        o.distributed = true;
        b.distributed++;
        emit OrderDistributed(id, index, FHE.toBytes32(outQuote), FHE.toBytes32(outBase));
    }

    /// @notice Marks a fully collected and distributed batch as `Settled`.
    function finishBatch(uint64 id) external {
        Batch storage b = _batches[id];
        if (b.state != State.Settling) revert NotSettling();
        if (b.collected != b.orderCount || b.distributed != b.orderCount) revert NotComplete();
        b.state = State.Settled;
        emit BatchSettled(id);
    }

    /// @notice Aborts a batch whose aggregate reveal never arrived (no funds were ever escrowed).
    function abortBatch(uint64 id) external {
        Batch storage b = _batches[id];
        if (b.state != State.Closed) revert WrongState();
        if (block.timestamp < uint256(b.closesAt) + revealTimeout) revert RevealNotTimedOut();
        b.state = State.Aborted;
        emit BatchAborted(id);
    }

    /// @notice Sweeps any residual (encrypted) contract balances to the treasury after a batch settles.
    function sweepDust() external {
        if (currentBatchId == 0) revert NotSettled();
        State s = _batches[currentBatchId].state;
        if (s != State.Settled && s != State.Aborted) revert NotSettled();
        _sweep(quoteToken);
        _sweep(baseToken);
        emit DustSwept(treasury);
    }

    // ---------------------------------------------------------------------------------------------
    // Trader entry points
    // ---------------------------------------------------------------------------------------------

    /// @notice Submits an encrypted order into the current `Open` batch.
    /// @dev The trader must have called `setOperator(address(veilBatch), until)` on both confidential
    ///      tokens beforehand; settlement pulls funds from the trader (no escrow at submit time).
    /// @param encIsBuy Encrypted side (true = buy base, paying quote).
    /// @param encAmount Encrypted size in the trader's own unit (6 dp), at most MAX_AMOUNT.
    /// @param encLimitPrice Encrypted limit in ticks (1e6), in (0, MAX_PRICE].
    /// @param inputProof Shared FHEVM input proof bound to (address(this), msg.sender).
    function submitOrder(
        externalEbool encIsBuy,
        externalEuint64 encAmount,
        externalEuint64 encLimitPrice,
        bytes calldata inputProof
    ) external returns (uint16 index) {
        if (paused) revert Paused();
        if (currentBatchId == 0) revert NoOpenBatch();
        Batch storage b = _batches[currentBatchId];
        if (b.state != State.Open) revert BatchNotOpen();
        if (block.timestamp >= b.closesAt) revert TooLate();
        if (b.orderCount >= maxOrders) revert TooManyOrders();
        if (
            !quoteToken.isOperator(msg.sender, address(this))
                || !baseToken.isOperator(msg.sender, address(this))
        ) revert NotOperator();

        ebool isBuy = FHE.fromExternal(encIsBuy, inputProof);
        euint64 amount = FHE.fromExternal(encAmount, inputProof);
        euint64 limitPrice = FHE.fromExternal(encLimitPrice, inputProof);

        // Ciphertext range guard: an out-of-range order becomes a harmless zero-size order.
        ebool inRange = FHE.and(
            FHE.and(FHE.le(amount, MAX_AMOUNT), FHE.le(limitPrice, MAX_PRICE)), FHE.gt(limitPrice, 0)
        );
        amount = FHE.select(inRange, amount, FHE.asEuint64(0));

        index = b.orderCount;
        Order storage o = _orders[currentBatchId][index];
        o.trader = msg.sender;
        o.isBuy = isBuy;
        o.amount = amount;
        o.limitPrice = limitPrice;
        FHE.allowThis(o.isBuy);
        FHE.allowThis(o.amount);
        FHE.allowThis(o.limitPrice);

        b.orderCount++;
        emit OrderSubmitted(
            currentBatchId, index, msg.sender, FHE.toBytes32(isBuy), FHE.toBytes32(amount), FHE.toBytes32(limitPrice)
        );
    }

    /// @notice Cancels the caller's own order while the batch is still `Open`.
    function cancelOrder(uint64 id, uint16 index) external {
        Batch storage b = _batches[id];
        if (b.state != State.Open) revert BatchNotOpen();
        if (index >= b.orderCount) revert BadIndex();
        Order storage o = _orders[id][index];
        if (o.trader != msg.sender) revert NotTrader();
        if (o.cancelled) revert AlreadyCancelled();
        o.cancelled = true;
        emit OrderCancelled(id, index);
    }

    // ---------------------------------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------------------------------

    function getBatch(uint64 id) external view returns (Batch memory) {
        return _batches[id];
    }

    function getOrder(uint64 id, uint16 index) external view returns (Order memory) {
        return _orders[id][index];
    }

    // ---------------------------------------------------------------------------------------------
    // Internal helpers
    // ---------------------------------------------------------------------------------------------

    /// @dev Computes an order's eligibility against `price` and its contribution to both aggregates.
    function _contributions(Order storage o, uint64 price)
        internal
        returns (euint64 qContribution, euint64 bContribution)
    {
        ebool crossBuy = FHE.ge(o.limitPrice, price);
        ebool crossSell = FHE.le(o.limitPrice, price);
        ebool isSell = FHE.not(o.isBuy);
        ebool eligBuy = FHE.and(o.isBuy, crossBuy);
        ebool eligSell = FHE.and(isSell, crossSell);

        o.crosses = FHE.or(eligBuy, eligSell);
        FHE.allowThis(o.crosses);

        qContribution = FHE.select(eligBuy, o.amount, FHE.asEuint64(0));
        bContribution = FHE.select(eligSell, o.amount, FHE.asEuint64(0));
    }

    /// @dev Computes the order's owed legs in pass A: the trader's own unit is quote for bids and
    ///      base for asks; the other leg is an encrypted zero.
    function _legs(Order storage o, uint64 buyRatio, uint64 sellRatio)
        internal
        returns (euint64 quoteLeg, euint64 baseLeg)
    {
        euint64 ratio = FHE.select(o.isBuy, FHE.asEuint64(buyRatio), FHE.asEuint64(sellRatio));
        euint64 fill = FHE.select(o.crosses, FHE.div(FHE.mul(o.amount, ratio), SCALE), FHE.asEuint64(0));
        quoteLeg = FHE.select(o.isBuy, fill, FHE.asEuint64(0));
        baseLeg = FHE.select(o.isBuy, FHE.asEuint64(0), fill);
    }

    /// @dev Pulls `amount` of `token` from `from` into this contract (only if `from` approved this
    ///      contract as an operator) and returns the encrypted balance delta actually received.
    ///      ERC-7984 transfers (OZ 0.5.x) are all-or-nothing: an insufficient balance transfers 0
    ///      instead of reverting or clamping, so the measured delta is the source of truth for pass B.
    function _pullMeasured(IERC7984 token, address from, euint64 amount) internal returns (euint64 received) {
        if (!token.isOperator(from, address(this))) return FHE.asEuint64(0);
        euint64 balBefore = _balanceOf(token);
        FHE.allowTransient(amount, address(token));
        token.confidentialTransferFrom(from, address(this), amount);
        euint64 balAfter = token.confidentialBalanceOf(address(this));
        if (!FHE.isInitialized(balAfter)) balAfter = FHE.asEuint64(0);
        received = FHE.sub(balAfter, balBefore);
    }

    /// @dev This contract's encrypted balance of `token`, normalised to an initialized handle
    ///      (an uninitialized euint64 handle behaves as zero for the FHE library / OZ safe math).
    function _balanceOf(IERC7984 token) internal returns (euint64) {
        euint64 bal = token.confidentialBalanceOf(address(this));
        return FHE.isInitialized(bal) ? bal : FHE.asEuint64(0);
    }

    /// @dev Sends the contract's whole (encrypted) balance of `token` to the treasury.
    function _sweep(IERC7984 token) internal {
        euint64 bal = token.confidentialBalanceOf(address(this));
        if (!FHE.isInitialized(bal)) return;
        FHE.allowTransient(bal, address(token));
        token.confidentialTransfer(treasury, bal);
    }

}
