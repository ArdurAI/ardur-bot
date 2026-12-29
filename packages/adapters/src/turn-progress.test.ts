import { createHash } from "node:crypto";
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

  // Bytes of a real file differ, so its base64 has capitals, small letters and digits.
  const encoded = Buffer.concat(
    Array.from({ length: 60 }, (_, index) => createHash("sha512").update(`${index}`).digest()),
  ).toString("base64");
  const wrapped = encoded.repeat(10).replace(/.{76}/g, "$&\n");
  // Silence in a recording is one repeated value.
  const silence = (value: number) =>
    Buffer.alloc(300_000, value).toString("base64").replace(/.{76}/g, "$&\n");
  it.each([
    ["a document", { type: "document", source: { media_type: "application/pdf", data: picture } }],
    ["audio", { type: "audio", data: picture, mimeType: "audio/wav" }],
    ["a file inside text", { type: "text", text: `Saved as data:font/woff2;base64,${picture} ok` }],
    ["a silent recording with line breaks", { type: "text", text: `A\n${silence(0xff)}\nDone` }],
    ["a file of zeros with line breaks", { type: "text", text: `A\n${silence(0)}\nDone` }],
    ["encoded output with line breaks", { type: "text", text: `Output\n${wrapped}\nDone` }],
    ["lines of 60", { type: "text", text: encoded.replace(/.{60}/g, "$&\n") }],
    ["lines of 64", { type: "text", text: encoded.replace(/.{64}/g, "$&\r\n") }],
    [
      "a tool result written as JSON",
      {
        type: "text",
        text: JSON.stringify({ stdout: encoded.replace(/.{76}/g, "$&\n"), code: 0 }),
      },
    ],
  ])("leaves out the data of %s", (_name, item) => {
    const progress = resumedTurnHistory(
      checkpoint({ runtimeState: [{ role: "user", content: [item] }] }),
    ).at(-1)!.content;
    expect(progress.split("[encoded data left out]")).toHaveLength(2);
    expect(progress.length).toBeLessThan(1_000);
  });

  it.each([
    ["in one piece", encoded.repeat(4_000)],
    ["in lines inside JSON", JSON.stringify(encoded.repeat(4_000).replace(/.{76}/g, "$&\n"))],
  ])("leaves out a file of 20 megabytes %s", (_name, data) => {
    expect(data.length).toBeGreaterThan(20_000_000);
    const progress = resumedTurnHistory(
      checkpoint({ runtimeState: [{ role: "user", content: [{ type: "document", data }] }] }),
    ).at(-1)!.content;
    expect(progress.length).toBeLessThan(1_000);
  });

  it.each([
    ["directly after each other", "\n"],
    ["with an empty line between them", "\n\n"],
    ["with a name between them", "\nsecond.png\n"],
  ])("leaves out two files %s", (_name, between) => {
    const lines = Buffer.alloc(30_001, createHash("sha512").update("file").digest())
      .toString("base64")
      .replace(/.{76}/g, "$&\n");
    const text = `${lines}${between}${lines}`;
    for (const content of [text, JSON.stringify({ stdout: text })]) {
      const progress = resumedTurnHistory(
        checkpoint({ runtimeState: [{ role: "user", content }] }),
      ).at(-1)!.content;
      expect(progress.split("[encoded data left out]")).toHaveLength(3);
      expect(progress.length).toBeLessThan(1_200);
      if (between.includes("second.png")) expect(progress).toContain("second.png");
    }
  });

  it("leaves out a file on the same line as a long hash", () => {
    const hash = "0a1b2c3d".repeat(16);
    const content = `${encoded.repeat(10)} ${hash}\n${hash}`;
    const progress = resumedTurnHistory(
      checkpoint({ runtimeState: [{ role: "user", content }] }),
    ).at(-1)!.content;
    expect(progress.split("[encoded data left out]")).toHaveLength(2);
    expect(progress.split(hash)).toHaveLength(3);
  });

  it("keeps the words next to encoded output", () => {
    const content = `Output\n${wrapped}\nDone`;
    const progress = resumedTurnHistory(
      checkpoint({ runtimeState: [{ role: "user", content }] }),
    ).at(-1)!.content;
    expect(progress).toContain("Output\\n[encoded data left out]");
    expect(progress).toContain("\\nDone");
  });

  it.each([
    ["a path", "/srv/projects/customer-records/generated/reports/quarterly-report-2026-0001"],
    [
      "a path with words after it",
      `/srv/projects/Customer-records/${"generated/".repeat(5)}a.txt ok`,
    ],
    ["a file hash", createHash("sha256").update("a").digest("hex")],
  ])("keeps %s directly before and after encoded output", (_name, line) => {
    // Only full lines, so nothing but the text shows where the data ends.
    const file = Buffer.alloc(3_648, createHash("sha512").update("file").digest())
      .toString("base64")
      .match(/.{76}/g)!
      .join("\n");
    const recording = silence(0xff).match(/.{76}/g)!.join("\n");
    const texts = [file, recording].map(
      (data) => `${line}\n${line}/b\n${data}\n${line}\n${line}/b\nDone`,
    );
    for (const content of [...texts, JSON.stringify({ stdout: texts[0] })]) {
      const progress = resumedTurnHistory(
        checkpoint({ runtimeState: [{ role: "user", content }] }),
      ).at(-1)!.content;
      expect(progress.split("[encoded data left out]")).toHaveLength(2);
      expect(progress.split(line)).toHaveLength(5);
      expect(progress.length).toBeLessThan(1_500);
    }
  });

  it.each([
    ["words", "The build passed and the page opens. ".repeat(200)],
    ["file names", "packages_adapters_index\n".repeat(200)],
    ["commit ids", `${"0a1b2c3d4e".repeat(4)}\n`.repeat(200)],
    ["long folder paths", `${"/srv/projects/2026-Reports/shared_files".repeat(3)}\n`.repeat(40)],
    ["file hashes", `${"0a1b2c3d".repeat(16)}\n`.repeat(40)],
    ["very many file hashes", `${"0a1b2c3d".repeat(16)}\n`.repeat(400)],
    [
      "very many folder paths",
      `${"/srv/projects/2026-Reports/shared_files".repeat(3)}\n`.repeat(400),
    ],
    [
      "many file hashes of one line length",
      Array.from({ length: 400 }, (_, index) =>
        createHash("sha256").update(`${index}`).digest("hex"),
      ).join("\n"),
    ],
    [
      "many folder paths of one line length",
      Array.from(
        { length: 400 },
        (_, index) =>
          `/srv/projects/2026-rpt/shared_files/generated/generated/generated/batch-${1_000 + index}`,
      ).join("\n"),
    ],
    ["separators", `${"=".repeat(80)}\n`.repeat(40)],
    ["digits", "0123456789".repeat(400)],
    ["a table inside JSON", JSON.stringify("Berlin\t2026\tOpen\tA1\n".repeat(200))],
    ["escaped characters", "\\u4e2d\\u6587".repeat(2_000)],
  ])("keeps long text made of %s", (_name, text) => {
    const progress = resumedTurnHistory(
      checkpoint({ runtimeState: [{ role: "assistant", content: [{ type: "text", text }] }] }),
    ).at(-1)!.content;
    expect(progress).toContain(JSON.stringify(text).slice(1, -1));
  });
});
