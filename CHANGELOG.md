# Changelog

All notable changes to `kite-x402-budget-guard` are documented in this file.

## [0.1.0] - 2026-11-26

### Added
- Canonical KiteAI network & token registry (`eip155:2368` `pieUSD` 18 decimals, `eip155:2366` `USDC.e` 6 decimals) with exact `BigInt` USD/atomic math.
- x402 v2 `PAYMENT-REQUIRED` header decoder, JSON challenge parser, and HTTP `402` / `/.well-known/x402` URL prober.
- Live KiteAI JSON-RPC (`eth_chainId`, `eth_getBalance`, ERC-20 `balanceOf`) and x402 facilitator `/supported` verification client.
- Declarative spend policy evaluator (`maxPerCallUsd`, `dailyCapUsd`, `allowedNetworks`, `allowedPayees`, `blockedPayees`, `minNativeGasWei`).
- Append-only JSONL spend ledger with `txHash` and `idempotencyKey` deduplication.
- Zero-dependency CLI (`quote`, `preflight`, `record`, `summary`) and TypeScript SDK exports with CI workflow and full documentation.
