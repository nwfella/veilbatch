# FHEVM Hardhat template

Hardhat 3 template for building confidential smart contracts with [FHEVM](https://docs.zama.org/protocol). Uses Viem,
`node:test`, Ignition, and [`@fhevm/hardhat-plugin-v3`](https://www.npmjs.com/package/@fhevm/hardhat-plugin-v3).

Docs: [FHEVM Hardhat guide](https://docs.zama.org/protocol/solidity-guides/hardhat/overview).

## Requirements

- Node.js 22.23.4 or later

## Install and test

```bash
npm install
npm run compile
npm test
```

## Local node

Start the node:

```bash
npm run chain
```

In a second terminal, deploy `FHECounter`:

```bash
npm run deploy:localhost
```

## Tasks

Replace `<ADDRESS>` with the address printed by `deploy:localhost` (`FHECounterModule#FHECounter - 0x…`).

```bash
npx hardhat --network localhost counter increment <ADDRESS> 2
npx hardhat --network localhost counter decrement <ADDRESS> 1
npx hardhat --network localhost counter decrypt-count <ADDRESS>
npx hardhat --network localhost accounts
```

## Deploy to a public network

`FHECounter` inherits `ZamaMultiChainConfig`, so it can be deployed to any
[supported FHEVM network](https://docs.zama.org/protocol/solidity-guides/confidential-smart-contracts/configure) without
changing the contract.

Sepolia is pre-configured in `hardhat.config.ts`. Store your credentials in the Hardhat keystore:

```bash
npx hardhat keystore set SEPOLIA_RPC_URL
npx hardhat keystore set SEPOLIA_PRIVATE_KEY
npx hardhat keystore set ETHERSCAN_API_KEY
```

Deploy and verify:

```bash
npm run deploy:sepolia
npm run verify:sepolia -- <ADDRESS>
```

### BSC testnet (chain 97) — VeilBatch target

`bscTestnet` is configured in `hardhat.config.ts` and resolves its RPC URL / key from `.env`
(`BSC_TESTNET_RPC_URL`, `BSC_TESTNET_PRIVATE_KEY`). `ZamaMultiChainConfig` already wires chain 97 to the
BSC-testnet coprocessor (`0x24f6bBCd97E2FE90E43cb9C32B89A9828d8Ece08`).

```bash
npm run deploy:bscTestnet
```

The Hardhat plugin's `fhevm` helpers only work on development networks. On BSC testnet, encryption and
user decryption go through `@fhevm/sdk` directly — see `scripts/m0.mjs` (mint USDCMock → shield into
cUSDCMock → deploy → encrypted increment → user-decrypt). Funding the throwaway key: `docs/FAUCET.md`.

```bash
node scripts/m0.mjs status
node scripts/m0.mjs all
```

Two SDK details that are not obvious from the docs:

- call `setFhevmRuntimeConfig({})` before `createFhevmClient(...)` (otherwise it throws
  `Call setFhevmRuntimeConfig first`);
- BSC testnet defines no `KMSGeneration` contract, so pass
  `options.keyVerification = { chain: sepolia, client: sepoliaPublicClient }` — the SDK verifies the FHE
  public key / CRS against the KMSGeneration contract recorded on Sepolia;
- `process.exit(0)` explicitly when a script is done — the SDK keeps WASM/worker handles alive.

To deploy to another supported network, add a network entry to `hardhat.config.ts` and run
`npx hardhat ignition deploy --network <NETWORK> ignition/modules/FHECounter.ts`.

> The plugin's encryption and decryption work on development networks only: in-process Hardhat, `hardhat node`, and
> anvil.

## Frontend (VeilBatch web app)

`frontend/` is a Vite + React + TypeScript single-page app (viem + `@fhevm/sdk` in the browser; handwritten CSS).
Routes: `/` batch board with the masked order feed, `/trade` shield panels + operator approval + encrypted order
ticket, `/portfolio` orders + one-permit fill decryption, `/batch/:id` 4-step settlement stepper (close → KMS
public decrypt + proof → collect → distribute/finish), `/under-the-hood` confidentiality design.

```bash
cd frontend
npm install
npm run dev        # http://127.0.0.1:5173 (reads the live instance from src/deployment.json)
npm run build      # tsc + vite build → dist/
npm run gate       # headless-Chrome browser gate against the dev server (needs a dev burner, below)
```

- Contract addresses come from `frontend/src/deployment.json` (written by `node scripts/m3-deploy.mjs`, which
  deploys MockOracle + VeilBatch on chain 97 and copies the ABIs into `frontend/src/abi/`).
- **Dev burner** (testnet only): put `VITE_DEV_BURNER_KEY=0x…` in `frontend/.env.development.local`
  (git-ignored, loaded only in dev). Append `?burner=1` to auto-connect it. A production build never reads it.
- The browser gate (`frontend/scripts/gate.mjs`, zero-dependency CDP driver in `scripts/cdp.mjs`) asserts 43
  checks across the full flow and writes `frontend/gate-out/gate-report.json` + screenshots. Details and the
  bugs it caught: `docs/M3-NOTES.md`.
- Hosting: `dist/` is static and base-relative — it works on Vercel (`cd frontend && npx vercel --prod`) or
  GitHub Pages (`gh-pages` branch, no rewrite rules needed thanks to HashRouter).

## Automation (keeper + tape + cron)

The live testnet auction is kept alive by two permissionless bots in `tools/` (their only deps are `viem` +
`@fhevm/sdk`, installed via `tools/package-lock.json`):

| Command | What it does |
|---|---|
| `npm run keeper` | one settlement pass: if the current batch is Open and its window ended → `closeBatch` → KMS public decrypt + `revealBatch` → `collect` all → `distribute` all → `finishBatch` → `sweepDust` → `openBatch`. Waits out a window ending within 150 s (`--max-wait`), aborts after `revealTimeout` if a reveal never lands. Logs to `docs/keeper-log.jsonl`. |
| `npm run tape` | posts 5 encrypted orders (4 tape accounts, shuffled sides/sizes/limits around the oracle price) into the open batch; self-funds via the open mock mints + wraps; logs to `docs/tape-log.jsonl`. |
| `npm run fund:tape` | generates the 4 tape keys into `.env` (`TAPE_KEYS`) and tops up their tBNB from the keeper account. |

`.github/workflows/keeper.yml` runs the cycle every 10 minutes (`*/10 * * * *` + manual dispatch): keeper →
tape → commit the logs back to `main`. Repo secrets: `BSC_TESTNET_PRIVATE_KEY` (keeper/deployer) and
`TAPE_KEYS`. `.github/workflows/ci.yml` runs the contract tests + frontend typecheck/build on every push.
The instance uses **600 s** batch windows so the cron cycle aligns with the window. Design notes and live
batch evidence: `docs/M4-NOTES.md`.

## Scripts

| Script                  | Description                        |
| ----------------------- | ---------------------------------- |
| `npm run compile`       | Compile contracts                  |
| `npm test`              | Run tests                          |
| `npm run test:coverage` | Run tests with coverage            |
| `npm run lint`          | Run ESLint and Prettier checks     |
| `npm run build:ts`      | Type-check TypeScript              |
| `npm run clean`         | Remove build and deployment output |

## License

[BSD-3-Clause-Clear](LICENSE)
