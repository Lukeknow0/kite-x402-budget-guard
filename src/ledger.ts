import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import {
  atomicToAtto,
  formatAttoUsd,
  normalizeAddress,
  parseNonNegativeBigInt,
  resolveKiteNetwork,
  type KiteNetworkId,
} from "./networks.js";

export type LedgerEntryStatus = "settled" | "pending" | "failed";

export interface LedgerEntry {
  readonly id: string;
  readonly timestampIso: string;
  readonly network: KiteNetworkId;
  readonly asset: string;
  readonly amountAtomic: string;
  readonly amountAtto: string;
  readonly payTo: string;
  readonly resourceUrl?: string | undefined;
  readonly txHash?: string | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly status: LedgerEntryStatus;
}

export interface NewLedgerEntryInput {
  readonly network: string;
  readonly asset?: string | undefined;
  readonly amountAtomic: string;
  readonly payTo: string;
  readonly resourceUrl?: string | undefined;
  readonly txHash?: string | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly status?: LedgerEntryStatus | undefined;
  readonly timestampIso?: string | undefined;
}

export interface LedgerSummary {
  readonly ledgerPath: string;
  readonly totalEntries: number;
  readonly activeEntries: number;
  readonly failedEntries: number;
  readonly utcDay: string;
  readonly utcDaySpentAtto: bigint;
  readonly utcDaySpentUsd: string;
  readonly rolling24hSpentAtto: bigint;
  readonly rolling24hSpentUsd: string;
  readonly allTimeSpentAtto: bigint;
  readonly allTimeSpentUsd: string;
  readonly byNetwork: Record<string, string>;
  readonly utcDayByPayeeAtto: Record<string, bigint>;
  readonly utcDayByPayeeUsd: Record<string, string>;
}

/** Append-only JSONL ledger tracking x402 spend with exact BigInt accounting and dedup keys. */
export class SpendLedger {
  public readonly filePath: string;

  public constructor(filePath = path.join(".kite-budget", "ledger.jsonl")) {
    this.filePath = path.resolve(filePath);
  }

  /** Load all entries from the JSONL file; returns an empty list if the file does not exist yet. */
  public async readEntries(): Promise<LedgerEntry[]> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return [];
      }
      throw err;
    }

    const entries: LedgerEntry[] = [];
    const lines = raw.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!.trim();
      if (!line) {
        continue;
      }
      let parsed: LedgerEntry;
      try {
        parsed = JSON.parse(line) as LedgerEntry;
      } catch (err) {
        throw new Error(
          `Malformed JSONL at ${this.filePath}:${i + 1}: ${(err as Error).message}`,
        );
      }
      entries.push(parsed);
    }
    return entries;
  }

  /** Append a new spend record unless an entry with the same txHash or idempotencyKey exists. */
  public async appendEntry(input: NewLedgerEntryInput): Promise<{
    added: boolean;
    entry: LedgerEntry;
    duplicateOf?: LedgerEntry | undefined;
  }> {
    const spec = resolveKiteNetwork(input.network);
    if (!spec) {
      throw new Error(`Unsupported KiteAI network: "${input.network}"`);
    }

    const normalizedPayTo = normalizeAddress(input.payTo);
    const normalizedAsset = input.asset
      ? normalizeAddress(input.asset)
      : spec.assetAddress.toLowerCase();
    const atomic = parseNonNegativeBigInt(input.amountAtomic, "amountAtomic");
    if (atomic <= 0n) {
      throw new Error("amountAtomic must be greater than zero");
    }
    const amountAtto = atomicToAtto(atomic, spec.decimals);

    const existing = await this.readEntries();
    const txLower = input.txHash?.trim().toLowerCase();
    const idem = input.idempotencyKey?.trim();
    const duplicate = existing.find(
      (item) =>
        (txLower && item.txHash?.toLowerCase() === txLower) ||
        (idem && item.idempotencyKey === idem),
    );
    if (duplicate) {
      return { added: false, entry: duplicate, duplicateOf: duplicate };
    }

    const entry: LedgerEntry = {
      id: randomUUID(),
      timestampIso: input.timestampIso ?? new Date().toISOString(),
      network: spec.caip2,
      asset: normalizedAsset,
      amountAtomic: atomic.toString(),
      amountAtto: amountAtto.toString(),
      payTo: normalizedPayTo,
      resourceUrl: input.resourceUrl,
      txHash: txLower,
      idempotencyKey: idem,
      status: input.status ?? "settled",
    };

    await mkdir(path.dirname(this.filePath), { recursive: true });
    await appendFile(this.filePath, `${JSON.stringify(entry)}\n`, "utf8");
    return { added: true, entry };
  }

  /** Aggregate exact UTC-day, rolling-24h, per-payee daily, and all-time spend totals. */
  public async summarize(now = new Date()): Promise<LedgerSummary> {
    if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
      throw new Error("Invalid ledger summary timestamp");
    }
    const entries = await this.readEntries();
    const nowMs = now.getTime();
    const utcDay = now.toISOString().slice(0, 10);
    const cutoffMs = nowMs - 86_400_000;

    let activeEntries = 0;
    let failedEntries = 0;
    let utcDaySpentAtto = 0n;
    let rolling24hSpentAtto = 0n;
    let allTimeSpentAtto = 0n;
    const byNetworkAtto = new Map<string, bigint>();
    const utcDayByPayeeAttoMap = new Map<string, bigint>();

    for (const entry of entries) {
      if (entry.status === "failed") {
        failedEntries += 1;
        continue;
      }
      activeEntries += 1;
      const atto = parseNonNegativeBigInt(entry.amountAtto, "amountAtto");
      allTimeSpentAtto += atto;

      const entryMs = Date.parse(entry.timestampIso);
      const entryUtcDay = !Number.isNaN(entryMs)
        ? new Date(entryMs).toISOString().slice(0, 10)
        : entry.timestampIso.slice(0, 10);
      if (entryUtcDay === utcDay) {
        utcDaySpentAtto += atto;
        const payeeKey = entry.payTo.trim().toLowerCase();
        utcDayByPayeeAttoMap.set(
          payeeKey,
          (utcDayByPayeeAttoMap.get(payeeKey) ?? 0n) + atto,
        );
      }
      if (!Number.isNaN(entryMs) && entryMs >= cutoffMs && entryMs <= nowMs) {
        rolling24hSpentAtto += atto;
      }
      byNetworkAtto.set(
        entry.network,
        (byNetworkAtto.get(entry.network) ?? 0n) + atto,
      );
    }

    const byNetwork: Record<string, string> = {};
    for (const [net, total] of byNetworkAtto.entries()) {
      byNetwork[net] = formatAttoUsd(total);
    }
    const utcDayByPayeeAtto = Object.fromEntries(utcDayByPayeeAttoMap.entries());
    const utcDayByPayeeUsd = Object.fromEntries(
      Array.from(utcDayByPayeeAttoMap.entries(), ([payee, total]) => [
        payee,
        formatAttoUsd(total),
      ]),
    );

    return {
      ledgerPath: this.filePath,
      totalEntries: entries.length,
      activeEntries,
      failedEntries,
      utcDay,
      utcDaySpentAtto,
      utcDaySpentUsd: formatAttoUsd(utcDaySpentAtto),
      rolling24hSpentAtto,
      rolling24hSpentUsd: formatAttoUsd(rolling24hSpentAtto),
      allTimeSpentAtto,
      allTimeSpentUsd: formatAttoUsd(allTimeSpentAtto),
      byNetwork,
      utcDayByPayeeAtto,
      utcDayByPayeeUsd,
    };
  }
}
