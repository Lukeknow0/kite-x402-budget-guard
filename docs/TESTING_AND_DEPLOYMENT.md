# Testing & Deployment Guide

## Running Checks

```sh
npm run typecheck   # Strict tsc --noEmit across src/ and test/
npm run build       # Emit dist/ ES modules and .d.ts declarations
npm test            # Compile test suite to .test-dist/ and run node --test
npm run check       # Run typecheck + build + test sequentially
```

## Covered Scenarios

- **Network & BigInt Arithmetic** (`test/networks-and-challenge.test.ts`):
  - Resolving Kite Testnet (`eip155:2368`, `2368`, `0x940`, `testnet`) and Mainnet (`eip155:2366`, `2366`, `0x93e`, `mainnet`).
  - Exact 18-decimal `pieUSD` and 6-decimal `USDC.e` conversion and rejection of malformed/over-precision USD inputs.
  - Base64/base64url `PAYMENT-REQUIRED` decoding, discovery manifests, HTTP `402` & `200` probing, and invalid `payTo` / zero-amount rejection.
  - POST paid-endpoint probing (`jsonBody`), non-blocking bounded `readJsonBodyFile` (16 KiB limit, FIFO/directory/BOM rejection), `3xx` redirect refusal, URL credential/fragment rejection, and bounded response stream reading (`maxResponseBytes`).
- **Policy Engine & RPC/Facilitator Mocks** (`test/policy-and-rpc.test.ts`):
  - Exact per-call cap boundary (+/- 1 atomic unit), cumulative UTC-day cap, millisecond-exact rolling 24-hour cap (`rolling24hCapUsd`), per-recipient UTC-day cap (`perPayeeDailyCapUsd`), and `maxTimeoutSeconds` bounds (`1-86400` s) with policy file loading (`loadPolicyFile`).
  - Untrusted asset rejection, EIP-712 domain mismatch, `blockedPayees`, and `allowedPayees`.
  - Mocked JSON-RPC `eth_chainId` mismatch, ERC-20 `balanceOf` & native `eth_getBalance` checks, and facilitator `/supported` verification.
- **Ledger & CLI Integration** (`test/ledger-and-cli.test.ts`):
  - JSONL append-only persistence, `txHash` & `idempotencyKey` deduplication, per-`payTo` UTC-day aggregation, and exclusion of `failed` entries from totals.
  - Real CLI subprocess exit codes (`0` ALLOW, `2` DENY, `1` invalid arguments), including local loopback HTTP `POST` `--body-file` / `--timeout-ms` probing, `3xx` redirect rejection, `--rolling-24h-cap` / `--per-payee-daily-cap` / `--max-timeout-seconds`, and `summary --rolling-24h-cap`.

## Live Smoke Check (Kite Testnet + Pieverse Facilitator)

```sh
node dist/cli.js preflight \
  --challenge ./examples/challenge.testnet.json \
  --policy ./examples/policy.testnet.json \
  --json
```

This verifies live connectivity to `https://rpc-testnet.gokite.ai/` (`eth_chainId` == `0x940`) and `https://facilitator.pieverse.io/v2/supported`.

## Local Binary Installation & CI

To install the `kite-x402-budget-guard` binary globally from a local clone:

```sh
npm run build
npm link
kite-x402-budget-guard --help
```

GitHub Actions (`.github/workflows/ci.yml`) runs `npm ci && npm run check` on Node.js 22 for every push and pull request to `main`.

## Troubleshooting

- **`RPC_UNREACHABLE` on Mainnet**: Mainnet has no hardcoded public RPC URL. Provide `--rpc-url <https-url>` or set `KITE_RPC_URL`, or pass `--skip-rpc` for offline policy checks.
- **`Malformed JSONL`**: Inspect the reported line number in `.kite-budget/ledger.jsonl` and remove any truncated line left by an external process crash.
