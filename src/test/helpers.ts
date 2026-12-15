import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { extract, type Header } from "tar-stream";

export async function makeTree(files: Record<string, string>, name = "proj"): Promise<string> {
  const base = await mkdtemp(join(tmpdir(), "rivtor-test-"));
  const root = join(base, name);
  await mkdir(root, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const p = join(root, rel);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, content);
  }
  return root;
}

export async function tarEntries(data: Uint8Array): Promise<string[]> {
  return (await readTar(data)).map(({ header }) => header.name).sort();
}

export async function readTar(data: Uint8Array): Promise<Array<{ header: Header; body: Buffer }>> {
  const reader = extract();
  const entries: Array<{ header: Header; body: Buffer }> = [];
  reader.on("entry", (header, stream, next) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    stream.on("end", () => {
      entries.push({ header, body: Buffer.concat(chunks) });
      next();
    });
  });
  await pipeline(Readable.from([data]), createGunzip(), reader);
  return entries;
}

export interface Recorded {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

/** Builds a fake fetch from a route handler; records every request. */
export function mockFetch(handler: (req: Recorded) => Response | Promise<Response>) {
  const calls: Recorded[] = [];
  const fn = async (input: string | URL, init: RequestInit = {}) => {
    const req: Recorded = {
      method: init.method ?? "GET",
      url: String(input),
      headers: (init.headers ?? {}) as Record<string, string>,
      body: init.body,
    };
    calls.push(req);
    return handler(req);
  };
  return { fetch: fn, calls };
}

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
