import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  KITE_NETWORKS,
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
  resolveKiteNetwork,
} from "../src/index.js";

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
});
