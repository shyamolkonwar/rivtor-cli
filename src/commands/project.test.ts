import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../cli.js";
import { json, mockFetch } from "../test/helpers.js";

const saved = { ...process.env };
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  process.env = { ...saved };
  process.exitCode = undefined;
});

function setup(handler: Parameters<typeof mockFetch>[0]) {
  process.env.RIVTOR_TOKEN = "fixture-token";
  process.env.RIVTOR_API_URL = "https://api.test";
  const m = mockFetch(handler);
  vi.stubGlobal("fetch", m.fetch);
  const io = { out: "", err: "" };
  vi.spyOn(process.stdout, "write").mockImplementation(
    (s) => ((io.out += String(s)), true),
  );
  vi.spyOn(process.stderr, "write").mockImplementation(
    (s) => ((io.err += String(s)), true),
  );
  return { ...m, io };
}
const run = (...args: string[]) =>
  buildProgram("test")
    .exitOverride()
    .parseAsync(["node", "rivtor", ...args]);

describe("rivtor rollback", () => {
  const failed = {
    status: "failed",
    project: "shop",
    deploymentId: "d1",
    services: [],
    data: [],
    urls: {},
    error: {
      status: "failed",
      stage: "rollback",
      code: "release_not_found",
      cause: "Release r9 does not exist",
      fix: "Pick a release from rivtor status",
      retryable: false,
    },
  };

  it("reports a failed rollback (HTTP 200, status failed) and exits 1", async () => {
    const { io } = setup(() => json(failed));
    await run("rollback", "r9", "-p", "shop");
    expect(process.exitCode).toBe(1);
    expect(io.out).not.toContain("Rolled back");
    expect(io.out).toContain("Rollback failed");
    expect(io.out).toContain("Release r9 does not exist");
    expect(io.out).toContain("Pick a release from rivtor status");
  });

  it("--json prints the result and still exits 1", async () => {
    const { io } = setup(() => json(failed));
    await run("rollback", "-p", "shop", "--json");
    expect(JSON.parse(io.out)).toMatchObject({
      status: "failed",
      error: { code: "release_not_found" },
    });
    expect(process.exitCode).toBe(1);
  });

  it("prints the URLs and exits 0 when the rollback is live", async () => {
    const { io, calls } = setup(() =>
      json({
        status: "live",
        project: "shop",
        deploymentId: "d2",
        urls: { web: "https://shop.rivtor.app" },
      }),
    );
    await run("rollback", "r1", "-p", "shop");
    expect(calls[0]).toMatchObject({
      method: "POST",
      url: "https://api.test/v1/projects/shop/rollback",
      body: JSON.stringify({ release_id: "r1" }),
    });
    expect(io.out).toContain("Rolled back");
    expect(io.out).toContain("https://shop.rivtor.app");
    expect(process.exitCode).toBe(0);
  });
});

describe("rivtor upgrade", () => {
  it("does not claim a switch while an existing subscriber still has to pay", async () => {
    const { io } = setup(() =>
      json({
        kind: "update",
        plan: "pro",
        url: "https://checkout.dodopayments.com/pay/abc",
        message:
          "Switched to Pro. Any difference is charged to your saved payment method.",
      }),
    );
    await run("upgrade", "pro");
    expect(io.out).toContain("https://checkout.dodopayments.com/pay/abc");
    expect(io.out).toMatch(/only after the payment/);
    expect(io.out).not.toContain("Switched to Pro");
    expect(process.exitCode).toBe(0);
  });

  it("--json marks a pending plan change as not applied", async () => {
    const { io } = setup(() => json({ kind: "update", plan: "pro", url: "https://checkout.dodopayments.com/pay/abc", message: "Switched to Pro." }));
    await run("upgrade", "pro", "--json");
    const res = JSON.parse(io.out);
    expect(res).toMatchObject({ kind: "update", applied: false, url: "https://checkout.dodopayments.com/pay/abc" });
    expect(res.message).toMatch(/only after the payment/);
  });

  it("says Switched only when the change was applied (no payment page)", async () => {
    const { io } = setup(() =>
      json({
        kind: "update",
        plan: "starter",
        url: "https://rivtor.com/dashboard/billing?status=updated",
        message:
          "Switched to Starter. Any difference is charged to your saved payment method.",
      }),
    );
    await run("upgrade", "starter");
    expect(io.out).toContain("Switched to Starter");
    expect(io.out).not.toMatch(/only after the payment/);
  });

  it("a dashboard billing URL behind a path prefix still counts as applied", async () => {
    const { io } = setup(() =>
      json({
        kind: "update",
        plan: "starter",
        url: "https://self.example/rivtor/dashboard/billing?status=updated",
        message: "Switched to Starter.",
      }),
    );
    await run("upgrade", "starter");
    expect(io.out).toContain("Switched to Starter");
    expect(io.out).not.toMatch(/only after the payment/);
  });

  it("a new subscription prints the checkout link", async () => {
    const { io, calls } = setup(() =>
      json({
        kind: "checkout",
        url: "https://checkout.dodopayments.com/session/x",
        message:
          "Open this link to pay; the plan switches as soon as payment completes.",
      }),
    );
    await run("upgrade", "--no-open");
    expect(JSON.parse(String(calls[0].body))).toEqual({
      plan: "hobby",
      interval: "month",
    });
    expect(io.out).toContain("https://checkout.dodopayments.com/session/x");
    expect(io.out).toContain("Open this link to pay");
  });

  it.each([409, 403])(
    "shows the cause and fix of a %i agent error from checkout and exits 1",
    async (status) => {
      const error = {
        status: "failed",
        stage: "limits",
        code: "confirmation_required",
        cause: "Changing an existing subscription needs a signed-in person.",
        fix: "Open https://rivtor.com/dashboard/billing and change the plan there.",
        retryable: false,
      };
      const { io } = setup(() => json(error, status));
      await run("upgrade", "pro");
      expect(process.exitCode).toBe(1);
      expect(io.err).toContain(error.cause);
      expect(io.err).toContain(error.fix);
      expect(io.out).toBe("");
    },
  );
});
