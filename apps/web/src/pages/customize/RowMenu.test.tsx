// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((text, part, index) => text + part + (values[index] ?? ""), ""),
  }),
  Trans: ({ children }: { children: ReactNode }) => children,
}));

import { RowMenu } from "./CustomizeControls";

it("asks before an action that deletes something, and runs the others at once", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const open = vi.fn();
  const remove = vi.fn();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <RowMenu
        name="Tea"
        actions={[
          { label: "Open", action: open },
          {
            label: "Remove",
            action: remove,
            confirm: { title: "Remove Tea?", description: "Bots can no longer use this skill." },
          },
        ]}
      />,
    ),
  );
  const press = (element: Element | null | undefined) =>
    act(async () => (element as HTMLElement).click());
  const choose = async (label: string) => {
    await press(host.querySelector('[aria-label="Actions for Tea"]'));
    await press(
      [...document.querySelectorAll('[role="menuitem"]')].find(
        (item) => item.textContent === label,
      ),
    );
  };
  const button = (label: string) =>
    [...document.querySelectorAll('[role="alertdialog"] button')].find(
      (item) => item.textContent === label,
    );

  await choose("Open");
  expect(open).toHaveBeenCalledOnce();

  await choose("Remove");
  expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain("Remove Tea?");
  const late = button("Remove") as HTMLElement;
  await act(async () => {
    (button("Cancel") as HTMLElement).click();
    late.click();
  });
  expect(remove).not.toHaveBeenCalled();

  await choose("Remove");
  const confirm = button("Remove") as HTMLElement;
  await act(async () => {
    confirm.click();
    confirm.click();
  });
  expect(remove).toHaveBeenCalledOnce();

  await choose("Remove");
  await press(button("Remove"));
  expect(remove).toHaveBeenCalledTimes(2);
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
