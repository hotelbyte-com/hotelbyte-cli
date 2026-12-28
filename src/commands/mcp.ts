/**
 * commands/mcp.ts — `hbcli mcp serve`: local stdio MCP gateway.
 *
 * The local half of the unified AI interface: agents talk MCP-over-stdio to
 * this process, it forwards verbatim to the hosted /mcp endpoint. Agent
 * configs contain only `hbcli mcp serve` — zero secrets in .mcp.json (the
 * key lives in the CLI credential store, chmod 600).
 *
 * Usage in Claude Code / Cursor / Codex:
 *   { "mcpServers": { "hotelbyte": { "command": "hbcli", "args": ["mcp", "serve"] } } }
 *
 * `--local` switches to the in-process generic tool face
 * (portal.catalog/describe/call + the public presales.chat, core/mcp_local.ts — architecture D4) instead
 * of forwarding to the hosted bridge.
 *
 * Env/lane switching rides the existing global --env flag; --url/--token are
 * escape hatches for CI and sandboxes.
 */

import { Command } from "commander";
import { createInterface } from "node:readline";
import type { Ctx } from "./helpers.ts";
import { emit } from "../utils/output.ts";
import {
  DEFAULT_AGENT_IDLE_SECONDS,
  getBearerTicket,
  issueAgentToken,
  renewDemoTicket,
  resolveEndpoint,
  runStdioBridge,
  signInHint,
} from "../core/mcp_bridge.ts";
import type { Profile } from "../core/config.ts";
import { runLocalMcpServer } from "../core/mcp_local.ts";
import { HttpClient, isLoginRejected } from "../core/http.ts";
import { DEMO_UPGRADE_HINT } from "../core/demo_upgrade.ts";
import type { ApiCatalogCtx } from "../core/api_catalog.ts";

export function createMcpCommand(ctx: Ctx): Command {
  const mcp = new Command("mcp").description("Local MCP gateway (stdio bridge to the hosted /mcp endpoint)");

  mcp
    .command("serve")
    .description("Run the local stdio MCP gateway for AI agents (Claude Code, Codex, Cursor, ...)")
    .option("--local", "Serve the local tool face (portal.catalog/describe/call, presales.chat) instead of forwarding to the hosted /mcp bridge (--url/--token do not apply)", false)
    .option("--url <url>", "Remote /mcp endpoint override (default: <baseUrl>/mcp of --env)")
    .option("--token <token>", "Bearer token override (default: stored credentials)")
    .option("--demo", "Use the shared sandbox demo identity (hotel-be#32386)")
    .option("--timeout-ms <ms>", "Upstream request timeout", parseInt)
    .action(async (opts: { local?: boolean; url?: string; token?: string; timeoutMs?: number; demo?: boolean }) => {
      const env = ctx.env();
      if (opts.demo) console.error(DEMO_UPGRADE_HINT);

      // The demo login of this process. A refusal is remembered instead of
      // retried: repeated ones lock an identity, and everyone shares this one.
      let demo: Profile | undefined;
      let refused: unknown;
      const signInDemo = async (renew: boolean): Promise<Profile> => {
        if (demo && !renew) return demo;
        if (refused) throw refused;
        if (renew) console.error("hbcli mcp: demo login expired, signing in again");
        try {
          demo = renew ? await renewDemoTicket(env) : (await getBearerTicket(env, { demo: true })).profile;
          return demo;
        } catch (e) {
          if (isLoginRejected(e)) refused = e;
          throw e;
        }
      };

      // --local: in-process tool server (architecture D4). Auth stays lazy —
      // resolve the ticket per tool call so initialize/tools/list (and
      // portal.catalog on a cached catalog) work before/without credentials.
      if (opts.local) {
        const localCtx: ApiCatalogCtx = {
          env: ctx.env,
          client: async () => new HttpClient(opts.demo ? await signInDemo(false) : (await getBearerTicket(env)).profile),
          relogin: async (rejected, e) => {
            if (opts.demo) return new HttpClient(await signInDemo(true));
            throw new Error(`${e.message}; if your login has expired, ${signInHint(rejected.profile)}`);
          },
        };
        console.error(
          `hbcli mcp local tool server (env=${env}${opts.demo ? ", demo identity" : ""}) — portal.catalog / portal.describe / portal.call / presales.chat`,
        );
        const rl = createInterface({ input: process.stdin, terminal: false });
        await runLocalMcpServer(
          rl,
          (line) => process.stdout.write(line + "\n"),
          { ctx: localCtx, log: (msg) => console.error(msg) },
        );
        return;
      }

      const { token: storedToken, profile } = await getBearerTicket(env, { demo: opts.demo });
      const endpoint = resolveEndpoint(profile, opts.url);
      const token = opts.token ?? storedToken;
      // Only the demo login is renewed unattended. A personal one may be out of
      // date, so that trying it locks the account, or may be another user's by
      // now, and a token passed in is the caller's: there, say what to do.
      const renew = async (): Promise<string> => {
        if (opts.token !== undefined) throw new Error("pass a new --token, then restart this connector");
        if (!opts.demo) throw new Error(`${signInHint(profile)}, then restart this connector`);
        return (await signInDemo(true)).ticket!;
      };

      // stdout is the protocol channel: every diagnostic goes to stderr.
      console.error(`hbcli mcp gateway → ${endpoint} (env=${env})`);

      const rl = createInterface({ input: process.stdin, terminal: false });
      const lines: AsyncIterable<string> = rl;
      const write = (line: string) => process.stdout.write(line + "\n");
      const log = (msg: string) => console.error(msg);

      await runStdioBridge(endpoint, token, lines, write, log, opts.timeoutMs, renew);
    });

  mcp
    .command("token")
    .description("Issue a static agent token (long-idle ticket) for remote MCP configs and print agent config snippets")
    .option("--idle-seconds <s>", "Idle window before the token dies (default 30d; absolute lifetime capped at 365d by the server)", parseInt)
    .action(async (opts: { idleSeconds?: number }) => {
      const env = ctx.env();
      const { token, endpoint } = await issueAgentToken(env, opts.idleSeconds);
      const idle = opts.idleSeconds ?? DEFAULT_AGENT_IDLE_SECONDS;

      if (ctx.jsonMode()) {
        emit({ token, endpoint, idleSeconds: idle }, true);
        return;
      }

      console.log(`Static agent token (env=${env}, idle window ${Math.round(idle / 86400)}d, absolute lifetime ≤365d):`);
      console.log("");
      console.log(`  ${token}`);
      console.log("");
      console.log("Recommended — local gateway (zero secrets in agent config):");
      console.log(`  { "mcpServers": { "hotelbyte": { "command": "hbcli", "args": ["mcp", "serve"] } } }`);
      console.log("");
      console.log("Direct (hosted platforms that cannot run binaries — token lands in the config file):");
      console.log(`  { "mcpServers": { "hotelbyte": { "type": "http", "url": "${endpoint}",`);
      console.log(`      "headers": { "Authorization": "Bearer ${token}" } } } }`);
      console.log("");
      console.log("Treat the token like a password. Revoke: freeze/delete the API user in the portal.");
      console.log("The token is also stored in the CLI credential store, so `hbcli mcp serve` rides it.");
    });

  return mcp;
}
