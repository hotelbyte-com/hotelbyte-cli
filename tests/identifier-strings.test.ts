/**
 * tests/identifier-strings.test.ts — identifiers travel as the exact string
 * the user typed (issue #52).
 *
 * System-generated identifiers exceed 2^53; parseInt rounds them
 * (84413281967585009 -> ...010), so the command hit a different record. For
 * every option whose server request field is types.ID (which accepts the
 * JSON string form — common/types/id.go UnmarshalJSON) the body must carry
 * the option digit for digit; genuinely numeric fields (pages, status codes,
 * channel codes) stay numbers; empty/non-decimal identifiers are refused
 * before any request. Fake transport: stubbed global.fetch, no live env.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { existsSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Command } from "commander";
import { createStorefrontCommand } from "../src/commands/storefront.ts";
import { createCheckoutCommand } from "../src/commands/checkout.ts";
import { createNotifyCommand } from "../src/commands/notify.ts";

const BASE = "https://identifier-stub.test";
const BIG = "84413281967585009"; // 17 digits, > 2^53 — not a JS safe integer
const TMP_HOME = join(import.meta.dir, ".tmp-identifier-test-home");

let captured: { url: string; body: Record<string, unknown> }[] = [];

function installFetchStub(): void {
  const originalFetch = global.fetch;
  global.fetch = (async (url: unknown, init?: RequestInit) => {
    captured.push({
      url: String(url),
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    });
    return new Response(JSON.stringify({ code: 0, msg: "ok", data: { stub: true } }), { status: 200 });
  }) as typeof fetch;
  (installFetchStub as any).restore = () => {
    global.fetch = originalFetch;
  };
}

async function runCli(args: string[]): Promise<{ exitCode: number | null; stderr: string }> {
  const originalExit = process.exit;
  const originalError = console.error;
  const originalLog = console.log;
  let exitCode: number | null = null;
  let stderr = "";
  (process as any).exit = (code?: number) => {
    exitCode = code ?? 0;
    throw new Error(`__exit__${exitCode}`);
  };
  console.error = (msg: unknown) => {
    stderr += String(msg) + "\n";
  };
  console.log = () => {}; // swallow emit() noise
  try {
    const program = new Command();
    program.addCommand(createStorefrontCommand({ jsonMode: () => true, env: () => "uat" }));
    program.addCommand(createCheckoutCommand({ jsonMode: () => true, env: () => "uat" }));
    program.addCommand(createNotifyCommand({ jsonMode: () => true, env: () => "uat" }));
    await program.parseAsync(args, { from: "user" });
    return { exitCode: exitCode === null ? 0 : exitCode, stderr };
  } catch (e: any) {
    if (typeof e?.message === "string" && e.message.startsWith("__exit__")) {
      return { exitCode: Number(e.message.slice("__exit__".length)), stderr };
    }
    if (typeof e?.exitCode === "number") {
      return { exitCode: e.exitCode, stderr: stderr + `${e.message}\n` };
    }
    throw e;
  } finally {
    (process as any).exit = originalExit;
    console.error = originalError;
    console.log = originalLog;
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
  installFetchStub();
});

afterEach(() => {
  (installFetchStub as any).restore();
  delete process.env.STAICLI_HOME;
  delete process.env.HOTELBYTE_BASE_URL;
  if (existsSync(TMP_HOME)) rmSync(TMP_HOME, { recursive: true });
});

describe("identifiers travel as typed strings (issue #52)", () => {
  it("storefront tours get sends the 17-digit tourId digit for digit", async () => {
    const r = await runCli(["storefront", "tours", "get", "--tour-id", BIG]);
    expect(r.exitCode).toBe(0);
    expect(captured).toHaveLength(1);
    expect(captured[0]!.url).toBe(`${BASE}/api/content/tourOps/getTour`);
    expect(captured[0]!.body).toEqual({ tourId: BIG });
  });

  it("storefront tours publish sends the 17-digit tourId digit for digit (with --confirm)", async () => {
    const r = await runCli(["storefront", "tours", "publish", "--tour-id", BIG, "--confirm"]);
    expect(r.exitCode).toBe(0);
    expect(captured).toHaveLength(1);
    expect(captured[0]!.url).toBe(`${BASE}/api/content/tourOps/publishTour`);
    expect(captured[0]!.body).toEqual({ tourId: BIG });
  });

  it("storefront tours list keeps page and status numeric", async () => {
    const r = await runCli(["storefront", "tours", "list", "--status", "2", "--page-num", "2", "--page-size", "50"]);
    expect(r.exitCode).toBe(0);
    expect(captured[0]!.body).toEqual({ page: { pageNum: 2, pageSize: 50 }, status: 2 });
  });

  it("checkout intents get sends the 17-digit id as a string; token path unchanged", async () => {
    const r = await runCli(["checkout", "intents", "get", "--checkout-intent-id", BIG]);
    expect(r.exitCode).toBe(0);
    expect(captured).toHaveLength(1);
    expect(captured[0]!.url).toBe(`${BASE}/api/checkout/getHotelCheckoutIntent`);
    expect(captured[0]!.body).toEqual({ checkoutIntentId: BIG });

    const t = await runCli(["checkout", "intents", "get", "--token", "guest-token"]);
    expect(t.exitCode).toBe(0);
    expect(captured[1]!.body).toEqual({ token: "guest-token" });
  });

  it("checkout payment start sends the 17-digit id as a string; channel and key unchanged", async () => {
    const r = await runCli([
      "checkout", "payment", "start",
      "--checkout-intent-id", BIG,
      "--payment-channel", "stripe",
      "--idempotency-key", "k1",
      "--confirm",
    ]);
    expect(r.exitCode).toBe(0);
    expect(captured[0]!.body).toEqual({ checkoutIntentId: BIG, paymentChannel: "stripe", idempotencyKey: "k1" });
  });

  it("notify templates get sends the 17-digit id as a string", async () => {
    const r = await runCli(["notify", "templates", "get", "--id", BIG]);
    expect(r.exitCode).toBe(0);
    expect(captured).toHaveLength(1);
    expect(captured[0]!.url).toBe(`${BASE}/api/notify/getTemplate`);
    expect(captured[0]!.body).toEqual({ id: BIG });
  });

  it("notify templates create keeps channel numeric and sends entityId as a string when given", async () => {
    const r = await runCli([
      "notify", "templates", "create",
      "--name", "n", "--channel", "3", "--scenario", "s", "--content", "c",
      "--entity-id", BIG, "--confirm",
    ]);
    expect(r.exitCode).toBe(0);
    expect(captured[0]!.body).toEqual({ channel: 3, scenario: "s", name: "n", content: "c", entityId: BIG });
  });

  it("notify templates create omits entityId when not given", async () => {
    const r = await runCli([
      "notify", "templates", "create",
      "--name", "n", "--channel", "3", "--scenario", "s", "--content", "c", "--confirm",
    ]);
    expect(r.exitCode).toBe(0);
    expect(captured[0]!.body).toEqual({ channel: 3, scenario: "s", name: "n", content: "c" });
  });
});

describe("bad identifiers are refused before any request (issue #52)", () => {
  const cases: [string[], string][] = [
    [["storefront", "tours", "get", "--tour-id", "12abc"], "--tour-id"],
    [["storefront", "tours", "get", "--tour-id", ""], "--tour-id"],
    [["storefront", "tours", "publish", "--tour-id", "0x10", "--confirm"], "--tour-id"],
    [["checkout", "intents", "get", "--checkout-intent-id", "1e5"], "--checkout-intent-id"],
    [["checkout", "payment", "start", "--checkout-intent-id", "12.5", "--payment-channel", "stripe", "--idempotency-key", "k", "--confirm"], "--checkout-intent-id"],
    [["notify", "templates", "get", "--id", "12 3"], "--id"],
    [["notify", "templates", "create", "--name", "n", "--channel", "3", "--scenario", "s", "--content", "c", "--entity-id", "abc", "--confirm"], "--entity-id"],
  ];
  for (const [args, flag] of cases) {
    it(`refuses ${flag}=${JSON.stringify(args[args.length - 1])} with exit 1 and no request`, async () => {
      const r = await runCli(args);
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toContain(flag);
      expect(captured).toHaveLength(0);
    });
  }
});
