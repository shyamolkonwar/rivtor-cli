import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promptLogin, type LoginAttempt } from "./login-prompt.js";

const token = "rvt_synthetic_paste_fixture";
const openPaste = "\x1b[200~";
const closePaste = "\x1b[201~";

class TestInput extends PassThrough {
  isRaw = false;

  setRawMode(raw: boolean) { this.isRaw = raw; }
}

describe("interactive login paste", () => {
  let input: TestInput;
  let transcript: string;
  const output = { isTTY: true, write: (data: string | Uint8Array) => ((transcript += String(data)), true) };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv("TERM", "xterm");
    input = new TestInput();
    transcript = "";
  });

  afterEach(() => {
    input.emit("end");
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("masks and submits exactly one token when the terminal drops the paste markers", async () => {
    const submit = vi.fn(async (value: string): Promise<LoginAttempt<string>> => ({ ok: true, value }));
    const done = promptLogin(submit, input, output);
    input.write("\r\n");
    input.write(token.slice(0, 8));
    input.write(token.slice(8) + "\r\n");
    await vi.advanceTimersByTimeAsync(100);
    expect((await done) === token).toBe(true);
    expect(submit).toHaveBeenCalledOnce();
    expect(transcript.includes(token)).toBe(false);
    expect(transcript).not.toContain("Attempt ");
    expect(input.isRaw).toBe(false);
  });

  it("counts a standalone Enter and refuses a burst with two token lines", async () => {
    const submit = vi.fn(async (): Promise<LoginAttempt<string>> => ({ ok: false, issue: "No token given." }));
    const done = promptLogin(submit, input, output).catch((error: unknown) => error);
    input.write("\r\n");
    await vi.advanceTimersByTimeAsync(100);
    expect(transcript).toContain("Attempt 1/3");
    expect(submit).toHaveBeenCalledOnce();
    input.write(`${token}\r\n${token}\r\n`);
    await vi.advanceTimersByTimeAsync(100);
    expect(transcript).toContain("Attempt 2/3");
    expect(submit).toHaveBeenCalledOnce();
    input.write("\x03");
    await vi.advanceTimersByTimeAsync(100);
    expect(await done).toMatchObject({ code: "ABORT" });
  });

  it("keeps echo off after Ctrl+C until the split paste terminator and queued bytes are drained", async () => {
    const submit = vi.fn(async (): Promise<LoginAttempt<string>> => ({ ok: true, value: "success" }));
    const done = promptLogin(submit, input, output).catch((error: unknown) => error);
    input.write(openPaste + token.slice(0, 8) + "\x03");
    await vi.advanceTimersByTimeAsync(250);
    expect(input.isRaw).toBe(true);
    expect(transcript).not.toContain("\x1b[?2004l");
    input.write(token.slice(8) + closePaste.slice(0, -1));
    await vi.advanceTimersByTimeAsync(250);
    expect(input.isRaw).toBe(true);
    input.write(closePaste.slice(-1) + "\r\n");
    await vi.advanceTimersByTimeAsync(100);
    expect(await done).toMatchObject({ code: "ABORT" });
    expect(input.isRaw).toBe(false);
    expect(input.listenerCount("data")).toBe(0);
    expect(transcript.includes(token)).toBe(false);
    expect(submit).not.toHaveBeenCalled();
  });

  it("aborts verification immediately, ignores a late success, and waits for a paste already in progress", async () => {
    let complete!: (answer: LoginAttempt<string>) => void;
    const verification = new Promise<LoginAttempt<string>>((resolve) => { complete = resolve; });
    const submit = vi.fn((_token: string, _signal: AbortSignal) => verification);
    const done = promptLogin(submit, input, output).catch((error: unknown) => error);
    input.write(`${token}\r`);
    await vi.advanceTimersByTimeAsync(100);
    expect(submit).toHaveBeenCalledOnce();
    input.write(openPaste + "queued" + "\x03");
    expect(submit.mock.calls[0][1].aborted).toBe(true);
    complete({ ok: true, value: "unexpected success" });
    await vi.advanceTimersByTimeAsync(250);
    expect(input.isRaw).toBe(true);
    input.write(closePaste);
    await vi.advanceTimersByTimeAsync(100);
    expect(await done).toMatchObject({ code: "ABORT" });
    expect(input.isRaw).toBe(false);
    expect(transcript).not.toContain("queued");
  });

  it("restores terminal state on EOF if a cancelled paste never sends its closing marker", async () => {
    const done = promptLogin(vi.fn(), input, output).catch((error: unknown) => error);
    input.write(openPaste + "\x03");
    input.end();
    expect(await done).toMatchObject({ code: "ABORT" });
    expect(input.isRaw).toBe(false);
  });

  it("delays a verified login until any paste started during verification is drained", async () => {
    let complete!: (answer: LoginAttempt<string>) => void;
    const verification = new Promise<LoginAttempt<string>>((resolve) => { complete = resolve; });
    const done = promptLogin(() => verification, input, output);
    input.write(`${token}\r`);
    await vi.advanceTimersByTimeAsync(100);
    input.write(openPaste + "queued");
    complete({ ok: true, value: "success" });
    await vi.advanceTimersByTimeAsync(250);
    expect(input.isRaw).toBe(true);
    input.write(closePaste);
    await vi.advanceTimersByTimeAsync(100);
    expect(await done).toBe("success");
    expect(input.isRaw).toBe(false);
    expect(transcript).not.toContain("queued");
  });
});
