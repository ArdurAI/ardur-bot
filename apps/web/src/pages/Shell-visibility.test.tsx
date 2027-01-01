// @vitest-environment jsdom
// Behavioural coverage for the workspace pane's screen-visibility rules. These
// render the real ShellPage against a scripted RPC surface and assert on the
// requests the shell actually makes (screen, heartbeat, boot, takeover) and on
// the keep-alive interval it really holds — never on Shell.tsx's source text.
import type {
  Bot,
  ComputerStatus,
  Group,
  ProductEvent,
  Routine,
  ThreadMessage,
  ThreadSnapshot,
  WorkspaceContext,
} from "@ardurbot/contracts";
import type { ReactNode } from "react";
import { act, StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { Link, MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const computerFor = (botId: string, graphical: boolean): ComputerStatus => ({
  botId,
  computerId: `computer-${botId}`,
  mode: "team",
  kind: graphical ? "e2b" : "kubernetes",
  state: "running",
  capabilities: { graphical, interactiveTerminal: !graphical },
  controlHolder: "none",
  controlBotId: null,
  takeoverRequested: false,
  screenAvailable: graphical,
  screenWidth: 1280,
  screenHeight: 800,
  homeRevision: "saved",
  busyBotName: null,
  canUpdate: false,
});

const snapshotFor = (botId: string, graphical: boolean): ThreadSnapshot => ({
  threadId: `thread-${botId}`,
  cursor: 0,
  messages: [],
  olderCursor: null,
  botId,
  run: null,
  computer: computerFor(botId, graphical),
});

const botFor = (id: string, name: string): Bot => ({
  id,
  spaceId: "space-1",
  name,
  title: "",
  description: "",
  instructions: "",
  color: "slate",
  notifyOnFinish: true,
  pinned: false,
  sectionId: null,
  archivedAt: null,
  unread: false,
  parentBotId: null,
  memoryScope: null,
  threadId: `thread-${id}`,
  preview: "",
  status: "idle",
  computerMode: "team",
  updatedAt: "2026-09-28T00:00:00Z",
  createdAt: "2026-09-28T00:00:00Z",
  voiceId: null,
  autoSpeak: false,
  modelProvider: null,
  modelId: null,
  thinkingLevel: null,
  teamChatAmbientEnabled: false,
  teamChatRules: "",
  webhookConfigured: false,
  spawnKey: null,
  runtimeKind: "pi",
});

const state = vi.hoisted(
  () =>
    ({}) as {
      bots: Bot[];
      groups: Group[];
      threads: Record<string, ThreadSnapshot>;
      calls: string[];
      screenRequestedBots: string[];
      bootstrapBotId?: string;
      bootstrapGate?: Promise<void>;
      bootstrapRoutines: Routine[];
      bootstrapThread?: ThreadSnapshot;
      chatListError?: unknown;
      listError?: unknown;
      takeoverRejections: number;
      takeoverFailures: number;
      terminalAvailable: boolean;
      workspaceContexts: Record<string, WorkspaceContext>;
      desktopHostEnabled: boolean;
    },
);
state.bots = [botFor("bot-1", "Graphical"), botFor("bot-2", "Plain")];
state.groups = [];
state.threads = {
  "bot-1": snapshotFor("bot-1", true),
  "bot-2": snapshotFor("bot-2", false),
};
state.calls = [];
state.screenRequestedBots = [];
state.takeoverRejections = 0;
state.takeoverFailures = 0;

const TAKEOVER_BUSY_MESSAGE = "A run is still active on this computer";

/** Pushes real ProductEvents into the mocked threads.subscribe stream. */
const bus = vi.hoisted(() => {
  const queue: ProductEvent[] = [];
  const waiting: Array<() => void> = [];
  let seq = 0;
  return {
    reset() {
      queue.length = 0;
      waiting.length = 0;
      seq = 0;
    },
    nextSeq() {
      return seq + 1;
    },
    push(botId: string, type: string, payload: Record<string, unknown> = {}) {
      seq += 1;
      queue.push({
        id: `event-${seq}`,
        spaceId: "space-1",
        threadId: `thread-${botId}`,
        botId,
        seq,
        type,
        runId: `run-${seq}`,
        createdAt: "2026-09-28T00:00:00Z",
        payload,
      } as ProductEvent);
      for (const wake of waiting.splice(0)) wake();
    },
    stream: {
      [Symbol.asyncIterator]() {
        let index = 0;
        return {
          async next(): Promise<IteratorResult<ProductEvent>> {
            if (index < queue.length) return { value: queue[index++]!, done: false };
            await new Promise<void>((resolve) => waiting.push(resolve));
            return { value: queue[index++]!, done: false };
          },
        };
      },
    },
  };
});

vi.mock("../lib/rpc", () => {
  const record = (name: string) => {
    // Record synchronously so interval callbacks can be identified by what
    // they fire, without waiting a microtask for an async wrapper; read the
    // shared state lazily because this factory is hoisted above its setup.
    const call = () => {
      state.calls.push(name);
      return undefined as unknown;
    };
    return () => Promise.resolve(call());
  };
  const navigation = () => ({
    current: {
      id: "space-1",
      name: "Space",
      bots: state.bots,
      groups: state.groups,
      externalConversations: [],
      botSections: [],
    },
    spaces: [
      {
        id: "space-1",
        name: "Space",
        isDefault: true,
        hasContent: state.bots.length > 0,
        bots: state.bots,
        groups: state.groups,
        botSections: [],
      },
    ],
  });
  const chatListCall = async (name: string) => {
    state.calls.push(name);
    if (state.chatListError) throw state.chatListError;
  };
  return {
    rpc: {
      bootstrap: async () => {
        state.calls.push("bootstrap");
        await state.bootstrapGate;
        return {
          me: {
            userId: "user-1",
            email: "owner@example.test",
            name: "Owner",
            spaceId: "space-1",
            isDeploymentOwner: true,
            needsModel: false,
            defaultProvider: null,
            defaultModel: null,
            computerHost: null,
            canChooseHostComputer: false,
            sandboxProvider: "fake",
            avatarStyle: "robot",
          },
          bots: state.bots,
          groups: state.groups,
          botSections: [],
          archivedBots: [],
          archivedGroups: [],
          thread: state.bootstrapThread ?? state.threads[state.bootstrapBotId ?? "bot-1"] ?? null,
          routines: state.bootstrapRoutines,
          spaces: [
            {
              id: "space-1",
              name: "Space",
              isDefault: true,
              hasContent: state.bots.length > 0,
              bots: state.bots,
              groups: state.groups,
              botSections: [],
            },
          ],
        };
      },
      groups: {
        remove: async (input: { groupId: string }) => {
          state.calls.push("groups.remove");
          state.groups = state.groups.filter((group) => group.id !== input.groupId);
        },
      },
      bots: {
        reorder: async () => chatListCall("bots.reorder"),
        duplicate: async () => {
          await chatListCall("bots.duplicate");
          return { id: "bot-copy" };
        },
        update: async () => chatListCall("bots.update"),
        archive: async () => chatListCall("bots.archive"),
      },
      spaces: {
        list: async () => {
          state.calls.push("spaces.list");
          if (state.listError) throw state.listError;
          return navigation();
        },
      },
      threads: {
        get: async (input: { botId?: string; groupId?: string }) => {
          state.calls.push("threads.get");
          return state.threads[input.groupId ?? input.botId ?? "bot-1"] ?? null;
        },
        head: record("threads.head"),
        subscribe: async () => {
          state.calls.push("threads.subscribe");
          return bus.stream;
        },
        messages: record("threads.messages"),
        markRead: record("threads.markRead"),
        markUnread: async () => chatListCall("threads.markUnread"),
        send: record("threads.send"),
        stop: record("threads.stop"),
        answer: record("threads.answer"),
        clear: record("threads.clear"),
        react: record("threads.react"),
        followUp: record("threads.followUp"),
        restart: record("threads.restart"),
      },
      computer: {
        connections: async () => [],
        list: async () => [],
        status: async (input?: { botId?: string }) => {
          state.calls.push("computer.status");
          const botId = input?.botId ?? "bot-1";
          return state.threads[botId]?.computer ?? computerFor(botId, true);
        },
        boot: async (input?: { botId?: string }) => {
          state.calls.push("computer.boot");
          const botId = input?.botId ?? "bot-1";
          return state.threads[botId]?.computer ?? computerFor(botId, true);
        },
        stop: record("computer.stop"),
        recover: record("computer.recover"),
        reset: record("computer.reset"),
        update: record("computer.update"),
        updates: async () => [],
        release: record("computer.release"),
        takeover: async () => {
          state.calls.push("computer.takeover");
          state.takeoverRejections += 1;
          if (state.takeoverRejections <= state.takeoverFailures)
            throw new Error(TAKEOVER_BUSY_MESSAGE);
          return { leaseId: "lease", expiresAt: "2026-10-01T00:00:00Z" };
        },
        screenUrl: async (input: { botId: string }) => {
          state.calls.push("computer.screenUrl");
          state.screenRequestedBots.push(input.botId);
          return { url: `https://screen.example/${input.botId}` };
        },
        heartbeat: record("computer.heartbeat"),
      },
      routines: { list: record("routines.list") },
      skills: { list: record("skills.list"), stop: record("skills.stop") },
      memory: { providerConfig: record("memory.providerConfig") },
      notifications: { activity: record("notifications.activity") },
      voice: {
        status: record("voice.status"),
        voices: async () => {
          state.calls.push("voice.voices");
          return [];
        },
        catalog: record("voice.catalog"),
      },
      messaging: { status: record("messaging.status") },
      preferences: { get: record("preferences.get"), update: record("preferences.update") },
      me: async () => ({
        userId: "user-1",
        email: "owner@example.test",
        name: "Owner",
        spaceId: "space-1",
        isDeploymentOwner: true,
        needsModel: false,
        defaultProvider: null,
        defaultModel: null,
        computerHost: null,
        canChooseHostComputer: false,
        sandboxProvider: "fake",
        avatarStyle: "robot",
      }),
      models: {
        validatePin: async () => ({ ok: true }),
        list: async () => {
          state.calls.push("models.list");
          return [];
        },
        credentials: async () => {
          state.calls.push("models.credentials");
          return [];
        },
      },

      runs: { list: record("runs.list") },
      team: { board: record("team.board") },
      search: { query: record("search.query") },
      integrations: { list: record("integrations.list") },
      mcp: { servers: { list: record("mcp.servers.list") } },
      connectors: { summary: record("connectors.summary") },
      workspace: {
        list: async ({ botId }: { botId: string }) => ({
          context: state.workspaceContexts[botId],
          entries: [],
        }),
        describe: async ({ botId }: { botId: string }) => {
          state.calls.push("workspace.describe");
          return (
            state.workspaceContexts[botId] ?? {
              botId,
              computerId: state.threads[botId]?.computer?.computerId ?? null,
              generation: 1,
              files: "unavailable",
              runsOnHost: false,
              observedAt: "2026-09-28T00:00:00.000Z",
            }
          );
        },
        tasks: record("workspace.tasks"),
        git: async () => ({
          context: {
            botId: "bot-1",
            computerId: "computer-bot-1",
            rootId: "root-1",
            generation: 1,
            files: "live",
            git: true,
            observedAt: "2026-09-28T00:00:00.000Z",
          },
          status: "unavailable",
        }),
      },
      terminal: {
        available: async () => ({ available: state.terminalAvailable }),
        ticket: record("terminal.ticket"),
        close: record("terminal.close"),
      },
      goals: { get: record("goals.get") },
      botComms: { getPolicy: async () => null },
      evidence: { runSummary: async () => null },
      onboarding: { promptFocus: record("onboarding.promptFocus") },
      agentSkills: { list: async () => [] },
      connections: {
        list: async () => {
          state.calls.push("connections.list");
          return [];
        },
        catalog: async () => [],
      },
      usage: { summary: record("usage.summary") },
      export: { bot: record("export.bot") },
      artifacts: { create: record("artifacts.create") },
      boards: { list: record("boards.list") },
      board: { view: async () => ({ bots: [], workspaces: [] }) },
      scratchpad: { list: async () => [] },
      delegations: { policy: async () => ({ mode: "any" }) },
      system: { dispatch: record("system.dispatch") },
    },
    selectedSpaceId: () => "space-1",
    selectSpace: () => true,
    clearSpaceSelection: () => undefined,
    withSpaceHeaders: (init?: HeadersInit) => new Headers(init),
  };
});

vi.mock("../lib/auth", () => ({
  authClient: {
    useSession: () => ({
      data: { user: { id: "user-1", name: "Owner" } },
      isPending: false,
      error: null,
    }),
  },
}));
vi.mock("../lib/performance", () => ({ markOnce: vi.fn(), markAfterPaint: vi.fn() }));
vi.mock("../components/FeatureDocsLink", () => ({ FeatureDocsLink: () => null }));
vi.mock("./RoutineHistory", () => ({ RoutineHistory: () => null }));
vi.mock("./RoutineSchedule", () => ({ RoutineSchedule: () => null }));
vi.mock("./ScratchpadSection", () => ({ ScratchpadSection: () => null }));
vi.mock("./KnowledgeSection", () => ({ KnowledgeSection: () => null }));
vi.mock("../lib/desktop", async (original) => ({
  ...(await original<object>()),
  desktopBridge: () => (state.desktopHostEnabled ? { platform: "linux", host: {} } : undefined),
}));
vi.mock("../components/composer/ComposerTools", () => ({
  ComposerTools: ({ canAddFolder }: { canAddFolder: boolean }) => (
    <button type="button" data-testid="composer-folder" disabled={!canAddFolder}>
      Add folder
    </button>
  ),
}));
vi.mock("./shell/command-palette", () => ({
  CommandPalette: ({
    open,
    workspaceTabs,
    onOpenWorkspaceTab,
  }: {
    open: boolean;
    workspaceTabs: Array<{ id: string; label: string }>;
    onOpenWorkspaceTab(tab: string): void;
  }) =>
    open ? (
      <div data-testid="workspace-commands">
        {workspaceTabs.map((tab) => (
          <button
            type="button"
            key={tab.id}
            data-command={tab.id}
            onClick={() => onOpenWorkspaceTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>
    ) : null,
}));
vi.mock("./shell/terminal-session", () => ({
  default: () => {
    useEffect(() => {
      state.calls.push("session.mount");
      return () => {
        state.calls.push("session.close");
      };
    }, []);
    return <div data-pane-session>Shell scrollback</div>;
  },
}));
vi.mock("@lingui/react/macro", () => {
  const tag = (parts: TemplateStringsArray, ...values: unknown[]) =>
    typeof parts === "string"
      ? parts
      : parts.reduce((text, part, i) => text + part + (String(values[i - 1] ?? "") ?? ""), "");
  return {
    Trans: ({ children }: { children: ReactNode }) => children,
    useLingui: () => ({ t: tag }),
  };
});
vi.mock("@lingui/react", () => {
  const tag = (parts: TemplateStringsArray, ...values: unknown[]) =>
    parts.reduce((text, part, i) => text + part + (String(values[i - 1] ?? "") ?? ""), "");
  return {
    I18nProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
    useLingui: () => ({ i18n: { _: (m: unknown) => m, locale: "en" }, t: tag }),
  };
});
vi.mock("@lingui/core/macro", () => {
  const tag = (parts: TemplateStringsArray, ...values: unknown[]) =>
    parts.reduce((text, part, i) => text + part + (String(values[i - 1] ?? "") ?? ""), "");
  return {
    t: tag,
    msg: tag,
    plural: tag,
    select: tag,
    selectOrdinal: tag,
    defineMessage: tag,
  };
});
vi.mock("../components/PreferencesProvider", () => ({
  PreferencesProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  usePreferences: () => ({
    preferences: {},
    ready: true,
    update: async () => {},
    reload: () => {},
  }),
}));

import { ORPCError } from "@orpc/client";
import { rpc } from "../lib/rpc";
import { ShellPage } from "./Shell";
import * as workspaceFileSessions from "./workspace/file-sessions";

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

/** Heartbeat intervals the shell holds right now (captured via setInterval). */
let liveIntervals: Map<number, { fn: () => void; delay: number }>;
let intervalSeq = 0;
const realSetInterval = window.setInterval;
const realClearInterval = window.clearInterval;
let savedLayouts: Map<string, string>;
let narrowWindow = false;

beforeEach(() => {
  state.chatListError = undefined;
  state.listError = undefined;
  savedLayouts = new Map();
  narrowWindow = false;
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => savedLayouts.get(key) ?? null,
      setItem: (key: string, value: string) => savedLayouts.set(key, value),
      removeItem: (key: string) => savedLayouts.delete(key),
      clear: () => savedLayouts.clear(),
    },
  });
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  window.matchMedia = ((query: string) => ({
    matches: query.includes("min-width")
      ? !narrowWindow
      : query.includes("max-width") && narrowWindow,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    onchange: null,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  Element.prototype.scrollTo = () => {};
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  liveIntervals = new Map();
  intervalSeq = 0;
  window.setInterval = ((fn: () => void, delay?: number, ...rest: unknown[]) => {
    const id = ++intervalSeq;
    if (typeof fn === "function") {
      liveIntervals.set(id, { fn, delay: delay ?? 0 });
      return id as unknown as ReturnType<typeof window.setInterval>;
    }
    return realSetInterval(fn as never, delay, ...(rest as never[]));
  }) as typeof window.setInterval;
  window.clearInterval = ((id: number) => {
    liveIntervals.delete(id);
    return realClearInterval(id);
  }) as typeof window.clearInterval;

  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  state.calls.length = 0;
  state.screenRequestedBots = [];
  state.bootstrapBotId = undefined;
  state.bootstrapGate = undefined;
  state.bootstrapThread = undefined;
  state.bootstrapRoutines = [];
  state.groups = [];
  state.takeoverRejections = 0;
  state.takeoverFailures = 0;
  state.terminalAvailable = false;
  state.workspaceContexts = {};
  state.desktopHostEnabled = false;
  state.threads = {
    "bot-1": snapshotFor("bot-1", true),
    "bot-2": snapshotFor("bot-2", false),
  };
});

afterEach(async () => {
  window.setInterval = realSetInterval;
  window.clearInterval = realClearInterval;
  root.render(null);
  await new Promise((resolve) => setTimeout(resolve, 60));
  host.remove();
});

const tick = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));

it.each(["docker", "podman"] as const)(
  "uses API workspace policy for a legacy desktop %s connection",
  async (engine) => {
    state.desktopHostEnabled = true;
    state.threads["bot-1"]!.computer = {
      ...computerFor("bot-1", true),
      kind: "desktop",
      connectionId: `saved-${engine}`,
    };
    state.workspaceContexts["bot-1"] = {
      botId: "bot-1",
      computerId: "computer-bot-1",
      generation: 1,
      files: "live",
      runsOnHost: false,
      observedAt: "2026-09-28T00:00:00.000Z",
    };
    await renderShell("/app/bot-1");
    await openWorkspacePane();
    expect(host.querySelector<HTMLButtonElement>('[data-testid="composer-folder"]')?.disabled).toBe(
      true,
    );
    const apple = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "k",
        code: "KeyK",
        metaKey: apple,
        ctrlKey: !apple,
        bubbles: true,
      }),
    );
    await until(() => host.querySelector('[data-testid="workspace-commands"]') !== null);
    expect(host.querySelector('[data-command="files"]')).not.toBeNull();
    click(host.querySelector('[data-command="files"]'));
    await until(() => paneTab("Files") !== undefined);
    expect(paneTab("Files")).toBeDefined();
  },
);

it("keeps connectionless host folder references and omits implicit workspace files", async () => {
  state.desktopHostEnabled = true;
  state.threads["bot-1"]!.computer = {
    ...computerFor("bot-1", true),
    kind: "desktop",
    connectionId: null,
  };
  state.workspaceContexts["bot-1"] = {
    botId: "bot-1",
    computerId: "computer-bot-1",
    generation: 1,
    files: "unavailable",
    runsOnHost: true,
    observedAt: "2026-09-28T00:00:00.000Z",
  };
  await renderShell("/app/bot-1");
  await openWorkspacePane();
  expect(paneTab("Files")).toBeUndefined();
  expect(host.querySelector<HTMLButtonElement>('[data-testid="composer-folder"]')?.disabled).toBe(
    false,
  );
  const apple = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
  window.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "k",
      code: "KeyK",
      metaKey: apple,
      ctrlKey: !apple,
      bubbles: true,
    }),
  );
  await until(() => host.querySelector('[data-testid="workspace-commands"]') !== null);
  expect(host.querySelector('[data-command="files"]')).toBeNull();
});

it("does not infer host folder access from a desktop label when API policy is absent", async () => {
  state.desktopHostEnabled = true;
  state.threads["bot-1"]!.computer = {
    ...computerFor("bot-1", true),
    kind: "desktop",
    connectionId: null,
  };
  state.workspaceContexts["bot-1"] = {
    botId: "bot-1",
    computerId: "computer-bot-1",
    generation: 1,
    files: "unavailable",
    observedAt: "2026-09-28T00:00:00.000Z",
  };
  await renderShell("/app/bot-1");
  expect(host.querySelector<HTMLButtonElement>('[data-testid="composer-folder"]')?.disabled).toBe(
    true,
  );
});

async function until(condition: () => boolean, budgetMs = 5000, step = 50) {
  let waited = 0;
  while (!condition()) {
    if (waited >= budgetMs) throw new Error(`condition not met within ${budgetMs}ms`);
    await tick(step);
    waited += step;
  }
}

const count = (name: string) => state.calls.filter((call) => call === name).length;
const pane = () => host.querySelector('[data-testid="side-panel"]');
const paneTab = (label: string) =>
  [...(pane()?.querySelectorAll('[role="tab"]') ?? [])].find((tab) => tab.textContent === label);
const overlayTab = (label: string) =>
  [
    ...(host
      .querySelector('[role="tablist"][aria-label="Computer"]')
      ?.querySelectorAll('[role="tab"]') ?? []),
  ].find((tab) => tab.textContent === label);
const click = (element: Element | undefined | null) => {
  if (element) (element as HTMLElement).click();
};

const chatListError = () =>
  host.querySelector('[data-testid="chat-list-error"]')?.textContent ?? undefined;
async function chooseInChatMenu(label: string) {
  const item = () =>
    [...document.querySelectorAll('[role="menuitem"]')].find(
      (candidate) => candidate.textContent?.trim() === label,
    );
  await until(() => item() === undefined);
  host
    .querySelector('[data-roster-bot-id="bot-2"]')!
    .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  await until(() => item() !== undefined);
  click(item());
}

/** The 60-second keep-alive interval, if the shell currently holds one. */
const heartbeatInterval = () =>
  [...liveIntervals.values()].find(({ fn, delay }) => delay === 60_000 && heartbeatFn(fn));
const heartbeatFn = (fn: () => void) => {
  // Identify the ping by what it does: invoking it must hit computer.heartbeat.
  const before = count("computer.heartbeat");
  fn();
  return count("computer.heartbeat") > before;
};

async function renderShell(route: string) {
  root.render(
    <MemoryRouter initialEntries={[route]}>
      <Routes>
        <Route path="/app/:botId" element={<ShellPage />} />
        <Route path="/app/g/:groupId" element={<ShellPage />} />
        <Route path="/app" element={<ShellPage dashboard />} />
        <Route path="*" element={<ShellPage />} />
      </Routes>
    </MemoryRouter>,
  );
  await until(() => host.querySelector('[data-testid="shell-root"]') !== null);
  await until(() => (host.textContent ?? "").includes("Graphical"));
  await tick(150);
}

it.each(["resolve", "reject"])(
  "accepts another composer message while an acknowledged send refresh is pending (%s)",
  async (refreshOutcome) => {
    state.threads["bot-1"]!.messages = [
      {
        id: "focus-choice",
        threadId: "thread-bot-1",
        seq: 0,
        role: "bot",
        botId: "bot-1",
        createdAt: "2026-09-28T00:00:00Z",
        blocks: [
          {
            kind: "choice",
            question: "What do you want me on first?",
            options: [
              { id: "daily", letter: "A", label: "Day-to-day work" },
              { id: "inbox", letter: "B", label: "Inbox & email" },
              { id: "research", letter: "C", label: "Research & writing" },
              { id: "everything", letter: "D", label: "A bit of everything" },
            ],
          },
        ],
      },
    ];
    await renderShell("/app/bot-1");
    const composer = host.querySelector<HTMLTextAreaElement>('[role="combobox"]')!;
    expect(host.textContent).toContain("What do you want me on first?");
    expect(document.querySelector('[role="menu"]')).toBeNull();
    let acknowledge!: () => void;
    const acknowledgement = new Promise<void>((resolve) => {
      acknowledge = resolve;
    });
    let finishRefresh!: () => void;
    const refresh = new Promise<void>((resolve) => {
      finishRefresh = resolve;
    });
    const send = vi.spyOn(rpc.threads, "send").mockImplementation(async (input) => {
      if (send.mock.calls.length === 1) await acknowledgement;
      const snapshot = state.threads["bot-1"]!;
      snapshot.cursor += 1;
      snapshot.messages = [
        ...snapshot.messages,
        {
          id: `sent-${snapshot.cursor}`,
          threadId: snapshot.threadId,
          seq: snapshot.cursor,
          role: "user",
          createdAt: "2026-09-28T00:00:00Z",
          blocks: [{ kind: "text", text: input.text ?? "" }],
        },
      ];
      return { taskId: "task-1", runId: "run-1", seq: snapshot.cursor };
    });
    const get = vi.spyOn(rpc.threads, "get").mockImplementation(async () => {
      const snapshot = { ...state.threads["bot-1"]! };
      if (get.mock.calls.length === 1) {
        await refresh;
        if (refreshOutcome === "reject") throw new Error("Refresh unavailable");
      }
      return snapshot;
    });
    const interact = async (action: () => void) => {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
      try {
        await act(async () => action());
      } finally {
        (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
      }
    };
    const fill = async (text: string) => {
      await interact(() => {
        composer.focus();
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
          composer,
          text,
        );
        composer.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    const enter = async () => {
      await interact(() => {
        composer.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
        );
      });
    };
    try {
      await fill("line one\nline two");
      await enter();
      expect(composer.value).toBe("");
      await fill("Fake composer regression check.");
      await enter();
      // An unacknowledged write still blocks a duplicate submission.
      expect(send).toHaveBeenCalledTimes(1);
      expect(composer.value).toBe("Fake composer regression check.");
      await interact(acknowledge);
      await until(() => get.mock.calls.length === 1);
      expect(host.querySelector('[role="combobox"]')).toBe(composer);
      expect(document.activeElement).toBe(composer);
      await enter();
      expect(composer.value).toBe("");
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[1]?.[0]).toMatchObject({
        botId: "bot-1",
        text: "Fake composer regression check.",
      });
      await until(() => host.querySelector('[data-message-id="sent-2"]') !== null);
      await interact(finishRefresh);
      await tick();
      expect(host.querySelector('[data-message-id="sent-2"]')?.textContent).toContain(
        "Fake composer regression check.",
      );
      expect(host.querySelector('[data-testid="composer-error"]')).toBeNull();
    } finally {
      acknowledge();
      finishRefresh();
      await tick();
      send.mockRestore();
      get.mockRestore();
    }
  },
);

async function headerItem(label: string) {
  await until(() => host.querySelector("[data-workspace-trigger]") !== null);
  click(host.querySelector("[data-workspace-trigger]"));
  await until(() => document.querySelector('[role="menuitemcheckbox"]') !== null);
  const item = [...document.querySelectorAll('[role="menuitemcheckbox"]')].find(
    (element) => element.textContent?.trim() === label,
  );
  expect(item).toBeDefined();
  return item;
}

async function selectPaneView(label: string) {
  const tab = paneTab(label);
  if (tab) click(tab);
  else click(await headerItem(label));
}

async function toggleWorkspace() {
  const item = await headerItem("Workspace pane");
  expect(item?.hasAttribute("data-workspace-toggle")).toBe(true);
  click(item);
}

async function openWorkspacePane() {
  await toggleWorkspace();
  await until(() => pane()?.getAttribute("data-panel") === "computer");
  // The pane's tab strip appears once the thread snapshot is committed.
  await until(() => paneTab("Tasks") !== undefined);
  await tick(150);
  return pane();
}

function rememberWorkspaceViews(open: Array<{ type: "tasks" | "files" | "ide" }>) {
  savedLayouts.set(
    'ardurbot:workspace-layout:["user-1","space-1","bot-1"]',
    JSON.stringify({
      version: 1,
      open,
      active: open.at(-1)!.type,
      visible: false,
      expanded: false,
      position: "right",
      width: 480,
      height: 280,
    }),
  );
  state.workspaceContexts["bot-1"] = {
    botId: "bot-1",
    computerId: "computer-bot-1",
    rootId: "root-1",
    generation: 1,
    files: "live",
    observedAt: "2026-09-28T00:00:00.000Z",
  };
}

it.each([
  { name: "Files", open: [{ type: "files" }] },
  { name: "IDE", open: [{ type: "ide" }] },
  { name: "Tasks + Files", open: [{ type: "tasks" }, { type: "files" }] },
] as const)(
  "closes the whole workspace in one click and reopens remembered views: $name",
  async ({ open: views }) => {
    const open = [...views];
    rememberWorkspaceViews(open);
    const label = open.at(-1)!.type === "ide" ? "IDE" : "Files";
    await renderShell("/app/bot-1");
    click(await headerItem(label));
    await until(() => paneTab(label)?.getAttribute("aria-selected") === "true");
    const tabs = [...pane()!.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent);
    click(pane()?.querySelector('[aria-label="Expand"]'));
    await until(() => pane()?.getAttribute("data-overlay") === "true");
    click(pane()?.querySelector('[aria-label="Back to chat"]'));
    await until(() => pane()?.getAttribute("data-overlay") === "false");
    click(pane()?.querySelector('[aria-label="Expand"]'));
    await until(() => pane()?.getAttribute("data-overlay") === "true");
    // Exercise the header X even before its accessible name is corrected.
    const buttons = pane()!.querySelector("[data-workspace-chrome]")!.querySelectorAll("button");
    click(buttons.item(buttons.length - 1));
    await until(() => pane()?.getAttribute("data-panel") === "closed");
    expect(pane()?.getAttribute("aria-hidden")).toBe("true");
    const layout = JSON.parse(
      savedLayouts.get('ardurbot:workspace-layout:["user-1","space-1","bot-1"]')!,
    );
    expect(layout).toMatchObject({ open, visible: false, expanded: false });
    expect(document.activeElement).toBe(host.querySelector("[data-workspace-trigger]"));
    click(await headerItem(label));
    await until(() => pane()?.getAttribute("aria-hidden") === "false");
    expect(paneTab(label)?.getAttribute("aria-selected")).toBe("true");
    expect([...pane()!.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent)).toEqual(
      tabs,
    );
    expect(pane()?.getAttribute("data-overlay")).toBe("false");
    expect(
      pane()?.querySelector('[data-workspace-chrome] [aria-label="Close panel"]'),
    ).not.toBeNull();
    click(await headerItem("Tasks"));
    await until(() => paneTab("Tasks")?.getAttribute("aria-selected") === "true");
  },
);

it("closes the workspace with one Escape and reopens from the Views toggle", async () => {
  rememberWorkspaceViews([{ type: "tasks" }, { type: "files" }]);
  await renderShell("/app/bot-1");
  click(await headerItem("Files"));
  await until(() => paneTab("Files")?.getAttribute("aria-selected") === "true");
  paneTab("Files")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await until(() => pane()?.getAttribute("data-panel") === "closed");
  expect(pane()?.getAttribute("aria-hidden")).toBe("true");
  await toggleWorkspace();
  await until(() => pane()?.getAttribute("aria-hidden") === "false");
  expect(paneTab("Files")?.getAttribute("aria-selected")).toBe("true");
  expect(paneTab("Tasks")).toBeDefined();
});

it("closing one workspace tab keeps the other view open", async () => {
  rememberWorkspaceViews([{ type: "tasks" }, { type: "files" }]);
  await renderShell("/app/bot-1");
  click(await headerItem("Files"));
  await until(() => paneTab("Files")?.getAttribute("aria-selected") === "true");
  click(pane()?.querySelector('[role="tablist"] [aria-label="Close Files"]'));
  await until(() => pane()?.querySelectorAll('[role="tab"]').length === 1);
  expect(pane()?.getAttribute("data-panel")).toBe("computer");
  expect(pane()?.getAttribute("aria-hidden")).toBe("false");
  expect(paneTab("Tasks")?.getAttribute("aria-selected")).toBe("true");
});

it.each(["Files", "IDE"])(
  "guards panel dismissal while %s has unsaved or saving files",
  async (label) => {
    rememberWorkspaceViews([{ type: label === "IDE" ? "ide" : "files" }]);
    await renderShell("/app/bot-1");
    click(await headerItem(label));
    await until(() => paneTab(label)?.getAttribute("aria-selected") === "true");
    const snapshot = vi.spyOn(workspaceFileSessions, "workspaceFilesSnapshot");
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    try {
      snapshot.mockReturnValue({ dirty: true, saving: true });
      click(pane()?.querySelector('[aria-label="Close panel"]'));
      await tick();
      expect(pane()?.getAttribute("aria-hidden")).toBe("false");
      expect(confirm).not.toHaveBeenCalled();
      snapshot.mockReturnValue({ dirty: true, saving: false });
      click(pane()?.querySelector('[aria-label="Close panel"]'));
      await tick();
      expect(confirm).toHaveBeenCalledExactlyOnceWith("Unsaved changes");
      expect(pane()?.getAttribute("aria-hidden")).toBe("false");
      paneTab(label)!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await tick();
      expect(confirm).toHaveBeenCalledTimes(2);
      expect(pane()?.getAttribute("aria-hidden")).toBe("false");
      confirm.mockReturnValue(true);
      paneTab(label)!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await until(() => pane()?.getAttribute("data-panel") === "closed");
      expect(pane()?.getAttribute("aria-hidden")).toBe("true");
      snapshot.mockReturnValue({ dirty: false, saving: false });
    } finally {
      snapshot.mockRestore();
      confirm.mockRestore();
    }
  },
);

/** Delivers a thread refresh the way a live event does: event → refreshThread → threads.get. */
async function deliverCapabilityFlip(botId: string, graphical: boolean) {
  // The live event advances the thread cursor, so the refreshed snapshot must
  // carry a newer cursor or reconcileRefreshedThread treats it as stale.
  state.threads[botId] = {
    ...snapshotFor(botId, graphical),
    cursor: bus.nextSeq(),
  };
  const seen = count("threads.get");
  bus.push(botId, "run.completed");
  await until(() => count("threads.get") > seen);
  await tick(200);
}

it.each([false, true])(
  "settles Bots navigation after late bootstrap restores a layout (visible: %s)",
  async (visible) => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const layoutKey = 'ardurbot:workspace-layout:["user-1","space-1","bot-1"]';
    savedLayouts.set(
      layoutKey,
      JSON.stringify({
        version: 1,
        open: [{ type: "tasks" }],
        active: "tasks",
        visible,
        expanded: false,
        position: "right",
        width: 480,
        height: 280,
      }),
    );
    const readLayout = vi.spyOn(window.localStorage, "getItem");
    let finishBootstrap!: () => void;
    state.bootstrapGate = new Promise<void>((resolve) => {
      finishBootstrap = resolve;
    });
    function LocationProbe() {
      const location = useLocation();
      return <output data-testid="route">{location.pathname}</output>;
    }
    const route = () => host.querySelector('[data-testid="route"]')?.textContent;
    try {
      await act(async () => {
        root.render(
          <MemoryRouter initialEntries={["/app?view=dashboard"]}>
            <LocationProbe />
            <Routes>
              <Route path="/app" element={<ShellPage dashboard />} />
              <Route path="/app/bots" element={<ShellPage />} />
              <Route path="/app/:botId" element={<ShellPage />} />
            </Routes>
          </MemoryRouter>,
        );
      });
      expect(count("bootstrap")).toBe(1);
      expect(readLayout).not.toHaveBeenCalledWith(layoutKey);
      const botsLink = host.querySelector('a[href="/app/bots"]');
      expect(botsLink).not.toBeNull();
      await act(async () => click(botsLink));
      expect(route()).toBe("/app/bots");
      expect(readLayout).not.toHaveBeenCalledWith(layoutKey);

      // Complete the real bootstrap only after the click; no clock or polling race.
      await act(async () => {
        finishBootstrap();
        await state.bootstrapGate;
      });
      expect(readLayout).toHaveBeenCalledWith(layoutKey);
      expect(route()).toBe("/app/bot-1");
      expect(host.querySelector('[data-roster-bot-id="bot-1"]')).not.toBeNull();
      expect(host.querySelector('[data-roster-bot-id="bot-2"]')).not.toBeNull();
      expect(pane()?.getAttribute("data-panel")).toBe(visible ? "computer" : "closed");
      expect(botsLink?.getAttribute("aria-current")).toBe("page");
      expect(host.querySelector('textarea[name="chat-message"]')?.getAttribute("placeholder")).toBe(
        "Message Graphical",
      );

      // With bootstrap already settled, the same click can retain the entry URL.
      await act(async () => click(host.querySelector('a[href="/app?view=dashboard"]')));
      expect(route()).toBe("/app");
      await act(async () => click(host.querySelector('a[href="/app/bots"]')));
      expect(route()).toBe("/app/bots");
      expect(host.querySelector('textarea[name="chat-message"]')?.getAttribute("placeholder")).toBe(
        "Message Graphical",
      );
      expect(host.querySelector('[data-testid="shell-root"]')?.getAttribute("data-ready")).toBe(
        "true",
      );
    } finally {
      readLayout.mockRestore();
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    }
  },
);

it.each([
  ["/app", "/onboarding"],
  ["/app/bots", "/onboarding"],
  ["/app?view=dashboard", "/app"],
  ["/app/board", "/app/board"],
])("without any bot, %s leads to %s", async (address, expected) => {
  const bots = state.bots;
  state.bots = [];
  state.threads = {};
  function Address() {
    return <output data-testid="route">{useLocation().pathname}</output>;
  }
  try {
    root.render(
      <MemoryRouter initialEntries={[address]}>
        <Address />
        <Routes>
          <Route path="/onboarding" element={null} />
          <Route path="/app/bots" element={<ShellPage />} />
          <Route path="*" element={<ShellPage dashboard />} />
        </Routes>
      </MemoryRouter>,
    );
    await until(() => count("bootstrap") > 0);
    await tick(150);
    expect(host.querySelector('[data-testid="route"]')?.textContent).toBe(expected);
  } finally {
    state.bots = bots;
  }
});

it.each([
  ["first", true],
  ["late", true],
  ["late and failed", true],
  ["late and outdated", false],
  ["removal", false],
])("opens the setup on a first read only: %s", async (when, opens) => {
  const bots = state.bots;
  const archived = { listArchived: async () => [] };
  Object.assign(rpc.bots, archived);
  Object.assign(rpc.groups, archived);
  function Address() {
    return <output data-testid="route">{useLocation().pathname}</output>;
  }
  const late = when.startsWith("late");
  const first = when === "first";
  let answer = () => {};
  let made: typeof state.groups = [];
  if (late) {
    addGroupConversation();
    made = state.groups;
    state.groups = [];
    state.bots = [];
    state.threads = {};
    state.bootstrapGate = new Promise((resolve, reject) => {
      const failed = when === "late and failed";
      answer = failed ? () => reject(new TypeError("Failed to fetch")) : resolve;
    });
  }
  if (first) {
    state.bots = [];
    // The list is read on its own when the combined first answer fails.
    state.bootstrapGate = Promise.reject(new TypeError("Failed to fetch"));
    state.bootstrapGate.catch(() => undefined);
  }
  try {
    root.render(
      <MemoryRouter initialEntries={["/app"]}>
        <Address />
        <Routes>
          <Route path="/onboarding" element={null} />
          <Route path="*" element={<ShellPage dashboard />} />
        </Routes>
      </MemoryRouter>,
    );
    if (late) {
      await until(() => count("bootstrap") > 0);
      // Another tab can have made a group after the first answer was put together.
      if (when === "late and outdated") state.groups = made;
      // The window gets the focus while the page loads, and that list arrives first.
      window.dispatchEvent(new Event("focus"));
      await until(() => count("spaces.list") > 0);
      await tick();
      state.groups = [];
      answer();
    } else if (!first) {
      await until(() => host.querySelector('[data-roster-bot-id="bot-2"]') !== null);
      await tick(150);
      state.bots = [];
      const before = count("spaces.list");
      await chooseInChatMenu("Archive");
      await until(() => count("spaces.list") > before);
    } else await until(() => count("spaces.list") > 0);
    await tick(150);
    // The setup makes a bot by itself, so it must not follow the removal of the last one.
    expect(host.querySelector('[data-testid="route"]')?.textContent).toBe(
      opens ? "/onboarding" : "/app",
    );
  } finally {
    state.bots = bots;
    for (const list of [rpc.bots, rpc.groups]) Reflect.deleteProperty(list, "listArchived");
  }
});

it("asks again who the person is when the first answer is lost", async () => {
  state.bootstrapGate = Promise.reject(new TypeError("Failed to fetch"));
  state.bootstrapGate.catch(() => undefined);
  root.render(
    <MemoryRouter initialEntries={["/app/bot-1"]}>
      <Routes>
        <Route path="/app/:botId" element={<ShellPage />} />
      </Routes>
    </MemoryRouter>,
  );
  await until(() => count("bootstrap") > 0);
  // The list of models is only read once the person is known.
  await until(() => count("models.list") > 0);
});

it("opens the dashboard account popover on its first click with the existing actions", async () => {
  root.render(
    <StrictMode>
      <MemoryRouter initialEntries={["/app?view=dashboard"]}>
        <ShellPage dashboard />
      </MemoryRouter>
    </StrictMode>,
  );
  await until(() => host.querySelector('[data-testid="user-menu-trigger"]') !== null);
  click(host.querySelector('[data-testid="user-menu-trigger"]'));
  await until(() => document.querySelector('[data-slot="popover-content"]') !== null);
  const menu = document.querySelector('[data-slot="popover-content"]')!;
  expect([...menu.querySelectorAll("button")].map((button) => button.textContent)).toEqual([
    "Settings",
    "Usage",
    "Log out",
  ]);
  await tick(300);
  expect(document.querySelector('[data-slot="popover-content"]')).toBe(menu);
});

it("shows only one header menu and opens each available view, settings and computer", async () => {
  state.workspaceContexts["bot-1"] = {
    botId: "bot-1",
    computerId: "computer-bot-1",
    rootId: "root-1",
    generation: 1,
    files: "live",
    git: true,
    observedAt: "2026-09-28T00:00:00.000Z",
  };
  await renderShell("/app/bot-1");
  await until(() => host.querySelector("[data-workspace-trigger]") !== null);
  const trigger = host.querySelector("[data-workspace-trigger]")!;
  const controls = trigger.parentElement!;
  expect(controls.querySelectorAll("button")).toHaveLength(1);
  expect(trigger.getAttribute("aria-label")).toBe("Views");
  expect(host.querySelector("[data-workspace-toggle]")).toBeNull();
  for (const label of [
    "Tasks",
    "Files",
    "IDE",
    "Recorded changes",
    "Git changes",
    "Routines",
    "Screen",
  ]) {
    const item = await headerItem(label);
    expect(item?.getAttribute("aria-checked")).toBe("false");
    click(item);
    await until(() => paneTab(label)?.getAttribute("aria-selected") === "true");
    const selected = await headerItem(label);
    expect(selected?.getAttribute("aria-checked")).toBe("true");
    expect(document.querySelector("[data-workspace-toggle]")?.getAttribute("aria-checked")).toBe(
      "true",
    );
    click(selected);
    await until(() => pane()?.getAttribute("aria-hidden") === "true");
  }
  const before = count("threads.get");
  await openWorkspacePane();
  expect(count("threads.get")).toBeGreaterThan(before);
  await toggleWorkspace();
  await until(() => pane()?.getAttribute("aria-hidden") === "true");
  click(await headerItem("Bot settings"));
  await until(() => pane()?.getAttribute("data-panel") === "settings");
  const settings = await headerItem("Bot settings");
  expect(settings?.getAttribute("aria-checked")).toBe("true");
  click(settings);
  await until(() => pane()?.getAttribute("aria-hidden") === "true");
}, 30_000);

it("keeps group settings as the group's only header menu item", async () => {
  addGroupConversation();
  await renderShell("/app/g/group-1");
  click(host.querySelector("[data-workspace-trigger]"));
  await until(() => document.querySelector('[role="menuitemcheckbox"]') !== null);
  expect(
    [...document.querySelectorAll('[role^="menuitem"]')].map((item) => item.textContent?.trim()),
  ).toEqual(["Group settings"]);
  click(document.querySelector('[role="menuitemcheckbox"]'));
  await until(() => pane()?.getAttribute("data-panel") === "group-settings");
  const settings = await headerItem("Group settings");
  expect(settings?.getAttribute("aria-checked")).toBe("true");
  click(settings);
  await until(() => pane()?.getAttribute("aria-hidden") === "true");
});

it("keeps Show settings in the workspace header and Show computer returns to the selected view", async () => {
  await renderShell("/app/bot-1");
  await openWorkspacePane();
  await selectPaneView("Screen");
  await until(() => paneTab("Screen")?.getAttribute("aria-selected") === "true");
  const settings = pane()?.querySelector('[aria-label="Show settings"]');
  expect(settings).not.toBeNull();
  click(settings);
  await until(() => pane()?.getAttribute("data-panel") === "settings");
  click(pane()?.querySelector('[aria-label="Show computer"]'));
  await until(() => pane()?.getAttribute("data-panel") === "computer");
  expect(paneTab("Screen")?.getAttribute("aria-selected")).toBe("true");
});

it.each([false, true])(
  "preserves context-menu settings intent across a bot layout change (restored workspace: %s)",
  async (visible) => {
    savedLayouts.set(
      'ardurbot:workspace-layout:["user-1","space-1","bot-2"]',
      JSON.stringify({
        version: 1,
        open: [{ type: "routines" }],
        active: "routines",
        visible,
        expanded: false,
        position: "right",
        width: 480,
        height: 280,
      }),
    );
    await renderShell("/app/bot-1");
    const target = host.querySelector('[data-roster-bot-id="bot-2"]')!;
    target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await until(() => document.querySelector('[role="menuitem"]') !== null);
    const settings = [...document.querySelectorAll('[role="menuitem"]')].find(
      (item) => item.textContent?.trim() === "Bot settings",
    );
    expect(settings).toBeDefined();
    click(settings);
    await until(() => pane()?.getAttribute("data-panel") === "settings");
    await tick(200);
    expect(pane()?.getAttribute("data-panel")).toBe("settings");
    await until(() => pane()?.querySelector("input")?.value === "Plain");
    expect(pane()?.querySelector("input")?.value).toBe("Plain");
  },
);

it("offers Tasks and Routines tabs on first open without overriding remembered closures", async () => {
  await renderShell("/app/bot-1");
  await openWorkspacePane();
  expect([...pane()!.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent)).toEqual([
    "Tasks",
    "Routines",
  ]);
  await selectPaneView("Routines");
  await until(() => paneTab("Routines")?.getAttribute("aria-selected") === "true");
  click(pane()?.querySelector('[aria-label="Close Routines"]'));
  await until(() => pane()?.querySelectorAll('[role="tab"]').length === 1);
  await toggleWorkspace();
  await until(() => pane()?.getAttribute("aria-hidden") === "true");
  await toggleWorkspace();
  await until(() => pane()?.getAttribute("aria-hidden") === "false");
  expect([...pane()!.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent)).toEqual([
    "Tasks",
  ]);
});

it("remembers distinct A/B layouts and restores focus when a view closes", async () => {
  await renderShell("/app/bot-1");
  await openWorkspacePane();
  await selectPaneView("Screen");
  await until(() => paneTab("Screen")?.getAttribute("aria-selected") === "true");
  const slider = pane()?.querySelector("hr");
  slider?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
  await tick(100);
  expect(pane()?.querySelector("hr")?.getAttribute("aria-valuenow")).toBe("500");
  click(host.querySelector('[data-roster-bot-id="bot-2"]'));
  await until(
    () =>
      savedLayouts.has('ardurbot:workspace-layout:["user-1","space-1","bot-2"]') &&
      pane()?.getAttribute("data-panel") === "closed",
  );
  await tick(300);
  await openWorkspacePane();
  expect(pane()?.querySelector("hr")?.getAttribute("aria-valuenow")).toBe("480");
  expect([...pane()!.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent)).toEqual([
    "Tasks",
    "Routines",
  ]);
  await selectPaneView("Computer screen");
  await until(() => paneTab("Computer screen")?.getAttribute("aria-selected") === "true");
  click(host.querySelector('[data-roster-bot-id="bot-1"]'));
  await until(() => paneTab("Screen")?.getAttribute("aria-selected") === "true");
  expect(pane()?.querySelector("hr")?.getAttribute("aria-valuenow")).toBe("500");
  click(pane()?.querySelector('[aria-label="Close Screen"]'));
  await until(() => paneTab("Routines")?.getAttribute("aria-selected") === "true");
  click(pane()?.querySelector('[aria-label="Close Routines"]'));
  await until(() => paneTab("Tasks")?.getAttribute("aria-selected") === "true");
  await tick(100);
  expect(document.activeElement).toBe(paneTab("Tasks"));
  click(pane()?.querySelector('[aria-label="Close Tasks"]'));
  await until(() => pane()?.getAttribute("aria-hidden") === "true");
  await tick(100);
  expect(document.activeElement).toBe(host.querySelector("[data-workspace-trigger]"));
  const layouts = [...savedLayouts.entries()].filter(([key]) =>
    key.startsWith("ardurbot:workspace-layout:"),
  );
  expect(layouts).toHaveLength(2);
}, 30_000);

it.each([true, false])(
  "hiding a terminal retains it and desktop width (narrow: %s)",
  async (narrow) => {
    narrowWindow = narrow;
    state.bootstrapBotId = "bot-2";
    state.terminalAvailable = true;
    state.threads["bot-2"]!.computer = {
      ...computerFor("bot-2", false),
      controlHolder: "user",
      controlBotId: "bot-2",
    };
    await renderShell("/app/bot-2");
    await openWorkspacePane();
    await selectPaneView("Terminal");
    await until(() => host.querySelector("[data-pane-session]") !== null);
    const original = host.querySelector("[data-pane-session]");
    expect(pane()?.getAttribute("data-overlay")).toBe(String(narrow));
    const back = [...(pane()?.querySelectorAll("button") ?? [])].find(
      (button) => button.textContent === "Back to chat",
    );
    if (narrow) {
      expect(back).toBeDefined();
      click(back);
    } else await toggleWorkspace();
    await until(() => pane()?.getAttribute("aria-hidden") === "true");
    expect(host.querySelector("[data-pane-session]")).toBe(original);
    expect(count("session.close")).toBe(0);
    const authority = [...host.querySelectorAll("span")].find(
      (span) => span.textContent === "You control the computer",
    );
    expect(authority?.closest("aside")).toBeNull();
    await toggleWorkspace();
    await until(() => pane()?.getAttribute("aria-hidden") === "false");
    await until(() => document.activeElement === paneTab("Terminal"));
    expect(host.querySelector("[data-pane-session]")).toBe(original);
    const layout = JSON.parse(
      [...savedLayouts.entries()].find(([key]) => key.startsWith("ardurbot:workspace-layout:"))![1],
    );
    expect(layout.width).toBe(480);
  },
  30_000,
);

function addGroupConversation() {
  state.groups = [
    {
      id: "group-1",
      spaceId: "space-1",
      name: "Review group",
      threadId: "thread-group-1",
      members: state.bots.map((bot) => ({ botId: bot.id, name: bot.name, color: bot.color })),
      preview: "Group reply",
      unread: false,
      pinned: false,
      sectionId: null,
      archivedAt: null,
      createdAt: "2026-09-28T00:00:00Z",
      updatedAt: "2026-09-28T00:00:00Z",
    },
  ];
  state.threads["group-1"] = {
    threadId: "thread-group-1",
    groupId: "group-1",
    cursor: 100,
    olderCursor: null,
    run: null,
    messages: [
      {
        id: "group-question",
        role: "user" as const,
        blocks: [{ kind: "text" as const, text: "Group question" }],
      },
      {
        id: "group-reply",
        role: "bot" as const,
        botId: "bot-1",
        blocks: [{ kind: "text" as const, text: "Group reply" }],
      },
    ].map((message, index) => ({
      ...message,
      threadId: "thread-group-1",
      seq: index,
      createdAt: "2026-09-28T00:00:00Z",
    })),
  };
  state.threads["bot-2"]!.messages = [
    {
      id: "dm-reply",
      threadId: "thread-bot-2",
      role: "bot",
      botId: "bot-2",
      seq: 0,
      createdAt: "2026-09-28T00:00:00Z",
      blocks: [{ kind: "text", text: "Direct reply" }],
    },
  ];
}

const groupRow = () =>
  [...host.querySelectorAll("button")].find(
    (button) =>
      button.textContent?.includes("Review group") && button.textContent?.includes("Group reply"),
  );

it("waits for the current voice status before offering playback", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  addGroupConversation();
  state.bootstrapBotId = "bot-2";
  const finish: Array<() => void> = [];
  const status = vi.spyOn(rpc.voice, "status").mockImplementation(async () => {
    await new Promise<void>((resolve) => finish.push(resolve));
    return { configured: true, ready: true, transcribe: false, provider: "voice", voiceId: "v" };
  });
  try {
    await act(async () =>
      root.render(
        <StrictMode>
          <MemoryRouter initialEntries={["/app/bot-2"]}>
            <Routes>
              <Route path="/app/:botId" element={<ShellPage />} />
            </Routes>
          </MemoryRouter>
        </StrictMode>,
      ),
    );
    expect(finish).toHaveLength(2);
    expect(host.textContent).toContain("Direct reply");
    await act(async () => finish[0]!());
    expect(host.querySelector('[aria-label="Speak this reply"]')).toBeNull();
    await act(async () => finish[1]!());
    expect(host.querySelector('[aria-label="Speak this reply"]')).not.toBeNull();
  } finally {
    status.mockRestore();
    vi.unstubAllGlobals();
  }
});

it.each(["/app/bot-1", "/app/g/group-1"])(
  "does not restart a pending message jump in %s when an unrelated query changes",
  async (path) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    addGroupConversation();
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const pages = vi.spyOn(rpc.threads, "messages").mockImplementation(async (input) => {
      if (input.around) await pending;
      return {
        threadId: `thread-${input.groupId ?? input.botId}`,
        messages: [],
        olderCursor: null,
      };
    });
    function LocationProbe() {
      return (
        <Link to="?m=first&keep=1" data-jump>
          {useLocation().search}
        </Link>
      );
    }
    const link = () => host.querySelector("a[data-jump]")!;
    const jumps = () => pages.mock.calls.filter(([input]) => input.around).length;
    try {
      await act(async () =>
        root.render(
          <MemoryRouter initialEntries={[`${path}?m=first`]}>
            <LocationProbe />
            <Routes>
              <Route path="/app/:botId" element={<ShellPage />} />
              <Route path="/app/g/:groupId" element={<ShellPage />} />
            </Routes>
          </MemoryRouter>,
        ),
      );
      expect(jumps()).toBe(1);
      await act(async () => click(link()));
      expect(jumps()).toBe(1);
      await act(async () => finish());
      expect(link().textContent).toBe("?keep=1");
    } finally {
      pages.mockRestore();
      vi.unstubAllGlobals();
    }
  },
);

it.each(["/app/bot-1", "/app/g/group-1"])(
  "keeps the newer message jump in %s until its own page arrives",
  async (path) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    addGroupConversation();
    let finishFirst!: () => void;
    let finishSecond!: () => void;
    const first = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    const second = new Promise<void>((resolve) => {
      finishSecond = resolve;
    });
    const pages = vi.spyOn(rpc.threads, "messages").mockImplementation(async (input) => {
      await (input.around?.messageId === "first" ? first : second);
      return {
        threadId: `thread-${input.groupId ?? input.botId}`,
        messages: [],
        olderCursor: null,
      };
    });
    function LocationProbe() {
      return (
        <Link to="?m=second&keep=1" data-jump>
          {useLocation().search}
        </Link>
      );
    }
    const link = () => host.querySelector("a[data-jump]")!;
    try {
      await act(async () =>
        root.render(
          <MemoryRouter initialEntries={[`${path}?m=first`]}>
            <LocationProbe />
            <Routes>
              <Route path="/app/:botId" element={<ShellPage />} />
              <Route path="/app/g/:groupId" element={<ShellPage />} />
            </Routes>
          </MemoryRouter>,
        ),
      );
      expect(pages.mock.lastCall?.[0].around?.messageId).toBe("first");
      await act(async () => click(link()));
      expect(pages.mock.lastCall?.[0].around?.messageId).toBe("second");
      await act(async () => finishFirst());
      expect(link().textContent).toBe("?m=second&keep=1");
      await act(async () => finishSecond());
      expect(link().textContent).toBe("?keep=1");
    } finally {
      pages.mockRestore();
      vi.unstubAllGlobals();
    }
  },
);

describe("opening a message link", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers();
    addGroupConversation();
    state.bootstrapBotId = "bot-2";
  });

  afterEach(() => {
    bus.reset();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function LocationProbe() {
    return (
      <Link to="/app/bot-1?m=target&keep=1" data-query>
        {useLocation().search}
      </Link>
    );
  }
  const link = () => host.querySelector("[data-query]")!;
  const message = (id: string) => host.querySelector(`[data-message-id="${id}"]`);

  async function openLink(path: string) {
    let bootstrap!: () => void;
    state.bootstrapGate = new Promise<void>((resolve) => {
      bootstrap = resolve;
    });
    const pages: Array<(text: string | null) => void> = [];
    vi.spyOn(rpc.routines, "list").mockResolvedValue([]);
    vi.spyOn(rpc.threads, "messages").mockImplementation(async (input) => {
      const threadId = `thread-${input.groupId ?? input.botId}`;
      const text = await new Promise<string | null>((resolve) => pages.push(resolve));
      if (!text) return { threadId, messages: [], olderCursor: null };
      const message: ThreadMessage = {
        threadId,
        id: input.around!.messageId!,
        role: "user",
        seq: 0,
        createdAt: "2026-09-28T00:00:00Z",
        blocks: [{ kind: "text", text }],
      };
      return { threadId, messages: [message], olderCursor: null };
    });
    await act(async () =>
      root.render(
        <MemoryRouter initialEntries={[`${path}?m=target&keep=1`]}>
          <LocationProbe />
          <Routes>
            <Route path="/app/:botId" element={<ShellPage />} />
            <Route path="/app/g/:groupId" element={<ShellPage />} />
          </Routes>
        </MemoryRouter>,
      ),
    );
    expect(count("threads.subscribe")).toBe(0);
    expect.soft(pages).toHaveLength(0);
    await act(async () => bootstrap());
    expect(count("threads.subscribe")).toBe(1);
    expect(pages).toHaveLength(1);
    return pages;
  }

  it.each([
    ["/app/g/group-1", "group-reply"],
    ["/app/bot-2", "dm-reply"],
  ])("renders the linked message in %s after bootstrap and a late page", async (path, latest) => {
    const pages = await openLink(path);
    // A missing group snapshot triggers a latest-page refresh while the jump is pending.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(message(latest)).not.toBeNull();
    expect(pages).toHaveLength(1);
    await act(async () => pages[0]!("Linked message"));
    expect(message("target")?.textContent).toContain("Linked message");
    expect(link().textContent).toBe("?keep=1");
    expect(pages).toHaveLength(1);
  });

  it("ignores the previous bot's page after switching bots with the same message ID", async () => {
    const pages = await openLink("/app/bot-2");
    await act(async () => click(link()));
    await act(async () => pages[0]!("Previous bot"));
    expect(message("target")).toBeNull();
    expect(link().textContent).toBe("?m=target&keep=1");
    expect(pages).toHaveLength(2);
    await act(async () => pages[1]!("Current bot"));
    expect(message("target")?.textContent).toContain("Current bot");
    expect(link().textContent).toBe("?keep=1");
    expect(pages).toHaveLength(2);
  });

  it("lands on the fresh page when a bot restart preserves the linked message", async () => {
    const pages = await openLink("/app/bot-2");
    await act(async () => bus.push("bot-2", "thread.cleared"));
    await act(async () => pages[0]!("Stale message"));
    expect(message("target")).toBeNull();
    expect(link().textContent).toBe("?m=target&keep=1");
    await act(async () => pages[1]!("Fresh message"));
    expect(message("target")?.textContent).toContain("Fresh message");
    expect(link().textContent).toBe("?keep=1");
    expect(pages).toHaveLength(2);
  });

  it.each([
    ["/app/bot-2", "bot-2", "dm-reply"],
    ["/app/g/group-1", "group-1", "group-reply"],
  ])("does not restore deleted messages after a clear in %s", async (path, id, latest) => {
    state.threads[id]!.cursor = 0;
    const pages = await openLink(path);
    state.threads[id] = { ...state.threads[id]!, cursor: bus.nextSeq(), messages: [] };
    await act(async () => bus.push(id, "thread.cleared"));
    await act(async () => pages[0]!("Deleted message"));
    expect(message("target")).toBeNull();
    expect(pages).toHaveLength(2);
    await act(async () => pages[1]!(null));
    expect(message(latest)).toBeNull();
    expect(link().textContent).toBe("?keep=1");
  });

  it("stops after one retry if history changes again", async () => {
    const pages = await openLink("/app/bot-2");
    for (const attempt of [0, 1]) {
      await act(async () => bus.push("bot-2", "thread.cleared"));
      await act(async () => pages[attempt]!("Stale message"));
    }
    expect(pages).toHaveLength(2);
    expect(message("target")).toBeNull();
    expect(link().textContent).toBe("?keep=1");
  });

  it("keeps the reply on a page around an old message, and forgets one that is gone", async () => {
    const button = (name: string) =>
      [...host.querySelectorAll("button")].find(
        (item) => (item.getAttribute("aria-label") ?? item.textContent) === name,
      );
    const type = (text: string) =>
      act(async () => {
        const field = host.querySelector<HTMLTextAreaElement>('[role="combobox"]')!;
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
          field,
          text,
        );
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
    const enter = () =>
      act(async () => {
        host
          .querySelector('[role="combobox"]')!
          .dispatchEvent(
            new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
          );
      });
    const send = vi
      .spyOn(rpc.threads, "send")
      .mockResolvedValue({ taskId: "task", runId: "run", seq: 1 });
    const pages = await openLink("/app/bot-2");
    await act(async () => void (await vi.advanceTimersByTimeAsync(250)));
    await act(async () => click(button("Reply")!));
    expect(button("Cancel reply")).toBeDefined();
    await act(async () => pages[0]!("Old message"));
    expect(message("dm-reply")).toBeNull();
    expect(button("Cancel reply")).toBeDefined();

    const whole = state.threads["bot-2"]!;
    state.threads["bot-2"] = { ...whole, cursor: bus.nextSeq(), messages: [] };
    await act(async () => bus.push("bot-2", "thread.cleared"));
    await act(async () => void (await vi.advanceTimersByTimeAsync(250)));
    expect(button("Cancel reply")).toBeUndefined();
    await type("tea");
    await enter();
    expect(send.mock.calls[0]![0]).toMatchObject({ text: "tea" });
    expect(send.mock.calls[0]![0].replyToMessageId).toBeUndefined();
    // Nothing is left that a later message could still answer.
    state.threads["bot-2"] = { ...whole, cursor: bus.nextSeq() };
    await act(async () => bus.push("bot-2", "run.completed"));
    await act(async () => void (await vi.advanceTimersByTimeAsync(250)));
    expect(message("dm-reply")).not.toBeNull();
    expect(button("Cancel reply")).toBeUndefined();
  });

  it("leaves a newer reply jump in control when the URL page arrives last", async () => {
    state.threads["bot-2"]!.messages[0]!.replyToMessageId = "parent";
    const pages = await openLink("/app/bot-2");
    await act(async () => click(host.querySelector('[data-testid="reply-parent-preview"]')));
    expect(pages).toHaveLength(2);
    await act(async () => pages[1]!("Parent message"));
    await act(async () => pages[0]!("Old message"));
    expect(message("parent")?.textContent).toContain("Parent message");
    expect(link().textContent).toBe("?keep=1");
    expect(pages).toHaveLength(2);
  });
});

it("renders both sides of a group conversation after group → bot → group", async () => {
  addGroupConversation();
  await renderShell("/app/g/group-1");
  await until(() => host.querySelector('[data-message-id="group-reply"]') !== null);
  expect(host.querySelector('[data-message-id="group-question"]')?.textContent).toContain(
    "Group question",
  );
  click(host.querySelector('[data-roster-bot-id="bot-2"]'));
  await until(() => host.querySelector('[data-message-id="dm-reply"]') !== null);
  expect(host.querySelector('[data-message-id="group-reply"]')).toBeNull();
  expect(groupRow()).toBeDefined();
  click(groupRow());
  await until(() => host.querySelector('[data-message-id="group-reply"]') !== null);
  expect(host.querySelector('[data-message-id="group-reply"]')?.textContent).toContain(
    "Group reply",
  );
  expect(host.querySelector('[data-message-id="group-question"]')?.textContent).toContain(
    "Group question",
  );
  expect(host.querySelector('[data-message-id="dm-reply"]')).toBeNull();
});

it("keeps the reopened group visible when the initial bot bootstrap finishes late", async () => {
  addGroupConversation();
  let finishBootstrap!: () => void;
  state.bootstrapGate = new Promise<void>((resolve) => {
    finishBootstrap = resolve;
  });
  const rendered = renderShell("/app/bot-1");
  await until(() => count("bootstrap") > 0);
  window.dispatchEvent(new Event("focus"));
  await rendered;
  click(groupRow());
  await until(() => host.querySelector('[data-message-id="group-reply"]') !== null);
  click(host.querySelector('[data-roster-bot-id="bot-2"]'));
  await until(() => host.querySelector('[data-message-id="dm-reply"]') !== null);
  click(groupRow());
  await until(() => host.querySelector('[data-message-id="group-reply"]') !== null);
  finishBootstrap();
  await tick(200);
  expect(host.querySelector('[data-message-id="group-reply"]')?.textContent).toContain(
    "Group reply",
  );
  expect(host.querySelector('[data-message-id="group-question"]')?.textContent).toContain(
    "Group question",
  );
  expect(groupRow()?.textContent).toContain("Group reply");
});

it("does not erase newer DM replies with an older bootstrap of the same thread", async () => {
  addGroupConversation();
  state.bootstrapBotId = "bot-2";
  state.bootstrapThread = snapshotFor("bot-2", false);
  state.threads["bot-2"]!.cursor = 100;
  let finishBootstrap!: () => void;
  state.bootstrapGate = new Promise<void>((resolve) => {
    finishBootstrap = resolve;
  });
  const rendered = renderShell("/app/bot-2");
  await until(() => count("bootstrap") > 0);
  window.dispatchEvent(new Event("focus"));
  await rendered;
  await until(() => host.querySelector('[data-message-id="dm-reply"]') !== null);
  finishBootstrap();
  await tick(200);
  expect(host.querySelector('[data-message-id="dm-reply"]')?.textContent).toContain("Direct reply");
});

it("retargets group settings when selecting a bot", async () => {
  addGroupConversation();
  await renderShell("/app/g/group-1");
  click(host.querySelector('[data-testid="bot-settings-trigger"]'));
  await until(() => pane()?.getAttribute("data-panel") === "group-settings");
  click(host.querySelector('[data-roster-bot-id="bot-2"]'));
  await until(() => host.querySelector('[data-message-id="dm-reply"]') !== null);
  await until(() => pane()?.getAttribute("data-panel") !== "group-settings");
  expect(pane()?.textContent).not.toContain("Group settings");
  expect(pane()?.getAttribute("data-panel")).toBe("settings");
  await until(() => pane()?.querySelector('input[value="Plain"]') !== null);
  click(groupRow());
  await until(() => pane()?.getAttribute("data-panel") === "group-settings");
  expect(pane()?.textContent).toContain("Group settings");
  expect(pane()?.querySelector('input[value="Review group"]')).not.toBeNull();
});

it("asks before it deletes a group from its settings", async () => {
  addGroupConversation();
  await renderShell("/app/g/group-1");
  click(host.querySelector('[data-testid="bot-settings-trigger"]'));
  await until(() => pane()?.getAttribute("data-panel") === "group-settings");
  const button = (root: ParentNode | null | undefined, label: string) =>
    [...(root?.querySelectorAll("button") ?? [])].find((item) => item.textContent === label) ??
    null;
  const dialog = () => document.querySelector('[role="alertdialog"]');
  click(button(pane(), "Delete group"));
  await until(() => dialog() !== null);
  expect(dialog()?.textContent).toContain("Review group");
  click(button(dialog(), "Cancel"));
  await until(() => dialog() === null);
  expect(state.calls).not.toContain("groups.remove");

  click(button(pane(), "Delete group"));
  await until(() => dialog() !== null);
  click(button(dialog(), "Delete"));
  await until(() => state.calls.includes("groups.remove"));
  await until(() => dialog() === null && !groupRow());
  expect(pane()?.getAttribute("data-panel")).not.toBe("group-settings");
});

it("finishes a deletion whose answer was lost when it is tried again", async () => {
  addGroupConversation();
  const remove = vi
    .spyOn(rpc.groups, "remove")
    .mockImplementationOnce(async () => {
      state.groups = [];
      throw new TypeError("Failed to fetch");
    })
    .mockRejectedValueOnce(new ORPCError("NOT_FOUND"));
  try {
    await renderShell("/app/g/group-1");
    click(host.querySelector('[data-testid="bot-settings-trigger"]'));
    await until(() => pane()?.getAttribute("data-panel") === "group-settings");
    const button = (root: ParentNode | null | undefined, label: string) =>
      [...(root?.querySelectorAll("button") ?? [])].find((item) => item.textContent === label) ??
      null;
    const dialog = () => document.querySelector('[role="alertdialog"]');
    click(button(pane(), "Delete group"));
    await until(() => dialog() !== null);
    click(button(dialog(), "Delete"));
    await until(() => dialog()?.textContent?.includes("Could not delete group") === true);
    click(button(dialog(), "Delete"));
    await until(() => dialog() === null && !groupRow());
    expect(remove).toHaveBeenCalledTimes(2);
    // Another tab may have switched the space meanwhile.
    expect(remove).toHaveBeenLastCalledWith(
      { groupId: "group-1" },
      { context: { spaceId: "space-1" } },
    );
    expect(pane()?.getAttribute("data-panel")).not.toBe("group-settings");
  } finally {
    remove.mockRestore();
  }
});

it("keeps the full bot name while the long model label truncates first", async () => {
  const original = state.bots;
  state.bots = [
    {
      ...original[0]!,
      name: "Graphical Reviewer",
      runtimeKind: "claude-code",
      modelId: "a-very-long-model-label-that-must-shrink-before-the-bot-name",
      thinkingLevel: "high",
    },
    original[1]!,
  ];
  try {
    await renderShell("/app/bot-1");
    const identity = host.querySelector('[data-testid="bot-settings-trigger"]')!;
    const name = [...identity.querySelectorAll("span")].find(
      (entry) => entry.textContent === "Graphical Reviewer" && entry.classList.contains("block"),
    )!;
    expect(name.textContent).toBe("Graphical Reviewer");
    expect(name.classList.contains("truncate")).toBe(false);
    expect(identity.classList.contains("shrink-0")).toBe(true);
    expect(identity.classList.contains("max-w-48")).toBe(true);
    const model = host.querySelector('[aria-label^="Change model:"] .truncate')!;
    expect(model.textContent).toContain("a-very-long-model-label");
  } finally {
    state.bots = original;
  }
});

it("runs the heartbeat only while a screen surface is really rendered across capability transitions", async () => {
  await renderShell("/app/bot-1");
  await openWorkspacePane();

  // Tasks is rendered for a graphical computer: no keep-alive interval exists.
  expect(paneTab("Tasks")?.getAttribute("aria-selected")).toBe("true");
  expect(count("computer.heartbeat")).toBe(0);
  expect(heartbeatInterval()).toBeUndefined();

  // Entering Screen starts the keep-alive: an immediate ping, then a 60s interval.
  await selectPaneView("Screen");
  await until(() => paneTab("Screen")?.getAttribute("aria-selected") === "true");
  await tick(100);
  const interval = heartbeatInterval();
  expect(interval).toBeDefined();
  const onScreen = count("computer.heartbeat");
  expect(onScreen).toBeGreaterThan(0);
  const beforeTick = count("computer.heartbeat");
  interval?.fn();
  expect(count("computer.heartbeat")).toBe(beforeTick + 1);

  // Capability loss retains the view with a reason, never an unseen screen.
  await deliverCapabilityFlip("bot-1", false);
  await until(
    () => pane()?.textContent?.includes("Screen is unavailable on this computer.") === true,
  );
  expect(paneTab("Screen")?.getAttribute("aria-selected")).toBe("true");
  expect(heartbeatInterval()).toBeUndefined();
  const afterFlipAway = count("computer.heartbeat");
  await tick(200);
  expect(count("computer.heartbeat")).toBe(afterFlipAway);

  // Non-graphical -> graphical: the retained Screen selection resolves to Screen
  // again, so the visible computer must get its keep-alive back.
  await deliverCapabilityFlip("bot-1", true);
  await until(() => paneTab("Screen")?.getAttribute("aria-selected") === "true");
  await until(() => heartbeatInterval() !== undefined);
  expect(count("computer.heartbeat")).toBeGreaterThan(afterFlipAway);
}, 30_000);

it("keeps the heartbeat off the pane's Computer tab through the reverse transition", async () => {
  // Start non-graphical: the pane offers Computer, whose preview is a screen
  // surface, so viewing it keeps the computer alive.
  state.threads["bot-1"] = snapshotFor("bot-1", false);
  await renderShell("/app/bot-1");
  await openWorkspacePane();
  await selectPaneView("Computer screen");
  await until(() => paneTab("Computer screen")?.getAttribute("aria-selected") === "true");
  await until(() => heartbeatInterval() !== undefined);
  const onComputerTab = count("computer.heartbeat");
  expect(onComputerTab).toBeGreaterThan(0);

  // The unavailable Computer view stays selected, but its keep-alive stops.
  await deliverCapabilityFlip("bot-1", true);
  await until(() => pane()?.textContent?.includes("Open Screen to view this computer.") === true);
  expect(paneTab("Computer screen")?.getAttribute("aria-selected")).toBe("true");
  expect(heartbeatInterval()).toBeUndefined();
  const afterFlip = count("computer.heartbeat");
  await tick(200);
  expect(count("computer.heartbeat")).toBe(afterFlip);
}, 30_000);

it("does not request a screen for a computer whose capability no longer supports the rendered tab", async () => {
  await renderShell("/app/bot-1");
  await openWorkspacePane();
  await selectPaneView("Screen");
  await until(() => paneTab("Screen")?.getAttribute("aria-selected") === "true");
  await tick(150);
  const graphicalScreens = count("computer.screenUrl");
  expect(graphicalScreens).toBeGreaterThan(0);

  // Graphical -> non-graphical with Screen retained: the refresh commits the new
  // computer before React re-renders; no request may leave for it.
  await deliverCapabilityFlip("bot-1", false);
  await until(
    () => pane()?.textContent?.includes("Screen is unavailable on this computer.") === true,
  );
  await tick(150);
  expect(count("computer.screenUrl")).toBe(graphicalScreens);

  // Non-graphical -> graphical: Screen becomes the rendered tab again. The pane
  // keeps its cached screen URL, so the assertion is that the surface returns
  // (and nothing extra was requested while it was hidden).
  await deliverCapabilityFlip("bot-1", true);
  await until(() => paneTab("Screen")?.getAttribute("aria-selected") === "true");
}, 30_000);

it("does not request a screen when the retained Computer tab stops being supported", async () => {
  state.threads["bot-1"] = snapshotFor("bot-1", false);
  await renderShell("/app/bot-1");
  await openWorkspacePane();
  await selectPaneView("Computer screen");
  await until(() => paneTab("Computer screen")?.getAttribute("aria-selected") === "true");
  await tick(150);
  const beforeFlip = count("computer.screenUrl");
  expect(beforeFlip).toBeGreaterThan(0);

  // Non-graphical -> graphical with Computer retained resolves to Tasks; the
  // just-committed graphical computer must not be asked for a screen.
  await deliverCapabilityFlip("bot-1", true);
  await until(() => pane()?.textContent?.includes("Open Screen to view this computer.") === true);
  await tick(150);
  expect(count("computer.screenUrl")).toBe(beforeFlip);
}, 30_000);

it("does not request a screen during a fast switch to a bot without one", async () => {
  await renderShell("/app/bot-1");
  await openWorkspacePane();
  await selectPaneView("Screen");
  await until(() => paneTab("Screen")?.getAttribute("aria-selected") === "true");
  await tick(150);
  const beforeSwitch = count("computer.screenUrl");
  expect(beforeSwitch).toBeGreaterThan(0);

  // Switch bots while the pane is open and Screen is retained: bot-2's computer
  // is non-graphical, so its arriving thread must not trigger a screen request.
  const botRow = host.querySelector<HTMLButtonElement>('[data-roster-bot-id="bot-2"]');
  expect(botRow).not.toBeNull();
  click(botRow);
  // MemoryRouter keeps its own history, so watch the pane instead: bot-2's
  // non-graphical computer replaces the Screen tab with the Computer tab.
  await tick(300);
  await openWorkspacePane();
  await until(() => paneTab("Tasks")?.getAttribute("aria-selected") === "true");
  await tick(250);
  expect(count("computer.screenUrl")).toBe(beforeSwitch);
}, 30_000);

it("shows a rejected Take control in the screen, terminal and non-graphical full-window views", async () => {
  await renderShell("/app/bot-1");
  await openWorkspacePane();
  await selectPaneView("Screen");
  await until(() => paneTab("Screen")?.getAttribute("aria-selected") === "true");
  await tick(150);

  // Open the full window (view-only path: no boot, no takeover yet).
  const openScreen = [...host.querySelectorAll('[data-testid="computer-preview-open"]')].at(-1);
  click(openScreen);
  await until(() => overlayTab("Screen") !== undefined);
  await tick(150);
  expect(count("computer.boot")).toBe(0);
  expect(count("computer.takeover")).toBe(0);

  // Take control is rejected by the server: the failure must be visible above
  // the screen content, not hidden inside the screen-only branch.
  state.takeoverFailures = 1;
  const takeControlButton = [...host.querySelectorAll("button")].find(
    (button) => button.getAttribute("aria-label") === "Take control",
  );
  click(takeControlButton);
  await until(() => (host.textContent ?? "").includes(TAKEOVER_BUSY_MESSAGE));
  expect(count("computer.takeover")).toBeGreaterThan(0);

  // The same failure stays visible on the terminal view of the full window.
  click(overlayTab("Terminal"));
  await until(() => overlayTab("Terminal")?.getAttribute("aria-selected") === "true");
  await tick(100);
  expect(host.textContent).toContain(TAKEOVER_BUSY_MESSAGE);

  // And on the non-graphical view after the capability flips underneath it.
  await deliverCapabilityFlip("bot-1", false);
  click(overlayTab("Screen"));
  await until(() => (host.textContent ?? "").includes("Not available on this computer"));
  expect(host.textContent).toContain(TAKEOVER_BUSY_MESSAGE);
}, 30_000);

it("entering the Screen tab neither boots the computer nor takes control", async () => {
  await renderShell("/app/bot-1");
  await openWorkspacePane();
  await tick(100);
  expect(count("computer.boot")).toBe(0);
  expect(count("computer.takeover")).toBe(0);

  await selectPaneView("Screen");
  await until(() => paneTab("Screen")?.getAttribute("aria-selected") === "true");
  await tick(200);
  expect(count("computer.boot")).toBe(0);
  expect(count("computer.takeover")).toBe(0);
  // The rendered tab fetches its screen instead.
  expect(count("computer.screenUrl")).toBeGreaterThan(0);
}, 30_000);

it("keeps the pane shell across views and expansion, and confirms explicit panel close", async () => {
  state.bootstrapBotId = "bot-2";
  state.terminalAvailable = true;
  state.threads["bot-2"]!.computer = {
    ...computerFor("bot-2", false),
    controlHolder: "user",
    controlBotId: "bot-2",
  };
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  try {
    await renderShell("/app/bot-2");
    await openWorkspacePane();
    expect(count("session.mount")).toBe(0);
    await selectPaneView("Terminal");
    await until(() => host.querySelector("[data-pane-session]") !== null);
    const original = host.querySelector("[data-pane-session]");
    await selectPaneView("Tasks");
    await tick(100);
    expect(host.querySelector("[data-pane-session]")).toBe(original);
    expect(pane()?.textContent).toContain("You control the computer");
    click(pane()?.querySelector('[aria-label="Expand"]'));
    await tick(100);
    expect(host.querySelector("[data-pane-session]")).toBe(original);
    expect(confirm).not.toHaveBeenCalled();
    click(pane()?.querySelector('[aria-label="Close panel"]'));
    await tick(100);
    expect(confirm).toHaveBeenCalledExactlyOnceWith("End this terminal?");
    expect(pane()?.getAttribute("aria-hidden")).toBe("false");
    expect(count("session.close")).toBe(0);
    paneTab("Tasks")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await tick(100);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(pane()?.getAttribute("aria-hidden")).toBe("false");
    expect(count("session.close")).toBe(0);
    confirm.mockReturnValue(true);
    click(pane()?.querySelector('[aria-label="Close panel"]'));
    await until(() => count("session.close") === 1);
    expect(pane()?.getAttribute("data-panel")).toBe("closed");
    expect(count("session.mount")).toBe(1);
    expect(count("computer.release")).toBe(0);
  } finally {
    confirm.mockRestore();
  }
}, 30_000);

it("confirms a bot switch before ending the pane shell", async () => {
  state.bootstrapBotId = "bot-2";
  state.terminalAvailable = true;
  state.threads["bot-2"]!.computer = {
    ...computerFor("bot-2", false),
    controlHolder: "user",
    controlBotId: "bot-2",
  };
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  try {
    await renderShell("/app/bot-2");
    await openWorkspacePane();
    await selectPaneView("Terminal");
    await until(() => host.querySelector("[data-pane-session]") !== null);
    click(host.querySelector('[data-roster-bot-id="bot-1"]'));
    await tick(100);
    expect(confirm).toHaveBeenCalledExactlyOnceWith("End this terminal?");
    expect(count("session.close")).toBe(0);
    confirm.mockReturnValue(true);
    click(host.querySelector('[data-roster-bot-id="bot-1"]'));
    await until(() => count("session.close") === 1);
    expect(count("computer.release")).toBe(0);
  } finally {
    confirm.mockRestore();
  }
}, 30_000);

it("does not request a screen for a background bot while the full-window view is open for another bot", async () => {
  state.bootstrapBotId = "bot-2";
  state.threads["bot-2"] = {
    ...snapshotFor("bot-2", false),
    messages: [
      {
        id: "msg-1",
        runId: "run-1",
        role: "bot",
        botId: "bot-1",
        text: "bot-1 card",
        createdAt: "2026-09-28T00:00:00Z",
        blocks: [{ kind: "computer", state: "Ready", text: "Ready" }],
      } as unknown as ThreadMessage,
    ],
  };
  await renderShell("/app/bot-2");
  await until(() => host.querySelector('[data-testid="computer-card-open"]') !== null);
  const openCardButton = host.querySelector<HTMLButtonElement>(
    '[data-testid="computer-card-open"]',
  );
  expect(openCardButton).not.toBeNull();
  click(openCardButton);
  await until(() => overlayTab("Screen") !== undefined);
  await until(() => count("computer.screenUrl") > 0);
  await tick(100);

  const screensBefore = count("computer.screenUrl");
  // Trigger a refresh for the background bot (bot-2) while full-window view is open for bot-1
  await deliverCapabilityFlip("bot-2", false);
  expect(count("computer.screenUrl")).toBe(screensBefore);
  expect(state.screenRequestedBots).not.toContain("bot-2");
}, 30_000);

it("offers a screen request only while its run waits for the screen", async () => {
  const run = { ...snapshotFor("bot-1", false).run, id: "run-now", botId: "bot-1" };
  const card = (id: string, runId: string) =>
    ({
      id,
      runId,
      role: "bot",
      botId: "bot-1",
      createdAt: "2026-09-28T00:00:00Z",
      blocks: [{ kind: "computer", state: "Needs you", text: `Sign in for ${runId}` }],
    }) as unknown as ThreadMessage;
  state.threads["bot-1"] = {
    ...snapshotFor("bot-1", false),
    run: { ...run, status: "waiting_takeover" } as ThreadSnapshot["run"],
    messages: [card("msg-old", "run-stopped"), card("msg-now", "run-now")],
  };
  await renderShell("/app/bot-1");
  await until(() => host.querySelectorAll('[data-testid="computer-card"]').length === 2);
  const [old, now] = [...host.querySelectorAll('[data-testid="computer-card"]')];
  expect(old?.textContent).toContain("Sign in for run-stopped");
  expect(old?.textContent).not.toContain("Needs you");
  expect(old?.querySelector("button")).toBeNull();
  expect(now?.textContent).toContain("Needs you");
  expect(now?.querySelector('[data-testid="computer-card-open"]')).not.toBeNull();
}, 30_000);

it("does not request a screen when the full-window view is on the Terminal tab", async () => {
  await renderShell("/app/bot-1");
  await openWorkspacePane();
  await selectPaneView("Screen");
  await until(() => paneTab("Screen")?.getAttribute("aria-selected") === "true");
  await tick(150);

  const openScreen = [...host.querySelectorAll('[data-testid="computer-preview-open"]')].at(-1);
  click(openScreen);
  await until(() => overlayTab("Screen") !== undefined);
  await tick(150);

  // Switch to the Terminal tab in the full-window view
  click(overlayTab("Terminal"));
  await until(() => overlayTab("Terminal")?.getAttribute("aria-selected") === "true");
  await tick(100);

  const beforeRefresh = count("computer.screenUrl");
  // Trigger a refresh while Terminal is selected: screen is unmounted, so no request
  await deliverCapabilityFlip("bot-1", true);
  expect(count("computer.screenUrl")).toBe(beforeRefresh);

  // Switch back to the screen tab and trigger a refresh: assert one request
  click(overlayTab("Screen"));
  await until(() => overlayTab("Screen")?.getAttribute("aria-selected") === "true");
  await tick(100);
  await deliverCapabilityFlip("bot-1", true);
  expect(count("computer.screenUrl")).toBe(beforeRefresh + 1);
}, 30_000);

it.each([
  {
    code: "BAD_REQUEST",
    message:
      "Codex cannot run on this computer. Move this bot to This computer or change its runtime.",
    expected:
      "Codex cannot run on this computer. Move this bot to This computer or change its runtime.",
  },
  {
    code: "INTERNAL_SERVER_ERROR",
    message: "private diagnostic",
    expected: "Could not save. Try again.",
  },
])("says in the chat list why Duplicate failed: $code", async ({ code, message, expected }) => {
  state.chatListError = new ORPCError(code, { message });
  await renderShell("/app/bot-1");
  await chooseInChatMenu("Duplicate");
  await until(() => chatListError() !== undefined);
  expect(chatListError()).toBe(expected);
  expect(state.calls.filter((name) => name === "bots.duplicate")).toHaveLength(1);
  expect(host.textContent).not.toContain("private diagnostic");
});

it.each([
  ["Pin", "bots.update"],
  ["Mark as Unread", "threads.markUnread"],
  ["Archive", "bots.archive"],
])("says in the chat list when %s could not be saved", async (label, call) => {
  state.chatListError = new TypeError("Failed to fetch");
  await renderShell("/app/bot-1");
  await chooseInChatMenu(label);
  await until(() => chatListError() !== undefined);
  expect(chatListError()).toBe("Could not save. Try again.");
  expect(state.calls).toContain(call);

  // The next change that works takes the message away.
  state.chatListError = undefined;
  await chooseInChatMenu(label);
  await until(() => chatListError() === undefined);
});

it("stays in the open chat when the copy is not in the list yet", async () => {
  await renderShell("/app/bot-2");
  const field = () => host.querySelector<HTMLTextAreaElement>('[name="chat-message"]')?.placeholder;
  await until(() => field() === "Message Plain");
  state.listError = new TypeError("Failed to fetch");
  const before = count("spaces.list");
  await chooseInChatMenu("Duplicate");
  await until(() => count("spaces.list") > before);
  await tick(100);
  expect(field()).toBe("Message Plain");
  expect(chatListError()).toBeUndefined();
});

it("goes back to the old order when a new one could not be saved", async () => {
  await renderShell("/app/bot-1");
  const order = () =>
    [...host.querySelectorAll("[data-roster-bot-id]")].map((row) =>
      row.getAttribute("data-roster-bot-id"),
    );
  await until(() => order().length > 1);
  const before = order();
  const moveUp = () =>
    act(async () => {
      host
        .querySelector(`[data-roster-bot-id="${before[1]}"]`)
        ?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowUp", altKey: true, bubbles: true }),
        );
    });
  // The server is away: neither the new order nor the list gets through.
  state.chatListError = new TypeError("Failed to fetch");
  state.listError = state.chatListError;
  await moveUp();
  await until(() => chatListError() !== undefined);
  expect(chatListError()).toBe("Could not save. Try again.");
  expect(order()).toEqual(before);

  state.chatListError = undefined;
  await moveUp();
  await until(() => chatListError() === undefined);
  expect(order()).toEqual([before[1], before[0], ...before.slice(2)]);
});

it("says so when earlier messages could not be loaded", async () => {
  addGroupConversation();
  state.threads["bot-2"]!.olderCursor = 5;
  const earlier = vi
    .spyOn(rpc.threads, "messages")
    .mockRejectedValueOnce(new TypeError("Failed to fetch"));
  try {
    await renderShell("/app/bot-2");
    const button = () =>
      [...host.querySelectorAll("button")].find(
        (item) => item.textContent === "Load earlier messages",
      );
    const said = () => host.textContent?.includes("Could not load earlier messages");
    await until(() => button() !== undefined);
    expect(said()).toBe(false);
    await act(async () => button()!.click());
    await until(() => said() === true);
    // Above the button it would be out of view, because the browser keeps the text in place.
    expect(button()!.nextElementSibling?.getAttribute("role")).toBe("alert");

    // The button is the way to try again, and a good answer takes the message away.
    earlier.mockResolvedValueOnce({
      threadId: "thread-bot-2",
      messages: [
        {
          id: "earlier",
          threadId: "thread-bot-2",
          role: "bot",
          botId: "bot-2",
          seq: -1,
          createdAt: "2026-09-27T00:00:00Z",
          blocks: [{ kind: "text", text: "Earlier reply" }],
        },
      ],
      olderCursor: null,
    } as never);
    await act(async () => button()!.click());
    await until(() => host.textContent?.includes("Earlier reply") === true);
    expect(said()).toBe(false);
    expect(button()).toBeUndefined();
  } finally {
    earlier.mockRestore();
  }
});

it("opens the routine of a link when the page loads with it", async () => {
  state.bootstrapRoutines = [
    {
      id: "routine-1",
      botId: "bot-1",
      name: "Morning tea",
      prompt: "Make tea",
      crons: ["0 9 * * *"],
      timezone: "UTC",
      active: true,
      notify: true,
      webhookEnabled: false,
      githubEnabled: false,
      messageProvider: null,
      lastRunAt: null,
      nextRunAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  ];
  await renderShell("/app/bot-1?routine=routine-1");
  expect(pane()?.getAttribute("data-panel")).toBe("routine");
  expect(
    [...pane()!.querySelectorAll("input")].some((field) => field.value === "Morning tea"),
  ).toBe(true);
});

it("reads the apps for the @ list again after one was renamed or deleted", async () => {
  await renderShell("/app/bot-1");
  const reads = () => state.calls.filter((call) => call === "connections.list").length;
  await until(() => reads() > 0);
  const before = reads();
  await act(async () => void window.dispatchEvent(new Event("connections:changed")));
  await until(() => reads() === before + 1);
});

it("offers current routines after @, and keeps the known ones when a read fails", async () => {
  const routine = (name: string) => [{ id: "routine-1", botId: "bot-1", name, crons: [] }];
  const list = vi.spyOn(rpc.routines, "list");
  const answer = (read: () => unknown) =>
    list.mockImplementation((async ({ botId }: { botId: string }) =>
      botId === "bot-1" ? read() : []) as never);
  answer(() => routine("Morning tea"));
  await renderShell("/app/bot-1");
  await until(() => list.mock.calls.length > 0);
  const type = async (value: string) => {
    const field = host.querySelector<HTMLTextAreaElement>('[name="chat-message"]')!;
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      set.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const offered = (name: string) => host.querySelector(`[role="option"][aria-label="@${name}"]`);
  answer(() => routine("Evening tea"));
  await type("@");
  await until(() => offered("Evening tea") !== null);
  expect(offered("Morning tea")).toBeNull();
  answer(() => {
    throw new TypeError("Failed to fetch");
  });
  await type("");
  const before = list.mock.calls.length;
  await type("@");
  await until(() => list.mock.calls.length > before);
  await tick();
  expect(offered("Evening tea")).not.toBeNull();
  list.mockRestore();
});

it.each(["routine.created", "routine.updated"])(
  "reads the routines again when the chat tells %s",
  async (type) => {
    const list = vi.spyOn(rpc.routines, "list").mockResolvedValue([]);
    try {
      await renderShell("/app/bot-1");
      await until(() => count("threads.subscribe") > 0);
      await tick();
      const before = list.mock.calls.length;
      await act(async () => bus.push("bot-1", type));
      await until(() => list.mock.calls.length === before + 1);
      expect(list).toHaveBeenLastCalledWith({ botId: "bot-1" });
    } finally {
      list.mockRestore();
    }
  },
);
