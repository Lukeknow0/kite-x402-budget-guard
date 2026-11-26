import { readFile } from "node:fs/promises";
import type { ParsedChallenge } from "./challenge.js";
import {
  checkFacilitatorSupport,
  readWalletBalances,
  verifyKiteChain,
} from "./kite-rpc.js";
import type { SpendLedger } from "./ledger.js";
import {
  DEFAULT_FACILITATOR_URL,
  formatAttoUsd,
  formatFixedUnits,
  normalizeAddress,
  parseNonNegativeBigInt,
  parseUsdToAtto,
  resolveKiteNetwork,
  type KiteNetworkId,
} from "./networks.js";

export type ReasonCode =
  | "UNSUPPORTED_NETWORK"
  | "INVALID_CHALLENGE"
  | "UNTRUSTED_ASSET"
  | "EIP712_DOMAIN_MISMATCH"
  | "PAYEE_BLOCKED"
  | "PAYEE_NOT_IN_ALLOWLIST"
  | "EXCEEDS_PER_CALL_CAP"
  | "EXCEEDS_DAILY_CAP"
  | "RPC_CHAIN_MISMATCH"
  | "RPC_UNREACHABLE"
  | "INSUFFICIENT_TOKEN_BALANCE"
  | "INSUFFICIENT_NATIVE_GAS"
  | "FACILITATOR_UNSUPPORTED"
  | "FACILITATOR_UNREACHABLE";

export interface PolicyReason {
  readonly code: ReasonCode;
  readonly message: string;
}

export interface BudgetPolicy {
  readonly maxPerCallAtto?: bigint | undefined;
  readonly dailyCapAtto?: bigint | undefined;
  readonly allowedNetworks?: readonly KiteNetworkId[] | undefined;
  readonly allowedPayees?: readonly string[] | undefined;
  readonly blockedPayees?: readonly string[] | undefined;
  readonly requireCanonicalAsset?: boolean | undefined;
  readonly requireEip712Match?: boolean | undefined;
  readonly minNativeGasWei?: bigint | undefined;
}

export interface PolicyJsonFile {
  readonly maxPerCallUsd?: string;
  readonly dailyCapUsd?: string;
  readonly allowedNetworks?: readonly string[];
  readonly allowedPayees?: readonly string[];
  readonly blockedPayees?: readonly string[];
  readonly requireCanonicalAsset?: boolean;
  readonly requireEip712Match?: boolean;
  readonly minNativeGasWei?: string;
}

export interface PreflightInput {
  readonly challenge: ParsedChallenge;
  readonly policy: BudgetPolicy;
  readonly ledger?: SpendLedger | undefined;
  readonly walletAddress?: string | undefined;
  readonly rpcUrl?: string | undefined;
  readonly facilitatorUrl?: string | undefined;
  readonly checkRpc?: boolean | undefined;
  readonly checkFacilitator?: boolean | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly now?: Date | undefined;
}

export interface PolicyDecision {
  readonly decision: "ALLOW" | "DENY";
  readonly reasons: readonly PolicyReason[];
  readonly network?: KiteNetworkId | undefined;
  readonly assetSymbol?: string | undefined;
  readonly payTo: string;
  readonly amountAtomic: string;
  readonly amountUsd?: string | undefined;
  readonly dailySpentBeforeUsd: string;
  readonly dailySpentAfterUsd?: string | undefined;
  readonly dailyCapUsd?: string | undefined;
  readonly onChainCheck?:
    | {
        readonly rpcUrl: string;
        readonly chainIdMatch: boolean;
        readonly actualChainId?: number | undefined;
        readonly walletAddress?: string | undefined;
        readonly tokenBalanceAtomic?: string | undefined;
        readonly tokenBalanceFormatted?: string | undefined;
        readonly nativeGasWei?: string | undefined;
      }
    | undefined;
  readonly facilitatorCheck?:
    | {
        readonly facilitatorUrl: string;
        readonly supported: boolean;
      }
    | undefined;
}

/** Load and validate a declarative spend policy JSON file. */
export async function loadPolicyFile(filePath: string): Promise<BudgetPolicy> {
  const rawText = await readFile(filePath, "utf8");
  const raw = JSON.parse(rawText) as PolicyJsonFile;

  const allowedNetworks = raw.allowedNetworks?.map((item) => {
    const spec = resolveKiteNetwork(item);
    if (!spec) {
      throw new Error(`Invalid network in policy allowedNetworks: "${item}"`);
    }
    return spec.caip2;
  });

  return {
    maxPerCallAtto:
      raw.maxPerCallUsd !== undefined ? parseUsdToAtto(raw.maxPerCallUsd) : undefined,
    dailyCapAtto:
      raw.dailyCapUsd !== undefined ? parseUsdToAtto(raw.dailyCapUsd) : undefined,
    allowedNetworks,
    allowedPayees: raw.allowedPayees?.map((addr) => normalizeAddress(addr)),
    blockedPayees: raw.blockedPayees?.map((addr) => normalizeAddress(addr)),
    requireCanonicalAsset: raw.requireCanonicalAsset,
    requireEip712Match: raw.requireEip712Match,
    minNativeGasWei:
      raw.minNativeGasWei !== undefined
        ? parseNonNegativeBigInt(raw.minNativeGasWei, "minNativeGasWei")
        : undefined,
  };
}

function checkEip712Metadata(
  extra: Record<string, unknown> | undefined,
  expectedName: string,
  expectedVersion: string,
): string | undefined {
  if (!extra) {
    return undefined;
  }
  const extraName = typeof extra["name"] === "string" ? extra["name"] : undefined;
  const extraVersion =
    typeof extra["version"] === "string" ? extra["version"] : undefined;

  if (extraName !== undefined && extraName !== expectedName) {
    return `EIP-712 domain name "${extraName}" does not match expected "${expectedName}"`;
  }
  if (extraVersion !== undefined && extraVersion !== expectedVersion) {
    return `EIP-712 domain version "${extraVersion}" does not match expected "${expectedVersion}"`;
  }
  return undefined;
}

/** Evaluate an x402 payment challenge against spend limits, KiteAI asset/domain rules, and optional live RPC/facilitator checks. */
export async function evaluatePreflight(
  input: PreflightInput,
): Promise<PolicyDecision> {
  const { challenge, policy } = input;
  const selected = challenge.selected;
  const reasons: PolicyReason[] = [];
  const spec = resolveKiteNetwork(selected.network);
  const payToNorm = normalizeAddress(selected.payTo);
  const assetNorm = normalizeAddress(selected.asset);

  if (selected.scheme !== "exact") {
    reasons.push({
      code: "INVALID_CHALLENGE",
      message: `Unsupported x402 scheme "${selected.scheme}"; expected "exact"`,
    });
  }

  if (!spec) {
    reasons.push({
      code: "UNSUPPORTED_NETWORK",
      message: `Network "${selected.network}" is not a recognized KiteAI network (expected eip155:2366 or eip155:2368)`,
    });
  } else {
    if (
      policy.allowedNetworks &&
      policy.allowedNetworks.length > 0 &&
      !policy.allowedNetworks.includes(spec.caip2)
    ) {
      reasons.push({
        code: "UNSUPPORTED_NETWORK",
        message: `Network ${spec.caip2} (${spec.name}) is excluded by policy allowedNetworks`,
      });
    }

    const requireCanonical = policy.requireCanonicalAsset ?? true;
    if (requireCanonical && assetNorm !== spec.assetAddress.toLowerCase()) {
      reasons.push({
        code: "UNTRUSTED_ASSET",
        message: `Settlement asset ${selected.asset} does not match canonical ${spec.assetSymbol} (${spec.assetAddress}) on ${spec.caip2}`,
      });
    }

    const requireDomain = policy.requireEip712Match ?? true;
    if (requireDomain) {
      const domainError = checkEip712Metadata(
        selected.extra,
        spec.eip712Name,
        spec.eip712Version,
      );
      if (domainError) {
        reasons.push({ code: "EIP712_DOMAIN_MISMATCH", message: domainError });
      }
    }
  }

  const blockedSet = new Set(
    (policy.blockedPayees ?? []).map((addr) => normalizeAddress(addr)),
  );
  if (blockedSet.has(payToNorm)) {
    reasons.push({
      code: "PAYEE_BLOCKED",
      message: `Recipient ${selected.payTo} is in policy blockedPayees`,
    });
  }

  if (policy.allowedPayees && policy.allowedPayees.length > 0) {
    const allowedSet = new Set(
      policy.allowedPayees.map((addr) => normalizeAddress(addr)),
    );
    if (!allowedSet.has(payToNorm)) {
      reasons.push({
        code: "PAYEE_NOT_IN_ALLOWLIST",
        message: `Recipient ${selected.payTo} is not present in policy allowedPayees`,
      });
    }
  }

  const ledgerSummary = input.ledger
    ? await input.ledger.summarize(input.now)
    : undefined;
  const dailyBeforeAtto = ledgerSummary?.utcDaySpentAtto ?? 0n;
  const amountAtto = challenge.amountAtto;

  if (amountAtto !== undefined) {
    if (
      policy.maxPerCallAtto !== undefined &&
      amountAtto > policy.maxPerCallAtto
    ) {
      reasons.push({
        code: "EXCEEDS_PER_CALL_CAP",
        message: `Call cost ${formatAttoUsd(amountAtto)} exceeds maxPerCall cap ${formatAttoUsd(policy.maxPerCallAtto)}`,
      });
    }
    if (
      policy.dailyCapAtto !== undefined &&
      dailyBeforeAtto + amountAtto > policy.dailyCapAtto
    ) {
      reasons.push({
        code: "EXCEEDS_DAILY_CAP",
        message: `Projected UTC-day spend ${formatAttoUsd(dailyBeforeAtto + amountAtto)} exceeds daily cap ${formatAttoUsd(policy.dailyCapAtto)}`,
      });
    }
  }

  let onChainCheck: PolicyDecision["onChainCheck"];
  const effectiveRpcUrl = input.rpcUrl ?? spec?.defaultRpcUrl;
  const shouldCheckRpc = input.checkRpc ?? Boolean(effectiveRpcUrl);

  if (shouldCheckRpc && spec && effectiveRpcUrl) {
    const chainCheck = await verifyKiteChain(
      effectiveRpcUrl,
      spec.chainId,
      input.fetchImpl,
    );
    if (!chainCheck.ok) {
      reasons.push({
        code:
          chainCheck.actualChainId !== undefined
            ? "RPC_CHAIN_MISMATCH"
            : "RPC_UNREACHABLE",
        message: chainCheck.error ?? "KiteAI RPC verification failed",
      });
      onChainCheck = {
        rpcUrl: effectiveRpcUrl,
        chainIdMatch: false,
        actualChainId: chainCheck.actualChainId,
      };
    } else if (input.walletAddress) {
      try {
        const balances = await readWalletBalances(
          effectiveRpcUrl,
          selected.asset,
          input.walletAddress,
          input.fetchImpl,
        );
        const requiredAtomic = parseNonNegativeBigInt(selected.amount, "amount");
        if (balances.tokenBalanceAtomic < requiredAtomic) {
          reasons.push({
            code: "INSUFFICIENT_TOKEN_BALANCE",
            message: `Wallet ${balances.walletAddress} holds ${formatFixedUnits(balances.tokenBalanceAtomic, spec.decimals)} ${spec.assetSymbol}, below required ${formatFixedUnits(requiredAtomic, spec.decimals)} ${spec.assetSymbol}`,
          });
        }
        if (
          policy.minNativeGasWei !== undefined &&
          balances.nativeBalanceWei < policy.minNativeGasWei
        ) {
          reasons.push({
            code: "INSUFFICIENT_NATIVE_GAS",
            message: `Native KITE gas balance ${balances.nativeBalanceWei.toString()} wei is below minimum ${policy.minNativeGasWei.toString()} wei`,
          });
        }
        onChainCheck = {
          rpcUrl: effectiveRpcUrl,
          chainIdMatch: true,
          actualChainId: chainCheck.actualChainId,
          walletAddress: balances.walletAddress,
          tokenBalanceAtomic: balances.tokenBalanceAtomic.toString(),
          tokenBalanceFormatted: formatFixedUnits(
            balances.tokenBalanceAtomic,
            spec.decimals,
          ),
          nativeGasWei: balances.nativeBalanceWei.toString(),
        };
      } catch (err) {
        reasons.push({
          code: "RPC_UNREACHABLE",
          message: `Failed reading wallet balances from ${effectiveRpcUrl}: ${(err as Error).message}`,
        });
        onChainCheck = {
          rpcUrl: effectiveRpcUrl,
          chainIdMatch: true,
          actualChainId: chainCheck.actualChainId,
          walletAddress: normalizeAddress(input.walletAddress),
        };
      }
    } else {
      onChainCheck = {
        rpcUrl: effectiveRpcUrl,
        chainIdMatch: true,
        actualChainId: chainCheck.actualChainId,
      };
    }
  }

  let facilitatorCheck: PolicyDecision["facilitatorCheck"];
  const shouldCheckFacilitator = input.checkFacilitator ?? true;
  if (shouldCheckFacilitator && spec) {
    const facilitatorUrl = input.facilitatorUrl ?? DEFAULT_FACILITATOR_URL;
    const result = await checkFacilitatorSupport(
      facilitatorUrl,
      spec.caip2,
      input.fetchImpl,
    );
    facilitatorCheck = {
      facilitatorUrl: result.facilitatorUrl,
      supported: result.ok,
    };
    if (!result.ok) {
      reasons.push({
        code:
          result.supportedNetworks.length > 0
            ? "FACILITATOR_UNSUPPORTED"
            : "FACILITATOR_UNREACHABLE",
        message: result.error ?? "Facilitator check failed",
      });
    }
  }

  return {
    decision: reasons.length === 0 ? "ALLOW" : "DENY",
    reasons,
    network: spec?.caip2,
    assetSymbol: spec?.assetSymbol,
    payTo: selected.payTo,
    amountAtomic: selected.amount,
    amountUsd: amountAtto !== undefined ? formatAttoUsd(amountAtto) : undefined,
    dailySpentBeforeUsd: formatAttoUsd(dailyBeforeAtto),
    dailySpentAfterUsd:
      amountAtto !== undefined
        ? formatAttoUsd(dailyBeforeAtto + amountAtto)
        : undefined,
    dailyCapUsd:
      policy.dailyCapAtto !== undefined
        ? formatAttoUsd(policy.dailyCapAtto)
        : undefined,
    onChainCheck,
    facilitatorCheck,
  };
}
