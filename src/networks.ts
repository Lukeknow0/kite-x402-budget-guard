export type KiteNetworkId = "eip155:2366" | "eip155:2368";

export interface KiteNetworkSpec {
  readonly caip2: KiteNetworkId;
  readonly name: "mainnet" | "testnet";
  readonly chainId: 2366 | 2368;
  readonly chainIdHex: "0x93e" | "0x940";
  readonly assetAddress: string;
  readonly assetSymbol: "USDC.e" | "pieUSD";
  readonly decimals: 6 | 18;
  readonly eip712Name: string;
  readonly eip712Version: string;
  readonly defaultRpcUrl: string | undefined;
  readonly explorerBaseUrl: string;
}

export const DEFAULT_FACILITATOR_URL = "https://facilitator.pieverse.io/v2";
export const ATTO_USD_DECIMALS = 18;

export const KITE_NETWORKS: Record<"mainnet" | "testnet", KiteNetworkSpec> = {
  mainnet: {
    caip2: "eip155:2366",
    name: "mainnet",
    chainId: 2366,
    chainIdHex: "0x93e",
    assetAddress: "0x7aB6f3ed87C42eF0aDb67Ed95090f8bF5240149e",
    assetSymbol: "USDC.e",
    decimals: 6,
    eip712Name: "Bridged USDC (Kite AI)",
    eip712Version: "2",
    defaultRpcUrl: undefined,
    explorerBaseUrl: "https://kitescan.ai",
  },
  testnet: {
    caip2: "eip155:2368",
    name: "testnet",
    chainId: 2368,
    chainIdHex: "0x940",
    assetAddress: "0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A",
    assetSymbol: "pieUSD",
    decimals: 18,
    eip712Name: "pieUSD",
    eip712Version: "1",
    defaultRpcUrl: "https://rpc-testnet.gokite.ai/",
    explorerBaseUrl: "https://testnet.kitescan.ai",
  },
};

const NETWORK_ALIASES: Record<string, KiteNetworkSpec> = {
  mainnet: KITE_NETWORKS.mainnet,
  "kite-mainnet": KITE_NETWORKS.mainnet,
  "2366": KITE_NETWORKS.mainnet,
  "0x93e": KITE_NETWORKS.mainnet,
  "eip155:2366": KITE_NETWORKS.mainnet,
  testnet: KITE_NETWORKS.testnet,
  "kite-testnet": KITE_NETWORKS.testnet,
  "2368": KITE_NETWORKS.testnet,
  "0x940": KITE_NETWORKS.testnet,
  "eip155:2368": KITE_NETWORKS.testnet,
};

/** Resolve a KiteAI network spec from symbolic name, numeric chain ID, hex chain ID, or CAIP-2 string. */
export function resolveKiteNetwork(
  input: string | number,
): KiteNetworkSpec | undefined {
  const normalized = String(input).trim().toLowerCase();
  return NETWORK_ALIASES[normalized];
}

/** Validate a 20-byte EVM hex address with 0x prefix. */
export function isValidEvmAddress(address: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(address.trim());
}

/** Check whether a valid EVM address is the zero address. */
export function isZeroAddress(address: string): boolean {
  return /^0x0{40}$/i.test(address.trim());
}

/** Normalize a valid EVM address to lowercase 0x form. */
export function normalizeAddress(address: string): string {
  const trimmed = address.trim();
  if (!isValidEvmAddress(trimmed)) {
    throw new Error(`Invalid EVM address: "${address}"`);
  }
  return trimmed.toLowerCase();
}

/** Parse a human USD decimal string (optional $ prefix, up to 18 decimals) into 18-decimal atto-USD. */
export function parseUsdToAtto(usdInput: string): bigint {
  const cleaned = usdInput.trim().replace(/^\$/, "");
  if (!/^\d+(?:\.\d{1,18})?$/.test(cleaned) || cleaned.length > 48) {
    throw new Error(
      `Invalid USD amount "${usdInput}": expected a non-negative decimal with at most 18 fractional digits`,
    );
  }
  const [whole = "0", fraction = ""] = cleaned.split(".");
  return BigInt(whole + fraction.padEnd(ATTO_USD_DECIMALS, "0"));
}

/** Convert integer token atomic units into normalized 18-decimal atto-USD. */
export function atomicToAtto(
  atomicAmount: string | bigint,
  tokenDecimals: number,
): bigint {
  if (!Number.isInteger(tokenDecimals) || tokenDecimals < 0 || tokenDecimals > 18) {
    throw new Error(`Unsupported token decimals: ${tokenDecimals}`);
  }
  const value =
    typeof atomicAmount === "bigint"
      ? atomicAmount
      : parseNonNegativeBigInt(atomicAmount, "atomicAmount");
  if (value < 0n) {
    throw new Error("atomicAmount must be non-negative");
  }
  const scale = 10n ** BigInt(ATTO_USD_DECIMALS - tokenDecimals);
  return value * scale;
}

/** Convert 18-decimal atto-USD into token atomic units (truncating sub-atomic remainder). */
export function attoToAtomic(attoAmount: bigint, tokenDecimals: number): bigint {
  if (attoAmount < 0n) {
    throw new Error("attoAmount must be non-negative");
  }
  if (!Number.isInteger(tokenDecimals) || tokenDecimals < 0 || tokenDecimals > 18) {
    throw new Error(`Unsupported token decimals: ${tokenDecimals}`);
  }
  const scale = 10n ** BigInt(ATTO_USD_DECIMALS - tokenDecimals);
  return attoAmount / scale;
}

/** Parse a base-10 non-negative integer string safely into BigInt. */
export function parseNonNegativeBigInt(raw: string, label: string): bigint {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid integer for ${label}: "${raw}"`);
  }
  return BigInt(trimmed);
}

/** Format raw base units using fixed decimal precision without floating-point rounding. */
export function formatFixedUnits(units: bigint, decimals: number): string {
  const sign = units < 0n ? "-" : "";
  const abs = units < 0n ? -units : units;
  if (decimals === 0) {
    return `${sign}${abs.toString()}`;
  }
  const divisor = 10n ** BigInt(decimals);
  const whole = abs / divisor;
  const fracRaw = (abs % divisor).toString().padStart(decimals, "0");
  const fracTrimmed = fracRaw.replace(/0+$/, "");
  const frac = fracTrimmed.length === 0 ? "00" : fracTrimmed.length === 1 ? `${fracTrimmed}0` : fracTrimmed;
  return `${sign}${whole.toString()}.${frac}`;
}

/** Format 18-decimal atto-USD as a dollar string (for example "$0.001"). */
export function formatAttoUsd(atto: bigint): string {
  const formatted = formatFixedUnits(atto, ATTO_USD_DECIMALS);
  return formatted.startsWith("-") ? `-$${formatted.slice(1)}` : `$${formatted}`;
}
