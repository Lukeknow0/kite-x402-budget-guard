# Changelog

All notable changes to `kite-x402-budget-guard` are documented in this file.

## [0.2.0] - 2026-12-01

### Added
- Support `POST` paid-endpoint probing in `fetchChallengeFromUrl()` and `preflight` CLI via `--method GET|POST`, `--body-file <path>`, and `--timeout-ms <ms>`.
- Non-blocking `readJsonBodyFile()` (16 KiB UTF-8 JSON limit; rejects FIFOs, directories, and BOM) and bounded `readLimitedResponseText()` (64 KiB default response cap).
- Explicit unit and CLI subprocess tests covering POST 402 challenges, HTTP redirect/credential rejection, response byte caps, and bounded `--body-file` reading.

### Security & Reliability
- Hardened `fetchChallengeFromUrl()` with `redirect: "manual"`, `credentials: "omit"`, URL credential/fragment rejection, timeout validation (`1-300000` ms), and response stream cancellation/cleanup.

## [0.1.0] - 2026-11-26

### Added
- Canonical KiteAI network & token registry (`eip155:2368` `pieUSD` 18 decimals, `eip155:2366` `USDC.e` 6 decimals) with exact `BigInt` USD/atomic math.
- x402 v2 `PAYMENT-REQUIRED` header decoder, JSON challenge parser, and HTTP `402` / `/.well-known/x402` URL prober.
- Live KiteAI JSON-RPC (`eth_chainId`, `eth_getBalance`, ERC-20 `balanceOf`) and x402 facilitator `/supported` verification client.
- Declarative spend policy evaluator (`maxPerCallUsd`, `dailyCapUsd`, `allowedNetworks`, `allowedPayees`, `blockedPayees`, `minNativeGasWei`).
- Append-only JSONL spend ledger with `txHash` and `idempotencyKey` deduplication.
- Zero-dependency CLI (`quote`, `preflight`, `record`, `summary`) and TypeScript SDK exports with CI workflow and full documentation.
