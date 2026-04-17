# Undeployed Safe SIWE — Metalend API tests

Node scripts that sign **SIWE** with a **counterfactual (undeployed) Safe** and call the Metalend API (`/auth/challenge`, `/auth/verify`). Signatures use **EIP-6492** so the backend can simulate deployment and run `isValidSignature`.

## Setup

```bash
npm install
cp .env.example .env
```

Edit **`.env`** with your API key and private key (the real file is **gitignored**; only **`.env.example`** is committed as a template).

**Environment variables**

| Variable | Used by | Purpose |
|----------|---------|---------|
| `API_KEY` | all | `x-api-key` header |
| `API_BASE_URL` | all | e.g. `https://api.metalend.tech/v1` |
| `OWNER_PRIVATE_KEY` | `index.js`, `test-crosschain.js`, `test-fork.js`, `test-l2-singleton.js` | EOA that owns the predicted Safe |
| `ARBITRUM_RPC_URL` | `index.js`, `test-2of2.js`, `test-l2-singleton.js`, `hardhat.config.cjs` | Live Arbitrum JSON-RPC |
| `SALT_NONCE` | `index.js`, `test-fork.js` | Safe salt (default `0` in scripts if unset) |
| `SAFE_ADDRESS` | `index.js`, `test-fork.js` | Optional: log-only check against predicted address |

Optional fork-related keys (`FORK_URL`, `FORK_BLOCK_NUMBER`, `LOCAL_RPC_URL`, `SKIP_FORK_MINE`, `FUND_OWNER_ON_FORK`) are documented in **`.env.example`**.

## Test scripts

| File | Command | What it does |
|------|---------|--------------|
| **`index.js`** | `node index.js` | **1-of-1** counterfactual Safe, `isL1SafeSingleton: true`, live **Arbitrum** RPC. One run: challenge → sign → **`/auth/verify`** with `chain: ARBITRUM`. |
| **`test-2of2.js`** | `node test-2of2.js` | **2-of-2** counterfactual Safe with two fixed Hardhat-style owner keys; both owners sign; **`/auth/verify`** + `ARBITRUM`. Useful for multisig / ordering checks. |
| **`test-crosschain.js`** | `node test-crosschain.js` | **Chain mismatch:** initializes Safe on **Arbitrum Sepolia** (421614) so EIP-712 uses that chainId, but requests challenge/verify as **`ARBITRUM`** (42161). Expect **`401 INVALID_SIGNATURE`**, not **`500`** (backend should handle invalid sig gracefully). |
| **`test-fork.js`** | `node test-fork.js` | Same happy path as `index.js` but RPC is **localhost**: sign against a **forked Arbitrum** (chainId **42161**), API still validates against **live** Arbitrum. Requires a local node (see below). |
| **`test-l2-singleton.js`** | `node test-l2-singleton.js` | **L2 singleton** path: `Safe.init` **without** `isL1SafeSingleton` (Safe L2 deployment). Your **`OWNER_PRIVATE_KEY`** + live **Arbitrum** RPC → **`/auth/verify`**. |

`package.json` also defines:

```bash
npm test   # runs index.js
```

## Local fork (`test-fork.js`)

You need **chainId 42161** on the local node so the SIWE message and EIP-712 domain match **`ARBITRUM`**.

**Hardhat** (uses `hardhat.config.cjs`; fork URL from `FORK_URL` or `ARBITRUM_RPC_URL` in `.env`):

```bash
npx hardhat node
```

**Anvil** (example):

```bash
anvil --fork-url "$ARBITRUM_RPC_URL" --chain-id 42161 --host 127.0.0.1 --port 8545
```

Then:

```bash
node test-fork.js
```

Default RPC: `http://127.0.0.1:8545` (`LOCAL_RPC_URL` to override). The script runs **`hardhat_mine`** once when the RPC supports it (helps Hardhat + Arbitrum fork). See comments at the top of `test-fork.js` for `SKIP_FORK_MINE` / `FUND_OWNER_ON_FORK`.

## How verification works (all scripts)

1. **Predict** the Safe address (CREATE2) without deploying.
2. **Sign** the SIWE string from `/auth/challenge` with the Safe SDK; wrap the inner signature as **EIP-6492** (factory + calldata + inner sig + magic suffix).
3. **POST** `/auth/verify` so the API can simulate deployment and check the signature.

## References

- [Hardhat: Forking other networks](https://v2.hardhat.org/hardhat-network/docs/guides/forking-other-networks)
