import { isValidEvmAddress, normalizeAddress } from "./networks.js";

export interface RpcChainCheckResult {
  readonly ok: boolean;
  readonly rpcUrl: string;
  readonly expectedChainId: number;
  readonly actualChainId?: number | undefined;
  readonly error?: string | undefined;
}

export interface WalletBalancesResult {
  readonly walletAddress: string;
  readonly tokenAddress: string;
  readonly nativeBalanceWei: bigint;
  readonly tokenBalanceAtomic: bigint;
}

export interface FacilitatorCheckResult {
  readonly ok: boolean;
  readonly facilitatorUrl: string;
  readonly expectedNetwork: string;
  readonly supportedNetworks: readonly string[];
  readonly error?: string | undefined;
}

/** Encode ERC-20 balanceOf(address) calldata for JSON-RPC eth_call. */
export function encodeBalanceOfCall(walletAddress: string): string {
  const normalized = normalizeAddress(walletAddress).slice(2);
  return `0x70a08231${normalized.padStart(64, "0")}`;
}

/** Parse an EVM JSON-RPC hex quantity into BigInt. */
export function parseHexQuantity(hex: string, label: string): bigint {
  const trimmed = hex.trim();
  if (trimmed === "0x" || trimmed === "0x0") {
    return 0n;
  }
  if (!/^0x[0-9a-fA-F]+$/.test(trimmed)) {
    throw new Error(`Invalid JSON-RPC hex value for ${label}: "${hex}"`);
  }
  return BigInt(trimmed);
}

async function jsonRpcCall<T>(
  rpcUrl: string,
  method: string,
  params: readonly unknown[],
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 10_000,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`RPC HTTP ${response.status} from ${rpcUrl}`);
    }
    const payload = (await response.json()) as {
      result?: T;
      error?: { code?: number; message?: string };
    };
    if (payload.error) {
      throw new Error(
        `RPC error (${payload.error.code ?? "unknown"}): ${payload.error.message ?? "no message"}`,
      );
    }
    if (payload.result === undefined) {
      throw new Error(`RPC response missing result for ${method}`);
    }
    return payload.result;
  } finally {
    clearTimeout(timer);
  }
}

/** Verify that the KiteAI JSON-RPC node reports the expected chain ID. */
export async function verifyKiteChain(
  rpcUrl: string,
  expectedChainId: number,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 10_000,
): Promise<RpcChainCheckResult> {
  try {
    const hexChainId = await jsonRpcCall<string>(
      rpcUrl,
      "eth_chainId",
      [],
      fetchImpl,
      timeoutMs,
    );
    const actualChainId = Number(parseHexQuantity(hexChainId, "eth_chainId"));
    return {
      ok: actualChainId === expectedChainId,
      rpcUrl,
      expectedChainId,
      actualChainId,
      error:
        actualChainId === expectedChainId
          ? undefined
          : `RPC returned chainId ${actualChainId}, expected ${expectedChainId}`,
    };
  } catch (err) {
    return {
      ok: false,
      rpcUrl,
      expectedChainId,
      error: (err as Error).message,
    };
  }
}

/** Query native KITE gas balance and ERC-20 settlement token balance (pieUSD / USDC.e). */
export async function readWalletBalances(
  rpcUrl: string,
  tokenAddress: string,
  walletAddress: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 10_000,
): Promise<WalletBalancesResult> {
  if (!isValidEvmAddress(walletAddress)) {
    throw new Error(`Invalid wallet address: "${walletAddress}"`);
  }
  if (!isValidEvmAddress(tokenAddress)) {
    throw new Error(`Invalid token address: "${tokenAddress}"`);
  }

  const normalizedWallet = normalizeAddress(walletAddress);
  const normalizedToken = normalizeAddress(tokenAddress);
  const callData = encodeBalanceOfCall(normalizedWallet);

  const [nativeHex, tokenHex] = await Promise.all([
    jsonRpcCall<string>(
      rpcUrl,
      "eth_getBalance",
      [normalizedWallet, "latest"],
      fetchImpl,
      timeoutMs,
    ),
    jsonRpcCall<string>(
      rpcUrl,
      "eth_call",
      [{ to: normalizedToken, data: callData }, "latest"],
      fetchImpl,
      timeoutMs,
    ),
  ]);

  return {
    walletAddress: normalizedWallet,
    tokenAddress: normalizedToken,
    nativeBalanceWei: parseHexQuantity(nativeHex, "eth_getBalance"),
    tokenBalanceAtomic: parseHexQuantity(tokenHex, "balanceOf"),
  };
}

/** Check whether an x402 facilitator advertises exact v2 support for the target Kite network. */
export async function checkFacilitatorSupport(
  facilitatorUrl: string,
  expectedNetwork: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 10_000,
): Promise<FacilitatorCheckResult> {
  const base = facilitatorUrl.replace(/\/+$/, "");
  const supportedUrl = `${base}/supported`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(supportedUrl, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!response.ok) {
      return {
        ok: false,
        facilitatorUrl: base,
        expectedNetwork,
        supportedNetworks: [],
        error: `Facilitator /supported returned HTTP ${response.status}`,
      };
    }
    const body = (await response.json()) as {
      kinds?: Array<{ x402Version?: number; scheme?: string; network?: string }>;
    };
    const kinds = Array.isArray(body.kinds) ? body.kinds : [];
    const supportedNetworks = kinds
      .filter((k) => typeof k.network === "string")
      .map((k) => k.network as string);

    const matched = kinds.some(
      (k) =>
        k.x402Version === 2 &&
        k.scheme === "exact" &&
        k.network === expectedNetwork,
    );
    return {
      ok: matched,
      facilitatorUrl: base,
      expectedNetwork,
      supportedNetworks,
      error: matched
        ? undefined
        : `Facilitator does not advertise x402 v2 exact scheme for ${expectedNetwork}`,
    };
  } catch (err) {
    return {
      ok: false,
      facilitatorUrl: base,
      expectedNetwork,
      supportedNetworks: [],
      error: (err as Error).message,
    };
  } finally {
    clearTimeout(timer);
  }
}
