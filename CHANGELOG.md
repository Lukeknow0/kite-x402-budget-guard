# Changelog

All notable changes to `kite-x402-budget-guard` are documented in this file.

## [0.2.1] - 2026-12-02

### Added
- Enforce `rolling24hCapUsd` (millisecond-exact rolling 24h budget), `perPayeeDailyCapUsd` (per-recipient UTC-day cap), and `maxTimeoutSeconds` (`1-86400` s challenge authorization timeout cap) in `evaluatePreflight()`, `loadPolicyFile()`, and `preflight` CLI (`--rolling-24h-cap`, `--per-payee-daily-cap`, `--max-timeout-seconds`).
- Structured reason codes `EXCEEDS_ROLLING_24H_CAP`, `EXCEEDS_PAYEE_DAILY_CAP`, and `EXCESSIVE_TIMEOUT`, plus `parseMaxTimeoutSeconds()` and `MAX_POLICY_TIMEOUT_SECONDS` SDK exports.
- Per-payee UTC-day ledger aggregation (`utcDayByPayeeAtto` / `utcDayByPayeeUsd`) in `SpendLedger.summarize()`, and `--rolling-24h-cap` remaining-budget reporting in `summary`.
- Unit and CLI subprocess tests covering millisecond rolling-24h cutoffs, payee isolation and address-case normalization, timeout boundaries, policy file validation, and summary output.

### Fixed
- Guard `SpendLedger.summarize()` against invalid `Date` inputs and consistently compute entry UTC dates from parsed ISO timestamps.
- Reject non-object JSON files, non-numeric `maxTimeoutSeconds` in policy files, and invalid challenge or programmatic policy timeout bounds.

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
