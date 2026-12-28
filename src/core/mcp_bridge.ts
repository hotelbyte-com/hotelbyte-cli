/**
 * core/mcp_bridge.ts — local stdio MCP gateway core.
 *
 * Architecture red lines (docs: unified AI interface):
 *   1. The remote /mcp endpoint is the ONLY authority. This bridge forwards
 *      every JSON-RPC message verbatim — it never hardcodes tool schemas, so
 *      tools/list stays single-sourced on the server (no drift).
 *   2. Zero business logic locally: no markup, no mapping, no caching
 *      decisions. Transport conversion + auth injection + logging only.
 *
 * Auth reuses the CLI credential store (auto-detected, same as every other
 * command): stored portal login or appKey/appSecret → ticket → Bearer. No new
 * secret storage. `--token` overrides for CI sandboxes.
 *
 * Protocol shape: MCP-over-stdio is newline-delimited JSON-RPC. The hosted
 * endpoint is stateless streamable-http (POST per message). Requests (with
 * `id`) yield exactly one response line; notifications yield none.
 */

import { DEMO_CREDENTIALS, loadProfile, saveProfile, type Profile } from "./config.ts";
import { authenticateOpenapi, authenticatePortal, extractTicket } from "./auth.ts";
import { HttpClient, HotelByteError } from "./http.ts";

/**
 * Default idle window for agent static tokens: 30 days without a single call
 * before the ticket dies (absolute lifetime is server-capped at 365 days).
 * Long enough for weekly-scheduled agents, short enough to limit key drift.
 */
export const DEFAULT_AGENT_IDLE_SECONDS = 30 * 24 * 3600;

export interface BridgeOptions {
  /** Remote /mcp endpoint; defaults to `<baseUrl>/mcp` of the active env. */
  url?: string;
  /** Bearer token override; defaults to the stored-credentials ticket. */
  token?: string;
  /** Per-request upstream timeout in ms (search fan-out is slow). */
  timeoutMs?: number;
}

/**
 * The shared demo identity. Its login ships with the CLI, and nothing personal
 * from the environment is mixed in, such as a token in HOTELBYTE_TOKEN.
 */
function demoProfile(env: string): Profile {
  const creds = DEMO_CREDENTIALS[env];
  if (!creds) {
    throw new HotelByteError(401, `No demo credentials baked in for env=${env}. The shared identity ships for the sandbox only.`, "/api/auth/ticket");
  }
  const { baseUrl, ticket } = loadProfile("demo", env);
  return { name: "demo", env, baseUrl, ...creds, ticket: ticket === process.env.HOTELBYTE_TOKEN ? undefined : ticket };
}

/**
 * Sign in again as the demo identity: the server drops a ticket left unused
 * (24h by default), while the store keeps it. The new ticket is not saved. All
 * hbcli processes share the store and rewrite it whole, so a write that nobody
 * asked for could cost the person's own logins.
 */
export async function renewDemoTicket(env: string): Promise<Profile> {
  const demo = { ...demoProfile(env), ticket: undefined };
  const resp = await new HttpClient(demo).post("/api/auth/ticket", { appKey: demo.appKey, appSecret: demo.appSecret });
  return { ...demo, ticket: extractTicket(resp) };
}

/** What a person can do about their own login when the server rejects it. */
export function signInHint({ name, env, ticket }: Profile): string {
  if (ticket === process.env.HOTELBYTE_TOKEN) return "set a new token in HOTELBYTE_TOKEN";
  return `run "HOTELBYTE_ENV=${env} hbcli auth ${name === "portal" ? "login" : "set-credentials"}"`;
}

/** Resolve the bearer ticket with the same profile preference as makeClient. */
export async function getBearerTicket(env: string, opts?: { demo?: boolean }): Promise<{ token: string; profile: Profile }> {
  if (opts?.demo) {
    const demo = demoProfile(env);
    await authenticateOpenapi(demo);
    return { token: demo.ticket!, profile: demo };
  }
  const portal = loadProfile("portal", env);
  if (portal.username || portal.ticket) {
    await authenticatePortal(portal);
    return { token: portal.ticket!, profile: portal };
  }
  const api = loadProfile("openapi", env);
  if (api.appKey || api.ticket) {
    await authenticateOpenapi(api);
    return { token: api.ticket!, profile: api };
  }
  throw new HotelByteError(
    401,
    "No credentials found. Run:\n" +
      "  hbcli auth set-credentials --app-key YOUR_KEY --app-secret YOUR_SECRET  (API key mode)\n" +
      "  hbcli auth login --username admin@example.com                          (portal mode)",
    "mcp",
  );
}

export function resolveEndpoint(profile: Profile, override?: string): string {
  if (override) return override;
  return `${profile.baseUrl.replace(/\/+$/, "")}/mcp`;
}

/**
 * Issue a static agent token: exchange the stored appKey/appSecret for a
 * long-idle ticket via POST /api/auth/ticket, store it back into the
 * credential store (so `mcp serve` rides it too), and return it for pasting
 * into remote agent configs.
 *
 * Server contract (hotel-be api/service/auth.go Ticket):
 *   - portal credentials are rejected here on purpose (openapi-only surface)
 *   - ticket TTL = idle-timeout seconds; absolute lifetime hard-capped at
 *     365 days for API users regardless of the requested TTL
 *   - revocation: freeze/delete the API user, or logout with the token
 */
export async function issueAgentToken(env: string, idleSeconds?: number, opts?: { demo?: boolean }): Promise<{ token: string; endpoint: string }> {
  const api = opts?.demo ? demoProfile(env) : loadProfile("openapi", env);
  if (!api.appKey || !api.appSecret) {
    throw new HotelByteError(
      401,
      "Static agent tokens are issued from API credentials. Run:\n" +
        "  hbcli auth set-credentials --app-key YOUR_KEY --app-secret YOUR_SECRET",
      "/api/auth/ticket",
    );
  }
  const body: Record<string, unknown> = { appKey: api.appKey, appSecret: api.appSecret };
  const idle = idleSeconds ?? DEFAULT_AGENT_IDLE_SECONDS;
  if (idle > 0) body.ttl = idle;

  // The server refuses even the login request when it carries a dead ticket.
  api.ticket = undefined;
  const client = new HttpClient(api);
  const resp = await client.post("/api/auth/ticket", body);
  const ticket = extractTicket(resp);
  api.ticket = ticket;
  saveProfile(api);
  return { token: ticket, endpoint: resolveEndpoint(api) };
}

/**
 * One forwarded stdin line → zero or more stdout lines. On a 401 `renew` returns
 * a new ticket and the line is resent once (the server checks the login before
 * it runs any tool, so nothing runs twice), or it throws what has to be done.
 */
export async function forwardLine(
  endpoint: string,
  token: string,
  line: string,
  timeoutMs = 120_000,
  renew?: () => Promise<string>,
): Promise<string[]> {
  const trimmed = line.trim();
  if (!trimmed) return [];

  let msg: any;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    // Not JSON-RPC: ignore silently — stdio noise must not corrupt the channel.
    return [];
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let resp: Response;
  let text: string;
  try {
    resp = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
        "Authorization": `Bearer ${token}`,
      },
      body: trimmed,
      signal: controller.signal,
    });
    text = await resp.text();
  } catch (e: any) {
    return rpcError(msg, `mcp gateway upstream unreachable or cut off: ${e?.message ?? e}; the request may still have been carried out`);
  } finally {
    clearTimeout(timer);
  }

  if (resp.status === 401 && renew) {
    let fresh: string;
    try {
      fresh = await renew();
    } catch (e: any) {
      return rpcError(msg, `mcp gateway upstream 401, login rejected: ${e?.message ?? e}`);
    }
    return forwardLine(endpoint, fresh, line, timeoutMs);
  }
  if (!resp.ok) {
    return rpcError(msg, `mcp gateway upstream ${resp.status}: ${text.slice(0, 300)}`);
  }
  if (!text) return []; // 202/204 for notifications

  const contentType = resp.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    // SSE body: forward every data: payload as its own stdout line.
    return text
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trim())
      .filter(Boolean);
  }
  return [text.trim()].filter(Boolean);
}

/** JSON-RPC error response bound to the request's id (notifications get none). */
function rpcError(reqMsg: any, message: string): string[] {
  const hasId = reqMsg && typeof reqMsg === "object" && "id" in reqMsg;
  if (!hasId && typeof reqMsg?.method === "string") return [];
  return [JSON.stringify({
    jsonrpc: "2.0",
    id: hasId ? reqMsg.id : null,
    error: { code: -32001, message },
  })];
}

/**
 * Pump an async line source into the bridge and write outputs to `write`.
 * Kept generator/sink-shaped so tests drive it in memory; the CLI command
 * wires stdin/stdout. Sequential on purpose: preserves client ordering and
 * matches the stateless one-POST-per-message server contract. A ticket from
 * `renew` serves the lines that follow as well.
 */
export async function runStdioBridge(
  endpoint: string,
  token: string,
  lines: AsyncIterable<string>,
  write: (line: string) => void,
  log: (msg: string) => void,
  timeoutMs?: number,
  renew?: () => Promise<string>,
): Promise<void> {
  const renewAndKeep = renew && (async () => (token = await renew()));
  for await (const line of lines) {
    let outputs: string[];
    try {
      outputs = await forwardLine(endpoint, token, line, timeoutMs, renewAndKeep);
    } catch (e: any) {
      log(`mcp bridge: forward failed: ${e?.message ?? e}`);
      continue;
    }
    for (const out of outputs) {
      try {
        JSON.parse(out); // guard: never write a non-JSON line into the channel
        write(out);
      } catch {
        log(`mcp bridge: dropped non-JSON upstream payload: ${out.slice(0, 120)}`);
      }
    }
  }
}
