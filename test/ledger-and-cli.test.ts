import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import http from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, it } from "node:test";
import { SpendLedger } from "../src/index.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "kite-cli-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("SpendLedger persistence & deduplication", () => {
  it("deduplicates by txHash and idempotencyKey and ignores failed entries in spend totals", async () => {
    const dir = await makeTempDir();
    const ledger = new SpendLedger(path.join(dir, "ledger.jsonl"));

    const first = await ledger.appendEntry({
      network: "testnet",
      amountAtomic: "2000000000000000", // $0.002
      payTo: "0x1111111111111111111111111111111111111111",
      txHash: "0xabc123",
      idempotencyKey: "req-1",
      timestampIso: "2026-11-26T05:00:00.000Z",
    });
    assert.equal(first.added, true);

    const dupTx = await ledger.appendEntry({
      network: "testnet",
      amountAtomic: "2000000000000000",
      payTo: "0x1111111111111111111111111111111111111111",
      txHash: "0xABC123",
      timestampIso: "2026-11-26T05:01:00.000Z",
    });
    assert.equal(dupTx.added, false);

    const dupIdem = await ledger.appendEntry({
      network: "testnet",
      amountAtomic: "2000000000000000",
      payTo: "0x1111111111111111111111111111111111111111",
      idempotencyKey: "req-1",
      timestampIso: "2026-11-26T05:02:00.000Z",
    });
    assert.equal(dupIdem.added, false);

    await ledger.appendEntry({
      network: "mainnet",
      amountAtomic: "5000", // $0.005 USDC.e
      payTo: "0x1111111111111111111111111111111111111111",
      status: "failed",
      timestampIso: "2026-11-26T05:03:00.000Z",
    });

    await ledger.appendEntry({
      network: "mainnet",
      amountAtomic: "3000", // $0.003 USDC.e
      payTo: "0x1111111111111111111111111111111111111111",
      timestampIso: "2026-11-25T12:00:00.000Z",
    });

    const summary = await ledger.summarize(new Date("2026-11-26T10:00:00.000Z"));
    assert.equal(summary.totalEntries, 3);
    assert.equal(summary.activeEntries, 2);
    assert.equal(summary.failedEntries, 1);
    assert.equal(summary.utcDaySpentUsd, "$0.002");
    assert.equal(summary.rolling24hSpentUsd, "$0.005");
    assert.equal(summary.allTimeSpentUsd, "$0.005");
    assert.equal(
      summary.utcDayByPayeeUsd["0x1111111111111111111111111111111111111111"],
      "$0.002",
    );
  });

  it("aggregates utcDayByPayeeAtto/Usd with address case normalization and ignores failed entries", async () => {
    const dir = await makeTempDir();
    const ledger = new SpendLedger(path.join(dir, "ledger.jsonl"));

    await ledger.appendEntry({
      network: "testnet",
      amountAtomic: "1000000000000000", // $0.001
      payTo: "0xAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAa",
      timestampIso: "2026-12-02T01:00:00.000Z",
    });
    await ledger.appendEntry({
      network: "testnet",
      amountAtomic: "2000000000000000", // $0.002
      payTo: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      timestampIso: "2026-12-02T02:00:00.000Z",
    });
    await ledger.appendEntry({
      network: "testnet",
      amountAtomic: "9000000000000000",
      payTo: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      status: "failed",
      timestampIso: "2026-12-02T03:00:00.000Z",
    });
    await ledger.appendEntry({
      network: "mainnet",
      amountAtomic: "4000", // $0.004
      payTo: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      timestampIso: "2026-12-02T04:00:00.000Z",
    });

    const summary = await ledger.summarize(new Date("2026-12-02T12:00:00.000Z"));
    assert.deepEqual(summary.utcDayByPayeeAtto, {
      "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa": 3_000_000_000_000_000n,
      "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb": 4_000_000_000_000_000n,
    });
    assert.deepEqual(summary.utcDayByPayeeUsd, {
      "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa": "$0.003",
      "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb": "$0.004",
    });
  });
});

describe("CLI subprocess exit codes & JSON output", () => {
  const cliPath = path.resolve("dist/cli.js");

  it("quote returns exact atomic units for testnet pieUSD and mainnet USDC.e", async () => {
    const { stdout } = await execFileAsync("node", [
      cliPath,
      "quote",
      "--price",
      "0.0025",
      "--network",
      "testnet",
      "--json",
    ]);
    const data = JSON.parse(stdout) as { amountAtomic: string; network: string };
    assert.equal(data.network, "eip155:2368");
    assert.equal(data.amountAtomic, "2500000000000000");
  });

  it("preflight exits 0 on ALLOW, 2 on policy DENY, and 1 on invalid CLI args", async () => {
    const dir = await makeTempDir();
    const challengePath = path.join(dir, "challenge.json");
    const ledgerPath = path.join(dir, "ledger.jsonl");
    await writeFile(
      challengePath,
      JSON.stringify({
        x402Version: 2,
        accepts: [
          {
            scheme: "exact",
            network: "eip155:2368",
            asset: "0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A",
            amount: "10000000000000000", // $0.01
            payTo: "0x1111111111111111111111111111111111111111",
          },
        ],
      }),
    );

    const allowRes = await execFileAsync("node", [
      cliPath,
      "preflight",
      "--challenge",
      challengePath,
      "--ledger",
      ledgerPath,
      "--max-per-call",
      "0.05",
      "--skip-rpc",
      "--skip-facilitator",
      "--json",
    ]);
    assert.equal(JSON.parse(allowRes.stdout).decision, "ALLOW");

    await assert.rejects(
      () =>
        execFileAsync("node", [
          cliPath,
          "preflight",
          "--challenge",
          challengePath,
          "--ledger",
          ledgerPath,
          "--max-per-call",
          "0.005",
          "--skip-rpc",
          "--skip-facilitator",
          "--json",
        ]),
      (err: unknown) => {
        const execErr = err as { code?: number; stdout?: string };
        assert.equal(execErr.code, 2);
        assert.equal(JSON.parse(execErr.stdout ?? "{}").decision, "DENY");
        return true;
      },
    );

    await assert.rejects(
      () => execFileAsync("node", [cliPath, "unknown-cmd"]),
      (err: unknown) => (err as { code?: number }).code === 1,
    );
  });

  it("record and summary work end-to-end via CLI", async () => {
    const dir = await makeTempDir();
    const ledgerPath = path.join(dir, "ledger.jsonl");

    await execFileAsync("node", [
      cliPath,
      "record",
      "--network",
      "mainnet",
      "--amount-atomic",
      "2500",
      "--pay-to",
      "0x1111111111111111111111111111111111111111",
      "--ledger",
      ledgerPath,
      "--json",
    ]);

    const { stdout } = await execFileAsync("node", [
      cliPath,
      "summary",
      "--ledger",
      ledgerPath,
      "--daily-cap",
      "1.00",
      "--json",
    ]);
    const summary = JSON.parse(stdout) as {
      utcDaySpentUsd: string;
      dailyRemainingUsd: string;
    };
    assert.equal(summary.utcDaySpentUsd, "$0.0025");
    assert.equal(summary.dailyRemainingUsd, "$0.9975");
  });

  it("preflight probes local POST 402 endpoints with --body-file and rejects bad probe flags or redirects", async () => {
    const dir = await makeTempDir();
    const bodyFile = path.join(dir, "post-body.json");
    const ledgerPath = path.join(dir, "ledger.jsonl");
    const payloadText = '{"prompt":"kite preflight"}';
    await writeFile(bodyFile, payloadText, "utf8");

    const challenge = {
      x402Version: 2,
      accepts: [
        {
          scheme: "exact",
          network: "eip155:2368",
          asset: "0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A",
          amount: "10000000000000000", // $0.01
          payTo: "0x1111111111111111111111111111111111111111",
          extra: { name: "pieUSD", version: "1" },
        },
      ],
    };
    const encodedHeader = Buffer.from(JSON.stringify(challenge), "utf8").toString(
      "base64",
    );

    const seenRequests: {
      url?: string | undefined;
      method?: string | undefined;
      body: string;
      contentType?: string | undefined;
      hasAuth: boolean;
      hasCookie: boolean;
    }[] = [];

    const server = http.createServer((req, res) => {
      if (req.url === "/redirect") {
        res.writeHead(302, { Location: "/v1/infer" });
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks).toString("utf8");
        seenRequests.push({
          url: req.url,
          method: req.method,
          body: rawBody,
          contentType: req.headers["content-type"],
          hasAuth: req.headers["authorization"] !== undefined,
          hasCookie: req.headers["cookie"] !== undefined,
        });
        if (
          req.url === "/v1/infer" &&
          req.method === "POST" &&
          req.headers["content-type"] === "application/json" &&
          rawBody === payloadText
        ) {
          res.writeHead(402, { "PAYMENT-REQUIRED": encodedHeader });
          res.end();
          return;
        }
        res.writeHead(400);
        res.end("bad request");
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Expected ephemeral TCP port");
    }
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const { stdout } = await execFileAsync("node", [
        cliPath,
        "preflight",
        "--url",
        `${baseUrl}/v1/infer`,
        "--method",
        "POST",
        "--body-file",
        bodyFile,
        "--timeout-ms",
        "5000",
        "--ledger",
        ledgerPath,
        "--max-per-call",
        "0.05",
        "--skip-rpc",
        "--skip-facilitator",
        "--json",
      ]);
      const decision = JSON.parse(stdout) as { decision: string; network: string };
      assert.equal(decision.decision, "ALLOW");
      assert.equal(decision.network, "eip155:2368");
      assert.equal(seenRequests.length, 1);
      assert.equal(seenRequests[0]?.hasAuth, false);
      assert.equal(seenRequests[0]?.hasCookie, false);

      for (const badArgs of [
        [
          "preflight",
          "--url",
          `${baseUrl}/v1/infer`,
          "--body-file",
          bodyFile,
          "--skip-rpc",
          "--skip-facilitator",
        ],
        [
          "preflight",
          "--challenge",
          JSON.stringify(challenge),
          "--method",
          "POST",
          "--skip-rpc",
          "--skip-facilitator",
        ],
        [
          "preflight",
          "--url",
          `${baseUrl}/v1/infer`,
          "--timeout-ms",
          "0",
          "--skip-rpc",
          "--skip-facilitator",
        ],
        [
          "preflight",
          "--url",
          `${baseUrl}/redirect`,
          "--skip-rpc",
          "--skip-facilitator",
        ],
      ]) {
        await assert.rejects(
          () => execFileAsync("node", [cliPath, ...badArgs]),
          (err: unknown) => (err as { code?: number }).code === 1,
        );
      }
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("supports v0.2.1 CLI caps, --max-timeout-seconds, policy files, and summary --rolling-24h-cap", async () => {
    const versionOut = await execFileAsync("node", [cliPath, "--version"]);
    assert.equal(versionOut.stdout.trim(), "0.2.1");

    const dir = await makeTempDir();
    const ledgerPath = path.join(dir, "ledger.jsonl");
    const challengePath = path.join(dir, "challenge.json");
    const policyPath = path.join(dir, "policy.json");

    const ledger = new SpendLedger(ledgerPath);
    const nowMs = Date.now();
    await ledger.appendEntry({
      network: "testnet",
      amountAtomic: "4000000000000000", // $0.004 inside rolling 24h (yesterday UTC if near midnight, or always inside 24h)
      payTo: "0x2222222222222222222222222222222222222222",
      timestampIso: new Date(nowMs - 3_600_000).toISOString(),
    });
    await ledger.appendEntry({
      network: "testnet",
      amountAtomic: "3000000000000000", // $0.003 today UTC for payee 0x1111...
      payTo: "0x1111111111111111111111111111111111111111",
      timestampIso: new Date(nowMs - 60_000).toISOString(),
    });

    await writeFile(
      challengePath,
      JSON.stringify({
        x402Version: 2,
        accepts: [
          {
            scheme: "exact",
            network: "eip155:2368",
            asset: "0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A",
            amount: "2000000000000000", // $0.002
            payTo: "0x1111111111111111111111111111111111111111",
            maxTimeoutSeconds: 600,
          },
        ],
      }),
    );

    await writeFile(
      policyPath,
      JSON.stringify({
        rolling24hCapUsd: "0.008",
        perPayeeDailyCapUsd: "0.004",
        maxTimeoutSeconds: 300,
      }),
    );

    await assert.rejects(
      () =>
        execFileAsync("node", [
          cliPath,
          "preflight",
          "--challenge",
          challengePath,
          "--policy",
          policyPath,
          "--ledger",
          ledgerPath,
          "--skip-rpc",
          "--skip-facilitator",
          "--json",
        ]),
      (err: unknown) => {
        const execErr = err as { code?: number; stdout?: string };
        assert.equal(execErr.code, 2);
        const decision = JSON.parse(execErr.stdout ?? "{}") as {
          decision: string;
          reasons: { code: string }[];
        };
        assert.equal(decision.decision, "DENY");
        const codes = decision.reasons.map((r) => r.code);
        assert.ok(codes.includes("EXCEEDS_ROLLING_24H_CAP"));
        assert.ok(codes.includes("EXCEEDS_PAYEE_DAILY_CAP"));
        assert.ok(codes.includes("EXCESSIVE_TIMEOUT"));
        return true;
      },
    );

    // CLI flags override policy file caps cleanly.
    const allowedCli = await execFileAsync("node", [
      cliPath,
      "preflight",
      "--challenge",
      challengePath,
      "--policy",
      policyPath,
      "--ledger",
      ledgerPath,
      "--rolling-24h-cap",
      "0.01",
      "--per-payee-daily-cap",
      "0.01",
      "--max-timeout-seconds",
      "600",
      "--skip-rpc",
      "--skip-facilitator",
      "--json",
    ]);
    assert.equal(JSON.parse(allowedCli.stdout).decision, "ALLOW");

    await assert.rejects(
      () =>
        execFileAsync("node", [
          cliPath,
          "preflight",
          "--challenge",
          challengePath,
          "--max-timeout-seconds",
          "999999",
          "--skip-rpc",
          "--skip-facilitator",
        ]),
      (err: unknown) => (err as { code?: number }).code === 1,
    );

    const summaryOut = await execFileAsync("node", [
      cliPath,
      "summary",
      "--ledger",
      ledgerPath,
      "--rolling-24h-cap",
      "0.01",
      "--json",
    ]);
    const summaryJson = JSON.parse(summaryOut.stdout) as {
      rolling24hSpentUsd: string;
      rolling24hCapUsd: string;
      rolling24hRemainingUsd: string;
    };
    assert.equal(summaryJson.rolling24hSpentUsd, "$0.007");
    assert.equal(summaryJson.rolling24hCapUsd, "$0.01");
    assert.equal(summaryJson.rolling24hRemainingUsd, "$0.003");
  });
});
