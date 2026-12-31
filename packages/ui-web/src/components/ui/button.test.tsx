// @vitest-environment jsdom

import { act, useState } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Button } from "./button";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("keeps the focus while it is off, and does nothing when pressed", async () => {
  const pressed = vi.fn();
  let finish: () => void = () => undefined;
  function Save() {
    const [busy, setBusy] = useState(false);
    finish = () => setBusy(false);
    return (
      <form onSubmit={(event) => event.preventDefault()}>
        <Button
          type="submit"
          disabled={busy}
          onClick={() => {
            pressed();
            setBusy(true);
          }}
        >
          Save
        </Button>
      </form>
    );
  }
  await act(async () => root.render(<Save />));
  const button = host.querySelector("button")!;
  await act(async () => button.focus());
  await act(async () => button.click());
  expect(button.getAttribute("aria-disabled")).toBe("true");
  expect(document.activeElement).toBe(button);
  await act(async () => button.click());
  expect(pressed).toHaveBeenCalledOnce();

  await act(async () => finish());
  expect(document.activeElement).toBe(button);
  await act(async () => button.click());
  expect(pressed).toHaveBeenCalledTimes(2);
});

it("cannot be reached with the keyboard while it is off, unless it had the focus", async () => {
  const focus = vi.fn();
  const blur = vi.fn();
  await act(async () =>
    root.render(
      <Button disabled onFocus={focus} onBlur={blur}>
        Save
      </Button>,
    ),
  );
  const button = host.querySelector("button")!;
  expect(button.disabled).toBe(true);
  await act(async () =>
    root.render(
      <Button onFocus={focus} onBlur={blur}>
        Save
      </Button>,
    ),
  );
  await act(async () => button.focus());
  expect(focus).toHaveBeenCalledOnce();
  await act(async () =>
    root.render(
      <Button disabled onFocus={focus} onBlur={blur}>
        Save
      </Button>,
    ),
  );
  expect(button.disabled).toBe(false);
  await act(async () => button.blur());
  expect(blur).toHaveBeenCalledOnce();
  expect(button.disabled).toBe(true);
});
