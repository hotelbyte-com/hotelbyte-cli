/**
 * tests/orders.test.ts — the request bodies of the order commands.
 *
 * The server drops a field it does not know and answers as if it had not been
 * sent, so the names are checked here (hotel-be trade/protocol: DetailOrderReq,
 * CancelReq, LabelOrderReq, ListOrderReq, QueryOrdersReq). Fake transport:
 * stubbed global.fetch, no live env.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { existsSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Command } from "commander";
import { createOrdersCommand } from "../src/commands/orders.ts";
import { createTradeCommand } from "../src/commands/trade.ts";

const BASE = "https://orders-stub.test";
const ORDER = "84413281967585009"; // 17 digits, > 2^53 — not a JS safe integer
const TMP_HOME = join(import.meta.dir, ".tmp-orders-test-home");

const originalFetch = global.fetch;
let captured: { path: string; body: Record<string, unknown> }[] = [];

async function runCli(args: string[]): Promise<number> {
  const originalExit = process.exit;
  const originalLog = console.log;
  const originalWrite = process.stderr.write;
  (process as any).exit = (code?: number) => {
    throw new Error(`__exit__${code ?? 0}`);
  };
  console.log = () => {}; // swallow emit() noise
  (process.stderr as any).write = () => true;
  try {
    const program = new Command();
    program.addCommand(createOrdersCommand({ jsonMode: () => true, env: () => "uat" }));
    program.addCommand(createTradeCommand({ jsonMode: () => true, env: () => "uat" }));
    await program.parseAsync(args, { from: "user" });
    return 0;
  } catch (e: any) {
    if (typeof e?.message === "string" && e.message.startsWith("__exit__")) {
      return Number(e.message.slice("__exit__".length));
    }
    throw e;
  } finally {
    (process as any).exit = originalExit;
    console.log = originalLog;
    process.stderr.write = originalWrite;
  }
}

beforeEach(() => {
  if (existsSync(TMP_HOME)) rmSync(TMP_HOME, { recursive: true });
  mkdirSync(TMP_HOME, { recursive: true });
  // Cached openapi ticket → makeClient takes the ticket flow with zero auth calls.
  writeFileSync(join(TMP_HOME, "credentials.json"), JSON.stringify({ "openapi:uat": { ticket: "stub-ticket" } }));
  process.env.STAICLI_HOME = TMP_HOME;
  process.env.HOTELBYTE_BASE_URL = BASE;
  captured = [];
  global.fetch = (async (url: unknown, init?: RequestInit) => {
    captured.push({ path: String(url).slice(BASE.length), body: JSON.parse(String(init?.body ?? "{}")) });
    return new Response(JSON.stringify({ code: 0, msg: "ok", data: { stub: true } }), { status: 200 });
  }) as typeof fetch;
});

afterEach(() => {
  global.fetch = originalFetch;
  delete process.env.STAICLI_HOME;
  delete process.env.HOTELBYTE_BASE_URL;
  if (existsSync(TMP_HOME)) rmSync(TMP_HOME, { recursive: true });
});

describe("order commands send the fields the server reads", () => {
  for (const [args, path, body] of [
    [["orders", "detail", "--order-id", ORDER], "/api/trade/tenant/detailOrder", { platformOrderRefence: ORDER }],
    [["orders", "cancel", "--order-id", ORDER], "/api/trade/tenant/cancel", { platformReferenceNo: ORDER }],
    [
      ["orders", "cancel", "--order-id", ORDER, "--reason", "typhoon"],
      "/api/trade/tenant/cancel",
      { platformReferenceNo: ORDER, reason: "typhoon" },
    ],
    [
      ["orders", "label", "--order-id", ORDER, "--label", "vip"],
      "/api/trade/tenant/labelOrder",
      { orderId: ORDER, addLabels: ["vip"] },
    ],
    [
      ["orders", "list", "--status-list", "confirmed"],
      "/api/trade/tenant/listOrder",
      { pageNum: 1, pageSize: 20, statusList: [2] },
    ],
    [
      ["orders", "list", "--status-list", "Confirming, cancelled,failed,cancel-failed"],
      "/api/trade/tenant/listOrder",
      { pageNum: 1, pageSize: 20, statusList: [1, 3, 4, 5] },
    ],
    [["trade", "query-orders", "--status-list", "confirmed,3"], "/api/trade/queryOrders", { statusList: [2, 3] }],
    [["orders", "list", "--status-list", ""], "/api/trade/tenant/listOrder", { pageNum: 1, pageSize: 20 }],
    [["trade", "query-orders", "--status-list", " "], "/api/trade/queryOrders", {}],
  ] as [string[], string, Record<string, unknown>][]) {
    it(args.map((arg) => (arg.trim() ? arg : `"${arg}"`)).join(" "), async () => {
      expect(await runCli(args)).toBe(0);
      expect(captured).toEqual([{ path, body }]);
    });
  }

  for (const statuses of ["confirmd", "confirmed,", "6", "0", "toString"]) {
    it(`refuses --status-list "${statuses}" before any request`, async () => {
      expect(await runCli(["orders", "list", "--status-list", statuses])).toBe(1);
      expect(await runCli(["trade", "query-orders", "--status-list", statuses])).toBe(1);
      expect(captured).toEqual([]);
    });
  }

  for (const label of [[], ["--label", ""], ["--label", " "]]) {
    it(`refuses orders label with ${JSON.stringify(label)} before any request`, async () => {
      expect(await runCli(["orders", "label", "--order-id", ORDER, ...label])).toBe(1);
      expect(captured).toEqual([]);
    });
  }
});
