// @vitest-environment jsdom
import type { TeamRow } from "@ardurbot/contracts";
import { TEAM_REFRESH_MS } from "@ardurbot/core";
import type { ReactNode } from "react";
import { act, createElement, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import PeerConversationRoute from "../app/peer-conversation";
import TeamScreen from "../app/team";
import WorkspaceTasksScreen from "../app/workspace-tasks";
import { acceptTeamTask, loadTeamRows, stopTeamTask } from "./team";

const navigation = vi.hoisted(() => ({ push: vi.fn(), params: {} as Record<string, string> }));
const threadCalls = vi.hoisted(() => ({ rpc: vi.fn() }));
let focused = true;
vi.mock("./api", () => ({ rpc: threadCalls.rpc }));
vi.mock("@ardurbot/chat-ui/native", () => ({
  ChatMarkdown: ({ children }: { children: ReactNode }) => createElement("article", null, children),
}));
vi.mock("./appearance", () => ({ mobileTokens: () => ({}) }));

vi.mock("./team", () => ({
  loadTeamRows: vi.fn(),
  acceptTeamTask: vi.fn(),
  stopTeamTask: vi.fn(),
  mobileTeamRow: (row: TeamRow) => ({
    name: row.botName,
    text: "Done — waiting for your OK",
    stop: row.canStop,
    accept: row.canAccept,
  }),
}));
vi.mock("./i18n", () => ({
  t: (text: string) => text,
  useI18n: () => ({ t: (text: string) => text }),
}));
vi.mock("./native", () => ({ useMobileTokens: () => ({}), useResolvedAppearance: () => "light" }));
vi.mock("expo-router", () => ({
  Stack: { Screen: () => null },
  useRouter: () => navigation,
  useLocalSearchParams: () => navigation.params,
  useFocusEffect: (effect: () => void) =>
    useEffect(() => {
      if (focused) return effect();
    }, [effect, focused]),
}));
vi.mock("react-native", () => ({
  StyleSheet: { create: (styles: unknown) => styles },
  Alert: { alert: vi.fn() },
  ActivityIndicator: () => null,
  View: ({ children }: { children: ReactNode }) => createElement("div", null, children),
  ScrollView: ({ children }: { children: ReactNode }) => createElement("section", null, children),
  Text: ({ children }: { children: ReactNode }) => createElement("span", null, children),
  Button: ({
    title,
    onPress,
    disabled,
  }: {
    title: string;
    onPress: () => void;
    disabled: boolean;
  }) => createElement("button", { type: "button", onClick: onPress, disabled }, title),
  FlatList: ({
    data,
    renderItem,
  }: {
    data: TeamRow[];
    renderItem: (value: { item: TeamRow }) => ReactNode;
  }) =>
    createElement(
      "div",
      null,
      data.map((item) => createElement("div", { key: item.botId }, renderItem({ item }))),
    ),
}));

beforeAll(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterAll(() => {
  vi.unstubAllGlobals();
});

it("renders the native list and wires both shared task controls", async () => {
  vi.mocked(loadTeamRows).mockResolvedValue({
    rows: [
      { botId: "worker", botName: "Reviewer", state: "completed", canStop: true, canAccept: true },
    ] as TeamRow[],
    hostLabel: "This Mac",
  });
  const node = document.createElement("div");
  const root = createRoot(node);
  await act(async () => root.render(createElement(TeamScreen)));
  expect(node.textContent).toContain("Reviewer");
  expect(node.textContent).toContain("Done — waiting for your OK");
  const buttons = [...node.querySelectorAll("button")];
  await act(async () => buttons.find((button) => button.textContent === "Stop")!.click());
  expect(stopTeamTask).toHaveBeenCalledWith(expect.objectContaining({ botId: "worker" }));
  await act(async () => buttons.find((button) => button.textContent === "Accept")!.click());
  expect(acceptTeamTask).toHaveBeenCalledWith(expect.objectContaining({ botId: "worker" }));
  await act(async () => root.unmount());
});

it("a poll started before Stop cannot restore the stopped task", async () => {
  vi.useFakeTimers();
  const running = {
    rows: [{ botId: "worker", botName: "Worker", canStop: true }] as TeamRow[],
    hostLabel: "This Mac" as const,
  };
  let finish!: (value: typeof running) => void;
  vi.mocked(loadTeamRows)
    .mockResolvedValueOnce(running)
    .mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    )
    .mockResolvedValue({ ...running, rows: [] });
  const node = document.createElement("div");
  const root = createRoot(node);
  const stop = () => [...node.querySelectorAll("button")].find((b) => b.textContent === "Stop");
  try {
    await act(async () => root.render(createElement(TeamScreen)));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TEAM_REFRESH_MS);
    });
    await act(async () => stop()!.click());
    expect(stop()).toBeUndefined();
    await act(async () => finish(running));
    expect(stop()).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
  }
});

it("does not restore the old thread's stop control after tasks regain focus", async () => {
  navigation.params = { botId: "worker" };
  const empty = { runs: [], routines: [], delegations: [] };
  let finish!: (value: unknown) => void;
  threadCalls.rpc
    .mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    )
    .mockResolvedValue(empty);
  const node = document.createElement("div");
  const root = createRoot(node);
  const render = () => act(async () => root.render(createElement(WorkspaceTasksScreen)));
  try {
    await render();
    focused = false;
    await render();
    focused = true;
    await render();
    expect(node.textContent).toContain("Nothing running or queued");
    await act(async () =>
      finish({
        ...empty,
        runs: [{ botId: "worker", threadId: "old", runId: "run", status: "running" }],
      }),
    );
    expect(node.textContent).not.toContain("Stop work in this conversation");
  } finally {
    focused = true;
    navigation.params = {};
    await act(async () => root.unmount());
  }
});

it("routes the advertised peer conversation with its participant and room", async () => {
  navigation.push.mockClear();
  threadCalls.rpc.mockResolvedValue({
    messages: [
      {
        id: "sent",
        role: "bot",
        botId: "coordinator",
        blocks: [
          { kind: "bot_message_sent", toBotId: "worker", toBotName: "Worker", text: "Request" },
        ],
      },
      {
        id: "message",
        role: "bot",
        replyToMessageId: "sent",
        blocks: [
          {
            kind: "bot_message_received",
            fromBotId: "worker",
            fromBotName: "Worker",
            text: "Selected exchange",
          },
        ],
      },
    ],
    olderCursor: null,
  });
  vi.mocked(loadTeamRows).mockResolvedValue({
    rows: [
      {
        botId: "coordinator",
        botName: "Coordinator",
        latestPeerBotId: "worker",
        latestPeerBotName: "Worker",
        latestDeliveryGroupId: "room",
      },
    ] as TeamRow[],
    hostLabel: undefined,
  });
  const node = document.createElement("div");
  const root = createRoot(node);
  try {
    await act(async () => root.render(createElement(TeamScreen)));
    await act(async () =>
      [...node.querySelectorAll("button")]
        .find((button) => button.textContent === "Conversation with {name}")!
        .click(),
    );
    expect(navigation.push).toHaveBeenCalledWith({
      pathname: "/peer-conversation",
      params: expect.objectContaining({
        botId: "coordinator",
        groupId: "room",
        peerBotId: "worker",
      }),
    });
    navigation.params = navigation.push.mock.calls[0]![0].params;
    await act(async () => root.render(createElement(PeerConversationRoute)));
    expect(threadCalls.rpc).toHaveBeenCalledWith(
      "threads/messages",
      expect.objectContaining({
        groupId: "room",
        includePeerRuns: true,
      }),
    );
    expect(node.textContent).toContain("Selected exchange");
  } finally {
    await act(async () => root.unmount());
  }
});

it("shows only the selected coordinator's room exchange with a worker", async () => {
  threadCalls.rpc.mockResolvedValue({
    messages: [
      {
        id: "a-sent",
        role: "bot",
        botId: "a",
        blocks: [
          {
            kind: "bot_message_sent",
            toBotId: "w",
            toBotName: "Worker",
            text: "A request",
            deliveryId: "a-delivery",
          },
        ],
      },
      {
        id: "a-reply",
        role: "user",
        replyToMessageId: "a-sent",
        blocks: [
          {
            kind: "bot_message_received",
            fromBotId: "w",
            fromBotName: "Worker",
            text: "A reply",
            deliveryId: "a-reply-delivery",
          },
        ],
      },
      {
        id: "b-sent",
        role: "bot",
        botId: "b",
        blocks: [
          {
            kind: "bot_message_sent",
            toBotId: "w",
            toBotName: "Worker",
            text: "B request",
            deliveryId: "b-delivery",
          },
        ],
      },
      {
        id: "b-reply",
        role: "user",
        replyToMessageId: "b-sent",
        blocks: [
          {
            kind: "bot_message_received",
            fromBotId: "w",
            fromBotName: "Worker",
            text: "B reply",
            deliveryId: "b-reply-delivery",
          },
        ],
      },
    ],
    olderCursor: null,
  });
  for (const [botId, botName, own, other] of [
    ["a", "Coordinator A", "A", "B"],
    ["b", "Coordinator B", "B", "A"],
  ] as const) {
    navigation.params = { botId, botName, groupId: "room", peerBotId: "w", peerName: "Worker" };
    const node = document.createElement("div");
    const root = createRoot(node);
    try {
      await act(async () => root.render(createElement(PeerConversationRoute)));
      expect(node.textContent).toContain(`${botName}${own} request`);
      expect(node.textContent).toContain(`Worker${own} reply`);
      expect(node.textContent).not.toContain(`${other} request`);
      expect(node.textContent).not.toContain(`${other} reply`);
    } finally {
      await act(async () => root.unmount());
    }
  }
});

it.each([false, true, undefined])(
  "renders the native run effort with evidence %s",
  async (effortAttested) => {
    vi.mocked(loadTeamRows).mockResolvedValue({
      rows: [
        {
          botId: "worker",
          botName: "Reviewer",
          state: "completed",
          canStop: false,
          canAccept: false,
          executing: {
            pin: { runtimeKind: "claude-code", modelId: "claude-opus-5", effort: "high" },
            runtimeInfo: { runtimeKind: "claude-code", effortAttested },
          },
        },
      ] as TeamRow[],
      hostLabel: "This Mac",
    });
    const node = document.createElement("div");
    const root = createRoot(node);
    await act(async () => root.render(createElement(TeamScreen)));
    expect(node.textContent).toContain(
      `claude-opus-5 · high${effortAttested ? "" : " · requested"}`,
    );
    expect(node.textContent?.includes("requested")).toBe(effortAttested !== true);
    await act(async () => root.unmount());
  },
);
