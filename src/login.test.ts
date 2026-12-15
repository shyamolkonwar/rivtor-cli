import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseErrorBody } from "./api.js";
import { buildProgram } from "./cli.js";

const token = "rvt_0123456789abcdef0123456789abcdef";
const apiUrl = "http://127.0.0.1:12345";

describe("login authentication and diagnostics", () => {
  let dir: string;
  let out: string;
  let err: string;
  const request = vi.fn<typeof fetch>();

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "rivtor-login-test-"));
    vi.stubEnv("RIVTOR_CONFIG_DIR", dir);
    vi.stubEnv("RIVTOR_TOKEN", undefined);
    vi.stubEnv("RIVTOR_API_URL", apiUrl);
    vi.stubGlobal("fetch", request);
    request.mockReset();
    out = err = "";
    vi.spyOn(process.stdout, "write").mockImplementation((data) => ((out += String(data)), true));
    vi.spyOn(process.stderr, "write").mockImplementation((data) => ((err += String(data)), true));
  });

  afterEach(async () => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true });
  });

  async function login(...args: string[]) {
    await buildProgram("0.6.2").parseAsync(["node", "rivtor", "login", "--token", token, ...args]);
  }

  it("authenticates the exact token, stores it, and retains the success message", async () => {
    request.mockResolvedValueOnce(Response.json({ email: "fixture@example.invalid", plan: "pro" }));
    await login("--api-url", apiUrl);
    expect(request).toHaveBeenCalledOnce();
    const [url, init] = request.mock.calls[0];
    expect(url).toBe(`${apiUrl}/v1/me`);
    expect(new Headers(init?.headers).get("authorization") === `Bearer ${token}`).toBe(true);
    const saved = JSON.parse(await readFile(join(dir, "config.json"), "utf8"));
    expect(saved.token === token).toBe(true);
    expect(saved.apiUrl).toBe(apiUrl);
    expect(stripVTControlCharacters(out)).toContain("✓ Logged in as fixture@example.invalid (pro plan)");
    expect(out).toContain("token saved to");
    expect(out.includes(token)).toBe(false);
    expect(process.exitCode).toBe(0);
  });

  it("redacts reflected text before truncation and leaves unrelated diagnostics visible", async () => {
    request.mockResolvedValueOnce(new Response(`Denied ${"x".repeat(180)} ${token}`, { status: 403 }));
    await login();
    expect(err).toContain("Denied");
    expect(err.includes(token.slice(0, 12))).toBe(false);
    expect(process.exitCode).toBe(1);
    await expect(readFile(join(dir, "config.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("redacts reflected structured JSON including nested keys and Unicode-escaped values", async () => {
    const body = JSON.stringify({ error: {
      status: "needs_input", stage: "auth", code: "confirm", cause: `Received ${token}`,
      fix: `Replace ${token}`, details: { [token]: token },
    } }).replaceAll("rvt_", "\\u0072vt_");
    request.mockResolvedValueOnce(new Response(body, { status: 403 }));
    await login();
    expect(err.includes(token)).toBe(false);
    expect(err).toContain("Received [redacted]");
    expect(err).toContain("Replace [redacted]");
    expect(JSON.parse(JSON.stringify(parseErrorBody(403, body, "auth", (value) => value.replaceAll(token, "[redacted]"))))).toMatchObject({
      status: "needs_input", code: "confirm", cause: "Received [redacted]",
      fix: "Replace [redacted]", details: { "[redacted]": "[redacted]" },
    });
    expect(process.exitCode).toBe(2);
  });

  it("strips terminal controls and redacts a token interrupted by those controls", async () => {
    const disablePaste = "\x1b[?2004l";
    const decorated = token.slice(0, 8) + disablePaste + token.slice(8);
    request.mockResolvedValueOnce(Response.json({ message: `Rejected ${decorated}\x07` }, { status: 403 }));
    await login();
    expect(err).toContain("Rejected [redacted]");
    expect(err.includes(token) || err.includes(disablePaste) || err.includes("\x07")).toBe(false);
    expect(process.exitCode).toBe(1);
  });

  it("keeps authentication failure handling and rejects bad formats without API calls", async () => {
    request.mockResolvedValueOnce(Response.json({ message: token }, { status: 401 }));
    await login();
    expect(err).toContain("invalid, expired or revoked");
    expect(err.includes(token)).toBe(false);
    request.mockClear();
    await buildProgram("0.6.2").parseAsync(["node", "rivtor", "login", "--token", "bad"]);
    expect(request).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("continues using RIVTOR_TOKEN for environment-based authentication", async () => {
    vi.stubEnv("RIVTOR_TOKEN", token);
    request.mockResolvedValueOnce(Response.json({ email: "fixture@example.invalid" }));
    await buildProgram("0.6.2").parseAsync(["node", "rivtor", "whoami"]);
    expect(new Headers(request.mock.calls[0][1]?.headers).get("authorization") === `Bearer ${token}`).toBe(true);
    expect(out).toContain("token from RIVTOR_TOKEN");
  });
});
