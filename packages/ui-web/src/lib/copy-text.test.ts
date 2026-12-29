// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { copyText } from "./copy-text.js";

function clipboard(value: unknown) {
  Object.defineProperty(navigator, "clipboard", { configurable: true, value });
}
/** Stands in for the browser's own copy command and records what it would copy. */
function command(answer: boolean) {
  const copied: string[] = [];
  document.execCommand = vi.fn(() => {
    const field = document.activeElement as HTMLTextAreaElement;
    copied.push(field.value.slice(field.selectionStart, field.selectionEnd));
    return answer;
  }) as typeof document.execCommand;
  return copied;
}
afterEach(() => {
  document.body.replaceChildren();
});

describe("copyText", () => {
  it("uses the clipboard when the browser offers it", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    clipboard({ writeText });
    const copied = command(true);
    await copyText("tea");
    expect(writeText).toHaveBeenCalledExactlyOnceWith("tea");
    expect(copied).toEqual([]);
  });

  it.each([
    ["is missing", undefined],
    ["refuses", { writeText: vi.fn().mockRejectedValue(new Error("denied")) }],
  ])("still copies when the clipboard %s", async (_case, value) => {
    clipboard(value);
    const copied = command(true);
    const button = document.createElement("button");
    document.body.append(button);
    button.focus();
    await copyText("tea\nand cups");
    expect(copied).toEqual(["tea\nand cups"]);
    expect(document.querySelector("textarea")).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it("copies from inside an open dialog, which would take focus back", async () => {
    clipboard(undefined);
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    const button = document.createElement("button");
    dialog.append(button);
    document.body.append(dialog);
    button.focus();
    let inside = false;
    document.execCommand = vi.fn(() => {
      inside = dialog.contains(document.activeElement);
      return true;
    }) as typeof document.execCommand;
    await copyText("tea");
    expect(inside).toBe(true);
  });

  it("rejects and cleans up when nothing could be copied", async () => {
    clipboard(undefined);
    command(false);
    await expect(copyText("tea")).rejects.toThrow("could not be copied");
    expect(document.querySelector("textarea")).toBeNull();
  });
});
