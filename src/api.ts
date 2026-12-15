import type { AgentError, DeployResult } from "./shared.js";
import { NOT_LOGGED_IN_MESSAGE, TOKENS_URL } from "./constants.js";
import type { EnvExport } from "./envpull.js";

type Stage = AgentError["stage"];
export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

/** Every failure surfaced by the CLI/MCP carries an AgentError, same shape as the API's. */
export class RivtorApiError extends Error {
  readonly status: number;
  readonly agentError: AgentError;
  constructor(status: number, agentError: AgentError) {
    super(agentError.cause);
    this.name = "RivtorApiError";
    this.status = status;
    this.agentError = agentError;
  }
}

export function notLoggedInError(): RivtorApiError {
  return new RivtorApiError(401, {
    status: "failed",
    stage: "auth",
    code: "not_logged_in",
    cause: NOT_LOGGED_IN_MESSAGE,
    fix: `Run \`rivtor login\` with a token from ${TOKENS_URL}, or set the RIVTOR_TOKEN environment variable.`,
    retryable: false,
  });
}

function isAgentError(v: unknown): v is AgentError {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return typeof o.code === "string" && typeof o.cause === "string" && typeof o.fix === "string";
}

function httpReason(status: number): string {
  const map: Record<number, string> = {
    400: "Bad Request", 401: "Unauthorized", 402: "Payment Required", 403: "Forbidden",
    404: "Not Found", 409: "Conflict", 413: "Payload Too Large", 422: "Unprocessable Entity",
    429: "Too Many Requests", 500: "Internal Server Error", 502: "Bad Gateway",
    503: "Service Unavailable", 504: "Gateway Timeout",
  };
  return map[status] ?? "Error";
}

/**
 * Turns an error response into an AgentError. Accepts an AgentError body, `{ error: AgentError }`,
 * `{ error: "msg" }`/`{ message: "msg" }` or non-JSON bodies (proxies, gateways).
 */
export function parseErrorBody(status: number, bodyText: string, stage: Stage, redact?: (text: string) => string): AgentError {
  let parsed: unknown;
  try {
    parsed = bodyText ? JSON.parse(bodyText, redact && ((_key, value: unknown) => {
      if (typeof value === "string") return redact(value);
      if (value && typeof value === "object" && !Array.isArray(value)) {
        return Object.fromEntries(Object.entries(value).map(([name, entry]) => [redact(name), entry]));
      }
      return value;
    })) : undefined;
  } catch {
    parsed = undefined;
  }
  if (isAgentError(parsed)) return { ...parsed, status: parsed.status ?? "failed", stage: parsed.stage ?? stage };
  if (parsed && typeof parsed === "object") {
    const o = parsed as Record<string, unknown>;
    if (isAgentError(o.error)) return { ...o.error, stage: o.error.stage ?? stage };
  }

  if (status === 401) {
    return {
      status: "failed",
      stage: "auth",
      code: "unauthorized",
      cause: "Not logged in or the API token is invalid, expired or revoked.",
      fix: `Run \`rivtor login\` with a new token from ${TOKENS_URL} (or update RIVTOR_TOKEN).`,
      retryable: false,
    };
  }

  let message: string | undefined;
  if (parsed && typeof parsed === "object") {
    const o = parsed as Record<string, unknown>;
    if (typeof o.message === "string") message = o.message;
    else if (typeof o.error === "string") message = o.error;
  }
  const safeBody = redact ? (parsed === undefined ? redact(bodyText) : JSON.stringify(parsed)) : bodyText;
  const snippet = safeBody.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
  const retryable = status >= 500 || status === 429;
  return {
    status: "failed",
    stage,
    code: status === 403 ? "forbidden" : status === 404 ? "not_found" : status === 429 ? "rate_limited" : `http_${status}`,
    cause: message ?? `Rivtor API returned ${status} ${httpReason(status)}${snippet && !message ? `: ${snippet}` : ""}`,
    fix: retryable
      ? "This is a temporary server-side problem. Wait a few seconds, then retry the same command."
      : status === 404
        ? "Check the project slug (`rivtor projects` lists yours), then retry."
        : "Check the arguments of the request, then retry.",
    retryable,
  };
}

export interface ApiClientOptions {
  apiUrl: string;
  token: string | null;
  fetch?: FetchLike;
  userAgent?: string;
  /** Extra attempts when the API is briefly unavailable (a release restarts it). Default 5. */
  retries?: number;
  sleep?: (ms: number) => Promise<void>;
}

interface RequestOptions {
  query?: Record<string, string | number | boolean | undefined | null>;
  json?: unknown;
  form?: FormData;
  stage?: Stage;
  /** return the raw Response (for streaming downloads) */
  raw?: boolean;
  signal?: AbortSignal;
  /** allow calling without a token (healthz) */
  anonymous?: boolean;
  redactError?: (text: string) => string;
}

export class ApiClient {
  readonly apiUrl: string;
  readonly token: string | null;
  private readonly fetchImpl: FetchLike;
  private readonly userAgent: string;

  constructor(opts: ApiClientOptions) {
    this.apiUrl = opts.apiUrl.replace(/\/+$/, "");
    this.token = opts.token;
    this.fetchImpl = opts.fetch ?? ((input, init) => fetch(input, init));
    this.userAgent = opts.userAgent ?? "rivtor-cli";
    this.retries = opts.retries ?? 5;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }
  private readonly retries: number;
  private readonly sleep: (ms: number) => Promise<void>;

  get loggedIn(): boolean {
    return Boolean(this.token);
  }

  buildUrl(path: string, query?: RequestOptions["query"]): string {
    const url = new URL(this.apiUrl + path);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
    }
    return url.toString();
  }

  async request<T = unknown>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
    const stage: Stage = opts.stage ?? "return";
    if (!this.token && !opts.anonymous) throw notLoggedInError();
    const headers: Record<string, string> = { "user-agent": this.userAgent, accept: "application/json" };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    let body: BodyInit | undefined;
    if (opts.form) body = opts.form;
    else if (opts.json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(opts.json);
    }

    // A Rivtor release restarts the API for a few seconds (502/503 from the edge). Retry those, and
    // refused connections, with backoff. A POST is retried only when it cannot have reached the API
    // (502/503/refused), never after a 504 that may have been processed.
    const idempotent = method === "GET" || method === "HEAD" || method === "PUT" || method === "DELETE";
    let res: Response | undefined;
    let lastErr: unknown = null;
    for (let attempt = 0; ; attempt++) {
      res = undefined;
      lastErr = null;
      try {
        res = await this.fetchImpl(this.buildUrl(path, opts.query), { method, headers, body, signal: opts.signal });
      } catch (err) {
        if ((err as Error)?.name === "AbortError") throw err;
        lastErr = err;
      }
      const code = (lastErr as Error & { cause?: { code?: string } } | null)?.cause?.code;
      const transient = res
        ? res.status === 502 || res.status === 503 || (idempotent && res.status === 504)
        : code === "ECONNREFUSED" || (idempotent && (code === "ECONNRESET" || code === "ETIMEDOUT"));
      if (!transient || attempt >= this.retries || opts.signal?.aborted) break;
      if (res) await res.text().catch(() => "");
      await this.sleep(Math.min(8000, 1000 * 2 ** attempt));
    }
    if (!res) {
      const err = lastErr;
      const reason = (err as Error & { cause?: { code?: string; message?: string } })?.cause?.code
        ?? (err as Error)?.message ?? String(err);
      const cause = `Could not reach the Rivtor API at ${this.apiUrl} (${reason}).`;
      throw new RivtorApiError(0, {
        status: "failed",
        stage,
        code: "network_error",
        cause: opts.redactError ? opts.redactError(cause) : cause,
        fix: "Check your internet connection (and RIVTOR_API_URL if you set it), then retry.",
        retryable: true,
      });
    }

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new RivtorApiError(res.status, parseErrorBody(res.status, text, stage, opts.redactError));
    }
    if (opts.raw) return res as unknown as T;
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new RivtorApiError(res.status, {
        status: "failed",
        stage,
        code: "bad_response",
        cause: `Rivtor API returned a non-JSON response for ${method} ${path}.`,
        fix: "Retry in a moment; if it persists, check RIVTOR_API_URL points at the Rivtor API.",
        retryable: true,
      });
    }
  }

  // ---- endpoints -------------------------------------------------------------------------

  me(redactError?: (text: string) => string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.request("GET", "/v1/me", { stage: "auth", redactError, signal });
  }

  listProjects(): Promise<unknown> {
    return this.request("GET", "/v1/projects");
  }

  getProject(slug: string): Promise<Record<string, unknown>> {
    return this.request("GET", `/v1/projects/${enc(slug)}`);
  }

  createDeployment(
    slug: string,
    input: { source: Blob; dryRun: boolean; wait: boolean; env?: Record<string, string>; clean?: boolean; verify?: boolean; approvalToken?: string },
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const form = new FormData();
    form.set("dry_run", String(input.dryRun));
    form.set("wait", String(input.wait));
    if (input.clean) form.set("clean", "true");
    if (input.verify !== undefined) form.set("verify", String(input.verify));
    if (input.approvalToken) form.set("approval_token", input.approvalToken);
    if (input.env && Object.keys(input.env).length > 0) form.set("env", JSON.stringify(input.env));
    form.set("source", input.source, "source.tar.gz");
    return this.request("POST", `/v1/projects/${enc(slug)}/deployments`, { form, stage: "upload", signal });
  }

  /** Incremental upload step 1: send path -> sha256 for every file; returns the hashes the server lacks. */
  uploadManifest(slug: string, manifest: unknown): Promise<Record<string, unknown>> {
    return this.request("POST", `/v1/projects/${enc(slug)}/uploads/manifest`, { json: manifest, stage: "upload" });
  }

  /** Deploy an uploaded manifest; `blobs` (tar.gz of the missing files, named by hash) rides along. */
  createManifestDeployment(
    slug: string,
    input: { manifestId: string; blobs?: Blob; dryRun: boolean; wait: boolean; env?: Record<string, string>; clean?: boolean; verify?: boolean; approvalToken?: string },
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const path = `/v1/projects/${enc(slug)}/deployments`;
    if (!input.blobs) {
      return this.request("POST", path, {
        json: {
          manifest: input.manifestId,
          dry_run: input.dryRun,
          wait: input.wait,
          ...(input.clean ? { clean: true } : {}),
          ...(input.verify !== undefined ? { verify: input.verify } : {}),
          ...(input.approvalToken ? { approval_token: input.approvalToken } : {}),
          ...(input.env && Object.keys(input.env).length > 0 ? { env: input.env } : {}),
        },
        stage: "upload",
        signal,
      });
    }
    const form = new FormData();
    form.set("manifest", input.manifestId);
    form.set("dry_run", String(input.dryRun));
    form.set("wait", String(input.wait));
    if (input.clean) form.set("clean", "true");
    if (input.verify !== undefined) form.set("verify", String(input.verify));
    if (input.approvalToken) form.set("approval_token", input.approvalToken);
    if (input.env && Object.keys(input.env).length > 0) form.set("env", JSON.stringify(input.env));
    form.set("blobs", input.blobs, "blobs.tar.gz");
    return this.request("POST", path, { form, stage: "upload", signal });
  }

  /** `waitS` > 0 long-polls: the API answers as soon as the deployment finishes (or after waitS). */
  getDeployment(id: string, waitS?: number): Promise<Record<string, unknown>> {
    return this.request("GET", `/v1/deployments/${enc(id)}`, waitS ? { query: { wait: waitS } } : {});
  }

  getDeploymentLogs(id: string, after?: string | number | null): Promise<unknown> {
    return this.request("GET", `/v1/deployments/${enc(id)}/logs`, { query: { after: after ?? undefined } });
  }

  projectLogs(slug: string, q: { service?: string; since?: string; level?: string; limit?: number; summary?: boolean }): Promise<unknown> {
    return this.request("GET", `/v1/projects/${enc(slug)}/logs`, {
      query: { service: q.service, since: q.since, level: q.level, limit: q.limit, summary: q.summary === undefined ? undefined : q.summary ? 1 : 0 },
    });
  }

  envList(slug: string): Promise<unknown> {
    return this.request("GET", `/v1/projects/${enc(slug)}/env`, { stage: "env" });
  }

  envSet(slug: string, vars: Record<string, string>, service?: string): Promise<unknown> {
    return this.request("PUT", `/v1/projects/${enc(slug)}/env`, { json: { vars, service }, stage: "env" });
  }

  envRemove(slug: string, keys: string[], service?: string): Promise<unknown> {
    return this.request("DELETE", `/v1/projects/${enc(slug)}/env`, { json: { keys, service }, stage: "env" });
  }

  rollback(slug: string, releaseId?: string): Promise<unknown> {
    return this.request("POST", `/v1/projects/${enc(slug)}/rollback`, { json: releaseId ? { release_id: releaseId } : {}, stage: "rollback" });
  }

  dbQuery(slug: string, sql: string): Promise<unknown> {
    return this.request("POST", `/v1/projects/${enc(slug)}/db/query`, { json: { sql }, stage: "db" });
  }

  dbConnection(slug: string): Promise<unknown> {
    return this.request("POST", `/v1/projects/${enc(slug)}/db/connection`, { json: {}, stage: "db" });
  }

  dbSnapshots(slug: string): Promise<unknown> {
    return this.request("GET", `/v1/projects/${enc(slug)}/db/snapshots`, { stage: "db" });
  }

  /** Overwrites the database with a snapshot; the first call returns needs_approval (HTTP 409). */
  dbRestore(slug: string, input: { snapshotId?: string; timestamp?: string; approvalToken?: string }): Promise<unknown> {
    return this.request("POST", `/v1/projects/${enc(slug)}/db/restore`, {
      json: {
        ...(input.snapshotId ? { snapshot_id: input.snapshotId } : {}),
        ...(input.timestamp ? { timestamp: input.timestamp } : {}),
        ...(input.approvalToken ? { approval_token: input.approvalToken } : {}),
      },
      stage: "db",
    });
  }

  /** `db import` step 1: uploads a pg_dump file; answers needs_approval (HTTP 409) with the import id in approval.details. */
  dbImportUpload(slug: string, file: Blob, filename: string): Promise<unknown> {
    const form = new FormData();
    form.set("file", file, filename);
    return this.request("POST", `/v1/projects/${enc(slug)}/db/import`, { form, stage: "db" });
  }

  /** `db import` step 2: starts the approved import in the background. */
  dbImportApply(slug: string, importId: string, approvalToken: string, acknowledgeNoUndo = false): Promise<unknown> {
    return this.request("POST", `/v1/projects/${enc(slug)}/db/import/${enc(importId)}`, { json: { approval_token: approvalToken, acknowledge_no_undo: acknowledgeNoUndo }, stage: "db" });
  }

  /** `db import` step 3: fetch the current operation status. */
  dbImportStatus(slug: string, importId: string): Promise<unknown> {
    return this.request("GET", `/v1/projects/${enc(slug)}/db/import/${enc(importId)}`, { stage: "db" });
  }

  dbExport(slug: string): Promise<Response> {
    return this.request<Response>("GET", `/v1/projects/${enc(slug)}/db/export`, { raw: true, stage: "db" });
  }

  domainAdd(slug: string, hostname: string, service?: string): Promise<unknown> {
    return this.request("POST", `/v1/projects/${enc(slug)}/domains`, { json: { hostname, service }, stage: "domain" });
  }

  /** Dashboard-style confirm token, or (API keys) the one-time approval token from the approval page. */
  destroy(slug: string, confirmToken?: string, approvalToken?: string): Promise<Record<string, unknown>> {
    return this.request("DELETE", `/v1/projects/${enc(slug)}`, { query: { confirm: confirmToken }, ...(approvalToken ? { json: { approval_token: approvalToken } } : {}) });
  }

  /** Decrypted env vars for `rivtor env pull` (write them to a file; never print them). */
  envExport(slug: string, opts: { set: "local" | "production"; includeSecrets?: boolean; service?: string; port?: number }): Promise<EnvExport> {
    return this.request("GET", `/v1/projects/${enc(slug)}/env/export`, {
      query: { set: opts.set, include_secrets: opts.includeSecrets ? 1 : undefined, service: opts.service, port: opts.port },
      stage: "env",
    });
  }

  projectAudit(slug: string, limit?: number): Promise<unknown> {
    return this.request("GET", `/v1/projects/${enc(slug)}/audit`, { query: { limit } });
  }

  checkout(input: { plan: string; interval?: string; seats?: number }): Promise<Record<string, unknown>> {
    return this.request("POST", "/v1/billing/checkout", { json: input, stage: "limits" });
  }
}

function enc(s: string): string {
  return encodeURIComponent(s);
}

// ---- response normalisation (the API is evolving; be liberal in what we accept) ----------

/**
 * A change to an existing subscription (`kind: "update"`) is applied only when the API sends the
 * user back to the dashboard billing page. Any other URL is a payment page: the plan switches after
 * that payment succeeds, whatever `message` says.
 */
export function planChangeAwaitsPayment(res: Record<string, unknown>): boolean {
  if (res.kind !== "update" || typeof res.url !== "string" || !res.url) return false;
  try {
    // Segment check, not a prefix: WEB_PUBLIC_URL may carry a path prefix in self-hosted setups.
    return !new URL(res.url).pathname.includes("/dashboard/billing");
  } catch {
    return true;
  }
}

/** The checkout response, with `applied: false` and an honest `message` while a plan change awaits payment. */
export function describeCheckout(res: Record<string, unknown>, plan: string): Record<string, unknown> {
  if (!planChangeAwaitsPayment(res)) return res;
  return { ...res, applied: false, message: `Not switched yet: the plan changes to ${plan} only after the payment at this link succeeds.` };
}

const TERMINAL = new Set(["live", "failed", "needs_input", "needs_approval", "cancelled", "canceled", "error"]);

export interface NormalizedDeployment {
  id: string;
  status: string;
  stage: string | null;
  terminal: boolean;
  result: DeployResult | null;
}

export function looksLikeDeployResult(v: unknown): v is DeployResult {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.status === "string" &&
    ["live", "failed", "needs_input", "needs_approval"].includes(o.status) &&
    (typeof o.deploymentId === "string" || "urls" in o || "error" in o)
  );
}

export function extractDeploymentId(raw: unknown): string | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  for (const key of ["deploymentId", "deployment_id", "id"]) {
    if (typeof o[key] === "string" && o[key]) return o[key] as string;
  }
  if (o.deployment && typeof o.deployment === "object") return extractDeploymentId(o.deployment);
  return null;
}

export function normalizeDeployment(raw: unknown, fallbackId: string): NormalizedDeployment {
  const outer = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const d = (outer.deployment && typeof outer.deployment === "object" ? outer.deployment : outer) as Record<string, unknown>;
  const id = extractDeploymentId(d) ?? fallbackId;
  const status = typeof d.status === "string" ? d.status : "pending";
  let result: DeployResult | null = null;
  for (const cand of [outer.result, d.result]) {
    if (looksLikeDeployResult(cand)) {
      result = cand;
      break;
    }
  }
  if (!result && looksLikeDeployResult(d) && "urls" in d) result = d as unknown as DeployResult;
  const stageField = typeof d.stage === "string" ? d.stage : typeof d.current_stage === "string" ? d.current_stage : null;
  const terminal = TERMINAL.has(status) || result !== null;
  return { id, status: result?.status ?? status, stage: stageField ?? (terminal ? null : status), terminal, result };
}

export interface LogLine {
  id: string | number | null;
  stage: string | null;
  service: string | null;
  level: string | null;
  ts: string | null;
  message: string;
}

export function normalizeLogs(raw: unknown): { lines: LogLine[]; cursor: string | number | null } {
  let arr: unknown[] = [];
  let cursor: string | number | null = null;
  if (Array.isArray(raw)) arr = raw;
  else if (raw && typeof raw === "object") {
    const o = raw as Record<string, unknown>;
    for (const key of ["logs", "lines", "items", "data"]) {
      if (Array.isArray(o[key])) {
        arr = o[key] as unknown[];
        break;
      }
    }
    for (const key of ["next", "cursor", "after", "lastId"]) {
      if (typeof o[key] === "string" || typeof o[key] === "number") cursor = o[key] as string | number;
    }
  } else if (typeof raw === "string") {
    arr = raw.split("\n").filter(Boolean);
  }
  const lines: LogLine[] = arr.map((item) => {
    if (typeof item === "string") return { id: null, stage: null, service: null, level: null, ts: null, message: item };
    const o = (item ?? {}) as Record<string, unknown>;
    const str = (k: string[]) => {
      for (const key of k) if (typeof o[key] === "string") return o[key] as string;
      return null;
    };
    const id = typeof o.id === "number" || typeof o.id === "string" ? (o.id as string | number) : null;
    return {
      id,
      stage: str(["stage"]),
      service: str(["service", "service_name"]),
      level: str(["level", "stream"]),
      ts: str(["ts", "timestamp", "time", "created_at", "createdAt"]),
      message: str(["message", "line", "text", "msg"]) ?? "",
    };
  });
  if (cursor === null) {
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].id !== null) {
        cursor = lines[i].id;
        break;
      }
    }
  }
  return { lines, cursor };
}
