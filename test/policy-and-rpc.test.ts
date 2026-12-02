import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  KITE_NETWORKS,
  SpendLedger,
  encodeBalanceOfCall,
  evaluatePreflight,
  loadPolicyFile,
  parseChallengePayload,
  parseUsdToAtto,
} from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempLedger(): Promise<SpendLedger> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "kite-guard-test-"));
  tempDirs.push(dir);
  return new SpendLedger(path.join(dir, "ledger.jsonl"));
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function makeKiteChallenge(overrides?: {
  network?: string;
  asset?: string;
  amount?: string;
  payTo?: string;
  scheme?: string;
  maxTimeoutSeconds?: number;
  extra?: Record<string, unknown>;
}) {
  return parseChallengePayload(
    {
      x402Version: 2,
      accepts: [
        {
          scheme: overrides?.scheme ?? "exact",
          network: overrides?.network ?? KITE_NETWORKS.testnet.caip2,
          asset: overrides?.asset ?? KITE_NETWORKS.testnet.assetAddress,
          amount: overrides?.amount ?? "1000000000000000", // $0.001 pieUSD
          payTo:
            overrides?.payTo ?? "0x1111111111111111111111111111111111111111",
          ...(overrides?.maxTimeoutSeconds !== undefined
            ? { maxTimeoutSeconds: overrides.maxTimeoutSeconds }
            : {}),
          extra: overrides?.extra ?? { name: "pieUSD", version: "1" },
        },
      ],
    },
    "json",
  );
}

function makeMockNetworkFetch(opts: {
  chainIdHex?: string;
  nativeBalanceHex?: string;
  tokenBalanceHex?: string;
  facilitatorKinds?: Array<{ x402Version: number; scheme: string; network: string }>;
  facilitatorStatus?: number;
}): typeof fetch {
  return async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.endsWith("/supported")) {
      return new Response(
        JSON.stringify({
          kinds: opts.facilitatorKinds ?? [
            { x402Version: 2, scheme: "exact", network: "eip155:2368" },
            { x402Version: 2, scheme: "exact", network: "eip155:2366" },
          ],
        }),
        { status: opts.facilitatorStatus ?? 200 },
      );
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
    if (body.method === "eth_chainId") {
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: opts.chainIdHex ?? "0x940" }),
      );
    }
    if (body.method === "eth_getBalance") {
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: opts.nativeBalanceHex ?? "0xde0b6b3a7640000", // 1 KITE
        }),
      );
    }
    if (body.method === "eth_call") {
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result:
            opts.tokenBalanceHex ??
            "0x00000000000000000000000000000000000000000000000000038d7ea4c68000", // 0.001 pieUSD
        }),
      );
    }
    return new Response("unexpected call", { status: 400 });
  };
}

describe("Spend policy & live RPC/facilitator evaluation", () => {
  it("encodes ERC-20 balanceOf(address) ABI calldata accurately", () => {
    assert.equal(
      encodeBalanceOfCall("0xAbCd000000000000000000000000000000001234"),
      "0x70a08231000000000000000000000000abcd000000000000000000000000000000001234",
    );
  });

  it("allows valid Kite testnet challenge at exact per-call boundary and sufficient on-chain balance", async () => {
    const ledger = await makeTempLedger();
    const decision = await evaluatePreflight({
      challenge: makeKiteChallenge({ amount: "1000000000000000" }),
      policy: {
        maxPerCallAtto: parseUsdToAtto("0.001"),
        dailyCapAtto: parseUsdToAtto("0.005"),
        minNativeGasWei: 1n,
      },
      ledger,
      walletAddress: "0x9999999999999999999999999999999999999999",
      fetchImpl: makeMockNetworkFetch({}),
    });

    assert.equal(decision.decision, "ALLOW");
    assert.deepEqual(decision.reasons, []);
    assert.equal(decision.onChainCheck?.chainIdMatch, true);
    assert.equal(decision.facilitatorCheck?.supported, true);
  });

  it("denies per-call cap exceeded by 1 atomic unit", async () => {
    const decision = await evaluatePreflight({
      challenge: makeKiteChallenge({ amount: "1000000000000001" }),
      policy: { maxPerCallAtto: parseUsdToAtto("0.001") },
      checkRpc: false,
      checkFacilitator: false,
    });
    assert.equal(decision.decision, "DENY");
    assert.equal(decision.reasons[0]?.code, "EXCEEDS_PER_CALL_CAP");
  });

  it("denies when UTC-day cumulative ledger spend + call exceeds dailyCap", async () => {
    const ledger = await makeTempLedger();
    const now = new Date("2026-11-26T10:00:00.000Z");
    await ledger.appendEntry({
      network: "testnet",
      amountAtomic: "4000000000000000", // $0.004
      payTo: "0x1111111111111111111111111111111111111111",
      timestampIso: "2026-11-26T08:00:00.000Z",
    });

    const decision = await evaluatePreflight({
      challenge: makeKiteChallenge({ amount: "1000000000000001" }),
      policy: { dailyCapAtto: parseUsdToAtto("0.005") },
      ledger,
      now,
      checkRpc: false,
      checkFacilitator: false,
    });
    assert.equal(decision.decision, "DENY");
    assert.equal(decision.reasons[0]?.code, "EXCEEDS_DAILY_CAP");
  });

  it("denies untrusted asset contract on Kite", async () => {
    const badAsset = await evaluatePreflight({
      challenge: makeKiteChallenge({
        asset: "0x7aB6f3ed87C42eF0aDb67Ed95090f8bF5240149e", // mainnet token on testnet
      }),
      policy: {},
      checkRpc: false,
      checkFacilitator: false,
    });
    assert.equal(badAsset.decision, "DENY");
    assert.equal(badAsset.reasons[0]?.code, "UNTRUSTED_ASSET");
  });

  it("denies EIP-712 domain name or version mismatch", async () => {
    const badDomain = await evaluatePreflight({
      challenge: makeKiteChallenge({
        extra: { name: "FakeUSD", version: "1" },
      }),
      policy: {},
      checkRpc: false,
      checkFacilitator: false,
    });
    assert.equal(badDomain.decision, "DENY");
    assert.equal(badDomain.reasons[0]?.code, "EIP712_DOMAIN_MISMATCH");
  });

  it("enforces blockedPayees and allowedPayees lists", async () => {
    const blocked = await evaluatePreflight({
      challenge: makeKiteChallenge({
        payTo: "0xAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAa",
      }),
      policy: {
        blockedPayees: ["0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
      },
      checkRpc: false,
      checkFacilitator: false,
    });
    assert.equal(blocked.decision, "DENY");
    assert.equal(blocked.reasons[0]?.code, "PAYEE_BLOCKED");

    const notAllowed = await evaluatePreflight({
      challenge: makeKiteChallenge({
        payTo: "0x1111111111111111111111111111111111111111",
      }),
      policy: {
        allowedPayees: ["0x2222222222222222222222222222222222222222"],
      },
      checkRpc: false,
      checkFacilitator: false,
    });
    assert.equal(notAllowed.decision, "DENY");
    assert.equal(notAllowed.reasons[0]?.code, "PAYEE_NOT_IN_ALLOWLIST");
  });

  it("denies non-Kite networks and policy-excluded Kite networks", async () => {
    const nonKite = await evaluatePreflight({
      challenge: makeKiteChallenge({ network: "eip155:8453" }),
      policy: {},
      checkRpc: false,
      checkFacilitator: false,
    });
    assert.equal(nonKite.decision, "DENY");
    assert.equal(nonKite.reasons[0]?.code, "UNSUPPORTED_NETWORK");

    const excludedMainnet = await evaluatePreflight({
      challenge: makeKiteChallenge({
        network: KITE_NETWORKS.mainnet.caip2,
        asset: KITE_NETWORKS.mainnet.assetAddress,
        amount: "1000",
        extra: { name: "Bridged USDC (Kite AI)", version: "2" },
      }),
      policy: { allowedNetworks: ["eip155:2368"] },
      checkRpc: false,
      checkFacilitator: false,
    });
    assert.equal(excludedMainnet.decision, "DENY");
    assert.equal(excludedMainnet.reasons[0]?.code, "UNSUPPORTED_NETWORK");
  });

  it("detects RPC chain mismatch", async () => {
    const chainMismatch = await evaluatePreflight({
      challenge: makeKiteChallenge(),
      policy: {},
      fetchImpl: makeMockNetworkFetch({ chainIdHex: "0x1" }),
      checkFacilitator: false,
    });
    assert.equal(chainMismatch.reasons[0]?.code, "RPC_CHAIN_MISMATCH");
  });

  it("detects insufficient pieUSD balance and insufficient native gas", async () => {
    const lowTokenAndGas = await evaluatePreflight({
      challenge: makeKiteChallenge({ amount: "1000000000000000" }),
      policy: { minNativeGasWei: 1000n },
      walletAddress: "0x9999999999999999999999999999999999999999",
      fetchImpl: makeMockNetworkFetch({
        nativeBalanceHex: "0x10",
        tokenBalanceHex: "0x0",
      }),
      checkFacilitator: false,
    });
    const codes = lowTokenAndGas.reasons.map((r) => r.code);
    assert.ok(codes.includes("INSUFFICIENT_TOKEN_BALANCE"));
    assert.ok(codes.includes("INSUFFICIENT_NATIVE_GAS"));
  });

  it("detects unsupported facilitator network and unreachable facilitator", async () => {
    const unsupportedFac = await evaluatePreflight({
      challenge: makeKiteChallenge(),
      policy: {},
      checkRpc: false,
      fetchImpl: makeMockNetworkFetch({
        facilitatorKinds: [
          { x402Version: 2, scheme: "exact", network: "eip155:8453" },
        ],
      }),
    });
    assert.equal(unsupportedFac.reasons[0]?.code, "FACILITATOR_UNSUPPORTED");

    const unreachableFac = await evaluatePreflight({
      challenge: makeKiteChallenge(),
      policy: {},
      checkRpc: false,
      fetchImpl: makeMockNetworkFetch({ facilitatorStatus: 503 }),
    });
    assert.equal(unreachableFac.reasons[0]?.code, "FACILITATOR_UNREACHABLE");
  });

  it("enforces rolling24hCap with millisecond boundary and ignores failed or future records", async () => {
    const ledger = await makeTempLedger();
    const now = new Date("2026-12-02T12:00:00.000Z");

    // Failed and future entries must never consume rolling-24h budget.
    await ledger.appendEntry({
      network: "testnet",
      amountAtomic: "9000000000000000",
      payTo: "0x1111111111111111111111111111111111111111",
      status: "failed",
      timestampIso: "2026-12-02T11:00:00.000Z",
    });
    await ledger.appendEntry({
      network: "testnet",
      amountAtomic: "9000000000000000",
      payTo: "0x1111111111111111111111111111111111111111",
      timestampIso: "2026-12-02T12:05:00.000Z",
    });
    // Exactly 24h ago (inclusive cutoff) -> counted.
    await ledger.appendEntry({
      network: "testnet",
      amountAtomic: "4000000000000000", // $0.004
      payTo: "0x1111111111111111111111111111111111111111",
      timestampIso: "2026-12-01T12:00:00.000Z",
    });

    const denied = await evaluatePreflight({
      challenge: makeKiteChallenge({ amount: "1000000000000001" }),
      policy: { rolling24hCapAtto: parseUsdToAtto("0.005") },
      ledger,
      now,
      checkRpc: false,
      checkFacilitator: false,
    });
    assert.equal(denied.decision, "DENY");
    assert.equal(denied.reasons[0]?.code, "EXCEEDS_ROLLING_24H_CAP");
    assert.equal(denied.rolling24hSpentBeforeUsd, "$0.004");
    assert.equal(denied.rolling24hCapUsd, "$0.005");

    // Advance by 1 ms so the previous entry falls outside the rolling 24h window.
    const allowed = await evaluatePreflight({
      challenge: makeKiteChallenge({ amount: "5000000000000000" }),
      policy: { rolling24hCapAtto: parseUsdToAtto("0.005") },
      ledger,
      now: new Date(now.getTime() + 1),
      checkRpc: false,
      checkFacilitator: false,
    });
    assert.equal(allowed.decision, "ALLOW");
    assert.equal(allowed.rolling24hSpentBeforeUsd, "$0.00");
    assert.equal(allowed.rolling24hSpentAfterUsd, "$0.005");
  });

  it("enforces perPayeeDailyCap per normalized payTo and isolates distinct recipients", async () => {
    const ledger = await makeTempLedger();
    const now = new Date("2026-12-02T10:00:00.000Z");
    const payeeAUpper = "0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const payeeALower = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const payeeB = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    // Prior UTC day spend to payeeA does not count toward today's UTC-day payee cap.
    await ledger.appendEntry({
      network: "testnet",
      amountAtomic: "5000000000000000",
      payTo: payeeAUpper,
      timestampIso: "2026-12-01T23:59:59.999Z",
    });
    // Today's spend to payeeA ($0.003).
    await ledger.appendEntry({
      network: "testnet",
      amountAtomic: "3000000000000000",
      payTo: payeeAUpper,
      timestampIso: "2026-12-02T01:00:00.000Z",
    });
    // Today's spend to payeeB ($0.005) must not affect payeeA.
    await ledger.appendEntry({
      network: "testnet",
      amountAtomic: "5000000000000000",
      payTo: payeeB,
      timestampIso: "2026-12-02T02:00:00.000Z",
    });

    const deniedA = await evaluatePreflight({
      challenge: makeKiteChallenge({
        payTo: payeeALower,
        amount: "2000000000000001",
      }),
      policy: { perPayeeDailyCapAtto: parseUsdToAtto("0.005") },
      ledger,
      now,
      checkRpc: false,
      checkFacilitator: false,
    });
    assert.equal(deniedA.decision, "DENY");
    assert.equal(deniedA.reasons[0]?.code, "EXCEEDS_PAYEE_DAILY_CAP");
    assert.equal(deniedA.payeeDailySpentBeforeUsd, "$0.003");
    assert.equal(deniedA.perPayeeDailyCapUsd, "$0.005");

    const allowedOtherPayee = await evaluatePreflight({
      challenge: makeKiteChallenge({
        payTo: "0xcccccccccccccccccccccccccccccccccccccccc",
        amount: "5000000000000000",
      }),
      policy: { perPayeeDailyCapAtto: parseUsdToAtto("0.005") },
      ledger,
      now,
      checkRpc: false,
      checkFacilitator: false,
    });
    assert.equal(allowedOtherPayee.decision, "ALLOW");
    assert.equal(allowedOtherPayee.payeeDailySpentBeforeUsd, "$0.00");
    assert.equal(allowedOtherPayee.payeeDailySpentAfterUsd, "$0.005");
  });

  it("validates maxTimeoutSeconds boundaries and rejects invalid challenge or policy timeouts", async () => {
    const exactBoundary = await evaluatePreflight({
      challenge: makeKiteChallenge({ maxTimeoutSeconds: 300 }),
      policy: { maxTimeoutSeconds: 300 },
      checkRpc: false,
      checkFacilitator: false,
    });
    assert.equal(exactBoundary.decision, "ALLOW");
    assert.equal(exactBoundary.challengeMaxTimeoutSeconds, 300);
    assert.equal(exactBoundary.policyMaxTimeoutSeconds, 300);

    const exceeded = await evaluatePreflight({
      challenge: makeKiteChallenge({ maxTimeoutSeconds: 301 }),
      policy: { maxTimeoutSeconds: 300 },
      checkRpc: false,
      checkFacilitator: false,
    });
    assert.equal(exceeded.decision, "DENY");
    assert.equal(exceeded.reasons[0]?.code, "EXCESSIVE_TIMEOUT");

    for (const invalidTimeout of [0, -1, 1.5]) {
      const badChallenge = await evaluatePreflight({
        challenge: makeKiteChallenge({ maxTimeoutSeconds: invalidTimeout }),
        policy: { maxTimeoutSeconds: 300 },
        checkRpc: false,
        checkFacilitator: false,
      });
      assert.equal(badChallenge.decision, "DENY");
      assert.equal(badChallenge.reasons[0]?.code, "INVALID_CHALLENGE");
    }

    for (const badPolicyTimeout of [0, -1, 86_401, 1.5, Number.NaN]) {
      await assert.rejects(() =>
        evaluatePreflight({
          challenge: makeKiteChallenge(),
          policy: { maxTimeoutSeconds: badPolicyTimeout },
          checkRpc: false,
          checkFacilitator: false,
        }),
      );
    }
  });

  it("loadPolicyFile parses v0.2.1 caps and rejects malformed policy files", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "kite-policy-test-"));
    tempDirs.push(dir);
    const validPath = path.join(dir, "policy.valid.json");
    await writeFile(
      validPath,
      JSON.stringify({
        maxPerCallUsd: "0.05",
        dailyCapUsd: "1.00",
        rolling24hCapUsd: "1.50",
        perPayeeDailyCapUsd: "0.50",
        maxTimeoutSeconds: 300,
      }),
    );

    const loaded = await loadPolicyFile(validPath);
    assert.equal(loaded.rolling24hCapAtto, parseUsdToAtto("1.50"));
    assert.equal(loaded.perPayeeDailyCapAtto, parseUsdToAtto("0.50"));
    assert.equal(loaded.maxTimeoutSeconds, 300);

    for (const badPayload of [
      "[]",
      JSON.stringify({ maxTimeoutSeconds: 0 }),
      JSON.stringify({ maxTimeoutSeconds: "300" }),
      JSON.stringify({ rolling24hCapUsd: "-1" }),
      JSON.stringify({ perPayeeDailyCapUsd: "0.1234567890123456789" }),
    ]) {
      const badPath = path.join(dir, "policy.bad.json");
      await writeFile(badPath, badPayload);
      await assert.rejects(() => loadPolicyFile(badPath));
    }
  });
});
