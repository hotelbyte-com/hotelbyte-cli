/**
 * tests/mcp.test.ts — local stdio MCP gateway bridge tests.
 *
 * Drives runStdioBridge/forwardLine against an in-process Bun.serve stub that
 * mimics the hosted stateless /mcp endpoint: request → one JSON line,
 * notification → 202 empty, auth failure → 401.
 */

import { describe, it, expect, beforeEach, afterEach, afterAll } from "bun:test";
import { existsSync, readFileSync, rmSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_AGENT_IDLE_SECONDS,
  forwardLine,
  getBearerTicket,
  issueAgentToken,
  resolveEndpoint,
  runStdioBridge,
} from "../src/core/mcp_bridge.ts";
import { DEMO_CREDENTIALS, loadProfile, saveProfile, type Profile } from "../src/core/config.ts";
import { HotelByteError } from "../src/core/http.ts";

let ticketRequests: any[] = [];
let ticketAuth: (string | null)[] = [];
let portalLogins = 0;
let refuseDemo = false;
const LIVE_TICKETS = ["test-ticket", "static-test-ticket", "portal-test-ticket"];

const server = Bun.serve({
  port: 0,
  fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/api/auth/ticket") {
      return req.text().then((body) => {
        ticketRequests.push(JSON.parse(body));
        ticketAuth.push(req.headers.get("authorization"));
        const { appKey, appSecret } = ticketRequests[ticketRequests.length - 1];
        if (!refuseDemo && appKey === DEMO_CREDENTIALS.uat.appKey && appSecret === DEMO_CREDENTIALS.uat.appSecret) {
          return Response.json({ code: 0, msg: "ok", data: { ticket: "test-ticket" } });
        }
        if (appKey !== "hbk_test" || appSecret !== "hbs_test") {
          return Response.json({ code: 401, msg: "invalid credential", data: null }, { status: 200 });
        }
        return Response.json({ code: 0, msg: "ok", data: { ticket: "static-test-ticket" } });
      });
    }
    if (url.pathname === "/api/auth/login") {
      portalLogins++;
      return Response.json({ code: 0, msg: "ok", data: { ticket: "portal-test-ticket" } });
    }
    const auth = req.headers.get("authorization");
    if (!LIVE_TICKETS.some((t) => auth === `Bearer ${t}`)) {
      return new Response(`{"error":"unauthorized"}`, { status: 401 });
    }
    if (url.pathname !== "/mcp") {
      return new Response("not found", { status: 404 });
    }
    return req.text().then((body) => {
      const msg = JSON.parse(body);
      if (msg.id === undefined) {
        // MCP notification: stateless servers acknowledge with an empty body.
        return new Response(null, { status: 202 });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: msg.id,
        result: { echo: msg.method, sawAuth: true },
      });
    });
  },
});

const ENDPOINT = `http://localhost:${server.port}/mcp`;

afterAll(() => {
  server.stop(true);
});

describe("resolveEndpoint", () => {
  it("derives /mcp from the profile base URL", () => {
    expect(resolveEndpoint({ baseUrl: "https://api.hotelbyte.com" } as any)).toBe(
      "https://api.hotelbyte.com/mcp",
    );
    expect(resolveEndpoint({ baseUrl: "https://api.hotelbyte.com/" } as any)).toBe(
      "https://api.hotelbyte.com/mcp",
    );
  });

  it("honors an explicit override", () => {
    expect(resolveEndpoint({ baseUrl: "https://api.hotelbyte.com" } as any, "http://localhost:9999/mcp")).toBe(
      "http://localhost:9999/mcp",
    );
  });
});

describe("forwardLine", () => {
  it("forwards a request with auth and returns the response line", async () => {
    const out = await forwardLine(ENDPOINT, "test-ticket", `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`);
    expect(out).toHaveLength(1);
    const resp = JSON.parse(out[0]);
    expect(resp.id).toBe(1);
    expect(resp.result.echo).toBe("tools/list");
  });

  it("emits nothing for notifications (202 empty)", async () => {
    const out = await forwardLine(ENDPOINT, "test-ticket", `{"jsonrpc":"2.0","method":"notifications/initialized"}`);
    expect(out).toHaveLength(0);
  });

  it("synthesizes a JSON-RPC error carrying the request id on 401", async () => {
    const out = await forwardLine(ENDPOINT, "wrong-token", `{"jsonrpc":"2.0","id":42,"method":"tools/list"}`);
    expect(out).toHaveLength(1);
    const resp = JSON.parse(out[0]);
    expect(resp.id).toBe(42);
    expect(resp.error.message).toContain("401");
  });

  it("ignores non-JSON stdin noise", async () => {
    const out = await forwardLine(ENDPOINT, "test-ticket", "not json at all");
    expect(out).toHaveLength(0);
  });
});

describe("forwardLine when the login is rejected", () => {
  const request = `{"jsonrpc":"2.0","id":7,"method":"tools/list"}`;

  it("renews once, then reports the 401, when the new ticket is rejected too", async () => {
    let renewals = 0;
    const out = await forwardLine(ENDPOINT, "wrong", request, undefined, async () => {
      renewals++;
      return "still-wrong";
    });
    expect(renewals).toBe(1);
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0])).toMatchObject({ id: 7, error: { message: expect.stringContaining("401") } });
  });

  it("answers the request with the reason when there is no new ticket", async () => {
    const out = await forwardLine(ENDPOINT, "wrong", request, undefined, async () => { throw new Error("sign in yourself"); });
    expect(JSON.parse(out[0])).toMatchObject({ id: 7, error: { message: expect.stringContaining("sign in yourself") } });
  });

  it("never answers a notification, not even with an error", async () => {
    expect(await forwardLine(ENDPOINT, "wrong", `{"jsonrpc":"2.0","method":"notifications/cancelled"}`)).toEqual([]);
  });

  for (const breaks of ["is cut off", "stalls"]) {
    it(`answers the request when the upstream answer ${breaks}`, async () => {
      const upstream = Bun.listen({
        hostname: "127.0.0.1",
        port: 0,
        socket: {
          data(socket) {
            socket.write("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{");
            if (breaks === "is cut off") socket.end();
          },
        },
      });
      try {
        const out = await forwardLine(`http://127.0.0.1:${upstream.port}/mcp`, "test-ticket", request, 1_000);
        expect(JSON.parse(out[0])).toMatchObject({ id: 7, error: { message: expect.stringContaining("may still have been carried out") } });
      } finally {
        upstream.stop(true);
      }
    });
  }
});

describe("runStdioBridge", () => {
  async function* gen(lines: string[]) {
    for (const l of lines) yield l;
  }

  it("streams initialize → tools/list in order and keeps notifications silent", async () => {
    const wrote: string[] = [];
    const logs: string[] = [];
    await runStdioBridge(
      ENDPOINT,
      "test-ticket",
      gen([
        `{"jsonrpc":"2.0","id":1,"method":"initialize"}`,
        `{"jsonrpc":"2.0","method":"notifications/initialized"}`,
        `{"jsonrpc":"2.0","id":2,"method":"tools/list"}`,
      ]),
      (l) => wrote.push(l),
      (m) => logs.push(m),
    );
    expect(wrote).toHaveLength(2);
    expect(JSON.parse(wrote[0]).id).toBe(1);
    expect(JSON.parse(wrote[1]).result.echo).toBe("tools/list");
    expect(logs).toHaveLength(0);
  });
});

describe("mcp serve with an expired saved login", () => {
  const CLI = join(import.meta.dir, "..", "src", "cli.ts");
  const baseUrl = `http://localhost:${server.port}`;
  const demo: Profile = { name: "demo", env: "uat", baseUrl, ticket: "expired-ticket" };
  const portal: Profile = { name: "portal", env: "prod", baseUrl, username: "ops@example.com", password: "pw", ticket: "expired-ticket" };
  const apiKey: Profile = { name: "openapi", env: "prod", baseUrl, appKey: "hbk_test", appSecret: "hbs_test", ticket: "expired-ticket" };
  let home = "";
  const store = () => readFileSync(join(home, "credentials.json"), "utf8");

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "hbcli-relogin-"));
    process.env.STAICLI_HOME = home;
    process.env.HOTELBYTE_BASE_URL = baseUrl;
    // `auth login` ignores HOTELBYTE_BASE_URL: send every request to the stub, whatever its host.
    writeFileSync(
      join(home, "stub-only.ts"),
      `const real = fetch; globalThis.fetch = (url, init) => real(String(url).replace(/^https?:..[^/]+/, "${baseUrl}"), init);`,
    );
    ticketRequests = [];
    portalLogins = 0;
  });

  afterEach(() => {
    for (const name of ["STAICLI_HOME", "BASE_URL", "TOKEN", "USERNAME", "PASSWORD"]) {
      delete process.env[name === "STAICLI_HOME" ? name : `HOTELBYTE_${name}`];
    }
    refuseDemo = false;
    rmSync(home, { recursive: true, force: true });
  });

  async function hbcli(args: string[], env = "uat", stdin = ""): Promise<string> {
    const child = Bun.spawn([process.execPath, "--preload", join(home, "stub-only.ts"), CLI, ...args], {
      env: { ...process.env, HOTELBYTE_ENV: env },
      stdin: new Blob([stdin]),
      stdout: "pipe",
      stderr: "ignore",
    });
    return new Response(child.stdout).text();
  }

  /** What `mcp serve` answers to three requests in a row. */
  async function serve(...args: string[]): Promise<any[]> {
    const frames = [1, 2, 3].map((id) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/list" }));
    const out = await hbcli(args, "uat", frames.join("\n") + "\n");
    const replies = out.trim().split("\n").map((l) => JSON.parse(l));
    expect(replies.map((r) => r.id)).toEqual([1, 2, 3]);
    return replies;
  }

  it("--demo signs in again once, answers every request and leaves the credential store alone", async () => {
    saveProfile(portal);
    saveProfile(demo);
    const before = store();
    const replies = await serve("mcp", "serve", "--demo");
    expect(replies.map((r) => r.result?.echo)).toEqual(["tools/list", "tools/list", "tools/list"]);
    expect(ticketRequests).toHaveLength(1); // the later requests ride the new ticket
    expect(store()).toBe(before);
  }, 30_000);

  it("--demo does not repeat a sign-in the server refused", async () => {
    refuseDemo = true;
    saveProfile(demo);
    for (const r of await serve("mcp", "serve", "--demo")) expect(r.error.message).toContain("invalid credential");
    expect(ticketRequests).toHaveLength(1);
  }, 30_000);

  // The global --env flag is what an agent config carries; the hint has to work there too.
  const personal: [string, Profile[], string[]][] = [
    ["a portal login", [portal, apiKey], ["--username", "ops@example.com", "--password", "pw"]],
    ["an API key", [apiKey], ["--app-key", "hbk_test", "--app-secret", "hbs_test"]],
  ];
  for (const [name, saved, options] of personal) {
    it(`leaves ${name} alone, and the command it names brings the gateway back`, async () => {
      saved.forEach(saveProfile);
      const before = store();
      const [reply] = await serve("--env", "prod", "mcp", "serve");
      expect({ tickets: ticketRequests.length, portalLogins }).toEqual({ tickets: 0, portalLogins: 0 });
      expect(store()).toBe(before);

      const [, env, command] = /run "HOTELBYTE_ENV=(\S+) hbcli ([^"]+)", then restart/.exec(reply.error.message)!;
      await hbcli([...command.split(" "), ...options], env);
      for (const r of await serve("--env", "prod", "mcp", "serve")) expect(r.result?.echo).toBe("tools/list");
    }, 60_000);
  }

  const passedIn: [string, string[], string, string?][] = [
    ["--token", ["--demo", "--token", "expired-ticket"], "pass a new --token"],
    ["an empty --token", ["--demo", "--token", ""], "pass a new --token"],
    ["HOTELBYTE_TOKEN", [], "set a new token in HOTELBYTE_TOKEN", "expired-ticket"],
  ];
  for (const [name, args, advice, injected] of passedIn) {
    it(`never replaces the token from ${name} with a saved login`, async () => {
      saveProfile({ ...portal, env: "uat", ticket: undefined });
      saveProfile({ ...demo, ticket: "test-ticket" });
      if (injected) process.env.HOTELBYTE_TOKEN = injected;
      for (const r of await serve("mcp", "serve", ...args)) expect(r.error.message).toContain(advice);
      expect({ tickets: ticketRequests.length, portalLogins }).toEqual({ tickets: 0, portalLogins: 0 });
    }, 30_000);
  }

  it("--demo neither uses nor saves anything personal from the environment", async () => {
    for (const name of ["TOKEN", "USERNAME", "PASSWORD"]) process.env[`HOTELBYTE_${name}`] = "personal";
    expect((await getBearerTicket("uat", { demo: true })).token).toBe("test-ticket");
    expect(store()).toContain("test-ticket");
    expect(store()).not.toContain("personal");
  });
});

describe("issueAgentToken", () => {
  const TMP_HOME = join(import.meta.dir, ".tmp-test-home");

  beforeEach(() => {
    if (existsSync(TMP_HOME)) rmSync(TMP_HOME, { recursive: true });
    mkdirSync(TMP_HOME, { recursive: true });
    process.env.STAICLI_HOME = TMP_HOME;
    process.env.HOTELBYTE_BASE_URL = `http://localhost:${server.port}`;
    ticketRequests = [];
  });

  afterEach(() => {
    delete process.env.STAICLI_HOME;
    delete process.env.HOTELBYTE_BASE_URL;
    if (existsSync(TMP_HOME)) rmSync(TMP_HOME, { recursive: true });
  });

  it("exchanges appKey/appSecret for a long-idle ticket, stores it, returns the endpoint", async () => {
    const { saveProfile } = await import("../src/core/config.ts");
    saveProfile({
      name: "openapi",
      env: "uat",
      baseUrl: `http://localhost:${server.port}`,
      appKey: "hbk_test",
      appSecret: "hbs_test",
    });

    const { token, endpoint } = await issueAgentToken("uat");
    expect(token).toBe("static-test-ticket");
    expect(endpoint).toBe(`http://localhost:${server.port}/mcp`);

    // Server received the requested idle window as ttl.
    expect(ticketRequests).toHaveLength(1);
    expect(ticketRequests[0].ttl).toBe(DEFAULT_AGENT_IDLE_SECONDS);

    // Ticket stored back so `mcp serve` rides it.
    const stored = loadProfile("openapi", "uat");
    expect(stored.ticket).toBe("static-test-ticket");
  });

  it("does not send the expired saved ticket along with the request for a new one", async () => {
    saveProfile({
      name: "openapi",
      env: "uat",
      baseUrl: `http://localhost:${server.port}`,
      appKey: "hbk_test",
      appSecret: "hbs_test",
      ticket: "expired-ticket",
    });
    ticketAuth = [];
    await issueAgentToken("uat");
    expect(ticketAuth).toEqual([null]);
  });

  it("forwards a custom idle window", async () => {
    const { saveProfile } = await import("../src/core/config.ts");
    saveProfile({
      name: "openapi",
      env: "uat",
      baseUrl: `http://localhost:${server.port}`,
      appKey: "hbk_test",
      appSecret: "hbs_test",
    });
    await issueAgentToken("uat", 3600);
    expect(ticketRequests[0].ttl).toBe(3600);
  });

  it("refuses to issue without API credentials (guidance, not a stack trace)", async () => {
    await expect(issueAgentToken("uat")).rejects.toThrow(HotelByteError);
  });
});
