import { constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";
import {
  atomicToAtto,
  isValidEvmAddress,
  isZeroAddress,
  parseNonNegativeBigInt,
  resolveKiteNetwork,
  type KiteNetworkSpec,
} from "./networks.js";

export const MAX_CHALLENGE_BODY_BYTES = 16_384;
export const MAX_CHALLENGE_RESPONSE_BYTES = 65_536;
export const MAX_CHALLENGE_HEADER_CHARS = 65_536;
export const MAX_PROBE_TIMEOUT_MS = 300_000;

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
  readonly method?: "GET" | "POST" | undefined;
  readonly jsonBody?: string | undefined;
  readonly maxResponseBytes?: number | undefined;
}

function discardResponseBody(response: Response | undefined): void {
  try {
    void response?.body?.cancel().catch(() => {});
  } catch {
    /* best effort */
  }
}

/** Read a UTF-8 response body up to `maxBytes`, aborting/canceling oversized streams. */
export async function readLimitedResponseText(
  response: Response,
  maxBytes = MAX_CHALLENGE_RESPONSE_BYTES,
): Promise<string> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new Error(`Invalid maxResponseBytes: ${String(maxBytes)}`);
  }
  const stream = response.body;
  if (!stream) {
    return "";
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let completed = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          /* best effort */
        }
        throw new Error(`Challenge response body exceeds ${maxBytes} bytes`);
      }
      chunks.push(new Uint8Array(value));
    }
  } finally {
    if (!completed) {
      try {
        void reader.cancel().catch(() => {});
      } catch {
        /* best effort */
      }
    }
    reader.releaseLock();
  }
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(combined);
}

/** Read a bounded UTF-8 JSON regular file non-blockingly (rejects FIFOs, directories, BOM, and oversized files). */
export async function readJsonBodyFile(
  filePath: string,
  maxBytes = MAX_CHALLENGE_BODY_BYTES,
): Promise<string> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new Error(`Invalid maxBytes: ${String(maxBytes)}`);
  }
  const handle = await open(filePath, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error(`Body file must be a regular UTF-8 JSON file: "${filePath}"`);
    }
    if (stat.size > maxBytes) {
      throw new Error(`Body file exceeds maximum size of ${maxBytes} bytes`);
    }
    const bytes = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(
        bytes,
        length,
        bytes.length - length,
        null,
      );
      if (bytesRead === 0) {
        break;
      }
      length += bytesRead;
    }
    if (length > maxBytes) {
      throw new Error(`Body file exceeds maximum size of ${maxBytes} bytes`);
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        bytes.subarray(0, length),
      );
    } catch {
      throw new Error(`Body file is not valid UTF-8: "${filePath}"`);
    }
    try {
      JSON.parse(text);
    } catch {
      throw new Error(`Body file must contain valid JSON: "${filePath}"`);
    }
    return text;
  } finally {
    await handle.close();
  }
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
  if (parsedUrl.username || parsedUrl.password || parsedUrl.hash) {
    throw new Error("URL must not contain credentials or fragments");
  }

  const timeoutMs = options.timeoutMs ?? 15_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_PROBE_TIMEOUT_MS) {
    throw new Error(`Probe timeout must be an integer between 1 and ${MAX_PROBE_TIMEOUT_MS} ms`);
  }

  const maxResponseBytes = options.maxResponseBytes ?? MAX_CHALLENGE_RESPONSE_BYTES;
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1) {
    throw new Error(`Invalid maxResponseBytes: ${String(maxResponseBytes)}`);
  }

  const method = options.method ?? "GET";
  if ((method as string) !== "GET" && (method as string) !== "POST") {
    throw new Error(`Unsupported probe HTTP method "${String(method)}"; expected GET or POST`);
  }

  const jsonBody = options.jsonBody;
  if (jsonBody !== undefined) {
    if (method !== "POST") {
      throw new Error("JSON request body requires explicit POST method");
    }
    if (typeof jsonBody !== "string" || Buffer.byteLength(jsonBody, "utf8") > MAX_CHALLENGE_BODY_BYTES) {
      throw new Error(`JSON request body must be UTF-8 text of at most ${MAX_CHALLENGE_BODY_BYTES} bytes`);
    }
    try {
      JSON.parse(jsonBody);
    } catch {
      throw new Error("JSON request body must contain valid JSON");
    }
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response | undefined;
  try {
    response = await fetchImpl(parsedUrl.toString(), {
      method,
      signal: controller.signal,
      redirect: "manual",
      credentials: "omit",
      headers: {
        Accept: "application/json",
        ...(jsonBody !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(jsonBody !== undefined ? { body: jsonBody } : {}),
    });

    if (response.status >= 300 && response.status < 400) {
      throw new Error(`Refusing HTTP ${response.status} redirect from ${parsedUrl.toString()}`);
    }

    const headerValue = response.headers.get("payment-required");
    if (response.status === 402) {
      if (headerValue && headerValue.trim().length > 0) {
        if (headerValue.length > MAX_CHALLENGE_HEADER_CHARS) {
          throw new Error(`PAYMENT-REQUIRED header exceeds ${MAX_CHALLENGE_HEADER_CHARS} characters`);
        }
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
      const bodyText = await readLimitedResponseText(response, maxResponseBytes);
      const jsonBodyResp = JSON.parse(bodyText) as unknown;
      const parsed = parseChallengePayload(
        jsonBodyResp,
        "url-402",
        options.preferredNetwork,
      );
      return {
        ...parsed,
        resourceUrl: parsed.resourceUrl ?? parsedUrl.toString(),
      };
    }

    if (response.ok) {
      const bodyText = await readLimitedResponseText(response, maxResponseBytes);
      const jsonBodyResp = JSON.parse(bodyText) as unknown;
      const parsed = parseChallengePayload(
        jsonBodyResp,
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
  } finally {
    clearTimeout(timer);
    discardResponseBody(response);
  }
}
