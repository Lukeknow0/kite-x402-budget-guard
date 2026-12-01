import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, it } from "node:test";
import {
  KITE_NETWORKS,
  MAX_CHALLENGE_BODY_BYTES,
  atomicToAtto,
  attoToAtomic,
  decodePaymentRequiredHeader,
  fetchChallengeFromUrl,
  formatAttoUsd,
  formatFixedUnits,
  isValidEvmAddress,
  isZeroAddress,
  normalizeAddress,
  parseChallengePayload,
  parseChallengeText,
  parseUsdToAtto,
  readJsonBodyFile,
  resolveKiteNetwork,
} from "../src/index.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "kite-challenge-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("KiteAI network registry & exact BigInt conversions", () => {
  it("resolves Kite Testnet via name, chainId, hex, and CAIP-2", () => {
    assert.equal(resolveKiteNetwork("testnet")?.caip2, "eip155:2368");
    assert.equal(resolveKiteNetwork(2368)?.assetSymbol, "pieUSD");
    assert.equal(resolveKiteNetwork("0x940")?.decimals, 18);
    assert.equal(resolveKiteNetwork("eip155:2368")?.eip712Name, "pieUSD");
  });

  it("resolves Kite Mainnet via name, chainId, hex, and CAIP-2", () => {
    assert.equal(resolveKiteNetwork("mainnet")?.caip2, "eip155:2366");
    assert.equal(resolveKiteNetwork(2366)?.assetSymbol, "USDC.e");
    assert.equal(resolveKiteNetwork("0x93e")?.decimals, 6);
    assert.equal(
      resolveKiteNetwork("eip155:2366")?.eip712Name,
      "Bridged USDC (Kite AI)",
    );
    assert.equal(resolveKiteNetwork("eip155:8453"), undefined);
  });

  it("converts USD <-> atto-USD <-> pieUSD (18 dec) and USDC.e (6 dec) without precision loss", () => {
    const atto = parseUsdToAtto("$0.001");
    assert.equal(atto, 1_000_000_000_000_000n);
    assert.equal(attoToAtomic(atto, 18), 1_000_000_000_000_000n);
    assert.equal(attoToAtomic(atto, 6), 1_000n);
    assert.equal(atomicToAtto("1000", 6), 1_000_000_000_000_000n);
    assert.equal(formatAttoUsd(atto), "$0.001");
    assert.equal(
      formatFixedUnits(parseUsdToAtto("0.000001"), 18),
      "0.000001",
    );
  });

  it("validates and normalizes EVM addresses and detects zero addresses", () => {
    assert.equal(isValidEvmAddress(KITE_NETWORKS.testnet.assetAddress), true);
    assert.equal(isValidEvmAddress("0x1234"), false);
    assert.equal(isZeroAddress("0x0000000000000000000000000000000000000000"), true);
    assert.equal(
      normalizeAddress("0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A"),
      "0x38129cf4ce5e183eff248f42a7d345bb1b47621a",
    );
    assert.throws(() => normalizeAddress("not-an-address"));
  });

  it("rejects malformed, negative, or over-precision USD inputs", () => {
    assert.throws(() => parseUsdToAtto("-1.00"));
    assert.throws(() => parseUsdToAtto("0.1e-5"));
    assert.throws(() => parseUsdToAtto("abc"));
    assert.throws(() => parseUsdToAtto("0." + "1".repeat(19)));
  });
});

describe("x402 v2 challenge & discovery parsing", () => {
  const samplePayload = {
    x402Version: 2,
    resource: { url: "https://paid.example/v1/echo", description: "Echo API" },
    accepts: [
      {
        scheme: "exact",
        network: "eip155:8453",
        asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        amount: "1000",
        payTo: "0x1111111111111111111111111111111111111111",
      },
      {
        scheme: "exact",
        network: KITE_NETWORKS.testnet.caip2,
        asset: KITE_NETWORKS.testnet.assetAddress,
        amount: "2500000000000000",
        payTo: "0x2222222222222222222222222222222222222222",
        extra: { name: "pieUSD", version: "1" },
      },
    ],
  };

  it("decodes base64url PAYMENT-REQUIRED header and selects Kite network by default", () => {
    const encoded = Buffer.from(JSON.stringify(samplePayload), "utf8").toString(
      "base64url",
    );
    const decoded = decodePaymentRequiredHeader(encoded);
    const parsed = parseChallengePayload(decoded, "header");
    assert.equal(parsed.selected.network, "eip155:2368");
    assert.equal(parsed.networkSpec?.assetSymbol, "pieUSD");
    assert.equal(parsed.amountAtto, 2_500_000_000_000_000n);
  });

  it("parses single-manifest discovery JSON and respects preferredNetwork", () => {
    const manifest = {
      network: "eip155:2366",
      asset: KITE_NETWORKS.mainnet.assetAddress,
      atomicAmount: "1500",
      payTo: "0x3333333333333333333333333333333333333333",
    };
    const parsed = parseChallengeText(JSON.stringify(manifest), "mainnet");
    assert.equal(parsed.selected.network, "eip155:2366");
    assert.equal(parsed.amountAtto, 1_500_000_000_000_000n);
  });

  it("rejects zero payTo address, zero amount, and invalid header base64", () => {
    assert.throws(() =>
      parseChallengePayload(
        {
          x402Version: 2,
          accepts: [
            {
              scheme: "exact",
              network: "eip155:2368",
              asset: KITE_NETWORKS.testnet.assetAddress,
              amount: "100",
              payTo: "0x0000000000000000000000000000000000000000",
            },
          ],
        },
        "json",
      ),
    );
    assert.throws(() =>
      parseChallengePayload(
        {
          x402Version: 2,
          accepts: [
            {
              scheme: "exact",
              network: "eip155:2368",
              asset: KITE_NETWORKS.testnet.assetAddress,
              amount: "0",
              payTo: "0x2222222222222222222222222222222222222222",
            },
          ],
        },
        "json",
      ),
    );
    assert.throws(() => decodePaymentRequiredHeader("not-valid-json-b64"));
  });

  it("probes live URL returning 402 PAYMENT-REQUIRED header", async () => {
    const b64 = Buffer.from(JSON.stringify(samplePayload), "utf8").toString(
      "base64",
    );
    const mockFetch402: typeof fetch = async () =>
      new Response("Payment Required", {
        status: 402,
        headers: { "PAYMENT-REQUIRED": b64 },
      });
    const ch402 = await fetchChallengeFromUrl("https://api.test/v1/data", {
      fetchImpl: mockFetch402,
    });
    assert.equal(ch402.source, "url-402");
    assert.equal(ch402.resourceUrl, "https://paid.example/v1/echo");
  });

  it("probes live URL returning 200 discovery JSON and rejects non-200/402 statuses", async () => {
    const mockFetch200: typeof fetch = async () =>
      new Response(JSON.stringify(samplePayload), { status: 200 });
    const chDiscovery = await fetchChallengeFromUrl(
      "https://api.test/.well-known/x402",
      { fetchImpl: mockFetch200 },
    );
    assert.equal(chDiscovery.source, "url-discovery");

    const mockFetch500: typeof fetch = async () =>
      new Response("err", { status: 500 });
    await assert.rejects(() =>
      fetchChallengeFromUrl("https://api.test/v1/data", {
        fetchImpl: mockFetch500,
      }),
    );
    await assert.rejects(() => fetchChallengeFromUrl("ftp://api.test/file"));
  });

  it("supports POST probing with UTF-8 JSON body and enforces manual redirect / omit credentials", async () => {
    const b64 = Buffer.from(JSON.stringify(samplePayload), "utf8").toString(
      "base64",
    );
    const seen: {
      method?: string | undefined;
      redirect?: RequestRedirect | undefined;
      credentials?: RequestCredentials | undefined;
      contentType?: string | null | undefined;
      body?: unknown;
    } = {};
    const mockFetchPost: typeof fetch = async (_input, init) => {
      seen.method = init?.method;
      seen.redirect = init?.redirect;
      seen.credentials = init?.credentials;
      seen.contentType = new Headers(init?.headers).get("content-type");
      seen.body = init?.body;
      return new Response(null, {
        status: 402,
        headers: { "PAYMENT-REQUIRED": b64 },
      });
    };
    const payloadText = '{"prompt":"你好 kite"}';
    const parsed = await fetchChallengeFromUrl("https://api.test/v1/infer", {
      method: "POST",
      jsonBody: payloadText,
      timeoutMs: 5000,
      fetchImpl: mockFetchPost,
    });
    assert.equal(parsed.source, "url-402");
    assert.equal(seen.method, "POST");
    assert.equal(seen.redirect, "manual");
    assert.equal(seen.credentials, "omit");
    assert.equal(seen.contentType, "application/json");
    assert.equal(seen.body, payloadText);
  });

  it("rejects redirects, credentials/fragments, oversized responses, invalid timeouts, and invalid POST bodies", async () => {
    await assert.rejects(() =>
      fetchChallengeFromUrl("https://user:pass@api.test/v1/data"),
    );
    await assert.rejects(() =>
      fetchChallengeFromUrl("https://api.test/v1/data#frag"),
    );
    await assert.rejects(() =>
      fetchChallengeFromUrl("https://api.test/v1/data", { timeoutMs: 0 }),
    );
    await assert.rejects(() =>
      fetchChallengeFromUrl("https://api.test/v1/data", { timeoutMs: 300_001 }),
    );
    await assert.rejects(() =>
      fetchChallengeFromUrl("https://api.test/v1/data", {
        method: "GET",
        jsonBody: "{}",
      }),
    );
    await assert.rejects(() =>
      fetchChallengeFromUrl("https://api.test/v1/data", {
        method: "POST",
        jsonBody: "{bad json",
      }),
    );
    await assert.rejects(() =>
      fetchChallengeFromUrl("https://api.test/v1/data", {
        method: "POST",
        jsonBody: JSON.stringify({ data: "x".repeat(MAX_CHALLENGE_BODY_BYTES) }),
      }),
    );

    const mockRedirect: typeof fetch = async () =>
      new Response(null, { status: 302, headers: { Location: "https://evil.test" } });
    await assert.rejects(
      () =>
        fetchChallengeFromUrl("https://api.test/v1/data", {
          fetchImpl: mockRedirect,
        }),
      /Refusing HTTP 302 redirect/,
    );

    const mockOversized: typeof fetch = async () =>
      new Response(JSON.stringify(samplePayload), { status: 200 });
    await assert.rejects(
      () =>
        fetchChallengeFromUrl("https://api.test/.well-known/x402", {
          fetchImpl: mockOversized,
          maxResponseBytes: 32,
        }),
      /exceeds 32 bytes/,
    );
  });

  it("readJsonBodyFile validates size limits, UTF-8 JSON, BOM, directories, and FIFOs", async () => {
    const dir = await makeTempDir();
    const validFile = path.join(dir, "valid.json");
    const validBody = '{"prompt":"kite"}';
    await writeFile(validFile, validBody, "utf8");
    assert.equal(await readJsonBodyFile(validFile), validBody);

    const exactLimitFile = path.join(dir, "exact.json");
    const exactBody = `"${"a".repeat(MAX_CHALLENGE_BODY_BYTES - 2)}"`;
    assert.equal(Buffer.byteLength(exactBody, "utf8"), MAX_CHALLENGE_BODY_BYTES);
    await writeFile(exactLimitFile, exactBody, "utf8");
    assert.equal(await readJsonBodyFile(exactLimitFile), exactBody);

    const tooBigFile = path.join(dir, "too-big.json");
    await writeFile(tooBigFile, `"${"a".repeat(MAX_CHALLENGE_BODY_BYTES)}"`, "utf8");
    await assert.rejects(() => readJsonBodyFile(tooBigFile), /exceeds maximum size/);

    const bomFile = path.join(dir, "bom.json");
    await writeFile(bomFile, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("{}")]));
    await assert.rejects(() => readJsonBodyFile(bomFile), /valid JSON/);

    const invalidUtf8 = path.join(dir, "bad-utf8.json");
    await writeFile(invalidUtf8, Buffer.from([0x22, 0xff, 0x22]));
    await assert.rejects(() => readJsonBodyFile(invalidUtf8), /valid UTF-8/);

    await assert.rejects(() => readJsonBodyFile(dir), /regular UTF-8 JSON file/);

    if (process.platform !== "win32") {
      const fifoPath = path.join(dir, "pipe.fifo");
      await execFileAsync("mkfifo", [fifoPath]);
      await assert.rejects(() => readJsonBodyFile(fifoPath), /regular UTF-8 JSON file/);
    }
  });
});
