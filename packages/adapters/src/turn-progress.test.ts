import { describe, expect, it } from "vitest";
import type { TurnCheckpoint } from "./turn-progress.js";
import { resumedTurnHistory } from "./turn-progress.js";

const picture = Buffer.alloc(300_000, 7).toString("base64");
const checkpoint = (value: Partial<TurnCheckpoint>): TurnCheckpoint => ({
  version: 1,
  runtimeKind: "pi",
  pin: {},
  history: [{ role: "user", content: "Earlier message" }],
  prompt: "Look at the screen",
  effects: [],
  ...value,
});

describe("resumedTurnHistory", () => {
  it.each([
    ["the built-in runtime", { type: "image", data: picture, mimeType: "image/png" }],
    [
      "Claude Code",
      { type: "image", source: { type: "base64", media_type: "image/png", data: picture } },
    ],
    ["a data address", { type: "input", image_url: `data:image/png;base64,${picture}` }],
    ["a tool call", { data: picture, mimeType: "image/png" }],
    ["a generated picture", { type: "imageGeneration", status: "completed", result: picture }],
  ])("leaves out picture data saved by %s and keeps the words around it", (_name, image) => {
    const saved = checkpoint({
      runtimeState: [{ role: "user", content: [{ type: "text", text: "See this" }, image] }],
      effects: [
        {
          id: "1",
          name: "computer_observe",
          digest: "d",
          state: "completed",
          result: { content: [{ type: "text", text: "Screen is ready" }, image] },
        },
      ],
    });
    const history = resumedTurnHistory(saved);
    const progress = history.at(-1)!.content;
    expect(history[0]).toEqual({ role: "user", content: "Earlier message" });
    expect(progress).toContain("See this");
    expect(progress).toContain("Screen is ready");
    expect(progress.split("[image data left out]")).toHaveLength(3);
    expect(progress.length).toBeLessThan(2_000);
    // The saved turn keeps the picture: a repeated call is still answered with it.
    expect(JSON.stringify(saved.runtimeState)).toContain(picture);
    expect(JSON.stringify(saved.effects)).toContain(picture);
  });

  it("keeps long text that is not a picture", () => {
    const text = "x".repeat(5_000);
    const progress = resumedTurnHistory(
      checkpoint({ runtimeState: [{ role: "assistant", content: [{ type: "text", text }] }] }),
    ).at(-1)!.content;
    expect(progress).toContain(text);
  });
});
