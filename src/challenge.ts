import {
  atomicToAtto,
  isValidEvmAddress,
  isZeroAddress,
  parseNonNegativeBigInt,
  resolveKiteNetwork,
  type KiteNetworkSpec,
} from "./networks.js";

export interface PaymentOption {
  readonly scheme: string;
  readonly network: string;
  readonly asset: string;
  readonly amount: string;
  readonly payTo: string;
  readonly maxTimeoutSeconds?: number | undefined;
  readonly extra?: Record<string, unknown> | undefined;
}

export type ChallengeSource = "header" | "json" | "url-402" | "url-discovery";

export interface ParsedChallenge {
  readonly source: ChallengeSource;
  readonly x402Version: number;
  readonly resourceUrl?: string | undefined;
  readonly description?: string | undefined;
  readonly accepts: readonly PaymentOption[];
  readonly selected: PaymentOption;
  readonly networkSpec?: KiteNetworkSpec | undefined;
  readonly amountAtto?: bigint | undefined;
}

/** Decode a base64 or base64url PAYMENT-REQUIRED header value into a JSON object. */
export function decodePaymentRequiredHeader(headerValue: string): unknown {
  const trimmed = headerValue.trim();
  if (!trimmed) {
    throw new Error("PAYMENT-REQUIRED header is empty");
  }
  const standardBase64 = trimmed.replace(/-/g, "+").replace(/_/g, "/");
  const padLength = (4 - (standardBase64.length % 4)) % 4;
  const padded = standardBase64 + "=".repeat(padLength);
  let jsonText: string;
  try {
    jsonText = Buffer.from(padded, "base64").toString("utf8");
  } catch (err) {
    throw new Error(
      `Failed to base64-decode PAYMENT-REQUIRED header: ${(err as Error).message}`,
    );
  }
  try {
    return JSON.parse(jsonText) as unknown;
  } catch (err) {
    throw new Error(
      `Decoded PAYMENT-REQUIRED header is not valid JSON: ${(err as Error).message}`,
    );
  }
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

function readStringField(
  obj: Record<string, unknown>,
  keys: readonly string[],
  label: string,
): string {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  throw new Error(`Missing required string field "${label}"`);
}

function normalizePaymentOption(raw: unknown, index: number): PaymentOption {
  const obj = asRecord(raw, `accepts[${index}]`);
  const scheme =
    typeof obj["scheme"] === "string" && obj["scheme"].trim().length > 0
      ? obj["scheme"].trim()
      : "exact";
  const network = readStringField(obj, ["network"], `accepts[${index}].network`);
  const asset = readStringField(obj, ["asset", "token", "tokenAddress"], `accepts[${index}].asset`);
  const amount = readStringField(
    obj,
    ["amount", "maxAmountRequired", "atomicAmount", "priceAtomic"],
    `accepts[${index}].amount`,
  );
  const payTo = readStringField(
    obj,
    ["payTo", "recipient", "receiver", "payee"],
    `accepts[${index}].payTo`,
  );

  if (!isValidEvmAddress(asset)) {
    throw new Error(`Invalid EVM asset address in accepts[${index}]: "${asset}"`);
  }
  if (!isValidEvmAddress(payTo) || isZeroAddress(payTo)) {
    throw new Error(`Invalid or zero EVM payTo address in accepts[${index}]: "${payTo}"`);
  }
  const parsedAmount = parseNonNegativeBigInt(amount, `accepts[${index}].amount`);
  if (parsedAmount <= 0n) {
    throw new Error(`Payment amount in accepts[${index}] must be greater than zero`);
  }

  const maxTimeoutRaw = obj["maxTimeoutSeconds"];
  const maxTimeoutSeconds =
    typeof maxTimeoutRaw === "number" && Number.isFinite(maxTimeoutRaw)
      ? maxTimeoutRaw
      : undefined;

  const extraRaw = obj["extra"];
  const extra =
    typeof extraRaw === "object" && extraRaw !== null && !Array.isArray(extraRaw)
      ? (extraRaw as Record<string, unknown>)
      : undefined;

  return {
    scheme,
    network,
    asset,
    amount: parsedAmount.toString(),
    payTo,
    maxTimeoutSeconds,
    extra,
  };
}

/** Pick the preferred Kite option when multiple payment requirements exist. */
function selectOption(
  accepts: readonly PaymentOption[],
  preferredNetwork?: string,
): PaymentOption {
  if (preferredNetwork) {
    const preferredSpec = resolveKiteNetwork(preferredNetwork);
    const preferredCaip2 = preferredSpec?.caip2 ?? preferredNetwork.trim().toLowerCase();
    const match = accepts.find(
      (opt) => opt.network.trim().toLowerCase() === preferredCaip2,
    );
    if (match) {
      return match;
    }
  }
  const kiteMatch = accepts.find((opt) => resolveKiteNetwork(opt.network) !== undefined);
  return kiteMatch ?? accepts[0]!;
}

/** Parse a decoded x402 v2 challenge or `/.well-known/x402` discovery payload. */
export function parseChallengePayload(
  raw: unknown,
  source: ChallengeSource,
  preferredNetwork?: string,
): ParsedChallenge {
  const root = asRecord(raw, "challenge");
  const versionRaw = root["x402Version"] ?? root["version"];
  const x402Version = typeof versionRaw === "number" ? versionRaw : 2;

  let rawAccepts: unknown[];
  if (Array.isArray(root["accepts"])) {
    rawAccepts = root["accepts"];
  } else if (typeof root["network"] === "string" && typeof root["payTo"] === "string") {
    // Handle single-manifest /.well-known/x402 shapes cleanly.
    rawAccepts = [root];
  } else {
    throw new Error("Challenge payload must contain a non-empty accepts array");
  }

  if (rawAccepts.length === 0) {
    throw new Error("Challenge payload accepts array is empty");
  }

  const accepts = rawAccepts.map((entry, idx) => normalizePaymentOption(entry, idx));
  const selected = selectOption(accepts, preferredNetwork);
  const networkSpec = resolveKiteNetwork(selected.network);
  const amountAtto = networkSpec
    ? atomicToAtto(selected.amount, networkSpec.decimals)
    : undefined;

  const resourceObj =
    typeof root["resource"] === "object" &&
    root["resource"] !== null &&
    !Array.isArray(root["resource"])
      ? (root["resource"] as Record<string, unknown>)
      : undefined;

  const resourceUrl =
    typeof resourceObj?.["url"] === "string"
      ? resourceObj["url"]
      : typeof root["resource"] === "string"
        ? root["resource"]
        : undefined;

  const description =
    typeof resourceObj?.["description"] === "string"
      ? resourceObj["description"]
      : typeof root["description"] === "string"
        ? root["description"]
        : undefined;

  return {
    source,
    x402Version,
    resourceUrl,
    description,
    accepts,
    selected,
    networkSpec,
    amountAtto,
  };
}

/** Parse either a raw JSON challenge string or a base64 PAYMENT-REQUIRED header string. */
export function parseChallengeText(
  text: string,
  preferredNetwork?: string,
): ParsedChallenge {
  const trimmed = text.trim();
  if (!trimmed) {
    throw new Error("Challenge input is empty");
  }
  if (trimmed.startsWith("{")) {
    const parsed = JSON.parse(trimmed) as unknown;
    return parseChallengePayload(parsed, "json", preferredNetwork);
  }
  const decoded = decodePaymentRequiredHeader(trimmed);
  return parseChallengePayload(decoded, "header", preferredNetwork);
}

export interface FetchChallengeOptions {
  readonly fetchImpl?: typeof fetch | undefined;
  readonly timeoutMs?: number | undefined;
  readonly preferredNetwork?: string | undefined;
  readonly method?: string | undefined;
}

/** Probe a live HTTP(S) x402 endpoint (402 challenge or 200 /.well-known/x402 discovery). */
export async function fetchChallengeFromUrl(
  targetUrl: string,
  options: FetchChallengeOptions = {},
): Promise<ParsedChallenge> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(targetUrl);
  } catch {
    throw new Error(`Invalid URL: "${targetUrl}"`);
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol "${parsedUrl.protocol}"; expected http or https`);
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  try {
    response = await fetchImpl(parsedUrl.toString(), {
      method: options.method ?? "GET",
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
  } finally {
    clearTimeout(timer);
  }

  const headerValue = response.headers.get("payment-required");
  if (response.status === 402) {
    if (headerValue && headerValue.trim().length > 0) {
      const decoded = decodePaymentRequiredHeader(headerValue);
      const parsed = parseChallengePayload(
        decoded,
        "url-402",
        options.preferredNetwork,
      );
      return {
        ...parsed,
        resourceUrl: parsed.resourceUrl ?? parsedUrl.toString(),
      };
    }
    const bodyText = await response.text();
    const jsonBody = JSON.parse(bodyText) as unknown;
    const parsed = parseChallengePayload(
      jsonBody,
      "url-402",
      options.preferredNetwork,
    );
    return {
      ...parsed,
      resourceUrl: parsed.resourceUrl ?? parsedUrl.toString(),
    };
  }

  if (response.ok) {
    const bodyText = await response.text();
    const jsonBody = JSON.parse(bodyText) as unknown;
    const parsed = parseChallengePayload(
      jsonBody,
      "url-discovery",
      options.preferredNetwork,
    );
    return {
      ...parsed,
      resourceUrl: parsed.resourceUrl ?? parsedUrl.toString(),
    };
  }

  throw new Error(
    `Expected HTTP 402 payment challenge or 200 discovery manifest from ${parsedUrl.toString()}, received HTTP ${response.status}`,
  );
}
