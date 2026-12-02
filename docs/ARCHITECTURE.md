# Architecture

`kite-x402-budget-guard` is structured as a small, zero-runtime-dependency TypeScript package targeting Node.js `>=22.0.0`.

## Directory Layout

```text
kite-x402-budget-guard/
├── src/
│   ├── networks.ts     # Canonical KiteAI mainnet/testnet specs and BigInt USD/atomic math
│   ├── challenge.ts    # x402 v2 PAYMENT-REQUIRED decoder, JSON/discovery parser, URL prober
│   ├── kite-rpc.ts     # KiteAI JSON-RPC (eth_chainId, eth_getBalance, ERC-20 balanceOf) & facilitator /supported client
│   ├── ledger.ts       # Append-only JSONL spend ledger with txHash/idempotencyKey deduplication
│   ├── policy.ts       # Spend policy loader and pre-flight decision evaluator
│   ├── index.ts        # Public SDK exports
│   └── cli.ts          # CLI entrypoint (quote, preflight, record, summary)
├── test/               # Node test runner suites (unit, policy, RPC mock, CLI subprocess)
├── examples/           # Sample testnet policy and x402 v2 challenge fixtures
├── docs/               # Architecture, CLI/SDK reference, and testing/deployment guides
└── .github/workflows/  # CI workflow running npm ci && npm run check on Node 22
```

## Pre-Flight Evaluation Flow

1. **Challenge Acquisition (`src/challenge.ts`)**:
   - Reads an x402 v2 payment requirement from `--url` (HTTP `402` `PAYMENT-REQUIRED` header/body or `200` `/.well-known/x402` discovery JSON), `--header` (base64/base64url), or `--challenge` (file path or inline JSON).
   - Validates `payTo` (non-zero EVM address), `asset` (valid EVM address), and positive base-10 `amount`.
   - Selects the matching KiteAI option when `accepts[]` offers multiple networks.
2. **Protocol & Policy Validation (`src/policy.ts`)**:
   - Resolves `eip155:2368` (`pieUSD`, 18 decimals) or `eip155:2366` (`USDC.e`, 6 decimals).
   - Verifies canonical settlement asset address, EIP-712 `extra.name` / `extra.version` metadata (when present), and challenge `maxTimeoutSeconds` bounds.
   - Applies `blockedPayees`, `allowedPayees`, `allowedNetworks`, `maxPerCallAtto`, UTC-day `dailyCapAtto`, `rolling24hCapAtto`, `perPayeeDailyCapAtto`, and `maxTimeoutSeconds` against the local ledger (`src/ledger.ts`).
3. **Live KiteAI Chain & Facilitator Verification (`src/kite-rpc.ts`)**:
   - Unless `--skip-rpc` is set, calls `eth_chainId` against the configured KiteAI RPC (`https://rpc-testnet.gokite.ai/` by default on testnet) and verifies chain ID alignment (`2368` / `2366`).
   - When `--wallet` is provided, queries native `KITE` gas via `eth_getBalance` and ERC-20 token balance via `eth_call` `balanceOf(address)` in parallel.
   - Unless `--skip-facilitator` is set, requests `GET <facilitatorUrl>/supported` (default `https://facilitator.pieverse.io/v2`) and checks for `{ x402Version: 2, scheme: "exact", network }`.
4. **Deterministic Decision**:
   - Returns `{ decision: "ALLOW" | "DENY", reasons: [...] }` with machine-readable reason codes (`src/policy.ts`) and exits with `0` (`ALLOW`) or `2` (`DENY`).

## Local Development

```sh
npm ci
npm run typecheck
npm run build
npm test
```
