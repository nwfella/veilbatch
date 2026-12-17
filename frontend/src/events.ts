import { parseAbiItem } from 'viem';

export const EV = {
  BatchOpened: parseAbiItem('event BatchOpened(uint64 indexed batchId, uint64 opensAt, uint64 closesAt)'),
  OrderSubmitted: parseAbiItem(
    'event OrderSubmitted(uint64 indexed batchId, uint16 indexed index, address indexed trader, bytes32 sideHandle, bytes32 amountHandle, bytes32 limitHandle)',
  ),
  OrderCancelled: parseAbiItem('event OrderCancelled(uint64 indexed batchId, uint16 indexed index)'),
  BatchClosed: parseAbiItem(
    'event BatchClosed(uint64 indexed batchId, uint64 price, bytes32 buyVolHandle, bytes32 sellVolQuoteHandle)',
  ),
  BatchRevealed: parseAbiItem(
    'event BatchRevealed(uint64 indexed batchId, uint64 buyVol, uint64 sellVolQuote, uint64 matchedQuote, uint64 buyRatio, uint64 sellRatio)',
  ),
  BatchSettled: parseAbiItem('event BatchSettled(uint64 indexed batchId)'),
  BatchAborted: parseAbiItem('event BatchAborted(uint64 indexed batchId)'),
};
