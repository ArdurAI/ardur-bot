// @vitest-environment jsdom

import { SpaceLearningConfigSchema } from "@ardurbot/contracts";
import { ORPCError } from "@orpc/client";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ list: vi.fn(), create: vi.fn(), get: vi.fn() }));
const memoryList = vi.hoisted(() => vi.fn(async (): Promise<unknown> => null));
vi.mock("../lib/rpc", () => ({
  rpc: {
    agentSkills: api,
    memory: { list: async () => (await memoryList()) ?? { items: [], nextCursor: null } },
    bots: {
      list: async () => [{ id: "bot-1", name: "Scout" }],
      listArchived: async () => [{ id: "bot-2", name: "Tea Bot" }],
    },
    learning: {
      summary: async () => ({ pendingCount: 0, appliedThisWeek: 0 }),
      list: async () => ({ reviews: [], proposals: [], pendingCount: 0, appliedThisWeek: 0 }),
      settings: async () => SpaceLearningConfigSchema.parse({ destination: null }),
      grants: async () => ({ grants: [], offers: [] }),
      journey: async () => [],
    },
  },
}));
vi.mock("../lib/artifact-open", () => ({ downloadArtifactBytes: vi.fn() }));
vi.mock("@lingui/core/macro", () => ({
  msg: (parts: TemplateStringsArray) => ({ id: parts.join(""), message: parts.join("") }),
}));
vi.mock("@lingui/react/macro", () => {
  const t = (parts: TemplateStringsArray, ...values: unknown[]) =>
    String.raw({ raw: parts }, ...values);
  return { useLingui: () => ({ t }), Trans: ({ children }: { children: ReactNode }) => children };
});
vi.mock("@ardurbot/ui-web", () => {
  const Container = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Button: ({ variant: _variant, ...props }: ComponentProps<"button"> & { variant?: string }) => (
      <button {...props} />
    ),
    Input: (props: ComponentProps<"input">) => <input {...props} />,
    NativeSelect: (props: ComponentProps<"select">) => <select {...props} />,
    NativeSelectOption: (props: ComponentProps<"option">) => <option {...props} />,
    Textarea: (props: ComponentProps<"textarea">) => <textarea {...props} />,
    Skeleton: Container,
    Tabs: Container,
    TabsList: Container,
    TabsTrigger: Container,
    TabsContent: Container,
  };
});

import { KnowledgeSection, SpaceMemorySection } from "./KnowledgeSection";

it("offers a new skill once the list is there, so the button does not move", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let arrive!: (skills: unknown[]) => void;
  api.list.mockReturnValueOnce(new Promise((resolve) => (arrive = resolve)));
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(<KnowledgeSection botId="bot-fixture" onSkillsChange={() => undefined} />),
    );
    expect(container.textContent).not.toContain("New skill");
    await act(async () => arrive([]));
    expect(container.textContent).toContain("New skill");
  } finally {
    api.list.mockReset();
    await act(async () => root.unmount());
  }
});

it("disables skill rows while a completed save is refreshing the catalog", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const skill = {
    id: "skill-fixture",
    name: "greeting",
    description: "Greet politely",
    content: "Hello",
  };
  let finishRefresh!: (value: (typeof skill)[]) => void;
  const refresh = new Promise<(typeof skill)[]>((resolve) => {
    finishRefresh = resolve;
  });
  api.list.mockResolvedValueOnce([skill]).mockReturnValueOnce(refresh);
  api.create.mockResolvedValue(skill);
  api.get.mockResolvedValue(skill);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const button = (text: string) => {
    const found = [...container.querySelectorAll("button")].find((entry) =>
      entry.textContent?.includes(text),
    );
    if (!found) throw new Error(`Missing button: ${text}`);
    return found;
  };
  try {
    await act(async () =>
      root.render(<KnowledgeSection botId="bot-fixture" onSkillsChange={() => undefined} />),
    );
    await act(async () => button("New skill").click());
    await act(async () => button("Save").click());
    expect(api.create).toHaveBeenCalledOnce();
    expect(api.list).toHaveBeenCalledTimes(2);
    expect(button("greeting").disabled).toBe(true);
    await act(async () => button("greeting").click());
    expect(api.get).not.toHaveBeenCalled();
    await act(async () => finishRefresh([skill]));
    expect(button("greeting").disabled).toBe(false);
    await act(async () => button("greeting").click());
    expect(container.querySelector("textarea")?.value).toBe("Hello");
  } finally {
    await act(async () => {
      finishRefresh([skill]);
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("says why a skill could not be saved and keeps the text", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.list.mockReset().mockResolvedValue([]);
  api.create
    .mockReset()
    .mockRejectedValueOnce(
      new ORPCError("CONFLICT", { message: "A skill with that name already exists." }),
    )
    .mockRejectedValueOnce(new Error("connection refused at 10.0.0.1"));
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const click = (text: string) =>
    act(async () =>
      [...container.querySelectorAll("button")]
        .find((entry) => entry.textContent === text)
        ?.click(),
    );
  try {
    await act(async () =>
      root.render(<KnowledgeSection botId="bot-fixture" onSkillsChange={() => undefined} />),
    );
    await click("New skill");
    await click("Save");
    expect(container.textContent).toContain("A skill with that name already exists.");
    expect(container.querySelector("textarea")?.value).toContain("my-skill");
    await click("Save");
    expect(container.textContent).toContain("Could not save skill");
    expect(container.textContent).not.toContain("10.0.0.1");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("names the space's documents and their bots instead of showing file names", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.list.mockReset().mockResolvedValue([]);
  const owner = { spaceId: "space", userId: "user" };
  const doc = (
    id: string,
    path: string,
    content: string,
    scopeKey: object,
    deletedAt?: string,
  ) => ({
    id,
    path,
    content,
    scopeKey: { ...owner, ...scopeKey },
    revision: 3,
    deletedAt: deletedAt ?? null,
    delivery: { status: "delivered" },
  });
  const group = { kind: "group", groupId: "group-1" };
  memoryList.mockResolvedValueOnce({
    items: [
      doc(
        "a",
        "skills/agent-1f0c.md",
        "---\nname: Pour tea\ndescription: Use when tea is poured\n---\n\n1. Pour",
        { kind: "bot", botId: "bot-1" },
      ),
      doc("b", "briefs/direct.md", "## Goal", { ...group, botId: "bot-1" }),
      doc("c", "briefs/group-1.md", "## Goal", { ...group, botId: "bot-2" }),
      doc("d", "MEMORY.md", "# Gone", { kind: "bot", botId: "bot-3" }),
      doc("e", "skills/agent-9d2e.md", "", { kind: "user" }, "2026-09-24T00:00:00.000Z"),
      doc("f", "topics/kettle.md", "# Kettle\n\nIt is blue.", { kind: "user" }),
      doc("g", "skills/taught-77aa.md", JSON.stringify({ whenToUse: "Fold a napkin" }), {
        kind: "user",
      }),
      doc("h", "learned/cm3.md", "- Green tea needs 80 degrees.\n- More", { kind: "user" }),
      doc("i", "learned/cm4.md", "", { kind: "user" }),
      doc("j", "preferences/cm5.md", "Short answers", { kind: "user" }),
      { ...doc("k", "user.md", "Likes tea", { kind: "user" }), kind: "profile" },
      doc("l", "Archived bots/Cup (old) (cm6)/briefs/direct.md", "## Goal", { kind: "user" }),
      doc("m", "Archived bots/Cup Bot (cm7)/MEMORY.md", "- Tea", { kind: "user" }),
    ],
    nextCursor: null,
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<SpaceMemorySection />));
    const rows = [...container.querySelectorAll("[data-testid=space-memory-list] [title]")].map(
      (row) => [...row.children].map((line) => line.textContent),
    );
    expect(rows).toEqual([
      ["Pour tea", "Scout"],
      ["Brief", "Scout"],
      ["Group brief", "Tea Bot"],
      ["Memory", "Unknown bot"],
      ["Skills", "My documents · Deleted"],
      ["Kettle", "My documents"],
      ["Fold a napkin", "My documents"],
      ["Green tea needs 80 degrees.", "My documents"],
      ["Learning", "My documents"],
      ["Preferences", "My documents"],
      ["Profile", "My documents"],
      ["Brief", "Kept from Cup (old)"],
      ["Memory", "Kept from Cup Bot"],
    ]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
