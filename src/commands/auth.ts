import type { Command } from "commander";
import pc from "picocolors";
import { ApiClient, RivtorApiError } from "../api.js";
import { clearToken, configPath, normalizeApiUrl, readConfig, resolveConfig, writeConfig } from "../config.js";
import { DEFAULT_API_URL, EXIT, NOT_LOGGED_IN_MESSAGE, TOKENS_URL } from "../constants.js";
import { CliError, action, cliVersion, printJson } from "../context.js";
import { promptLogin } from "../login-prompt.js";
import { formatAgentError } from "../output.js";
import { ask } from "../prompt.js";

export function looksLikeToken(token: string): boolean {
  if (/\s/.test(token)) return false;
  if (token.startsWith("rvt_")) return token.length >= 12;
  return token.split(".").length === 3 && token.length > 40; // dashboard JWT
}

function tokenIssue(token: string): string | undefined {
  if (!token) return "No token given.";
  if (!looksLikeToken(token)) return `That doesn't look like a Rivtor API token (they start with "rvt_"). Create one at ${TOKENS_URL}.`;
}

export function describeMe(me: Record<string, unknown>): { email: string | null; plan: string | null } {
  const pick = (o: unknown, keys: string[]): string | null => {
    if (!o || typeof o !== "object") return null;
    for (const k of keys) {
      const v = (o as Record<string, unknown>)[k];
      if (typeof v === "string" && v) return v;
      if (v && typeof v === "object" && typeof (v as Record<string, unknown>).id === "string") return (v as Record<string, string>).id;
    }
    return null;
  };
  const email = pick(me, ["email"]) ?? pick(me.profile, ["email"]) ?? pick(me.user, ["email"]);
  const plan = pick(me, ["effectivePlan", "effective_plan", "plan"]) ?? pick(me.profile, ["effective_plan", "plan"]);
  return { email, plan };
}

async function authenticateLogin(token: string, overrideUrl?: string, signal?: AbortSignal) {
  const escaped = JSON.stringify(token).slice(1, -1);
  const mask = (text: string) => text.replaceAll(escaped, "[redacted]").replaceAll(token, "[redacted]");
  const redact = (text: string) => mask(mask(text)
    .replace(/(?:\x1b\]|\x9d)[\s\S]*?(?:\x07|\x1b\\|\x9c|$)|(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[\s\S]*?(?:\x1b\\|\x9c|$)/g, "")
    // End a CSI sequence at its final byte so adjacent token bytes survive until redaction.
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-~]/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ""));
  try {
    const resolved = await resolveConfig();
    const apiUrl = overrideUrl ? normalizeApiUrl(overrideUrl) : resolved.apiUrl;
    const client = new ApiClient({ apiUrl, token, userAgent: `rivtor-cli/${await cliVersion()}`, retries: signal ? 0 : undefined });
    const me = await client.me(redact, signal);
    return { token, apiUrl, me, redact };
  } catch (error) {
    if (error instanceof RivtorApiError) throw error;
    throw new CliError(redact(error instanceof Error ? error.message : String(error)));
  }
}

export function registerAuth(program: Command): void {
  program
    .command("login")
    .description("Save an API token (create one at rivtor.com/dashboard/tokens)")
    .option("--token <token>", "API token (rvt_...); omit to paste it interactively")
    .option("--api-url <url>", "API base URL (default https://api.rivtor.com)")
    .action(
      action(async (opts: { token?: string; apiUrl?: string }) => {
        const explicitToken = opts.token?.trim();
        let login: Awaited<ReturnType<typeof authenticateLogin>> | undefined;
        if (!explicitToken && process.stdin.isTTY) {
          process.stderr.write(`Create a token at ${pc.cyan(pc.underline(TOKENS_URL))} and paste it below.\n`);
          login = await promptLogin(async (token, signal) => {
            const issue = tokenIssue(token);
            if (issue) return { ok: false, issue };
            try {
              return { ok: true, value: await authenticateLogin(token, opts.apiUrl, signal) };
            } catch (error) {
              if (error instanceof RivtorApiError && error.status >= 400 && error.status < 500) {
                return { ok: false, issue: formatAgentError(error.agentError) };
              }
              throw error;
            }
          });
          if (!login) return EXIT.FAILED;
        } else {
          const token = explicitToken || await ask("");
          const issue = tokenIssue(token);
          if (issue) throw new CliError(issue);
          login = await authenticateLogin(token, opts.apiUrl);
        }

        const { token, apiUrl, me, redact } = login;
        try {
          const cfg = await readConfig();
          cfg.token = token;
          if (opts.apiUrl && apiUrl !== DEFAULT_API_URL) cfg.apiUrl = apiUrl;
          const path = await writeConfig(cfg);
          const { email, plan } = describeMe(me);
          process.stdout.write(`${pc.green("✓")} Logged in${email ? ` as ${pc.bold(redact(email))}` : ""}${plan ? pc.dim(` (${redact(plan)} plan)`) : ""}\n`);
          process.stdout.write(pc.dim(`  token saved to ${redact(path)}\n`));
        } catch (error) {
          throw new CliError(redact(error instanceof Error ? error.message : String(error)));
        }
      }),
    );

  program
    .command("logout")
    .description("Remove the saved API token")
    .action(
      action(async () => {
        const removed = await clearToken();
        process.stdout.write(removed ? `${pc.green("✓")} Logged out\n` : "Not logged in.\n");
        if (process.env.RIVTOR_TOKEN) process.stderr.write(pc.yellow("  RIVTOR_TOKEN is still set in your environment.\n"));
      }),
    );

  program
    .command("whoami")
    .description("Show the logged-in account")
    .option("--json", "print JSON")
    .action(
      action(async (opts: { json?: boolean }) => {
        const cfg = await resolveConfig();
        if (!cfg.token) {
          if (opts.json) printJson({ loggedIn: false, apiUrl: cfg.apiUrl });
          else process.stderr.write(NOT_LOGGED_IN_MESSAGE + "\n");
          return EXIT.FAILED;
        }
        const client = new ApiClient({ apiUrl: cfg.apiUrl, token: cfg.token, userAgent: `rivtor-cli/${await cliVersion()}` });
        const me = await client.me();
        if (opts.json) return printJson(me);
        const { email, plan } = describeMe(me);
        process.stdout.write(`${pc.bold(email ?? "(unknown email)")}${plan ? `  ${pc.dim(`${plan} plan`)}` : ""}\n`);
        process.stdout.write(pc.dim(`  api ${cfg.apiUrl} · token from ${cfg.tokenSource === "env" ? "RIVTOR_TOKEN" : configPath()}\n`));
      }),
    );
}
