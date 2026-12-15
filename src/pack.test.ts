import { chmod, link, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PackError, isAlwaysExcluded, listFiles, manifestDir, packBlobs, packDir } from "./pack.js";
import { makeTree, readTar, tarEntries } from "./test/helpers.js";

describe("isAlwaysExcluded", () => {
  it("excludes every .env* except documented examples", () => {
    for (const n of [".env", ".env.local", ".env.production", ".env.development.local", ".envrc", ".env.test"]) {
      expect(isAlwaysExcluded(n), n).toBe(true);
    }
    for (const n of [".env.example", ".env.sample", ".env.template", "env.ts", "config.env.ts", ".environment-notes"]) {
      // ".environment-notes" starts with ".env" so it is excluded too (conservative)
      expect(isAlwaysExcluded(n), n).toBe(n === ".environment-notes");
    }
  });
});

describe("listFiles", () => {
  it("applies default ignores, nested .gitignore, negations and always drops env files", async () => {
    const root = await makeTree({
      "package.json": "{}",
      ".env": "SECRET=1",
      ".env.local": "SECRET=2",
      ".env.production": "SECRET=3",
      ".env.example": "SECRET=",
      ".env.sample": "X=",
      ".gitignore": "*.secret\nlogs/\n!keep.secret\n",
      "a.secret": "x",
      "keep.secret": "kept by negation",
      "logs/app.txt": "x",
      "debug.log": "x",
      "node_modules/react/index.js": "x",
      "dist/out.js": "x",
      ".next/cache/x": "x",
      ".git/HEAD": "ref",
      "src/index.ts": "x",
      "apps/api/.gitignore": "tmp/\n",
      "apps/api/tmp/scratch.txt": "x",
      "apps/api/main.py": "x",
      "apps/api/.env": "API_SECRET=1",
      "apps/api/.env.example": "API_SECRET=",
      "apps/api/__pycache__/main.cpython-312.pyc": "x",
      "apps/api/.venv/bin/python": "x",
      "apps/web/.gitignore": "!.env.local\n", // cannot re-include env files
      "apps/web/.env.local": "WEB_SECRET=1",
      "apps/web/index.html": "<html>",
    });
    const files = await listFiles(root);
    expect(files).toEqual([
      ".env.example",
      ".env.sample",
      ".gitignore",
      "apps/api/.env.example",
      "apps/api/.gitignore",
      "apps/api/main.py",
      "apps/web/.gitignore",
      "apps/web/index.html",
      "keep.secret",
      "package.json",
      "src/index.ts",
    ]);
  });

  it("lets a .gitignore negation re-include a default-ignored build folder", async () => {
    const root = await makeTree({ ".gitignore": "!build/\n", "build/keep.txt": "x", "dist/x.js": "x" });
    expect(await listFiles(root)).toEqual([".gitignore", "build/keep.txt"]);
  });

  it("supports extra ignores and .rivtorignore", async () => {
    const root = await makeTree({ ".rivtorignore": "data/\n", "data/big.csv": "x", "fixtures/a.json": "x", "main.go": "x" });
    expect(await listFiles(root, { extraIgnores: ["fixtures/"] })).toEqual([".rivtorignore", "main.go"]);
  });

  it("throws a PackError for a missing directory", async () => {
    await expect(listFiles("/definitely/not/here")).rejects.toBeInstanceOf(PackError);
  });
});

describe("packDir", () => {
  it("produces a tar.gz with exactly the listed files and no env secrets", async () => {
    const root = await makeTree({
      "package.json": '{"name":"x"}',
      ".env": "SECRET=1",
      ".env.example": "SECRET=",
      "src/a.ts": "export {}",
      "node_modules/x/index.js": "x",
    });
    const pack = await packDir(root);
    try {
      expect(pack.files).toEqual([".env.example", "package.json", "src/a.ts"]);
      expect(pack.bytes).toBeGreaterThan(0);
      const entries = await tarEntries(new Uint8Array(await (await pack.blob()).arrayBuffer()));
      expect(entries).toEqual([".env.example", "package.json", "src/a.ts"]);
      expect(entries).not.toContain(".env");
    } finally {
      await pack.cleanup();
    }
  });

  it("enforces the size limit with a helpful message", async () => {
    const root = await makeTree({ "index.html": "<html>" });
    await mkdir(join(root, "assets"));
    // random data does not compress
    const big = Buffer.alloc(64 * 1024);
    for (let i = 0; i < big.length; i++) big[i] = (i * 2654435761) >>> 24;
    await writeFile(join(root, "assets", "video.bin"), big);
    const err = await packDir(root, { maxBytes: 1024 }).catch((e) => e);
    expect(err).toBeInstanceOf(PackError);
    expect(err.code).toBe("upload_too_large");
    expect(err.message).toContain("assets/video.bin");
    expect(err.fix).toMatch(/\.gitignore/);
  });

  it("writes literal filenames, long Unicode paths, empty files and streamed file contents", async () => {
    const longName = `src/${"é".repeat(75)}.txt`;
    const root = await makeTree({ "@notes.txt": "notes", [longName]: "unicode", "empty.txt": "" });
    const large = Buffer.alloc(512 * 1024, 0xa5);
    await writeFile(join(root, "large.bin"), large);
    const pack = await packDir(root);
    try {
      const entries = await readTar(await readFile(pack.file));
      const bodies = new Map(entries.map(({ header, body }) => [header.name, body]));
      expect([...bodies.keys()].sort()).toEqual(["@notes.txt", "empty.txt", "large.bin", longName]);
      expect(bodies.get("@notes.txt")).toEqual(Buffer.from("notes"));
      expect(bodies.get(longName)).toEqual(Buffer.from("unicode"));
      expect(bodies.get("empty.txt")).toHaveLength(0);
      expect(bodies.get("large.bin")?.equals(large)).toBe(true);
    } finally {
      await pack.cleanup();
    }
  });

  it.skipIf(process.platform === "win32")("preserves executable modes and stores links without following their targets", async () => {
    const root = await makeTree({ "a.sh": "#!/bin/sh\n" });
    await chmod(join(root, "a.sh"), 0o775);
    await link(join(root, "a.sh"), join(root, "b.sh"));
    await symlink("missing.txt", join(root, "c-link"));
    const pack = await packDir(root);
    try {
      const [file, hardlink, symbolic] = await readTar(await readFile(pack.file));
      expect(file.header).toMatchObject({ name: "a.sh", type: "file", mode: 0o755 });
      expect(hardlink.header).toMatchObject({ name: "b.sh", type: "link", linkname: "a.sh", size: 0 });
      expect(symbolic.header).toMatchObject({ name: "c-link", type: "symlink", linkname: "missing.txt", size: 0 });
    } finally {
      await pack.cleanup();
    }
  });

  it("rejects empty projects", async () => {
    const root = await makeTree({ ".env": "A=1", "node_modules/a.js": "x" });
    await expect(packDir(root)).rejects.toMatchObject({ code: "empty_project" });
  });

  it("cleans up its temp file", async () => {
    const root = await makeTree({ "a.txt": "a" });
    const pack = await packDir(root);
    await pack.cleanup();
    await expect(readFile(pack.file)).rejects.toThrow();
  });
});

describe("packBlobs", () => {
  it("writes requested content once under its hash and can return an empty archive", async () => {
    const root = await makeTree({ "a.txt": "changed", "b.txt": "changed", "c.txt": "cached" });
    const { manifest } = await manifestDir(root);
    const hash = manifest.files[0].sha256;
    const pack = await packBlobs(root, manifest, [hash]);
    const empty = await packBlobs(root, manifest, []);
    try {
      const [entry] = await readTar(await readFile(pack.file));
      expect(pack.count).toBe(1);
      expect(entry.header.name).toBe(hash);
      expect(entry.body).toEqual(Buffer.from("changed"));
      expect(await tarEntries(await readFile(empty.file))).toEqual([]);
    } finally {
      await Promise.all([pack.cleanup(), empty.cleanup()]);
    }
  });

  it("rejects files changed since their manifest was generated", async () => {
    const root = await makeTree({ "a.txt": "initial" });
    const { manifest } = await manifestDir(root);
    await writeFile(join(root, "a.txt"), "updated");
    await expect(packBlobs(root, manifest, [manifest.files[0].sha256])).rejects.toMatchObject({ code: "file_changed" });
  });
});
