# CLI & SDK Reference

## CLI Commands

### `quote`

Convert a human-readable USD price into exact KiteAI atomic token units.

```sh
node dist/cli.js quote --price 0.05 --network testnet [--json]
```

- `--price <usd>`: Non-negative decimal string (optional `$`, up to 18 fractional digits).
- `--network <net>`: `testnet` | `mainnet` | `2368` | `2366` | `eip155:2368` | `eip155:2366` (defaults to `KITE_NETWORK` or `testnet`).
- `--json`: Output JSON instead of human-readable text.

### `preflight`

Evaluate an x402 challenge against spend policy, local ledger, KiteAI RPC, and x402 facilitator.

```sh
node dist/cli.js preflight \
  (--url <url> | --header <b64> | --challenge <file-or-json>) \
  [--method <GET|POST>] \
  [--body-file <path>] \
  [--timeout-ms <ms>] \
  [--policy <path>] \
  [--network <net>] \
  [--max-per-call <usd>] \
  [--daily-cap <usd>] \
  [--rolling-24h-cap <usd>] \
  [--per-payee-daily-cap <usd>] \
  [--max-timeout-seconds <s>] \
  [--allow-payee <addr>]... \
  [--block-payee <addr>]... \
  [--wallet <addr>] \
  [--rpc-url <url>] \
  [--facilitator-url <url>] \
  [--min-gas-wei <wei>] \
  [--ledger <path>] \
  [--skip-rpc] \
  [--skip-facilitator] \
  [--json]
```

URL probe options & guards:
- `--method <GET|POST>`: HTTP method for `--url` probes (default `GET`).
- `--body-file <path>`: Regular UTF-8 JSON file (max `16384` bytes) sent as `application/json`; requires `--url` and `--method POST`.
- `--timeout-ms <ms>`: Per-probe timeout (`1` to `300000` ms, default `15000`).
- Live `--url` probes omit credentials, reject URLs containing embedded credentials or fragments, refuse `3xx` redirects, and bound response bodies (`65536` bytes) and `PAYMENT-REQUIRED` headers (`65536` chars).

Exit codes:
- `0`: `ALLOW`
- `2`: `DENY`
- `1`: Invalid arguments, unreadable file, or invalid challenge/HTTP error

### `record`

Append a settled, pending, or failed payment to the JSONL ledger. Duplicate `txHash` or `idempotencyKey` values are skipped idempotently.

```sh
node dist/cli.js record \
  --network testnet \
  --amount-atomic 1000000000000000 \
  --pay-to 0x1111111111111111111111111111111111111111 \
  [--asset <addr>] \
  [--resource <url>] \
  [--tx-hash <hash>] \
  [--idempotency-key <key>] \
  [--status settled|pending|failed] \
  [--ledger <path>] \
  [--json]
```

### `summary`

Report UTC-day, rolling-24h, and all-time spend totals from the JSONL ledger.

```sh
node dist/cli.js summary [--ledger <path>] [--daily-cap <usd>] [--rolling-24h-cap <usd>] [--json]
```

## Reason Codes

| Code | Meaning |
|---|---|
| `UNSUPPORTED_NETWORK` | Network is not Kite Mainnet/Testnet or is excluded by `allowedNetworks` |
| `INVALID_CHALLENGE` | Unsupported scheme, invalid timeout, or malformed challenge requirement |
| `UNTRUSTED_ASSET` | Asset contract does not match canonical `pieUSD` / `USDC.e` |
| `EIP712_DOMAIN_MISMATCH` | Challenge `extra.name` or `extra.version` mismatches KiteAI canonical token domain |
| `PAYEE_BLOCKED` | `payTo` address is listed in `blockedPayees` |
| `PAYEE_NOT_IN_ALLOWLIST` | `allowedPayees` is configured and `payTo` is absent |
| `EXCEEDS_PER_CALL_CAP` | Call amount exceeds `maxPerCallUsd` |
| `EXCEEDS_DAILY_CAP` | UTC-day ledger spend + call amount exceeds `dailyCapUsd` |
| `EXCEEDS_ROLLING_24H_CAP` | Rolling 24-hour ledger spend + call amount exceeds `rolling24hCapUsd` |
| `EXCEEDS_PAYEE_DAILY_CAP` | UTC-day ledger spend to the same `payTo` + call amount exceeds `perPayeeDailyCapUsd` |
| `EXCESSIVE_TIMEOUT` | Challenge `maxTimeoutSeconds` exceeds `maxTimeoutSeconds` policy cap (`1-86400` s) |
| `RPC_CHAIN_MISMATCH` | KiteAI RPC `eth_chainId` differs from expected network chain ID |
| `RPC_UNREACHABLE` | JSON-RPC request failed or timed out |
| `INSUFFICIENT_TOKEN_BALANCE` | Buyer `pieUSD` / `USDC.e` balance is below required `amount` |
| `INSUFFICIENT_NATIVE_GAS` | Buyer native `KITE` balance is below `minNativeGasWei` |
| `FACILITATOR_UNSUPPORTED` | Facilitator `/supported` does not list x402 v2 `exact` for target network |
| `FACILITATOR_UNREACHABLE` | Facilitator `/supported` HTTP request failed |

## Policy JSON Schema

```json
{
  "maxPerCallUsd": "0.05",
  "dailyCapUsd": "1.00",
  "rolling24hCapUsd": "1.50",
  "perPayeeDailyCapUsd": "0.50",
  "maxTimeoutSeconds": 300,
  "allowedNetworks": ["eip155:2368"],
  "allowedPayees": ["0x1111111111111111111111111111111111111111"],
  "blockedPayees": [],
  "requireCanonicalAsset": true,
  "requireEip712Match": true,
  "minNativeGasWei": "0"
}
```
