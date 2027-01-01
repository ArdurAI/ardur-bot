import type { Bot, GoalBoardResult } from "@ardurbot/contracts";
import type {
  BoardFilter,
  BoardPatch,
  BoardProblem,
  BoardSnapshot,
  BoardWorkspace,
  WorkItem,
} from "@ardurbot/contracts/board";
import {
  BOARD_STATUSES,
  BOARD_TYPES,
  BoardCreateSchema,
  BoardFilterSchema,
  BoardPatchSchema,
  boardColumn,
  boardDay,
  boardLabels,
  boardLinkKind,
} from "@ardurbot/contracts/board";
import { boardViewAfter, newClientNonce } from "@ardurbot/core";
import {
  Button,
  Dialog,
  DialogContent,
  DialogTitle,
  Input,
  NativeSelect,
  Switch,
  Textarea,
} from "@ardurbot/ui-web";
import { Trans, useLingui } from "@lingui/react/macro";
import type { ReactNode } from "react";
import { Fragment, useCallback, useEffect, useId, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { LoadingState } from "../../components/ai/primitives";
import { errorMessage } from "../../lib/orpc-action-message";
import { rpc } from "../../lib/rpc";
import { BoardColumns } from "./BoardColumns";
import { FiledBy } from "./FiledBy";
import { DependencyGraph } from "./Graph";
import { ItemForm } from "./ItemForm";

export { BoardColumns } from "./BoardColumns";

const empty: BoardSnapshot = { items: [], readyIds: [], blockedIds: [] };

const exportName = (board: string) =>
  `${board.replace(/[\\/:*?"<>|]/g, "-").trim() || "board"}.jsonl`;
/** A server install's export path is on the server; this saves the same text in the browser. */
function saveExport(board: string, content: string) {
  const url = URL.createObjectURL(new Blob([content], { type: "application/x-ndjson" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = exportName(board);
  anchor.click();
  // Some browsers read the address only after the click has returned.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
/** Board times arrive as ISO strings; show them the way the reader's locale writes them. */
function LocalTime({ value }: { value: string }) {
  const date = new Date(value);
  if (!value || Number.isNaN(date.getTime())) return <>{value}</>;
  return <time dateTime={value}>{date.toLocaleString()}</time>;
}

export function Board({
  navigation,
  bots: initialBots = [],
  openSettings,
  scope = "",
  spaceId,
}: {
  navigation?: ReactNode;
  openSettings?: () => void;
  scope?: string;
  spaceId?: string;
  bots?: (Pick<Bot, "id" | "name"> & { canReachBoard?: boolean })[];
}) {
  const { t, i18n } = useLingui();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const requestedWorkspace = params.get("workspace") ?? params.get("workspaceId") ?? undefined;
  const itemId = params.get("item") ?? params.get("itemId") ?? params.get("id") ?? undefined;
  const storageKey = `ardurbot:board-filters:${scope}`;
  const [saved] = useState(() => {
    try {
      const value = JSON.parse(localStorage.getItem(storageKey) ?? "{}");
      return value && typeof value === "object" ? value : {};
    } catch {
      return {};
    }
  });
  const [bots, setBots] = useState(initialBots);
  const closeSwitchId = useId();
  const [workspaces, setWorkspaces] = useState<BoardWorkspace[]>([]);
  const [workspaceId, setWorkspaceId] = useState("");
  const [problem, setProblem] = useState<BoardProblem | null>(null);
  const [selectionProblem, setSelectionProblem] = useState<BoardProblem | null>(null);
  const [snapshot, setSnapshot] = useState(empty);
  const [filter, setFilter] = useState<BoardFilter>(
    () => BoardFilterSchema.safeParse(saved.filter).data ?? {},
  );
  const [search, setSearch] = useState(typeof saved.search === "string" ? saved.search : "");
  const [botFilter, setBotFilter] = useState(typeof saved.botId === "string" ? saved.botId : "");
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [newItem, setNewItem] = useState(false);
  const [selected, setSelected] = useState<WorkItem | null>(null);
  const [goalResult, setGoalResult] = useState<GoalBoardResult | null>(null);
  const [editing, setEditing] = useState(false);
  const [comment, setComment] = useState("");
  const [botId, setBotId] = useState(bots[0]?.id ?? "");
  const [view, setView] = useState("board");
  // The board can be changed while an export runs, so it keeps its own board's name.
  const [exported, setExported] = useState<{ name: string; path: string; content?: string }>();
  const [followingIds, setFollowingIds] = useState<string[]>([]);
  const [optimistic, setOptimistic] = useState<WorkItem | null>(null);
  const [undo, setUndo] = useState<{
    workspaceId: string;
    id: string;
    patch: BoardPatch;
  } | null>(null);
  const pending = useRef<Promise<void> | null>(null);
  const controller = useRef<AbortController | null>(null);
  const mutation = useRef(false);
  const itemTitle = useRef<HTMLHeadingElement>(null);
  const loadFailed = useRef(false);
  useEffect(() => {
    try {
      localStorage.setItem(storageKey, JSON.stringify({ filter, search, botId: botFilter }));
    } catch {
      /* Storage can be unavailable. */
    }
  }, [storageKey, filter, search, botFilter]);
  const epoch = useRef(0);
  const selection = useRef({ requestedWorkspace, itemId, spaceId });
  selection.current = { requestedWorkspace, itemId, spaceId };
  const shown = useRef({ workspaceId, snapshot, selected, followingIds, bots });
  shown.current = { workspaceId, snapshot, selected, followingIds, bots };
  // An address without a board means the default board, which only the server knows.
  const defaultBoard = useRef({ spaceId, workspaceId: "" });
  const boardIsShown = () => {
    const known = defaultBoard.current.spaceId === spaceId ? defaultBoard.current.workspaceId : "";
    const asked = requestedWorkspace ?? known;
    return asked !== "" && asked === shown.current.workspaceId;
  };
  const catalog = snapshot.allItems ?? snapshot.items;
  const details = (
    [
      [t`Assignee`, selected?.assignee],
      [t`Due`, selected?.dueAt && boardDay(selected.dueAt, i18n.locale)],
      [t`Defer until`, selected?.deferUntil && boardDay(selected.deferUntil, i18n.locale)],
      [t`Labels`, selected && boardLabels(selected).join(", ")],
    ] as const
  ).filter(([, value]) => value);
  const workspace = workspaces.find((row) => row.id === workspaceId);
  useEffect(() => {
    if (!selected || !workspaceId) {
      setGoalResult(null);
      return;
    }
    let active = true;
    void rpc.goals
      .boardResult({ workspaceId, itemId: selected.id })
      .then((result) => {
        if (active) setGoalResult(result);
      })
      .catch(() => {
        if (active) setGoalResult(null);
      });
    return () => {
      active = false;
    };
  }, [selected, workspaceId]);
  useEffect(() => {
    // Opening an item only adds the name of the board that is already here to the address.
    if (boardIsShown()) return;
    setWorkspaceId("");
    setLoaded(false);
    setSnapshot(empty);
    setNewItem(false);
    setExported(undefined);
    setProblem(null);
    setError("");
  }, [requestedWorkspace]);
  useEffect(() => {
    // A board can need seconds to answer. The list holds everything of an item but its comments.
    const { items, allItems = items } = shown.current.snapshot;
    setSelected((boardIsShown() && allItems.find((item) => item.id === itemId)) || null);
    // The Back button changes the item too. What was typed belongs to the item just left.
    setEditing(false);
    setComment("");
    setSelectionProblem(null);
  }, [requestedWorkspace, itemId]);
  const refresh = useCallback(async () => {
    if (pending.current) return pending.current;
    const abort = controller.current;
    if (!abort || abort.signal.aborted) return;
    const ticket = epoch.current;
    const current = selection.current;
    const request = rpc.board
      .view(
        { workspaceId: current.requestedWorkspace, itemId: current.itemId },
        { signal: abort.signal, context: { spaceId: current.spaceId } },
      )
      .then((answer) => {
        if (abort.signal.aborted || ticket !== epoch.current) return;
        const result = boardViewAfter(shown.current, answer, current.itemId);
        setWorkspaces(result.workspaces);
        setWorkspaceId(result.workspaceId ?? "");
        if (!current.requestedWorkspace)
          defaultBoard.current = {
            spaceId: current.spaceId,
            workspaceId: result.workspaceId ?? "",
          };
        setSnapshot(result.snapshot);
        setSelected(result.selected);
        setSelectionProblem(result.selectionProblem ?? null);
        setFollowingIds(result.followingIds);
        setBots(result.bots);
        setProblem(result.problem);
        // A background refresh clears only its own load error. An action's
        // error stays until the next action, or the person would lose it
        // within one polling interval.
        if (loadFailed.current) setError("");
        loadFailed.current = false;
        setLoaded(true);
      })
      .catch(() => {
        if (!abort.signal.aborted && ticket === epoch.current) {
          loadFailed.current = true;
          setError(t`Could not load Board; retry.`);
          setLoaded(true);
        }
      })
      .finally(() => {
        if (pending.current === request) pending.current = null;
      });
    pending.current = request;
    return request;
  }, [t]);
  useEffect(() => {
    const abort = new AbortController();
    controller.current = abort;
    ++epoch.current;
    const poll = async () => {
      // Await a cancelled prior selection before opening the next request.
      await pending.current;
      if (!abort.signal.aborted && !document.hidden && !mutation.current) await refresh();
    };
    void poll();
    const interval = setInterval(() => {
      if (!pending.current) void poll();
    }, 15_000);
    document.addEventListener("visibilitychange", poll);
    return () => {
      abort.abort();
      clearInterval(interval);
      document.removeEventListener("visibilitychange", poll);
    };
  }, [refresh, requestedWorkspace, itemId, spaceId]);
  // An action's error belongs to the item and space it happened in.
  useEffect(() => setError(""), [itemId, spaceId]);
  const loadWorkspaces = refresh;
  const reload = async () => {
    await pending.current;
    await refresh();
  };
  const saveAndRefresh = async (write: () => Promise<void>) => {
    // The in-flight view captured the board before this write. Advance the
    // epoch so its response is discarded, then load the saved board unless a
    // newer selection has already taken over.
    const ticket = ++epoch.current;
    try {
      await write();
      if (ticket === epoch.current) setError("");
    } finally {
      await pending.current;
      if (ticket === epoch.current) await refresh();
    }
  };
  const open = (id: string) => {
    setEditing(false);
    setComment("");
    setParams((previous) => {
      const next = new URLSearchParams(previous);
      next.set("workspace", workspaceId);
      next.set("item", id);
      return next;
    });
  };
  const clearSelection = () => {
    setSelected(null);
    setSelectionProblem(null);
    setParams((previous) => {
      const next = new URLSearchParams(previous);
      for (const key of ["item", "itemId", "id"]) next.delete(key);
      return next;
    });
  };
  const move = async (id: string, status: NonNullable<BoardPatch["status"]>) => {
    if (mutation.current) return;
    const item = catalog.find((row) => row.id === id);
    if (!item) return;
    const oldStatus = BoardPatchSchema.shape.status.safeParse(item.status);
    const ticket = epoch.current;
    mutation.current = true;
    setBusy(true);
    setError("");
    setOptimistic({
      ...item,
      status,
      deferUntil: null,
      closedAt: status === "closed" ? new Date().toISOString() : null,
    });
    try {
      await rpc.board.update({ workspaceId, id, patch: { status, deferUntil: null } });
      if (oldStatus.success)
        setUndo({
          workspaceId,
          id,
          patch: { status: oldStatus.data, deferUntil: item.deferUntil },
        });
      await reload();
    } catch {
      // A failure that lands after the selection changed belongs to the old view.
      if (ticket !== epoch.current) await reload();
      else {
        loadFailed.current = false;
        setError(t`Could not update this item.`);
      }
    } finally {
      setOptimistic(null);
      setBusy(false);
      mutation.current = false;
    }
  };
  const act = async (work: () => Promise<unknown>) => {
    if (mutation.current) return;
    const ticket = epoch.current;
    mutation.current = true;
    setBusy(true);
    setError("");
    try {
      await work();
      await reload();
    } catch (e) {
      if (ticket !== epoch.current) await reload();
      else {
        loadFailed.current = false;
        setError(errorMessage(e, t`Could not complete the request.`));
      }
    } finally {
      setBusy(false);
      mutation.current = false;
    }
  };
  const updateFilter = (key: keyof BoardFilter, value: string) =>
    setFilter((previous) => ({ ...previous, [key]: value || undefined }));
  // Board work goes only to bots that can reach the board's computer. The full list still
  // feeds the Bot filter and the item form.
  const sendableBots = bots.filter((bot) => bot.canReachBoard !== false);
  const chosenBot = sendableBots.find((bot) => bot.id === botId) ?? sendableBots[0];
  const visible: BoardSnapshot = {
    ...snapshot,
    items: snapshot.items
      .map((item) => (item.id === optimistic?.id ? optimistic : item))
      .filter(
        (item) =>
          (!search ||
            `${item.title} ${item.description} ${item.id}`
              .toLowerCase()
              .includes(search.toLowerCase())) &&
          (!botFilter ||
            item.assignee === `bot:${bots.find((bot) => bot.id === botFilter)?.name}`) &&
          Object.entries(filter).every(
            ([key, value]) =>
              !value ||
              (key === "label"
                ? item.labels.includes(value)
                : item[key as "type" | "assignee" | "parent" | "status"] === value),
          ),
      ),
    readyIds: optimistic
      ? [
          ...snapshot.readyIds.filter((id) => id !== optimistic.id),
          ...(optimistic.status === "open" ? [optimistic.id] : []),
        ]
      : snapshot.readyIds,
    blockedIds: optimistic
      ? [
          ...snapshot.blockedIds.filter((id) => id !== optimistic.id),
          ...(optimistic.status === "blocked" ? [optimistic.id] : []),
        ]
      : snapshot.blockedIds,
  };
  // Filters are remembered, so a board can open with everything filtered out. Say so only
  // when they hide something this view would show; the columns leave out old closures.
  const nothingFound =
    Boolean(search || botFilter || Object.values(filter).some(Boolean)) &&
    (view === "graph"
      ? snapshot.items.length > 0 && visible.items.length === 0
      : snapshot.items.some((item) => boardColumn(item, snapshot) !== null) &&
        visible.items.every((item) => boardColumn(item, visible) === null));
  const currentGraph = {
    items: visible.items,
    edges: visible.items.flatMap((item) =>
      item.dependencies
        .filter((edge) => edge.direction === "outgoing")
        .map((edge) => ({ from: item.id, to: edge.id, type: edge.type })),
    ),
  };
  return (
    <section className="relative min-h-0 flex-1" aria-label={t`Board`}>
      <header className="mb-4 flex flex-wrap items-center gap-2">
        {navigation}
        <h1 className="text-lg font-medium">
          <Trans>Board</Trans>
        </h1>
        {workspaces.length ? (
          <NativeSelect
            aria-label={t`Board`}
            value={requestedWorkspace ?? workspaceId}
            onChange={(e) => {
              setParams({ view: "board", workspace: e.target.value });
            }}
          >
            {workspaces
              .filter((row) => row.enabled && row.initialized)
              .map((row) => (
                <option key={row.id} value={row.id}>
                  {row.name}
                </option>
              ))}
          </NativeSelect>
        ) : null}
        {workspace?.initialized ? (
          <>
            <Button onClick={() => setNewItem(true)}>
              <Trans>New item</Trans>
            </Button>
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  const file = await rpc.board.export({ workspaceId });
                  setExported({ ...file, name: workspace.name });
                })
              }
            >
              <Trans>Export</Trans>
            </Button>
          </>
        ) : null}
      </header>
      {!loaded ? <LoadingState label={t`Loading…`} /> : null}
      {problem ? (
        <div role="alert" className="space-y-2">
          <p>{problem.message}</p>
          {problem.code === "not_installed" ? (
            <>
              <a
                href="https://github.com/gastownhall/beads#installation"
                target="_blank"
                rel="noreferrer"
                className="underline"
              >
                <Trans>Install Beads</Trans>
              </a>
              <pre className="rounded-lg bg-muted p-2">brew install beads</pre>
              <pre className="rounded-lg bg-muted p-2">npm install -g @beads/bd</pre>
            </>
          ) : null}
          <Button variant="outline" onClick={() => void act(loadWorkspaces)}>
            <Trans>Retry</Trans>
          </Button>
        </div>
      ) : null}
      {error ? (
        <div role="alert" className="my-2 text-destructive">
          {error}{" "}
          <Button variant="ghost" onClick={() => void act(workspace ? refresh : loadWorkspaces)}>
            <Trans>Retry</Trans>
          </Button>
        </div>
      ) : null}
      {selectionProblem ? (
        <div role="alert" className="my-2 space-x-2 text-destructive">
          <Trans>Could not load</Trans> {itemId}
          <Button variant="ghost" onClick={() => void reload()}>
            <Trans>Retry</Trans>
          </Button>
          <Button variant="ghost" onClick={clearSelection}>
            <Trans>Close</Trans>
          </Button>
        </div>
      ) : null}
      {exported ? (
        <output className="my-2 block break-all text-sm">
          {exported.path}
          {exported.content !== undefined ? (
            <>
              {" "}
              <Button
                variant="outline"
                size="sm"
                onClick={() => saveExport(exported.name, exported.content!)}
              >{t`Download ${exportName(exported.name)}`}</Button>
            </>
          ) : null}
        </output>
      ) : null}
      {loaded && !workspace && !error && !problem ? (
        <div className="space-y-2">
          <p>
            <Trans>No board</Trans>
          </p>
          <Button onClick={openSettings}>
            <Trans>Set up a board</Trans>
          </Button>
        </div>
      ) : null}
      {workspace?.initialized ? (
        <>
          <div className="mb-4 flex flex-wrap gap-2">
            <Input
              className="w-48"
              aria-label={t`Search`}
              placeholder={t`Search`}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <NativeSelect
              aria-label={t`Type`}
              value={filter.type ?? ""}
              onChange={(e) => updateFilter("type", e.target.value)}
            >
              <option value="">{t`Type`}</option>
              {BOARD_TYPES.map((type) => (
                <option key={type} value={type}>
                  {type}
                </option>
              ))}
            </NativeSelect>
            <Input
              className="w-32"
              aria-label={t`Label`}
              placeholder={t`Label`}
              value={filter.label ?? ""}
              onChange={(e) => updateFilter("label", e.target.value)}
            />
            <Input
              className="w-40"
              aria-label={t`Assignee`}
              placeholder={t`Assignee`}
              value={filter.assignee ?? ""}
              onChange={(e) => updateFilter("assignee", e.target.value)}
            />
            <NativeSelect
              aria-label={t`Bot`}
              value={botFilter}
              onChange={(event) => setBotFilter(event.target.value)}
            >
              <option value="">{t`Bot`}</option>
              {bots.map((bot) => (
                <option key={bot.id} value={bot.id}>
                  {bot.name}
                </option>
              ))}
            </NativeSelect>
            <NativeSelect
              aria-label={t`Epic`}
              value={filter.parent ?? ""}
              onChange={(e) => updateFilter("parent", e.target.value)}
            >
              <option value="">{t`Epic`}</option>
              {catalog
                .filter((item) => item.type === "epic")
                .map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.title}
                  </option>
                ))}
            </NativeSelect>
            <NativeSelect
              aria-label={t`View`}
              value={view}
              onChange={(e) => setView(e.target.value)}
            >
              <option value="board">{t`Board`}</option>
              <option value="graph">{t`Dependencies`}</option>
              <option value="epics">{t`Epics`}</option>
            </NativeSelect>
          </div>
          {nothingFound && view !== "epics" ? (
            <div className="mb-4 flex items-center gap-2">
              <p role="status" className="text-sm text-muted-foreground">
                <Trans>No results</Trans>
              </p>
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setSearch("");
                  setBotFilter("");
                  setFilter({});
                }}
              >
                <Trans>Clear</Trans>
              </Button>
            </div>
          ) : null}
          {view === "graph" ? (
            <DependencyGraph graph={currentGraph} onOpen={open} />
          ) : view === "epics" ? (
            <div className="space-y-2">
              {catalog.some((item) => item.type === "epic") ? null : (
                <p className="text-muted-foreground">
                  <Trans>No epics yet.</Trans>
                </p>
              )}
              {catalog
                .filter((item) => item.type === "epic")
                .map((epic) => {
                  const children = catalog.filter((item) => item.parent === epic.id);
                  const done = children.filter((item) => item.status === "closed").length;
                  const total = children.length;
                  return (
                    <article key={epic.id} className="rounded-lg border border-border bg-card p-4">
                      <Button variant="ghost" onClick={() => open(epic.id)}>
                        {epic.title}
                      </Button>
                      <span className="ms-2 text-muted-foreground">
                        {t`${done} of ${total} done`}
                      </span>
                      <progress
                        className="my-2"
                        value={done}
                        max={total || 1}
                        aria-label={epic.title}
                      />
                      {children.map((child) => (
                        <Button key={child.id} variant="ghost" onClick={() => open(child.id)}>
                          {child.title}
                        </Button>
                      ))}
                    </article>
                  );
                })}
            </div>
          ) : (
            <BoardColumns
              snapshot={visible}
              onOpen={(id) => void open(id)}
              busy={busy}
              onMove={(id, status) => void move(id, status)}
              onAdd={async (title, status) => {
                let created: WorkItem | undefined;
                await act(async () => {
                  created = await rpc.board.create({
                    workspaceId,
                    item: { title, type: "task", priority: 2 },
                  });
                  if (status !== "open")
                    await rpc.board.update({ workspaceId, id: created.id, patch: { status } });
                });
                if (!created) throw new Error("create failed");
              }}
            />
          )}
        </>
      ) : null}
      <Dialog open={newItem} onOpenChange={setNewItem}>
        <DialogContent className="max-h-full overflow-auto sm:max-w-xl">
          <DialogTitle>
            <Trans>New item</Trans>
          </DialogTitle>
          <ItemForm
            items={catalog}
            bots={bots}
            save={async (item) => {
              await saveAndRefresh(async () => {
                await rpc.board.create({ workspaceId, item: BoardCreateSchema.parse(item) });
                setNewItem(false);
              });
            }}
          />
        </DialogContent>
      </Dialog>
      <Dialog
        open={selected !== null}
        onOpenChange={(open) => {
          if (!open) clearSelection();
        }}
      >
        {/* Not a grid: there a message could not stay in view outside its own row. A long item
            starts at its title, not at its first button. */}
        <DialogContent
          initialFocus={itemTitle}
          className="inset-y-0 left-auto right-0 top-0 flex h-full max-w-full translate-x-0 translate-y-0 flex-col overflow-auto rounded-none *:shrink-0 sm:max-w-xl"
        >
          <DialogTitle
            ref={itemTitle}
            tabIndex={-1}
            className="min-w-0 break-words pe-8 outline-none"
          >
            {selected?.title}
          </DialogTitle>
          {error ? (
            <p role="alert" className="sticky -top-4 z-10 bg-popover py-3 text-destructive">
              {error}
            </p>
          ) : null}
          {selected ? (
            <>
              {editing ? (
                <ItemForm
                  item={selected}
                  items={catalog}
                  bots={bots}
                  save={async ({ dependencies: _dependencies, ...patch }) => {
                    await saveAndRefresh(async () => {
                      await rpc.board.update({ workspaceId, id: selected.id, patch });
                      setEditing(false);
                    });
                  }}
                />
              ) : (
                <>
                  <p className="text-sm text-muted-foreground">
                    {selected.id} · P{selected.priority} · {selected.type}
                  </p>
                  {selected.filedBy ? <FiledBy filing={selected.filedBy} /> : null}
                  {details.length ? (
                    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
                      {details.map(([name, value]) => (
                        <Fragment key={name}>
                          <dt className="text-muted-foreground">{name}</dt>
                          <dd className="break-words">{value}</dd>
                        </Fragment>
                      ))}
                    </dl>
                  ) : null}
                  {goalResult?.summary ? (
                    <p>
                      <a href={goalResult.path}>
                        {goalResult.status === "accepted" ? (
                          <Trans>Goal accepted</Trans>
                        ) : (
                          <Trans>Goal completed</Trans>
                        )}
                      </a>
                      {goalResult.delivery && goalResult.delivery !== "delivered" ? (
                        <>
                          {" "}
                          · <Trans>Board update pending</Trans>
                        </>
                      ) : null}
                      <span className="mt-1 block whitespace-pre-wrap">{goalResult.summary}</span>
                    </p>
                  ) : null}
                  {selected.description ? (
                    <p className="whitespace-pre-wrap">{selected.description}</p>
                  ) : null}
                  {selected.acceptanceCriteria ? (
                    <div>
                      <h2 className="font-medium">
                        <Trans>Acceptance criteria</Trans>
                      </h2>
                      <p className="whitespace-pre-wrap">{selected.acceptanceCriteria}</p>
                    </div>
                  ) : null}
                  <Button variant="outline" onClick={() => setEditing(true)}>
                    <Trans>Edit</Trans>
                  </Button>
                </>
              )}
              <NativeSelect
                aria-label={t`Status`}
                value={optimistic?.id === selected.id ? optimistic.status : selected.status}
                disabled={busy}
                onChange={(event) =>
                  void move(selected.id, BoardPatchSchema.shape.status.parse(event.target.value)!)
                }
              >
                {BOARD_STATUSES.map((status) => (
                  <option key={status} value={status}>
                    {status === "open"
                      ? t`Ready`
                      : status === "in_progress"
                        ? t`In progress`
                        : status === "blocked"
                          ? t`Blocked`
                          : status === "closed"
                            ? t`Done`
                            : status === "deferred"
                              ? t`Deferred`
                              : status === "pinned"
                                ? t`Pinned`
                                : t`Hooked`}
                  </option>
                ))}
              </NativeSelect>
              <Button
                variant="outline"
                disabled={busy}
                aria-pressed={followingIds.includes(selected.id)}
                onClick={() =>
                  void act(async () => {
                    await rpc.board.follow({
                      workspaceId,
                      id: selected.id,
                      following: !followingIds.includes(selected.id),
                    });
                  })
                }
              >
                {followingIds.includes(selected.id) ? (
                  <Trans>Unfollow</Trans>
                ) : (
                  <Trans>Follow</Trans>
                )}
              </Button>
              <div className="flex flex-wrap gap-2">
                <Button
                  disabled={busy || selected.status === "closed"}
                  onClick={() =>
                    void act(async () => {
                      await rpc.board.claim({ workspaceId, id: selected.id });
                    })
                  }
                >
                  <Trans>Claim</Trans>
                </Button>
                <Button
                  disabled={busy || selected.status === "closed"}
                  onClick={() =>
                    void act(async () => {
                      await rpc.board.close({
                        workspaceId,
                        ids: [selected.id],
                        reason: "Completed",
                      });
                    })
                  }
                >
                  <Trans>Close</Trans>
                </Button>
              </div>
              {chosenBot ? (
                <div className="flex flex-wrap gap-2">
                  <NativeSelect
                    aria-label={t`Bot`}
                    value={chosenBot.id}
                    onChange={(e) => setBotId(e.target.value)}
                  >
                    {sendableBots.map((bot) => (
                      <option key={bot.id} value={bot.id}>
                        {bot.name}
                      </option>
                    ))}
                  </NativeSelect>
                  <Button
                    disabled={busy || selected.status === "closed"}
                    onClick={() =>
                      void act(async () => {
                        await rpc.board.send({
                          workspaceId,
                          id: selected.id,
                          botId: chosenBot.id,
                          clientNonce: newClientNonce(),
                        });
                        navigate(`/app/${chosenBot.id}`);
                      })
                    }
                  >
                    <Trans>Send to {chosenBot.name}</Trans>
                  </Button>
                </div>
              ) : bots.length ? (
                <p className="text-sm text-muted-foreground">
                  <Trans>No bot here can reach this board's computer.</Trans>
                </p>
              ) : null}
              <label htmlFor={closeSwitchId} className="flex items-center gap-2">
                <Switch
                  id={closeSwitchId}
                  checked={selected.closeWhenDone}
                  disabled={busy}
                  onCheckedChange={(checked) =>
                    void act(async () =>
                      rpc.board.update({
                        workspaceId,
                        id: selected.id,
                        patch: { closeWhenDone: checked },
                      }),
                    )
                  }
                />
                <span>
                  <Trans>Close when the bot reports done</Trans>
                </span>
              </label>
              {(
                [
                  ["parent", t`Part of`],
                  ["children", t`Contains`],
                  ["blocks", t`Blocks`],
                  ["blockers", t`Blocked by`],
                  ["other", t`Linked items`],
                ] as const
              ).map(([kind, heading]) => {
                const edges = selected.dependencies.filter((edge) => boardLinkKind(edge) === kind);
                if (!edges.length) return null;
                return (
                  <div key={kind}>
                    <h2 className="font-medium">{heading}</h2>
                    {edges.map((edge) => (
                      <Button
                        key={`${edge.id}:${edge.type}:${edge.direction}`}
                        variant="ghost"
                        className="h-auto max-w-full whitespace-normal wrap-anywhere text-start"
                        onClick={() => open(edge.id)}
                      >
                        <span className="min-w-0">
                          {catalog.find((entry) => entry.id === edge.id)?.title ?? edge.id}
                          {kind === "other" ? ` · ${edge.type}` : ""}
                        </span>
                      </Button>
                    ))}
                  </div>
                );
              })}
              <details>
                <summary className="cursor-pointer">
                  <Trans>History</Trans>
                </summary>
                {selected.history.map((entry) => (
                  <p key={entry.id}>
                    {entry.message} · <LocalTime value={entry.createdAt} />
                  </p>
                ))}
              </details>
              <div className="space-y-2">
                {selected.comments.length < selected.commentCount && !error ? (
                  <LoadingState label={t`Loading…`} />
                ) : null}
                {selected.comments.map((entry) => (
                  <article key={entry.id} className="rounded-lg border border-border p-2">
                    <p className="text-sm text-muted-foreground">
                      {entry.author} · <LocalTime value={entry.createdAt} />
                    </p>
                    <p className="whitespace-pre-wrap">{entry.text}</p>
                  </article>
                ))}
                <Textarea
                  aria-label={t`Comment`}
                  value={comment}
                  onChange={(e) => setComment(e.target.value)}
                />
                <Button
                  disabled={busy || !comment.trim()}
                  onClick={() =>
                    void act(async () => {
                      await rpc.board.comment({ workspaceId, id: selected.id, text: comment });
                      setComment("");
                    })
                  }
                >
                  <Trans>Comment</Trans>
                </Button>
              </div>
            </>
          ) : null}
        </DialogContent>
      </Dialog>
      {undo ? (
        <div
          role="status"
          className="fixed bottom-4 end-4 z-50 flex items-center gap-3 rounded-lg border border-border bg-card p-3 shadow-sm"
        >
          <Trans>Item updated</Trans>
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() =>
              void act(async () => {
                await rpc.board.update(undo);
                setUndo(null);
              })
            }
          >
            <Trans>Undo</Trans>
          </Button>
          <Button variant="ghost" onClick={() => setUndo(null)}>
            <Trans>Dismiss</Trans>
          </Button>
        </div>
      ) : null}
    </section>
  );
}
