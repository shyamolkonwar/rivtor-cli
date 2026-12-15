import { StringDecoder } from "node:string_decoder";
import type { Readable } from "node:stream";

const pasteStart = "\x1b[200~";
const pasteEnd = "\x1b[201~";
const maxLength = 4096;
const maxAttempts = 3;
// Give an unframed clipboard burst time to finish before restoring terminal echo.
const inputQuietMs = 40;

export type LoginAttempt<T> = { ok: true; value: T } | { ok: false; issue: string };

type PromptInput = Pick<Readable, "readableFlowing" | "pause" | "resume" | "on" | "once" | "off"> & {
  isRaw: boolean;
  setRawMode(raw: boolean): unknown;
};

export function promptLogin<T>(
  submit: (token: string, signal: AbortSignal) => Promise<LoginAttempt<T>>,
  input: PromptInput = process.stdin,
  output: Pick<typeof process.stderr, "isTTY" | "write"> = process.stderr,
): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const wasRaw = input.isRaw;
    const wasFlowing = input.readableFlowing;
    const bracketed = Boolean(output.isTTY) && process.env.TERM !== "dumb";
    const decoder = new StringDecoder();
    const text: string[] = [];
    let escape = "";
    let pasting = false;
    let drainingFrame = false;
    let invalidPaste = false;
    let leadingBreak = false;
    const controller = new AbortController();
    let failures = 0;
    let finished = false;
    let pending: "submit" | "checking" | "cancel" | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let afterPaste: (() => void) | undefined;

    function finish(error?: unknown, answer?: T) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      controller.abort();
      input.pause();
      input.off("data", onData);
      input.off("end", onEnd);
      input.off("close", onEnd);
      input.off("error", onError);
      process.off("SIGINT", cancel);
      try {
        if (bracketed) output.write("\x1b[?2004l");
      } catch (writeError) {
        reject(error ?? writeError);
      } finally {
        try { input.setRawMode(wasRaw); }
        catch (restoreError) { reject(error ?? restoreError); }
        if (wasFlowing) input.resume();
      }
      if (error) reject(error);
      else resolve(answer);
    }

    async function settle(atEnd = false) {
      output.write("\n");
      const token = text.join("").trim();
      text.length = 0;
      pending = "checking";
      const result: LoginAttempt<T> = invalidPaste || pasting || escape
        ? { ok: false, issue: "Paste a single complete token, then press Enter." }
        : await submit(token, controller.signal);
      completeWhenSafe(() => completeAttempt(result, atEnd));
    }

    function completeAttempt(result: LoginAttempt<T>, atEnd: boolean) {
      if (result.ok) {
        finish(undefined, result.value);
        return;
      }

      failures++;
      output.write(`${result.issue}\nAttempt ${failures}/${maxAttempts}\n`);
      if (failures === maxAttempts) {
        output.write("Maximum attempts reached. Run 'rivtor login' to try again.\n");
        finish();
      } else if (atEnd) finish(new Error("Token input closed. Run rivtor login again or pass --token."));
      else {
        escape = "";
        invalidPaste = false;
        pending = undefined;
        output.write("Token: ");
      }
    }

    function completeWhenSafe(complete: () => void) {
      if (finished || pending === "cancel") return;
      if (drainingFrame) afterPaste = complete;
      else complete();
    }

    function settleSafely(atEnd = false) {
      void settle(atEnd).catch((error: unknown) => {
        completeWhenSafe(() => finish(error));
      });
    }

    function flushInput() {
      drainingFrame = false;
      if (pending === "cancel") finish(Object.assign(new Error("Cancelled"), { code: "ABORT" }));
      else if (pending === "submit") settleSafely();
      else {
        const complete = afterPaste;
        afterPaste = undefined;
        complete?.();
      }
    }

    function schedule() {
      clearTimeout(timer);
      // Once a frame starts, only its closing marker or EOF can establish a safe handoff.
      if (!pasting) timer = setTimeout(flushInput, inputQuietMs);
    }

    function cancel() {
      if (pending === "cancel") return;
      pending = "cancel";
      afterPaste = undefined;
      controller.abort();
      if (pasting) output.write("\nCancelling. Waiting for paste to finish.\n");
      else output.write("\n");
      schedule();
    }

    function onEnd() {
      if (finished) return;
      input.off("close", onEnd);
      drainingFrame = false;
      if (pending === "cancel") flushInput();
      else if (pending === "submit" && !pasting) {
        clearTimeout(timer);
        settleSafely(true);
      }
      else finish(new Error("Token input closed. Run rivtor login again or pass --token."));
    }
    function onError(error: Error) { finish(error); }

    function onData(chunk: Buffer | string) {
      for (const ch of typeof chunk === "string" ? chunk : decoder.write(chunk)) {
        if (ch === "\x03") {
          cancel();
          continue;
        }
        if (escape || ch === "\x1b") {
          escape += ch;
          if (escape === pasteStart) {
            invalidPaste ||= pasting || text.length > 0 || pending === "submit";
            pasting = true;
            drainingFrame = true;
            escape = "";
          } else if (escape === pasteEnd) {
            invalidPaste ||= !pasting;
            pasting = false;
            escape = "";
          } else if (escape.length >= 2 && !pasteStart.startsWith(escape) && !pasteEnd.startsWith(escape)) {
            // Consume other complete terminal escape sequences, including arrow keys.
            if (pasting || escape.length >= 16) invalidPaste = true;
            if (escape.length >= 16 || (escape.length === 2 && ch !== "[" && ch !== "O") ||
                (escape.length > 2 && ch >= "@" && ch <= "~")) escape = "";
          }
          continue;
        }
        if (pending === "cancel" || pending === "checking") continue;
        if (pending === "submit") {
          if (ch === "\r" || ch === "\n") continue;
          // Some terminals deliver a paste as plain text. Coalesce a leading CR/LF in
          // the same burst, while keeping a standalone Enter and multiline tokens distinct.
          if (leadingBreak && !invalidPaste && ch >= " ") pending = undefined;
          else {
            invalidPaste = true;
            continue;
          }
        }
        if (!pasting && (ch === "\r" || ch === "\n" || ch === "\x04")) {
          pending = "submit";
          leadingBreak = text.length === 0 && ch !== "\x04";
        } else if (!pasting && (ch === "\x7f" || ch === "\b")) {
          if (!text.length) continue;
          text.pop();
          output.write("\b \b");
        } else if (pasting || ch >= " ") {
          if (text.length >= maxLength || (pasting && /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(ch))) {
            invalidPaste = true;
            continue;
          }
          text.push(ch);
          output.write("*");
        }
      }
      if (pending === "submit" || pending === "cancel" || drainingFrame) schedule();
    }

    try {
      input.setRawMode(true);
      if (bracketed) output.write("\x1b[?2004h");
      output.write("Token: ");
      input.on("data", onData);
      input.once("end", onEnd);
      input.once("close", onEnd);
      input.once("error", onError);
      process.on("SIGINT", cancel);
      input.resume();
    } catch (error) {
      finish(error instanceof Error ? error : new Error("Could not open the token prompt."));
    }
  });
}
