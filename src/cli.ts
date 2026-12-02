#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import {
  MAX_PROBE_TIMEOUT_MS,
  fetchChallengeFromUrl,
  parseChallengeText,
  readJsonBodyFile,
  type ParsedChallenge,
} from "./challenge.js";
import { SpendLedger, type LedgerEntryStatus } from "./ledger.js";
import {
  DEFAULT_FACILITATOR_URL,
  attoToAtomic,
  formatAttoUsd,
  normalizeAddress,
  parseNonNegativeBigInt,
  parseUsdToAtto,
  resolveKiteNetwork,
} from "./networks.js";
import {
  MAX_POLICY_TIMEOUT_SECONDS,
  evaluatePreflight,
  loadPolicyFile,
  parseMaxTimeoutSeconds,
  type BudgetPolicy,
  type PolicyDecision,
} from "./policy.js";

const VERSION = "0.2.1";

const HELP_TEXT = `kite-x402-budget-guard v${VERSION}
Spend policy engine and live KiteAI RPC/facilitator pre-flight guard for x402 agents.

USAGE:
  kite-x402-budget-guard <command> [options]

COMMANDS:
  quote      Convert human USD price into exact KiteAI pieUSD (18 dec) or USDC.e (6 dec) atomic units
  preflight  Evaluate an x402 402/discovery challenge against policy, ledger, Kite RPC, and facilitator
  record     Append a settled/pending/failed payment to the local JSONL spend ledger
  summary    Show UTC-day, rolling-24h, and all-time spend totals from the local ledger

GLOBAL OPTIONS:
  --json     Emit machine-readable JSON output
  --help     Show this help text
  --version  Show CLI version

PREFLIGHT OPTIONS:
  --url <url>                Probe a live HTTP(S) x402 endpoint or /.well-known/x402 URL
  --method <GET|POST>        HTTP method for --url probes (default GET)
  --body-file <path>         UTF-8 JSON regular file (max 16384 bytes) for --method POST probes
  --timeout-ms <ms>          Timeout for --url probes (1-${MAX_PROBE_TIMEOUT_MS} ms, default 15000)
  --header <base64>          Decode a base64 PAYMENT-REQUIRED header value
  --challenge <path-or-json> Read an x402 JSON challenge file path or inline JSON string
  --policy <path>            Load policy defaults from a JSON file
  --network <net>            Preferred/allowed Kite network: testnet | mainnet | eip155:2368 | eip155:2366
  --max-per-call <usd>          Maximum USD allowed per call (e.g. 0.05)
  --daily-cap <usd>             Maximum UTC-day USD spend across ledger entries (e.g. 1.00)
  --rolling-24h-cap <usd>       Maximum rolling 24h USD spend across ledger entries (e.g. 1.50)
  --per-payee-daily-cap <usd>   Maximum UTC-day USD spend per payTo recipient (e.g. 0.50)
  --max-timeout-seconds <s>     Maximum accepted challenge maxTimeoutSeconds (1-${MAX_POLICY_TIMEOUT_SECONDS} s)
  --allow-payee <addr>          Repeatable allowed recipient EVM address
  --block-payee <addr>       Repeatable blocked recipient EVM address
  --wallet <addr>            Buyer EVM address to check pieUSD/USDC.e & native KITE balance via RPC
  --rpc-url <url>            Override KiteAI JSON-RPC URL
  --facilitator-url <url>    Override x402 facilitator URL (default ${DEFAULT_FACILITATOR_URL})
  --min-gas-wei <wei>        Minimum native KITE wei balance required when --wallet is given
  --ledger <path>            Path to JSONL spend ledger (default .kite-budget/ledger.jsonl)
  --skip-rpc                 Skip live JSON-RPC chain/balance checks
  --skip-facilitator         Skip live facilitator /supported check

SUMMARY OPTIONS:
  --ledger <path>            Path to JSONL spend ledger (default .kite-budget/ledger.jsonl)
  --daily-cap <usd>          Optional UTC-day cap to calculate remaining daily budget
  --rolling-24h-cap <usd>    Optional rolling 24h cap to calculate remaining rolling budget

EXIT CODES:
  0  ALLOW / command succeeded
  2  DENY (policy, balance, RPC, or facilitator pre-flight check failed)
  1  Invalid arguments or runtime failure
`;

function serializeJson(data: unknown): string {
  return JSON.stringify(
    data,
    (_key, value) => (typeof value === "bigint" ? value.toString() : value),
    2,
  );
}

async function resolveChallengeInput(values: {
  url?: string | undefined;
  header?: string | undefined;
  challenge?: string | undefined;
  network?: string | undefined;
  method?: string | undefined;
  bodyFile?: string | undefined;
  timeoutMs?: string | undefined;
}): Promise<ParsedChallenge> {
  const sourcesCount = [values.url, values.header, values.challenge].filter(
    Boolean,
  ).length;
  if (sourcesCount !== 1) {
    throw new Error(
      "Specify exactly one challenge source: --url, --header, or --challenge",
    );
  }
  if (!values.url) {
    if (
      values.method !== undefined ||
      values.bodyFile !== undefined ||
      values.timeoutMs !== undefined
    ) {
      throw new Error("--method, --body-file, and --timeout-ms require --url");
    }
  }
  if (values.url) {
    const method = values.method ?? "GET";
    if (method !== "GET" && method !== "POST") {
      throw new Error(`Invalid --method "${method}"; expected GET or POST`);
    }
    if (values.bodyFile !== undefined && method !== "POST") {
      throw new Error("--body-file requires --method POST");
    }
    let timeoutMs: number | undefined;
    if (values.timeoutMs !== undefined) {
      if (!/^\d+$/.test(values.timeoutMs)) {
        throw new Error(
          `Invalid --timeout-ms "${values.timeoutMs}"; expected integer between 1 and ${MAX_PROBE_TIMEOUT_MS}`,
        );
      }
      const parsed = Number(values.timeoutMs);
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_PROBE_TIMEOUT_MS) {
        throw new Error(
          `Invalid --timeout-ms "${values.timeoutMs}"; expected integer between 1 and ${MAX_PROBE_TIMEOUT_MS}`,
        );
      }
      timeoutMs = parsed;
    }
    const jsonBody =
      values.bodyFile !== undefined
        ? await readJsonBodyFile(values.bodyFile)
        : undefined;
    return fetchChallengeFromUrl(values.url, {
      preferredNetwork: values.network,
      method,
      ...(jsonBody !== undefined ? { jsonBody } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
  }
  if (values.header) {
    return parseChallengeText(values.header, values.network);
  }
  const raw = values.challenge!.trim();
  if (raw.startsWith("{")) {
    return parseChallengeText(raw, values.network);
  }
  const fileText = await readFile(raw, "utf8");
  return parseChallengeText(fileText, values.network);
}

function printHumanDecision(decision: PolicyDecision): void {
  console.log(`Decision: ${decision.decision}`);
  console.log(
    `Target:   ${decision.network ?? "unknown"} (${decision.assetSymbol ?? "unknown"}) -> ${decision.payTo}`,
  );
  console.log(
    `Amount:   ${decision.amountUsd ?? "unknown"} (${decision.amountAtomic} atomic)`,
  );
  console.log(
    `Daily:    before=${decision.dailySpentBeforeUsd}` +
      (decision.dailySpentAfterUsd ? ` after=${decision.dailySpentAfterUsd}` : "") +
      (decision.dailyCapUsd ? ` cap=${decision.dailyCapUsd}` : ""),
  );
  console.log(
    `Rolling24h: before=${decision.rolling24hSpentBeforeUsd}` +
      (decision.rolling24hSpentAfterUsd ? ` after=${decision.rolling24hSpentAfterUsd}` : "") +
      (decision.rolling24hCapUsd ? ` cap=${decision.rolling24hCapUsd}` : ""),
  );
  console.log(
    `PayeeDay: before=${decision.payeeDailySpentBeforeUsd}` +
      (decision.payeeDailySpentAfterUsd ? ` after=${decision.payeeDailySpentAfterUsd}` : "") +
      (decision.perPayeeDailyCapUsd ? ` cap=${decision.perPayeeDailyCapUsd}` : ""),
  );
  if (
    decision.challengeMaxTimeoutSeconds !== undefined ||
    decision.policyMaxTimeoutSeconds !== undefined
  ) {
    console.log(
      `Timeout:  challenge=${decision.challengeMaxTimeoutSeconds !== undefined ? `${decision.challengeMaxTimeoutSeconds}s` : "n/a"}` +
        (decision.policyMaxTimeoutSeconds !== undefined
          ? ` limit=${decision.policyMaxTimeoutSeconds}s`
          : ""),
    );
  }
  if (decision.onChainCheck) {
    const oc = decision.onChainCheck;
    console.log(
      `RPC:      ${oc.rpcUrl} chainMatch=${oc.chainIdMatch} (chainId=${oc.actualChainId ?? "n/a"})` +
        (oc.walletAddress
          ? ` wallet=${oc.walletAddress} token=${oc.tokenBalanceFormatted ?? "n/a"} gasWei=${oc.nativeGasWei ?? "n/a"}`
          : ""),
    );
  }
  if (decision.facilitatorCheck) {
    console.log(
      `Facilitator: ${decision.facilitatorCheck.facilitatorUrl} supported=${decision.facilitatorCheck.supported}`,
    );
  }
  if (decision.reasons.length > 0) {
    console.log("Reasons:");
    for (const reason of decision.reasons) {
      console.log(`  - [${reason.code}] ${reason.message}`);
    }
  }
}

async function runQuote(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      price: { type: "string" },
      network: { type: "string", default: process.env["KITE_NETWORK"] ?? "testnet" },
      json: { type: "boolean", default: false },
    },
    strict: true,
  });

  if (!values.price) {
    throw new Error("Missing required flag: --price <usd>");
  }
  const spec = resolveKiteNetwork(values.network);
  if (!spec) {
    throw new Error(`Unsupported KiteAI network: "${values.network}"`);
  }
  const atto = parseUsdToAtto(values.price);
  if (atto <= 0n) {
    throw new Error("Price must be greater than zero");
  }
  const atomic = attoToAtomic(atto, spec.decimals);
  const result = {
    network: spec.caip2,
    networkName: spec.name,
    chainId: spec.chainId,
    asset: spec.assetAddress,
    assetSymbol: spec.assetSymbol,
    decimals: spec.decimals,
    eip712Domain: { name: spec.eip712Name, version: spec.eip712Version },
    inputUsd: formatAttoUsd(atto),
    amountAtomic: atomic.toString(),
    amountAttoUsd: atto.toString(),
  };

  if (values.json) {
    console.log(serializeJson(result));
  } else {
    console.log(`${result.inputUsd} on ${result.network} (${result.assetSymbol})`);
    console.log(`Atomic units (${result.decimals} decimals): ${result.amountAtomic}`);
    console.log(`Token contract: ${result.asset}`);
    console.log(
      `EIP-712 domain: ${result.eip712Domain.name} v${result.eip712Domain.version}`,
    );
  }
  return 0;
}

async function runPreflight(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      url: { type: "string" },
      method: { type: "string" },
      "body-file": { type: "string" },
      "timeout-ms": { type: "string" },
      header: { type: "string" },
      challenge: { type: "string" },
      policy: { type: "string" },
      network: { type: "string" },
      "max-per-call": { type: "string" },
      "daily-cap": { type: "string" },
      "rolling-24h-cap": { type: "string" },
      "per-payee-daily-cap": { type: "string" },
      "max-timeout-seconds": { type: "string" },
      "allow-payee": { type: "string", multiple: true },
      "block-payee": { type: "string", multiple: true },
      wallet: { type: "string" },
      "rpc-url": { type: "string" },
      "facilitator-url": { type: "string" },
      "min-gas-wei": { type: "string" },
      ledger: { type: "string" },
      "skip-rpc": { type: "boolean", default: false },
      "skip-facilitator": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
    strict: true,
  });

  const policyPath = values.policy ?? process.env["KITE_POLICY_PATH"];
  const filePolicy: BudgetPolicy = policyPath
    ? await loadPolicyFile(policyPath)
    : {};

  const maxPerCallRaw =
    values["max-per-call"] ?? process.env["KITE_MAX_PER_CALL_USD"];
  const dailyCapRaw =
    values["daily-cap"] ?? process.env["KITE_DAILY_CAP_USD"];
  const rolling24hCapRaw =
    values["rolling-24h-cap"] ?? process.env["KITE_ROLLING_24H_CAP_USD"];
  const perPayeeDailyCapRaw =
    values["per-payee-daily-cap"] ?? process.env["KITE_PER_PAYEE_DAILY_CAP_USD"];
  const maxTimeoutSecondsRaw =
    values["max-timeout-seconds"] ?? process.env["KITE_MAX_TIMEOUT_SECONDS"];

  let allowedNetworks = filePolicy.allowedNetworks;
  if (values.network) {
    const spec = resolveKiteNetwork(values.network);
    if (!spec) {
      throw new Error(`Unsupported KiteAI network: "${values.network}"`);
    }
    allowedNetworks = [spec.caip2];
  }

  const policy: BudgetPolicy = {
    ...filePolicy,
    maxPerCallAtto:
      maxPerCallRaw !== undefined
        ? parseUsdToAtto(maxPerCallRaw)
        : filePolicy.maxPerCallAtto,
    dailyCapAtto:
      dailyCapRaw !== undefined
        ? parseUsdToAtto(dailyCapRaw)
        : filePolicy.dailyCapAtto,
    rolling24hCapAtto:
      rolling24hCapRaw !== undefined
        ? parseUsdToAtto(rolling24hCapRaw)
        : filePolicy.rolling24hCapAtto,
    perPayeeDailyCapAtto:
      perPayeeDailyCapRaw !== undefined
        ? parseUsdToAtto(perPayeeDailyCapRaw)
        : filePolicy.perPayeeDailyCapAtto,
    maxTimeoutSeconds:
      maxTimeoutSecondsRaw !== undefined
        ? parseMaxTimeoutSeconds(maxTimeoutSecondsRaw)
        : filePolicy.maxTimeoutSeconds,
    allowedNetworks,
    allowedPayees:
      values["allow-payee"] && values["allow-payee"].length > 0
        ? values["allow-payee"].map((addr) => normalizeAddress(addr))
        : filePolicy.allowedPayees,
    blockedPayees:
      values["block-payee"] && values["block-payee"].length > 0
        ? values["block-payee"].map((addr) => normalizeAddress(addr))
        : filePolicy.blockedPayees,
    minNativeGasWei:
      values["min-gas-wei"] !== undefined
        ? parseNonNegativeBigInt(values["min-gas-wei"], "min-gas-wei")
        : filePolicy.minNativeGasWei,
  };

  const challenge = await resolveChallengeInput({
    url: values.url,
    header: values.header,
    challenge: values.challenge,
    network: values.network ?? process.env["KITE_NETWORK"],
    method: values.method,
    bodyFile: values["body-file"],
    timeoutMs: values["timeout-ms"],
  });

  const ledgerPath = values.ledger ?? process.env["KITE_LEDGER_PATH"];
  const ledger = new SpendLedger(ledgerPath);
  const decision = await evaluatePreflight({
    challenge,
    policy,
    ledger,
    walletAddress: values.wallet ?? process.env["KITE_WALLET_ADDRESS"],
    rpcUrl: values["rpc-url"] ?? process.env["KITE_RPC_URL"],
    facilitatorUrl:
      values["facilitator-url"] ??
      process.env["FACILITATOR_URL"] ??
      DEFAULT_FACILITATOR_URL,
    checkRpc: !values["skip-rpc"],
    checkFacilitator: !values["skip-facilitator"],
  });

  if (values.json) {
    console.log(serializeJson(decision));
  } else {
    printHumanDecision(decision);
  }
  return decision.decision === "ALLOW" ? 0 : 2;
}

async function runRecord(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      "amount-atomic": { type: "string" },
      network: { type: "string", default: process.env["KITE_NETWORK"] ?? "testnet" },
      "pay-to": { type: "string" },
      asset: { type: "string" },
      resource: { type: "string" },
      "tx-hash": { type: "string" },
      "idempotency-key": { type: "string" },
      status: { type: "string", default: "settled" },
      ledger: { type: "string" },
      json: { type: "boolean", default: false },
    },
    strict: true,
  });

  if (!values["amount-atomic"]) {
    throw new Error("Missing required flag: --amount-atomic <units>");
  }
  if (!values["pay-to"]) {
    throw new Error("Missing required flag: --pay-to <address>");
  }
  const status = values.status as LedgerEntryStatus;
  if (status !== "settled" && status !== "pending" && status !== "failed") {
    throw new Error(`Invalid --status "${values.status}"; expected settled, pending, or failed`);
  }

  const ledger = new SpendLedger(values.ledger ?? process.env["KITE_LEDGER_PATH"]);
  const outcome = await ledger.appendEntry({
    network: values.network,
    asset: values.asset,
    amountAtomic: values["amount-atomic"],
    payTo: values["pay-to"],
    resourceUrl: values.resource,
    txHash: values["tx-hash"],
    idempotencyKey: values["idempotency-key"],
    status,
  });

  if (values.json) {
    console.log(serializeJson(outcome));
  } else if (outcome.added) {
    console.log(
      `Recorded entry ${outcome.entry.id} (${outcome.entry.network}, ${formatAttoUsd(BigInt(outcome.entry.amountAtto))}) to ${ledger.filePath}`,
    );
  } else {
    console.log(
      `Duplicate skipped; already recorded as entry ${outcome.entry.id}`,
    );
  }
  return 0;
}

async function runSummary(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      ledger: { type: "string" },
      "daily-cap": { type: "string" },
      "rolling-24h-cap": { type: "string" },
      json: { type: "boolean", default: false },
    },
    strict: true,
  });

  const ledger = new SpendLedger(values.ledger ?? process.env["KITE_LEDGER_PATH"]);
  const summary = await ledger.summarize();
  const capRaw = values["daily-cap"] ?? process.env["KITE_DAILY_CAP_USD"];
  const dailyCapAtto = capRaw !== undefined ? parseUsdToAtto(capRaw) : undefined;
  const remainingAtto =
    dailyCapAtto !== undefined
      ? dailyCapAtto > summary.utcDaySpentAtto
        ? dailyCapAtto - summary.utcDaySpentAtto
        : 0n
      : undefined;

  const rollingCapRaw =
    values["rolling-24h-cap"] ?? process.env["KITE_ROLLING_24H_CAP_USD"];
  const rolling24hCapAtto =
    rollingCapRaw !== undefined ? parseUsdToAtto(rollingCapRaw) : undefined;
  const rolling24hRemainingAtto =
    rolling24hCapAtto !== undefined
      ? rolling24hCapAtto > summary.rolling24hSpentAtto
        ? rolling24hCapAtto - summary.rolling24hSpentAtto
        : 0n
      : undefined;

  const payload = {
    ...summary,
    dailyCapUsd:
      dailyCapAtto !== undefined ? formatAttoUsd(dailyCapAtto) : undefined,
    dailyRemainingUsd:
      remainingAtto !== undefined ? formatAttoUsd(remainingAtto) : undefined,
    rolling24hCapUsd:
      rolling24hCapAtto !== undefined
        ? formatAttoUsd(rolling24hCapAtto)
        : undefined,
    rolling24hRemainingUsd:
      rolling24hRemainingAtto !== undefined
        ? formatAttoUsd(rolling24hRemainingAtto)
        : undefined,
  };

  if (values.json) {
    console.log(serializeJson(payload));
  } else {
    console.log(`Ledger:      ${payload.ledgerPath}`);
    console.log(
      `Entries:     total=${payload.totalEntries} active=${payload.activeEntries} failed=${payload.failedEntries}`,
    );
    console.log(
      `UTC Day (${payload.utcDay}): ${payload.utcDaySpentUsd}` +
        (payload.dailyCapUsd
          ? ` / ${payload.dailyCapUsd} (remaining ${payload.dailyRemainingUsd})`
          : ""),
    );
    console.log(
      `Rolling 24h: ${payload.rolling24hSpentUsd}` +
        (payload.rolling24hCapUsd
          ? ` / ${payload.rolling24hCapUsd} (remaining ${payload.rolling24hRemainingUsd})`
          : ""),
    );
    console.log(`All time:    ${payload.allTimeSpentUsd}`);
  }
  return 0;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    console.log(HELP_TEXT);
    process.exitCode = 0;
    return;
  }
  if (argv.includes("--version") || argv.includes("-v")) {
    console.log(VERSION);
    process.exitCode = 0;
    return;
  }

  const [command, ...rest] = argv;
  switch (command) {
    case "quote":
      process.exitCode = await runQuote(rest);
      return;
    case "preflight":
      process.exitCode = await runPreflight(rest);
      return;
    case "record":
      process.exitCode = await runRecord(rest);
      return;
    case "summary":
      process.exitCode = await runSummary(rest);
      return;
    default:
      console.error(`Unknown command "${command}". Run --help for usage.`);
      process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  console.error(`Error: ${(err as Error).message}`);
  process.exitCode = 1;
});
