import type { Bot, ScratchpadItem } from "@ardurbot/contracts";
import { boardItemPath } from "@ardurbot/contracts";
import type { BoardWorkspace, WorkItem } from "@ardurbot/contracts/board";
import { BoardCreateSchema, boardColumn } from "@ardurbot/contracts/board";
import {
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogTitle,
  Input,
  NativeSelect,
} from "@ardurbot/ui-web";
import { Trans, useLingui } from "@lingui/react/macro";
import { ExternalLink, X } from "lucide-react";
import type { ComponentProps } from "react";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { errorMessage } from "../lib/orpc-action-message";
import { rpc } from "../lib/rpc";
import { useServerOwner } from "../lib/server-owner";
import { ItemForm } from "./board/ItemForm";

/** The board's words for a status, so one item reads the same in both places. */
function StatusName({
  status,
}: {
  status: ScratchpadItem["status"] | ReturnType<typeof boardColumn>;
}) {
  switch (status) {
    case "open":
    case "ready":
      return <Trans>Ready</Trans>;
    case "in_progress":
      return <Trans>In progress</Trans>;
    case "blocked":
      return <Trans>Blocked</Trans>;
    case "deferred":
      return <Trans>Deferred</Trans>;
    case "parked":
      return <Trans>Parked</Trans>;
    case "done":
    case "closed":
      return <Trans>Done</Trans>;
    default:
      return null;
  }
}

function NewWorkItemDialog({
  botId,
  open,
  onOpenChange,
  workspaces,
  bots,
  onAdded,
  onLinkFailed,
}: {
  botId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspaces: BoardWorkspace[];
  bots: Pick<Bot, "id" | "name">[];
  onAdded: () => void;
  onLinkFailed: (workspaceId: string, itemId: string) => void;
}) {
  const [workspaceId, setWorkspaceId] = useState(
    workspaces.find((w) => w.isDefault)?.id ?? workspaces[0]?.id,
  );
  const [snapshotItems, setSnapshotItems] = useState<WorkItem[]>([]);

  useEffect(() => {
    if (!open || !workspaceId) return;
    let cancelled = false;
    setSnapshotItems([]);
    void rpc.board
      .snapshot({ workspaceId })
      .then((s) => {
        if (!cancelled) setSnapshotItems(s.items);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [workspaceId, open]);

  const save: ComponentProps<typeof ItemForm>["save"] = async (input) => {
    if (!workspaceId) return;
    const created = await rpc.board.create({ workspaceId, item: BoardCreateSchema.parse(input) });
    try {
      await rpc.scratchpad.linkBoardItems({
        botId,
        boardWorkspaceId: workspaceId,
        boardItemIds: [created.id],
      });
      onAdded();
    } catch {
      // Saving the form again would create a second item.
      onLinkFailed(workspaceId, created.id);
    }
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-full overflow-auto">
        <DialogTitle className="flex items-center gap-2">
          <Trans>New work item</Trans>
        </DialogTitle>
        <div className="space-y-4 pt-2">
          <label className="block space-y-1" htmlFor="new-item-board-select">
            <span>
              <Trans>Board</Trans>
            </span>
            <NativeSelect
              id="new-item-board-select"
              value={workspaceId}
              onChange={(e) => setWorkspaceId(e.target.value)}
            >
              {workspaces.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </NativeSelect>
          </label>
          <ItemForm items={snapshotItems} bots={bots} save={save} />
        </div>
      </DialogContent>
    </Dialog>
  );
}

function AddFromBoardDialog({
  botId,
  open,
  onOpenChange,
  workspaces,
  onAdded,
}: {
  botId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspaces: BoardWorkspace[];
  onAdded: () => void;
}) {
  const { t } = useLingui();
  const [workspaceId, setWorkspaceId] = useState(
    workspaces.find((w) => w.isDefault)?.id ?? workspaces[0]?.id,
  );
  const [snapshotItems, setSnapshotItems] = useState<
    (WorkItem & { column: ReturnType<typeof boardColumn> })[]
  >([]);
  const [search, setSearch] = useState("");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [existingLinkedIds, setExistingLinkedIds] = useState<Set<string>>(new Set());

  useEffect(() => {
    let cancelled = false;
    if (open && workspaceId) {
      setSnapshotItems([]);
      setError(null);
      void rpc.board
        .snapshot({ workspaceId, search })
        .then((s) => {
          if (cancelled) return;
          setSnapshotItems(
            s.items
              .filter((i) => i.status !== "closed" && i.status !== "done")
              .map((i) => ({ ...i, column: boardColumn(i, s) })),
          );
        })
        .catch((cause) => {
          if (!cancelled) setError(errorMessage(cause, t`Could not load`));
        });
      void rpc.scratchpad
        .list({ botId })
        .then((items) => {
          if (cancelled) return;
          setExistingLinkedIds(
            new Set(
              items
                .filter((i) => i.boardWorkspaceId === workspaceId && i.boardItemId)
                .map((i) => i.boardItemId!),
            ),
          );
        })
        .catch((error) => {
          if (!cancelled) console.error(error);
        });
    }
    return () => {
      cancelled = true;
    };
  }, [workspaceId, search, open, botId]);

  const add = async () => {
    if (!workspaceId || selectedIds.size === 0) return;
    setBusy(true);
    setError(null);
    try {
      await rpc.scratchpad.linkBoardItems({
        botId,
        boardWorkspaceId: workspaceId,
        boardItemIds: Array.from(selectedIds),
      });
      onAdded();
      onOpenChange(false);
      setSelectedIds(new Set());
    } catch (cause) {
      // The items may be in the list although the answer to adding them was lost.
      const list = await rpc.scratchpad.list({ botId }).catch(() => []);
      const linked = new Set(
        list.flatMap((i) =>
          i.boardWorkspaceId === workspaceId && i.boardItemId ? [i.boardItemId] : [],
        ),
      );
      if ([...selectedIds].every((id) => linked.has(id))) {
        onAdded();
        onOpenChange(false);
        setSelectedIds(new Set());
      } else setError(errorMessage(cause, t`Could not add`));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] flex flex-col">
        <DialogTitle>
          <Trans>Add from board</Trans>
        </DialogTitle>
        <div className="flex gap-2 pt-2 shrink-0">
          <NativeSelect
            id="add-item-board-select"
            aria-label={t`Board`}
            value={workspaceId}
            onChange={(e) => {
              setWorkspaceId(e.target.value);
              setSelectedIds(new Set());
              setExistingLinkedIds(new Set());
            }}
          >
            {workspaces.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </NativeSelect>
          <Input
            aria-label={t`Search`}
            placeholder={t`Search`}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="flex-1"
          />
        </div>
        <div className="flex-1 overflow-auto min-h-0 py-2 space-y-1">
          {snapshotItems.map((item) => {
            const alreadyLinked = existingLinkedIds.has(item.id);
            const isSelected = selectedIds.has(item.id);
            return (
              <label
                key={item.id}
                htmlFor={`board-item-${item.id}`}
                className="flex items-center gap-3 p-2 hover:bg-accent rounded-lg cursor-pointer"
              >
                <Checkbox
                  id={`board-item-${item.id}`}
                  checked={alreadyLinked || isSelected}
                  disabled={alreadyLinked || busy}
                  onCheckedChange={(checked) => {
                    if (alreadyLinked) return;
                    const next = new Set(selectedIds);
                    if (checked) next.add(item.id);
                    else next.delete(item.id);
                    setSelectedIds(next);
                  }}
                  className="mt-0.5"
                />
                <div className="min-w-0 flex-1">
                  <div className="text-start text-[14.5px] text-foreground" dir="auto">
                    {item.title}
                  </div>
                </div>
                <span className="shrink-0 text-[12px] text-muted-foreground">{item.type}</span>
                <span className="shrink-0 text-[12px] text-muted-foreground">
                  <StatusName status={item.column} />
                </span>
              </label>
            );
          })}
        </div>
        {error ? (
          <p role="alert" className="shrink-0 text-destructive">
            {error}
          </p>
        ) : null}
        <div className="flex justify-end gap-2 shrink-0 pt-2">
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            <Trans>Cancel</Trans>
          </Button>
          <Button disabled={busy || selectedIds.size === 0} onClick={() => void add()}>
            <Trans>Add</Trans>
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function ScratchpadSection({ botId }: { botId: string }) {
  const { t } = useLingui();
  const owner = useServerOwner();
  const [items, setItems] = useState<ScratchpadItem[]>();
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** A new board item that could not be added here. */
  const [missing, setMissing] = useState<{ workspaceId: string; itemId: string } | null>(null);
  const listGeneration = useRef(0);

  const [workspaces, setWorkspaces] = useState<BoardWorkspace[]>([]);
  const [bots, setBots] = useState<Pick<Bot, "id" | "name">[]>([]);
  const [addFromBoardOpen, setAddFromBoardOpen] = useState(false);
  const [newWorkItemOpen, setNewWorkItemOpen] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void refresh().catch(() => {
      if (!cancelled) setError(t`Could not load`);
    });
    return () => {
      cancelled = true;
      listGeneration.current++;
    };
  }, [botId]);

  useEffect(() => {
    // Boards belong to the owner of the server. The server refuses everybody else.
    if (!owner) return;
    let cancelled = false;
    void rpc.board
      .view({})
      .then((v) => {
        if (cancelled) return;
        setBots(v.bots);
        setWorkspaces(
          v.workspaces.filter(
            (w) => w.enabled && (w.allowAllBots || w.allowedBotIds.includes(botId)),
          ),
        );
      })
      .catch(() => {
        if (!cancelled) setWorkspaces([]);
      });
    return () => {
      cancelled = true;
    };
  }, [botId, owner]);

  async function refresh() {
    const gen = ++listGeneration.current;
    const list = await rpc.scratchpad.list({ botId, includeDone: true });
    if (listGeneration.current === gen) setItems(list);
  }

  async function added() {
    setError(null);
    setMissing(null);
    try {
      await refresh();
    } catch {
      setError(t`Saved, but list refresh failed`);
    }
  }

  async function linkFailed(workspaceId: string, itemId: string) {
    setError(null);
    // The item may be in the list although the answer to adding it was lost.
    await refresh().catch(() => undefined);
    setMissing({ workspaceId, itemId });
  }

  async function addItem() {
    if (!draft.trim()) return;
    setBusy(true);
    setError(null);
    setMissing(null);
    try {
      await rpc.scratchpad.create({ botId, title: draft });
      setDraft("");
      try {
        await refresh();
      } catch {
        setError(t`Saved, but list refresh failed`);
      }
    } catch {
      setError(t`Could not add`);
    } finally {
      setBusy(false);
    }
  }

  async function setStatus(item: ScratchpadItem, status: "open" | "done" | "parked") {
    setBusy(true);
    setError(null);
    try {
      await rpc.scratchpad.update({ itemId: item.id, status });
      try {
        await refresh();
      } catch {
        setError(t`Saved, but list refresh failed`);
      }
    } catch {
      setError(t`Could not update`);
    } finally {
      setBusy(false);
    }
  }

  async function removeItem(item: ScratchpadItem) {
    setBusy(true);
    setError(null);
    try {
      await rpc.scratchpad.remove({ itemId: item.id });
      try {
        await refresh();
      } catch {
        setError(t`Removed, but list refresh failed`);
      }
    } catch {
      setError(t`Could not remove`);
    } finally {
      setBusy(false);
    }
  }

  const isMissing =
    missing &&
    !items?.some(
      (i) => i.boardWorkspaceId === missing.workspaceId && i.boardItemId === missing.itemId,
    );
  const message =
    error ??
    (isMissing
      ? t`The item is on the board, but not in this list. Choose "Add from board".`
      : null);

  return (
    <div className="mt-6" data-testid="bot-scratchpad">
      <div className="mb-3 text-[14px] text-muted-foreground">
        <Trans>Open work</Trans>
      </div>
      {!items?.length ? (
        // The empty line keeps the buttons below in place while the list loads.
        <div className="py-1 text-[13.5px] text-muted-foreground">
          {items ? <Trans>None yet</Trans> : "\u00a0"}
        </div>
      ) : (
        items.map((item) => (
          <div
            key={item.id}
            className="flex w-full items-start gap-2 rounded-xl px-2.5 py-2.5 hover:bg-accent"
          >
            <Checkbox
              aria-label={item.status === "done" ? t`Reopen` : t`Complete`}
              checked={item.status === "done"}
              disabled={busy}
              onCheckedChange={(checked) => void setStatus(item, checked ? "done" : "open")}
              className="mt-0.5"
            />
            <div className="min-w-0 flex-1">
              <div
                className={`text-start text-[14.5px] ${item.status === "done" ? "text-muted-foreground line-through" : "text-foreground"}`}
                dir="auto"
              >
                {item.title}
              </div>
              {item.notes ? (
                <div className="mt-0.5 text-[12.5px] text-muted-foreground" dir="auto">
                  {item.notes}
                </div>
              ) : null}
            </div>
            <span className="shrink-0 text-[12px] text-muted-foreground">
              <StatusName status={item.status} />
            </span>
            {item.boardWorkspaceId && item.boardItemId ? (
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={t`Open in board`}
                className="shrink-0 text-muted-foreground"
                nativeButton={false}
                role="link"
                render={<Link to={boardItemPath(item.boardWorkspaceId, item.boardItemId)} />}
              >
                <ExternalLink className="w-3.5 h-3.5" />
              </Button>
            ) : null}
            {item.status === "open" ? (
              <Button
                variant="ghost"
                size="xs"
                aria-label={t`Park`}
                disabled={busy}
                onClick={() => void setStatus(item, "parked")}
                className="shrink-0 text-muted-foreground"
              >
                <Trans>Park</Trans>
              </Button>
            ) : item.status === "parked" ? (
              <Button
                variant="ghost"
                size="xs"
                aria-label={t`Reopen`}
                disabled={busy}
                onClick={() => void setStatus(item, "open")}
                className="shrink-0 text-muted-foreground"
              >
                <Trans>Open</Trans>
              </Button>
            ) : null}
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={t`Remove`}
              disabled={busy}
              onClick={() => void removeItem(item)}
              className="shrink-0 text-muted-foreground"
            >
              <X className="w-4 h-4" />
            </Button>
          </div>
        ))
      )}
      <form
        className="mt-2 flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void addItem();
        }}
      >
        <Input
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder={t`Add item`}
          aria-label={t`New open-work item`}
          maxLength={200}
          className="min-w-0 flex-1"
        />
        <Button
          variant="secondary"
          className="rounded-full"
          disabled={busy || !draft.trim()}
          type="submit"
        >
          <Trans>Add</Trans>
        </Button>
        {workspaces.length > 0 && (
          <>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setAddFromBoardOpen(true)}
              className="rounded-full"
              type="button"
            >
              <Trans>Add from board</Trans>
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setNewWorkItemOpen(true)}
              className="rounded-full"
              type="button"
            >
              <Trans>New work item</Trans>
            </Button>
          </>
        )}
      </form>
      {/* Outside the form above, which would take a submit in here as its own. */}
      {workspaces.length > 0 ? (
        <>
          <AddFromBoardDialog
            botId={botId}
            open={addFromBoardOpen}
            onOpenChange={setAddFromBoardOpen}
            workspaces={workspaces}
            onAdded={() => void added()}
          />
          <NewWorkItemDialog
            botId={botId}
            open={newWorkItemOpen}
            onOpenChange={setNewWorkItemOpen}
            workspaces={workspaces}
            bots={bots}
            onAdded={() => void added()}
            onLinkFailed={(workspaceId, itemId) => void linkFailed(workspaceId, itemId)}
          />
        </>
      ) : null}
      {message ? (
        <div role="alert" className="mt-2 text-[13px] text-destructive">
          {message}
        </div>
      ) : null}
    </div>
  );
}
