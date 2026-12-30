// @vitest-environment jsdom
import { expect, it } from "vitest";
import { pageConnectionSignal } from "./page-connection";

it("ends the connection when the page is left and allows a new one when it comes back", () => {
  const owner = new AbortController();
  const connection = pageConnectionSignal(owner.signal);
  const first = connection();
  expect(first.aborted).toBe(false);

  window.dispatchEvent(new Event("pagehide"));
  expect(first.aborted).toBe(true);
  expect(owner.signal.aborted).toBe(false);

  const second = connection();
  expect(second.aborted).toBe(false);
  owner.abort();
  expect(second.aborted).toBe(true);
  expect(connection().aborted).toBe(true);
});
