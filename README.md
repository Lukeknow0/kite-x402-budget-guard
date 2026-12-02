# Kite x402 Budget Guard

A zero-runtime-dependency TypeScript CLI and SDK providing **buyer-side spend policy enforcement**, **append-only BigInt spend accounting**, and **live KiteAI RPC / x402 facilitator pre-flight verification** for autonomous AI agents before signing any `PAYMENT-SIGNATURE`.

## Why this exists

Seller templates (such as [`kite-x402-hono`](https://github.com/BrKDDD/kite-x402-hono)) protect API providers with rate limits and payment verification. Autonomous **agent buyers** also need guardrails before spending `pieUSD` (KiteAI Testnet, 18 decimals) or `USDC.e` (KiteAI Mainnet, 6 decimals):

- Does this 402 challenge or `/.well-known/x402` manifest match canonical KiteAI network IDs, settlement token contracts, EIP-712 domains, and `maxTimeoutSeconds` bounds?
- Does the call price stay within per-call, UTC-day, rolling 24-hour, and per-payee daily USD budgets?
- Is the recipient (`payTo`) non-zero, not blocked, and (if configured) on an explicit allowlist?
- Does the configured KiteAI JSON-RPC node confirm the expected `eth_chainId` (`0x940` / `2368` or `0x93e` / `2366`), and does the buyer wallet hold enough `pieUSD` / `USDC.e` and native `KITE` gas?
- Does the x402 facilitator (`/supported`) advertise `x402Version: 2` + `exact` for the target KiteAI CAIP-2 network?

## KiteAI Integration & Code Evidence

- **Canonical Network & Token Registry** ([`src/networks.ts`](src/networks.ts)):
  - **KiteAI Testnet** (`eip155:2368`, chain ID `2368` / `0x940`): `pieUSD` (`0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A`, 18 decimals, EIP-712 `"pieUSD"` v`1`), default RPC `https://rpc-testnet.gokite.ai/`, explorer `https://testnet.kitescan.ai`.
  - **KiteAI Mainnet** (`eip155:2366`, chain ID `2366` / `0x93e`): `USDC.e` (`0x7aB6f3ed87C42eF0aDb67Ed95090f8bF5240149e`, 6 decimals, EIP-712 `"Bridged USDC (Kite AI)"` v`2`), explorer `https://kitescan.ai`.
  - All USD, token atomic unit, and atto-USD (`10^18 = $1`) conversions use exact `BigInt` math without floating-point rounding.
- **x402 v2 Challenge & Discovery Parser** ([`src/challenge.ts`](src/challenge.ts)):
  - Parses base64/base64url `PAYMENT-REQUIRED` headers, raw JSON challenge files, live HTTP `402` responses, and `/.well-known/x402` discovery manifests.
- **Live KiteAI JSON-RPC & Facilitator Client** ([`src/kite-rpc.ts`](src/kite-rpc.ts)):
  - Calls `eth_chainId`, `eth_getBalance`, ERC-20 `balanceOf(address)` (`0x70a08231...`) via `eth_call`, and `GET <facilitator>/supported` (default `https://facilitator.pieverse.io/v2`).
- **Spend Policy Engine & Append-Only Ledger** ([`src/policy.ts`](src/policy.ts), [`src/ledger.ts`](src/ledger.ts)):
  - Deterministic `ALLOW` / `DENY` decisions with structured reason codes and an append-only JSONL ledger deduplicated by `txHash` or `idempotencyKey`.

## Requirements

- **Node.js >= 22.0.0** (verified with Node `v22.22.3`; zero runtime npm dependencies)

## Quick Start

```sh
git clone https://github.com/Lukeknow0/kite-x402-budget-guard.git
cd kite-x402-budget-guard
npm ci
cp .env.example .env
npm run check
```

### 1. Convert USD price to exact KiteAI atomic units (`quote`)

```sh
node dist/cli.js quote --price 0.001 --network testnet
# $0.001 on eip155:2368 (pieUSD)
# Atomic units (18 decimals): 1000000000000000
# Token contract: 0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A
# EIP-712 domain: pieUSD v1

node dist/cli.js quote --price 0.001 --network mainnet
# $0.001 on eip155:2366 (USDC.e)
# Atomic units (6 decimals): 1000
```

### 2. Run a live KiteAI Testnet pre-flight check (`preflight`)

```sh
node dist/cli.js preflight \
  --challenge ./examples/challenge.testnet.json \
  --policy ./examples/policy.testnet.json \
  --wallet 0x000000000000000000000000000000000000dEaD \
  --json
```

Sample verified output against live `https://rpc-testnet.gokite.ai/` and `https://facilitator.pieverse.io/v2`:

```json
{
  "decision": "ALLOW",
  "reasons": [],
  "network": "eip155:2368",
  "assetSymbol": "pieUSD",
  "payTo": "0x1111111111111111111111111111111111111111",
  "amountAtomic": "1000000000000000",
  "amountUsd": "$0.001",
  "dailySpentBeforeUsd": "$0.00",
  "dailySpentAfterUsd": "$0.001",
  "dailyCapUsd": "$1.00",
  "onChainCheck": {
    "rpcUrl": "https://rpc-testnet.gokite.ai/",
    "chainIdMatch": true,
    "actualChainId": 2368,
    "walletAddress": "0x000000000000000000000000000000000000dead",
    "tokenBalanceAtomic": "335000000000000000000",
    "tokenBalanceFormatted": "335.00",
    "nativeGasWei": "3613158791465601466"
  },
  "facilitatorCheck": {
    "facilitatorUrl": "https://facilitator.pieverse.io/v2",
    "supported": true
  }
}
```

Exit codes: `0` = `ALLOW`, `2` = `DENY` (policy, balance, RPC, or facilitator rejection), `1` = invalid usage or runtime error.

Probe a paid `POST` x402 endpoint (such as a `kite-x402-hono` route) without signing or paying:

```sh
node dist/cli.js preflight \
  --url https://paid-api.example/v1/infer \
  --method POST \
  --body-file ./payload.json \
  --timeout-ms 5000 \
  --policy ./examples/policy.testnet.json \
  --json
```

### 3. Record settled payments & summarize daily budget (`record` / `summary`)

```sh
node dist/cli.js record \
  --network testnet \
  --amount-atomic 1000000000000000 \
  --pay-to 0x1111111111111111111111111111111111111111 \
  --tx-hash 0xdeadbeef \
  --ledger ./.kite-budget/ledger.jsonl

node dist/cli.js summary --daily-cap 1.00 --rolling-24h-cap 1.50 --ledger ./.kite-budget/ledger.jsonl
```

### 4. Library SDK Usage

```ts
import {
  SpendLedger,
  evaluatePreflight,
  parseChallengeText,
  parseUsdToAtto,
} from "kite-x402-budget-guard";

const challenge = parseChallengeText(rawHeaderOrJson, "testnet");
const ledger = new SpendLedger("./.kite-budget/ledger.jsonl");

const decision = await evaluatePreflight({
  challenge,
  policy: {
    maxPerCallAtto: parseUsdToAtto("0.05"),
    dailyCapAtto: parseUsdToAtto("1.00"),
    rolling24hCapAtto: parseUsdToAtto("1.50"),
    perPayeeDailyCapAtto: parseUsdToAtto("0.50"),
    maxTimeoutSeconds: 300,
  },
  ledger,
  walletAddress: "0xYourBuyerAddress",
});

if (decision.decision !== "ALLOW") {
  throw new Error(decision.reasons.map((r) => `${r.code}: ${r.message}`).join("; "));
}
```

## Documentation

- [Architecture & Data Flow](docs/ARCHITECTURE.md)
- [CLI & SDK Reference](docs/CLI.md)
- [Testing & Deployment Guide](docs/TESTING_AND_DEPLOYMENT.md)
- [Contributing](CONTRIBUTING.md)
- [Changelog](CHANGELOG.md)

## Open Dev Data & Disclosure

- **Open Dev Data status**: 已提交收录 PR [`electric-capital/crypto-ecosystems#3216`](https://github.com/electric-capital/crypto-ecosystems/pull/3216)（`open`，待合并及生态映射生效）；本仓库提供公开源码、测试与实测调用链作为 KiteAI 生态关联核验依据。
- **AI Assistance Disclosure**: Core implementation, tests, and documentation were authored and reviewed with AI assistance by `Lukeknow0`, and verified locally with TypeScript, Node 22 tests, and live KiteAI Testnet RPC / Pieverse facilitator checks.

## Known Limitations

- This tool performs **pre-flight budget enforcement and read-only on-chain/facilitator checks**; it intentionally never holds wallet private keys or signs EIP-712 authorizations.
- KiteAI Mainnet (`eip155:2366`) does not bundle an assumed public RPC URL by default; pass `--rpc-url` (or `KITE_RPC_URL`) when inspecting live Mainnet balances.
- Single-process local JSONL ledger assumes sequential writes per agent process; distributed multi-worker fleets should coordinate via an external store.
