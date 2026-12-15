import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { buildProgram } from "../cli.js";
import { EXIT } from "../constants.js";
import { json, mockFetch } from "../test/helpers.js";
import { localDumpKind } from "./db.js";

it("checks a file is a pg_dump before uploading it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rivtor-dbimport-"));
  const custom = join(dir, "a.dump");
  await writeFile(custom, Buffer.concat([Buffer.from("PGDMP"), Buffer.alloc(100)]));
  const tar = join(dir, "a.tar");
  const t = Buffer.alloc(1024);
  t.write("ustar", 257, "latin1");
  await writeFile(tar, t);
  const sql = join(dir, "a.sql");
  await writeFile(sql, "--\n-- PostgreSQL database dump\n--\nSET statement_timeout = 0;\n");
  const png = join(dir, "a.png");
  await writeFile(png, Buffer.from("\x89PNG\r\n\x1a\n"));
  expect(await localDumpKind(custom)).toBe("dump");
  expect(await localDumpKind(tar)).toBe("other");
  expect(await localDumpKind(sql)).toBe("sql");
  expect(await localDumpKind(png)).toBe("other");
});

it.each(["done", "failed", "needs_reconciliation"])("reports JSON %s with the corresponding exit status", async (status) => {
  const savedExit = process.exitCode;
  vi.stubEnv("RIVTOR_CONFIG_DIR", await mkdtemp(join(tmpdir(), "rivtor-dbimport-config-")));
  vi.stubEnv("RIVTOR_TOKEN", "fixture-token");
  vi.stubEnv("RIVTOR_API_URL", "https://api.test");
  const response = { project: "shop", import: { id: "import-id", status } };
  vi.stubGlobal("fetch", mockFetch(() => json(response)).fetch);
  let output = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { output += String(chunk); return true; });
  try {
    await buildProgram("test").exitOverride().parseAsync(["node", "rivtor", "db", "import", "-p", "shop", "--resume", "import-id", "--approval-token", "test", "--json"]);
    expect(JSON.parse(output)).toEqual(response);
    expect(process.exitCode).toBe(status === "done" ? EXIT.OK : EXIT.FAILED);
  } finally {
    process.exitCode = savedExit;
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }
});
