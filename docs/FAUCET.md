# Funding the M0 throwaway key (BSC testnet, chain 97)

**Throwaway address (testnet only):**

```
0xF8403a95277CE4c77A699BBA842C703381a7c767
```

The private key lives in `.env` at the repo root (`BSC_TESTNET_PRIVATE_KEY`), which is git-ignored.
Never reuse this key on mainnet.

## How much tBNB is needed

Chain-97 gas right now is **0.1 gwei**. The whole M0 script (deploy + mint + approve + wrap +
encrypted increment + decrypt) uses roughly 3–5M gas, i.e. **< 0.001 tBNB**.
Any drip (0.01 tBNB or more) is plenty. Faucets give 0.3 tBNB per 24h.

## Ways to fund it (easiest first)

### Option 1 — send 0.02 tBNB from your own wallet (fastest)

The wallet `0x1782cea0d026430ad4b410697c2df05a104efa9b` already holds 0.15 tBNB on chain 97
and ~1.79 BNB on BSC mainnet. In MetaMask / Rabby / Trust:

1. Switch the network to **BNB Smart Chain Testnet** (chain ID 97).
2. Send **0.02 tBNB** to `0xF8403a95277CE4c77A699BBA842C703381a7c767`.
3. Back in the terminal: `node scripts/m0.mjs status` → `tBNB` should show `0.02`.

### Option 2 — official BNB Chain testnet faucet (0.3 tBNB / 24h)

<https://www.bnbchain.org/en/testnet-faucet>

1. Connect a wallet that holds **at least 0.002 BNB on BSC mainnet** (yours holds ~1.79 BNB, so it passes
   the anti-bot rule).
2. Paste `0xF8403a95277CE4c77A699BBA842C703381a7c767` into the address field.
3. Select **tBNB** (optionally also test USDT/USDC — not needed, `USDCMock.mint` is open) and submit,
   passing the CAPTCHA.
4. If the faucet only drips to the connected wallet instead of the pasted address, claim with your own
   wallet and then transfer 0.02 tBNB to the throwaway address on chain 97 (Option 1).
5. Wait ~1 minute. Requests are limited to once per 24h per address; do not spam it — repeated requests
   get flagged as bot traffic.

### Option 3 — QuickNode faucet

<https://faucet.quicknode.com/binance-smart-chain/bnb-testnet>

Paste the throwaway address. No account needed, one drip per 12h, but the address (or connected wallet)
may need a small mainnet balance.

### Option 4 — Chainstack faucet

<https://faucet.chainstack.com/bnb-testnet-faucet> — tops up to 0.5 tBNB/day, but asks for a Chainstack
API key and an address holding ≥0.08 ETH on Ethereum mainnet.

### Option 5 — BNB Chain Discord / Telegram support bot

Open a ticket in the official BNB Chain Discord or message `@bnbchain_official_bot` (verify the handle —
impostor bots are common) with:

```
I would like to get tBNB to my wallet 0xF8403a95277CE4c77A699BBA842C703381a7c767
```

Limit 0.3 tBNB/day. Manual, so slower.

> Scam warning: a legitimate faucet only ever needs your **public address** (or a wallet connection).
> Nobody sells tBNB. Never enter the throwaway private key anywhere.

## After funding

```bash
node scripts/m0.mjs status   # should show tBNB > 0
node scripts/m0.mjs all      # mint USDCMock → shield into cUSDCMock → deploy FHECounter → encrypted increment → decrypt
```

`all` writes tx hashes and the deployed `FHECounter` address to `deployments/m0.json`.

## What `all` does (M0 checklist)

| Step | Action | Proves |
|---|---|---|
| `mint` | `USDCMock.mint(you, 10,000)` | free test USDC (open mint on the testnet mock) |
| `shield` | `approve(cUSDCMock)` + `cUSDCMock.wrap(you, 1,000)` | ERC-7984 wrapper works on chain 97; user-decrypt the cUSDC balance handle |
| `deploy` | deploy `FHECounter` (`ZamaMultiChainConfig`) | contract compiles for chain 97 with the right coprocessor |
| `increment` | `fhevm.encryptValues` + `FHECounter.increment` | encrypted input + relayer proof accepted on testnet; FHE op runs |
| `decrypt` | SDK user decryption (transport key pair + signed permit) | KMS user decryption of the on-chain handle returns 7 |

Node note: the SDK keeps worker threads alive; every script calls `process.exit(0)` explicitly.
