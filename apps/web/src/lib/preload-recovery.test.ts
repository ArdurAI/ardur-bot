// @vitest-environment jsdom
import { act, createElement, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const answer = vi.fn<(file: string) => Promise<Response>>();
const reload = vi.fn();
let store: Map<string, string>;

function target() {
  const listeners = new Map<string, EventListener>();
  return {
    addEventListener: (type: string, next: EventListener) => listeners.set(type, next),
    removeEventListener: (type: string) => listeners.delete(type),
    clearTimeout: vi.fn(),
    setTimeout: vi.fn(() => 1),
    location: { reload },
    sessionStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    },
    fail: async () => {
      const event = new Event("vite:preloadError", { cancelable: true });
      await (listeners.get("vite:preloadError") as (event: Event) => unknown)(event);
      return event;
    },
  };
}

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  store = new Map();
  reload.mockReset();
  answer.mockReset().mockResolvedValue(new Response());
  vi.stubGlobal("fetch", answer);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it("reloads once for a page that the server no longer has", async () => {
  const { installPreloadRecovery } = await import("./preload-recovery");
  const page = target();
  installPreloadRecovery(page as unknown as Window);
  await page.fail();
  await page.fail();
  expect(reload).toHaveBeenCalledOnce();

  // The page after the reload does not try again at once.
  vi.resetModules();
  const next = await import("./preload-recovery");
  next.installPreloadRecovery(page as unknown as Window);
  await page.fail();
  expect(reload).toHaveBeenCalledOnce();
});

it.each([
  ["no connection", () => Promise.reject(new TypeError("Failed to fetch"))],
  ["a proxy without its server", async () => new Response(null, { status: 502 })],
])("keeps the app open with %s", async (_name, gone) => {
  answer.mockImplementation(gone);
  const { installPreloadRecovery } = await import("./preload-recovery");
  const page = target();
  installPreloadRecovery(page as unknown as Window);
  await page.fail();
  expect(reload).not.toHaveBeenCalled();
});

it("opens a page by itself when the server is back", async () => {
  const { lazy, waitsFor } = await import("./preload-recovery");
  const { watchServer } = await import("./server-reach");
  const shown: (string | null)[] = [];
  watchServer(() => {
    if (waitsFor() !== shown.at(-1)) shown.push(waitsFor());
  });
  const gone = () => Promise.reject(new TypeError("Failed to fetch"));
  answer.mockImplementation(gone);
  const load = vi.fn<() => Promise<{ default: () => string }>>(gone);
  const Page = lazy(load);
  const node = document.body.appendChild(document.createElement("div"));
  const root = createRoot(node);
  await act(async () =>
    root.render(createElement(Suspense, { fallback: "wait" }, createElement(Page))),
  );
  expect(node.textContent).toBe("wait");
  expect(waitsFor()).toBe("server");
  await act(async () => void (await vi.advanceTimersByTimeAsync(3_500)));
  expect(load).toHaveBeenCalledOnce();

  answer.mockResolvedValue(new Response());
  load.mockResolvedValue({ default: () => "tea" });
  await act(async () => void window.dispatchEvent(new Event("online")));
  expect(node.textContent).toBe("tea");
  expect(waitsFor()).toBeNull();
  expect(shown.filter(Boolean)).toEqual(["server"]);
  expect(shown.at(-1)).toBeNull();
  expect(reload).not.toHaveBeenCalled();
  await act(async () => root.unmount());
});

it("does not ask for a page without a connection, unless the server is on this computer", async () => {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  const { lazy } = await import("./preload-recovery");
  const node = document.body.appendChild(document.createElement("div"));
  const root = createRoot(node);
  const load = vi.fn(async () => ({ default: () => "tea" }));
  const open = (key: string) =>
    act(async () =>
      root.render(createElement(Suspense, { key, fallback: "wait" }, createElement(lazy(load)))),
    );
  answer.mockRejectedValue(new TypeError("Failed to fetch"));
  await open("away");
  expect(node.textContent).toBe("wait");
  expect(load).not.toHaveBeenCalled();
  answer.mockResolvedValue(new Response());
  await act(async () => void (await vi.advanceTimersByTimeAsync(1_000)));
  expect(node.textContent).toBe("tea");

  await open("local");
  expect(node.textContent).toBe("tea");
  expect(load).toHaveBeenCalledTimes(2);
  await act(async () => root.unmount());
  vi.restoreAllMocks();
});

it("asks the server first when the last request did not reach it", async () => {
  const { lazy } = await import("./preload-recovery");
  const { noteServer } = await import("./server-reach");
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const load = vi.fn(async () => ({ default: () => "tea" }));
  noteServer(false);
  answer.mockResolvedValue(new Response(null, { status: 502 }));
  await act(async () =>
    root.render(createElement(Suspense, { fallback: "wait" }, createElement(lazy(load)))),
  );
  expect(document.body.textContent).toBe("wait");
  expect(load).not.toHaveBeenCalled();
  answer.mockResolvedValue(new Response());
  await act(async () => void (await vi.advanceTimersByTimeAsync(1_000)));
  expect(document.body.textContent).toBe("tea");
  await act(async () => root.unmount());
});

it("asks fresh for the files that failed, and never leaves an empty page", async () => {
  const { installPreloadRecovery, lazy, waitsFor } = await import("./preload-recovery");
  const uninstall = installPreloadRecovery(target() as unknown as Window);
  const link = document.head.appendChild(document.createElement("link"));
  link.rel = "modulepreload";
  link.href = "/assets/tea.js";
  link.dispatchEvent(new Event("error"));
  // The page was already reloaded a moment ago, and the server answers without the file.
  sessionStorage.setItem("rk:preload-recovery", "1");
  const load = vi.fn<() => Promise<{ default: () => string }>>(() => Promise.reject(new Error()));
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root.render(createElement(Suspense, { fallback: "wait" }, createElement(lazy(load)))),
  );
  expect(document.body.textContent).toBe("wait");
  expect(waitsFor()).toBe("file");
  load.mockResolvedValue({ default: () => "tea" });
  await act(async () => void (await vi.advanceTimersByTimeAsync(5_000)));
  expect(answer).toHaveBeenCalledWith(link.href, expect.objectContaining({ cache: "reload" }));
  expect(document.body.textContent).toBe("tea");
  await act(async () => root.unmount());
  uninstall();
  link.remove();
  sessionStorage.clear();
});

it("goes on by itself when the person does not let the page reload", async () => {
  vi.stubGlobal("location", { ...window.location, reload });
  const { lazy } = await import("./preload-recovery");
  const load = vi.fn<() => Promise<{ default: () => string }>>(() => Promise.reject(new Error()));
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root.render(createElement(Suspense, { fallback: "wait" }, createElement(lazy(load)))),
  );
  expect(reload).toHaveBeenCalledOnce();
  await act(async () => void (await vi.advanceTimersByTimeAsync(6_000)));
  load.mockResolvedValue({ default: () => "tea" });
  await act(async () => void (await vi.advanceTimersByTimeAsync(10_000)));
  expect(document.body.textContent).toBe("tea");
  expect(reload).toHaveBeenCalledOnce();
  await act(async () => root.unmount());
  sessionStorage.clear();
});

it("reloads again for a later update, but not for a part that stays missing", async () => {
  vi.stubGlobal("location", { ...window.location, reload });
  const { installPreloadRecovery, lazy } = await import("./preload-recovery");
  const uninstall = installPreloadRecovery();
  // This page was reloaded a moment ago.
  sessionStorage.setItem("rk:preload-recovery", "1");
  const missing = () => Promise.reject(new Error());
  const first = vi.fn<() => Promise<{ default: () => string }>>(missing);
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const open = (key: string, load: typeof first) =>
    act(async () =>
      root.render(createElement(Suspense, { key, fallback: "wait" }, createElement(lazy(load)))),
    );
  await open("first", first);
  await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
  expect(first.mock.calls.length).toBeGreaterThan(2);
  expect(reload).not.toHaveBeenCalled();
  first.mockResolvedValue({ default: () => "tea" });
  await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
  expect(document.body.textContent).toBe("tea");

  await open("second", vi.fn(missing));
  expect(reload).toHaveBeenCalledOnce();
  await act(async () => root.unmount());
  uninstall();
  sessionStorage.clear();
});

it("does not wait for ever for a file that stalls after the server is back", async () => {
  const { installPreloadRecovery, lazy } = await import("./preload-recovery");
  const uninstall = installPreloadRecovery(target() as unknown as Window);
  const link = document.head.appendChild(document.createElement("link"));
  link.rel = "modulepreload";
  link.href = "/assets/tea.js";
  link.dispatchEvent(new Event("error"));
  const load = vi.fn<() => Promise<{ default: () => string }>>(() => Promise.reject(new Error()));
  answer.mockRejectedValue(new TypeError("Failed to fetch"));
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root.render(createElement(Suspense, { fallback: "wait" }, createElement(lazy(load)))),
  );
  vi.stubGlobal("fetch", (file: string) =>
    file === link.href ? new Promise(() => undefined) : Promise.resolve(new Response()),
  );
  load.mockResolvedValue({ default: () => "tea" });
  await act(async () => void (await vi.advanceTimersByTimeAsync(10_000)));
  expect(document.body.textContent).toBe("wait");
  await act(async () => void (await vi.advanceTimersByTimeAsync(20_000)));
  expect(document.body.textContent).toBe("tea");
  await act(async () => root.unmount());
  uninstall();
  link.remove();
});

it("does not reload by itself while something is unsent", async () => {
  vi.stubGlobal("location", { ...window.location, reload });
  const recovery = await import("./preload-recovery");
  const { installPreloadRecovery, lazy, unsent, waitsFor } = recovery;
  const { watchServer } = await import("./server-reach");
  const uninstall = installPreloadRecovery();
  unsent.any = () => true;
  let shown = waitsFor();
  const stop = watchServer(() => {
    shown = waitsFor();
  });
  const load = vi.fn<() => Promise<{ default: () => string }>>(() => Promise.reject(new Error()));
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root.render(createElement(Suspense, { fallback: "wait" }, createElement(lazy(load)))),
  );
  expect(waitsFor()).toBe("file");
  // The connection is lost as well: that is what the person has to know first.
  answer.mockRejectedValue(new TypeError("Failed to fetch"));
  await act(async () => void (await vi.advanceTimersByTimeAsync(10_000)));
  // What is drawn has to change too, not only the answer to this question.
  expect(shown).toBe("server");
  await recovery.reload();
  expect(reload).not.toHaveBeenCalled();
  answer.mockResolvedValue(new Response());
  await act(async () => void (await vi.advanceTimersByTimeAsync(20_000)));
  expect(shown).toBe("file");
  load.mockResolvedValue({ default: () => "tea" });
  await act(async () => void (await vi.advanceTimersByTimeAsync(20_000)));
  expect(shown).toBeNull();
  expect(document.body.textContent).toBe("tea");
  expect(reload).not.toHaveBeenCalled();
  await recovery.reload();
  expect(reload).toHaveBeenCalledOnce();
  stop();
  await act(async () => root.unmount());
  uninstall();
});

it("offers a reload for a missing part while another one still waits", async () => {
  vi.stubGlobal("location", { ...window.location, reload });
  const { installPreloadRecovery, lazy, unsent, waitsFor } = await import("./preload-recovery");
  const { watchServer } = await import("./server-reach");
  const uninstall = installPreloadRecovery();
  unsent.any = () => true;
  let shown = waitsFor();
  const stop = watchServer(() => {
    shown = waitsFor();
  });
  const link = document.createElement("link");
  link.rel = "modulepreload";
  link.href = "http://localhost/assets/slow.js";
  document.head.append(link);
  link.dispatchEvent(new Event("error"));
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const first = lazy(() => Promise.reject(new Error()));
  const second = lazy(() => Promise.reject(new Error()));
  answer.mockRejectedValue(new TypeError("Failed to fetch"));
  await act(async () =>
    root.render(createElement(Suspense, { fallback: "wait" }, createElement(first))),
  );
  expect(shown).toBe("server");
  // The server is back, and the wait goes on for a file that does not arrive.
  answer.mockImplementation((file: string) =>
    file === link.href ? new Promise(() => undefined) : Promise.resolve(new Response()),
  );
  await act(async () => void (await vi.advanceTimersByTimeAsync(5_000)));
  expect(shown).toBe("server");
  await act(async () =>
    root.render(createElement(Suspense, { fallback: "wait" }, createElement(second))),
  );
  expect(shown).toBe("file");
  expect(reload).not.toHaveBeenCalled();
  stop();
  await act(async () => root.unmount());
  uninstall();
  link.remove();
});
