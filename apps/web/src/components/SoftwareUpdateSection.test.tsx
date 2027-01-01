// @vitest-environment jsdom
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => {
  // One function for every render, as in the app: effects depend on it.
  const t = (strings: TemplateStringsArray) => strings.join("");
  return {
    Trans: ({ children }: { children: ReactNode }) => children,
    useLingui: () => ({ t }),
  };
});
vi.mock("@lingui/core/macro", () => ({ t: (strings: TemplateStringsArray) => strings.join("") }));
vi.mock("@ardurbot/ui-web", () => ({
  Button: ({ variant: _variant, ...props }: ComponentProps<"button"> & { variant?: string }) => (
    <button {...props} />
  ),
}));
const updater = vi.hoisted(() => ({ status: vi.fn(), check: vi.fn(), apply: vi.fn() }));
vi.mock("../lib/rpc", () => ({ rpc: { updater } }));

import { SoftwareUpdatePanel, SoftwareUpdateSection, updateFailure } from "./SoftwareUpdateSection";

it("says that it is loading instead of leaving the page blank", async () => {
  updater.status.mockReturnValue(new Promise(() => {}));
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<SoftwareUpdateSection isDeploymentOwner />));
    expect(host.querySelector('[role="status"]')?.textContent).toBe("Loading…");
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("asks again when a question sent during the restart gets no answer", async () => {
  const before = {
    supported: true,
    installKind: "sidecar",
    imageTag: "old",
    running: false,
    lastRun: null,
  };
  const lastRun = {
    ok: false,
    fromTag: "old",
    toTag: "new",
    finishedAt: "2026-12-31T10:00:00.000Z",
    error: "Recreate the services failed.",
    restart: "not-required",
    restartAdvice: "",
  };
  vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
  updater.status
    .mockReset()
    .mockResolvedValueOnce(before)
    .mockResolvedValueOnce(before)
    .mockImplementationOnce(
      (_input: unknown, options?: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          if (options?.signal?.aborted) reject(new Error("aborted"));
        }),
    )
    .mockResolvedValue({ ...before, lastRun });
  updater.check.mockResolvedValue({ status: "available" });
  updater.apply.mockRejectedValue(new TypeError("Failed to fetch"));
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const press = async (label: string) => {
    const button = [...host.querySelectorAll("button")].find((item) => item.textContent === label);
    await act(async () => button?.click());
  };
  try {
    await act(async () => root.render(<SoftwareUpdateSection isDeploymentOwner />));
    await press("Check for updates");
    await press("Update");
    await vi.waitFor(
      async () => {
        await act(async () => {});
        expect(host.querySelector('[role="alert"]')?.textContent).toContain(
          "still runs the version it had",
        );
      },
      { timeout: 4_000 },
    );
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  }
});

const opened = {
  supported: true,
  installKind: "sidecar",
  imageTag: "new",
  running: false,
  lastRun: null as unknown,
};
const earlier = {
  ok: true,
  fromTag: "older",
  toTag: "old",
  finishedAt: "2026-12-30T10:00:00.000Z",
  error: null,
  restart: "completed",
  restartAdvice: "",
};
const failed = {
  ...earlier,
  ok: false,
  fromTag: "old",
  toTag: "new",
  finishedAt: "2026-12-31T10:00:00.000Z",
  error: "Build the new image failed.",
  restart: "not-required",
};

async function withSection(check: (host: HTMLElement) => Promise<void>) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<SoftwareUpdateSection isDeploymentOwner />));
    await check(host);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
}

it.each([
  ["the result", { ...failed, ok: true, error: null }, "Updated"],
  ["the failure", failed, "still runs the version it had"],
])(
  "follows an update that already runs, however long it takes, to %s",
  async (_, lastRun, text) => {
    vi.useFakeTimers();
    try {
      updater.status.mockReset().mockResolvedValue({ ...opened, running: true, lastRun: earlier });
      await withSection(async (host) => {
        await act(async () => vi.advanceTimersByTimeAsync(10 * 60_000));
        expect(host.querySelector('[role="status"]')?.textContent).toContain("Updating");
        expect(host.querySelector('[role="alert"]')).toBeNull();
        updater.status.mockResolvedValue({ ...opened, lastRun });
        await act(async () => vi.advanceTimersByTimeAsync(2_000));
        expect(host.textContent).toContain(text);
        expect(host.textContent).not.toContain("Updating");
      });
    } finally {
      vi.useRealTimers();
    }
  },
);

it("keeps asking and says what happens when the server stays away", async () => {
  vi.useFakeTimers();
  try {
    updater.status.mockReset().mockResolvedValueOnce({ ...opened, running: true });
    updater.status.mockRejectedValue(new TypeError("Failed to fetch"));
    await withSection(async (host) => {
      const wait = (minutes: number) =>
        act(async () => vi.advanceTimersByTimeAsync(minutes * 60_000));
      await wait(2);
      expect(host.querySelector('[role="status"]')?.textContent).toContain("Updating");
      await wait(2);
      expect(host.querySelector('[role="status"]')?.textContent).toContain("Keep this page open");
      await wait(9);
      expect(host.querySelector('[role="alert"]')).toBeNull();
      await wait(3);
      expect(host.querySelector('[role="alert"]')?.textContent).toContain("did not come back");
      expect(host.querySelector('[role="status"]')).toBeNull();

      updater.status.mockResolvedValue(opened);
      updater.check.mockResolvedValue({ status: "available" });
      updater.apply.mockReset().mockReturnValue(new Promise(() => {}));
      for (const label of ["Check for updates", "Update"]) {
        const button = [...host.querySelectorAll("button")].find(
          (item) => item.textContent === label,
        );
        expect(host.textContent?.includes("Make a backup")).toBe(label === "Update");
        await act(async () => button?.click());
      }
      expect(host.querySelector('[role="status"]')?.textContent).toContain("Updating");
      expect(host.textContent).not.toContain("Make a backup");
    });
  } finally {
    vi.useRealTimers();
  }
});

it("does not wait long for an updater that stays silent while the server answers", async () => {
  vi.useFakeTimers();
  try {
    updater.status.mockReset().mockResolvedValueOnce({ ...opened, running: true });
    updater.status.mockResolvedValue({ ...opened, supported: false, installKind: "compose" });
    await withSection(async (host) => {
      await act(async () => vi.advanceTimersByTimeAsync(2 * 60_000));
      expect(host.querySelector('[role="alert"]')).toBeNull();
      await act(async () => vi.advanceTimersByTimeAsync(2 * 60_000));
      expect(host.querySelector('[role="alert"]')?.textContent).toContain(
        "its update service does not answer",
      );
    });
  } finally {
    vi.useRealTimers();
  }
});

it("shows the result when a server that was away for long comes back", async () => {
  vi.useFakeTimers();
  try {
    updater.status.mockReset().mockResolvedValueOnce({ ...opened, running: true });
    updater.status.mockRejectedValue(new TypeError("Failed to fetch"));
    await withSection(async (host) => {
      await act(async () => vi.advanceTimersByTimeAsync(10 * 60_000));
      updater.status.mockResolvedValue({ ...opened, lastRun: failed });
      await act(async () => vi.advanceTimersByTimeAsync(4_000));
      expect(host.querySelector('[role="alert"]')?.textContent).toContain(
        "still runs the version it had",
      );
      expect(host.textContent).not.toContain("Keep this page open");
    });
  } finally {
    vi.useRealTimers();
  }
});

it("stops asking once the page is closed", async () => {
  vi.useFakeTimers();
  try {
    updater.status.mockReset().mockResolvedValue({ ...opened, running: true });
    await withSection(async () => {});
    await vi.advanceTimersByTimeAsync(5_000);
    const asked = updater.status.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(updater.status).toHaveBeenCalledTimes(asked);
  } finally {
    vi.useRealTimers();
  }
});

it("says on opening that the last update failed, until another version runs", async () => {
  updater.status.mockReset().mockResolvedValue({ ...opened, imageTag: "old", lastRun: failed });
  await withSection(async (host) => {
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(
      "still runs the version it had",
    );
  });
  updater.status.mockResolvedValue({ ...opened, imageTag: "newer", lastRun: failed });
  await withSection(async (host) => {
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });
});

it("does not take an earlier update for this one when the server was already gone", async () => {
  updater.status
    .mockReset()
    .mockResolvedValueOnce({ ...opened, lastRun: earlier })
    .mockRejectedValueOnce(new TypeError("Failed to fetch"))
    .mockResolvedValue({ ...opened, lastRun: earlier });
  updater.check.mockResolvedValue({ status: "available" });
  updater.apply.mockReset();
  await withSection(async (host) => {
    for (const label of ["Check for updates", "Update"]) {
      const button = [...host.querySelectorAll("button")].find(
        (item) => item.textContent === label,
      );
      await act(async () => button?.click());
    }
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    expect(host.textContent).not.toContain("Updated");
    expect(updater.apply).not.toHaveBeenCalled();
    expect(updater.status).toHaveBeenCalledTimes(2);
  });
});

it("says whether the server still works after a failed update", () => {
  expect(
    updateFailure({ error: "Download the new images failed.", restart: "not-required" }),
  ).toContain("still runs the version it had");
  expect(updateFailure({ error: "Recreate the services failed.", restart: "manual" })).toContain(
    "may need repair",
  );
  const paused = "Update paused because a bot is still working. Try again.";
  expect(updateFailure({ error: paused, restart: "not-required" })).toBe(paused);
  // Pausing is the smaller problem when the old version could not be put back.
  const stillPaused = "Bot work is still paused after the update. Try again.";
  expect(updateFailure({ error: stillPaused, restart: "manual" })).toContain("may need repair");
});

it("shows the continuation sentence only while applying an update", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const props = { check: null, error: null, done: null, onCheck: () => {}, onApply: () => {} };
  try {
    await act(async () => root.render(<SoftwareUpdatePanel {...props} busy="apply" />));
    expect(host.querySelector('[role="status"]')?.textContent).toBe(
      "Updating — your bots will continue after the update",
    );
    await act(async () => root.render(<SoftwareUpdatePanel {...props} busy={null} />));
    expect(host.querySelector('[role="status"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
