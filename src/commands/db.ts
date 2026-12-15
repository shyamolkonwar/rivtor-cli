import type { Command } from "commander";
import { openAsBlob } from "node:fs";
import { open, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import pc from "picocolors";
import { RivtorApiError } from "../api.js";
import { CliError, action, cliVersion, getClient, printJson, projectSlug } from "../context.js";
import { EXIT } from "../constants.js";
import { ask } from "../prompt.js";
import { downloadTo } from "../mcp.js";
import { formatBytes, table } from "../output.js";
import { DEFAULT_DB_PORT, localConnectionString, startDbTunnel, webSocketAvailable } from "../tunnel.js";

function cell(v: unknown): string {
  if (v === null || v === undefined) return pc.dim("null");
  if (typeof v === "object") return JSON.stringify(v);
  const s = String(v);
  return s.length > 60 ? s.slice(0, 57) + "…" : s;
}

export function registerDb(program: Command): void {
  const db = program.command("db").description("Query, connect to, tunnel to, export or restore the project's Postgres");

  db
    .command("query")
    .description('Run read-only SQL: rivtor db query "select * from users limit 5"')
    .argument("<sql>", "SQL statement")
    .option("-p, --project <slug>", "project slug")
    .option("--json", "print JSON")
    .action(
      action(async (sql: string, opts: { project?: string; json?: boolean }) => {
        const res = (await (await getClient()).dbQuery(await projectSlug(opts.project), sql)) as Record<string, unknown>;
        if (opts.json) return printJson(res);
        const rows = (Array.isArray(res?.rows) ? res.rows : Array.isArray(res) ? res : []) as unknown[];
        if (rows.length === 0) {
          process.stdout.write(pc.dim("(0 rows)\n"));
          return;
        }
        let cols: string[] = [];
        if (Array.isArray(res.fields)) cols = (res.fields as Array<{ name?: string } | string>).map((f) => (typeof f === "string" ? f : String(f.name)));
        else if (Array.isArray(res.columns)) cols = (res.columns as Array<{ name?: string } | string>).map((f) => (typeof f === "string" ? f : String(f.name)));
        else if (rows[0] && typeof rows[0] === "object" && !Array.isArray(rows[0])) cols = Object.keys(rows[0] as object);
        const body = rows.map((r) => (Array.isArray(r) ? r.map(cell) : cols.map((c) => cell((r as Record<string, unknown>)[c]))));
        process.stdout.write(table([cols.map((c) => pc.bold(c)), ...body], "") + "\n");
        process.stdout.write(pc.dim(`(${rows.length} row${rows.length === 1 ? "" : "s"}${res.truncated ? ", truncated" : ""})\n`));
      }),
    );

  db
    .command("url")
    .description("Create a temporary connection string (valid ~1h)")
    .option("-p, --project <slug>", "project slug")
    .option("--json", "print JSON")
    .action(
      action(async (opts: { project?: string; json?: boolean }) => {
        const res = (await (await getClient()).dbConnection(await projectSlug(opts.project))) as Record<string, unknown>;
        if (opts.json) return printJson(res);
        const conn = res?.url ?? res?.connectionString ?? res?.connection_string ?? res?.databaseUrl;
        if (typeof conn !== "string") throw new CliError("The API did not return a connection string.");
        process.stdout.write(conn + "\n");
        const exp = res.expiresAt ?? res.expires_at;
        if (exp) process.stderr.write(pc.dim(`expires ${String(exp)}\n`));
      }),
    );

  db
    .command("export")
    .description("Download a pg_dump (custom format)")
    .requiredOption("-o, --output <file>", "output file, e.g. backup.dump")
    .option("-p, --project <slug>", "project slug")
    .option("--json", "print JSON")
    .action(
      action(async (opts: { output: string; project?: string; json?: boolean }) => {
        const slug = await projectSlug(opts.project);
        const out = resolve(opts.output);
        const bytes = await downloadTo(await (await getClient()).dbExport(slug), out);
        if (opts.json) return printJson({ project: slug, path: out, bytes });
        process.stdout.write(`${pc.green("✓")} Exported ${pc.bold(slug)} to ${out} ${pc.dim(`(${formatBytes(bytes)})`)}\n`);
        process.stdout.write(pc.dim(`  restore with: pg_restore --no-owner -d <database-url> ${opts.output}\n`));
      }),
    );

  db
    .command("snapshots")
    .description("List the snapshots taken before migrations (restore one with db restore)")
    .option("-p, --project <slug>", "project slug")
    .option("--json", "print JSON")
    .action(
      action(async (opts: { project?: string; json?: boolean }) => {
        const res = (await (await getClient()).dbSnapshots(await projectSlug(opts.project))) as { snapshots?: Array<Record<string, unknown>> };
        if (opts.json) return printJson(res);
        const rows = res?.snapshots ?? [];
        if (!rows.length) {
          process.stdout.write(pc.dim("(no snapshots yet: one is taken before every migration)\n"));
          return;
        }
        process.stdout.write(
          table([
            ["id", "taken", "kind", "size"].map((c) => pc.bold(c)),
            ...rows.map((s) => [String(s.id), String(s.takenAt), s.restorable ? String(s.kind) : pc.dim(`${String(s.kind)} (not restorable here)`), formatBytes(Number(s.sizeBytes) || 0)]),
          ], "") + "\n",
        );
      }),
    );

  db
    .command("restore")
    .description("Overwrite the database with a snapshot (asks the user to approve first)")
    .option("-s, --snapshot <id>", "snapshot id from rivtor db snapshots")
    .option("--at <timestamp>", "restore the newest snapshot taken at or before this ISO time")
    .option("--approval-token <token>", "token shown on the approval page")
    .option("-p, --project <slug>", "project slug")
    .option("--json", "print JSON")
    .action(
      action(async (opts: { snapshot?: string; at?: string; approvalToken?: string; project?: string; json?: boolean }) => {
        if (!opts.snapshot && !opts.at) throw new CliError("Pass --snapshot <id> or --at <timestamp> (list them with rivtor db snapshots).");
        const slug = await projectSlug(opts.project);
        const res = (await (await getClient()).dbRestore(slug, { snapshotId: opts.snapshot, timestamp: opts.at, approvalToken: opts.approvalToken })) as Record<string, unknown>;
        if (opts.json) return printJson(res);
        const snap = (res.restored ?? {}) as Record<string, unknown>;
        // `completed`: a standby has the restore. Anything else (pending_replication, unconfirmed) is applied but not yet durable.
        const mark = res.status && res.status !== "completed" ? pc.yellow("!") : pc.green("✓");
        const suffix = res.status && res.status !== "completed" ? " (applied; replication not confirmed yet)" : "";
        process.stdout.write(`${mark} Restored ${pc.bold(slug)} to snapshot ${pc.bold(String(snap.id))} ${pc.dim(`(${String(snap.takenAt)})`)}${suffix}\n`);
        if (res.note) process.stdout.write(pc.dim(`  ${String(res.note)}\n`));
      }),
    );

  db
    .command("import")
    .description("Replace the project database with a pg_dump custom archive")
    .argument("[file]", "a pg_dump file in custom format (pg_dump -Fc)")
    .option("-p, --project <slug>", "project slug")
    .option("--resume <id>", "finish an earlier upload (its import id) instead of uploading again")
    .option("--approval-token <token>", "code shown on the approval page")
    .option("--json", "print JSON")
    .option("--acknowledge-no-undo", "confirm irreversible import on a plan without backups")
    .action(
      action(async (file: string | undefined, opts: { project?: string; resume?: string; approvalToken?: string; acknowledgeNoUndo?: boolean; json?: boolean }) => {
        const slug = await projectSlug(opts.project);
        const client = await getClient();
        const say = (line: string) => {
          if (!opts.json) process.stderr.write(line + "\n");
        };
        let id = opts.resume;
        let approvalUrl: string | undefined;
        if (!id) {
          if (!file) throw new CliError("Pass the dump file: rivtor db import data.dump");
          const path = resolve(file);
          const info = await stat(path).catch(() => null);
          if (!info?.isFile()) throw new CliError(`No file at ${path}.`);
          const kind = await localDumpKind(path);
          if (kind !== "dump")
            throw new CliError(
              `${basename(path)} is ${kind === "sql" ? "a plain SQL file" : "not a pg_dump custom archive"}. Make one Rivtor can load with:\n  pg_dump -Fc --no-owner --no-acl <your-database-url> -f data.dump`,
            );
          say(pc.dim(`Uploading ${basename(path)} (${formatBytes(info.size)})…`));
          try {
            await client.dbImportUpload(slug, await openAsBlob(path), basename(path));
            throw new CliError("The API did not ask for approval; nothing was imported.");
          } catch (err) {
            if (!(err instanceof RivtorApiError) || err.agentError.status !== "needs_approval") throw err;
            const details = err.agentError.approval?.details as { import?: { id?: string } } | undefined;
            id = details?.import?.id;
            approvalUrl = err.agentError.approval?.url;
            if (!id) throw err;
          }
        }
        let token = opts.approvalToken;
        if (!token) {
          if (!process.stdin.isTTY || opts.json) {
            if (opts.json) return printJson({ project: slug, import: { id, status: "pending_approval" }, approvalUrl });
            throw new CliError(
              `Approve the import${approvalUrl ? ` at ${approvalUrl}` : ""}, then run:\n  rivtor db import -p ${slug} --resume ${id} --approval-token <code>`,
            );
          }
          say("");
          say(`${pc.yellow("!")} This replaces everything in ${pc.bold(slug)}'s database. Review the undo terms on the approval page.`);
          if (approvalUrl) say(`  1. Open ${pc.underline(approvalUrl)} and click Approve.`);
          token = await ask("  2. Paste the code it shows: ");
          if (!token) throw new CliError(`Nothing imported. Finish later with: rivtor db import -p ${slug} --resume ${id} --approval-token <code>`);
        }
        let res = ((await client.dbImportApply(slug, id!, token, opts.acknowledgeNoUndo)) as { import: ImportView }).import;
        say(pc.dim("Importing… (this can take a few minutes for a big file)"));
        for (let i = 0; res.status === "running" || res.status === "pending_approval"; i++) {
          if (res.status === "pending_approval") throw new CliError("That code did not match this upload. Approve it again and paste the new code.");
          await new Promise((r) => setTimeout(r, Math.min(2000 + i * 500, 10_000)));
          res = ((await client.dbImportStatus(slug, id!)) as { import: ImportView }).import;
        }
        if (opts.json) {
          printJson({ project: slug, import: res });
          return res.status === "done" ? EXIT.OK : EXIT.FAILED;
        }
        if (res.status === "needs_reconciliation") throw new CliError(res.error ?? "The import needs operator reconciliation. Do not retry.");
        if (res.status === "failed") throw new CliError(`Import failed: ${res.error ?? "unknown error"}`);
        process.stdout.write(`${pc.green("✓")} Imported into ${pc.bold(slug)} ${pc.dim(`(${formatBytes(res.bytes)})`)}\n`);
        if (res.undoSnapshotId) process.stdout.write(pc.dim(`  undo with: rivtor db restore -p ${slug} --snapshot ${res.undoSnapshotId}\n`));
        if (res.restarted === false) process.stdout.write(pc.yellow(`  ! Your app did not restart. Run rivtor deploy to restart it.\n`));
      }),
    );

  db
    .command("connect")
    .description(`Open an authenticated tunnel to the project's Postgres on localhost (default port ${DEFAULT_DB_PORT})`)
    .option("-p, --project <slug>", "project slug")
    .option("--port <port>", "local port", String(DEFAULT_DB_PORT))
    .option("--json", "print JSON, then keep the tunnel open")
    .action(
      action(async (opts: { project?: string; port: string; json?: boolean }) => {
        if (!webSocketAvailable()) throw new CliError(`rivtor db connect needs Node.js 22 or newer (you have ${process.versions.node}).`);
        const port = Number(opts.port);
        if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new CliError("--port must be 1024-65535.");
        const slug = await projectSlug(opts.project);
        const client = await getClient();
        // Also checks the token, its scope and the project before anything listens.
        const res = (await client.dbConnection(slug)) as Record<string, unknown>;
        const conn = res?.url ?? res?.connectionString;
        if (typeof conn !== "string") throw new CliError("The API did not return a connection string.");
        const local = localConnectionString(conn, port);
        const server = await startDbTunnel({
          apiUrl: client.apiUrl,
          token: client.token!,
          slug,
          port,
          userAgent: `rivtor-cli/${await cliVersion()} node/${process.versions.node}`,
          onError: (m) => process.stderr.write(pc.red(`✗ ${m}\n`)),
        }).catch((err: NodeJS.ErrnoException) => {
          throw new CliError(err.code === "EADDRINUSE" ? `Port ${port} is in use (another \`rivtor db connect\`?). Pick another with --port.` : err.message);
        });
        if (opts.json) printJson({ project: slug, host: "localhost", port, url: local, expiresAt: res.expiresAt ?? null });
        else {
          process.stdout.write(`${pc.green("✓")} Tunnel to ${pc.bold(slug)}'s Postgres on ${pc.bold(`localhost:${port}`)}\n`);
          process.stdout.write(`  ${local}\n`);
          process.stdout.write(pc.dim(`  temporary login${res.expiresAt ? `, expires ${String(res.expiresAt)}` : ""}; \`rivtor env pull\` writes one into your env file. Ctrl+C to stop.\n`));
        }
        await new Promise<void>((done) => {
          const stop = () => server.close(() => done());
          process.once("SIGINT", stop);
          process.once("SIGTERM", stop);
        });
      }),
    );
}

interface ImportView {
  id: string;
  status: "pending_approval" | "running" | "done" | "failed" | "needs_reconciliation";
  bytes: number;
  undoSnapshotId?: string | null;
  restarted?: boolean;
  error?: string;
}

/** Checks the pg_dump custom archive signature before upload. */
export async function localDumpKind(path: string): Promise<"dump" | "sql" | "other"> {
  const fh = await open(path, "r");
  try {
    const buf = Buffer.alloc(4096);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const head = buf.subarray(0, bytesRead);
    if (head.subarray(0, 5).toString("latin1") === "PGDMP") return "dump";
    if (/^(--|SET |CREATE |BEGIN|\\connect|SELECT )/m.test(head.toString("utf8"))) return "sql";
    return "other";
  } finally {
    await fh.close();
  }
}
