import type { IdeEntry } from "@ardurbot/contracts";
import { Trans } from "@lingui/react/macro";
import { ChevronDown, ChevronRight, File, Folder } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { basename } from "./files-model";

/** A tree that is built anew reads all its open folders, and on a second computer each read is a
 * connection of its own. SSH servers refuse connections when too many start at once. */
const READS_AT_ONCE = 4;

type ListFolder = (path: string, wanted: () => boolean) => Promise<IdeEntry[] | null>;

/** Reads a few folders at a time. One that nobody wants any more when its turn comes gives null. */
function fewAtATime(list: (path: string) => Promise<IdeEntry[]>): ListFolder {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async (path, wanted) => {
    if (running < READS_AT_ONCE) running += 1;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return wanted() ? await list(path) : null;
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running -= 1;
    }
  };
}

export function FileTree({
  list,
  onOpen,
  onError,
  selected,
  label = "IDE",
  openFolders,
}: {
  list(path: string): Promise<IdeEntry[]>;
  onOpen(path: string): void;
  onError(error: unknown): void;
  selected?: string;
  label?: string;
  /** The open folders, for a tree that is built anew from time to time. */
  openFolders?: Set<string>;
}) {
  const [ownFolders] = useState(() => new Set<string>());
  const folders = openFolders ?? ownFolders;
  const [entries, setEntries] = useState<IdeEntry[]>([]);
  const [loaded, setLoaded] = useState(false);
  const listFolder = useMemo(() => fewAtATime(list), [list]);
  useEffect(() => {
    let live = true;
    setLoaded(false);
    void listFolder("", () => live)
      .then((rows) => {
        if (live && rows) {
          setEntries(rows);
          setLoaded(true);
        }
      })
      .catch((error) => {
        if (live) onError(error);
      });
    return () => {
      live = false;
    };
  }, [listFolder, onError]);
  return (
    <div role="tree" aria-label={label} className="min-h-0 flex-1 overflow-auto py-2 text-sm">
      {loaded && entries.length === 0 ? (
        <p className="px-2 py-1 text-muted-foreground">
          <Trans>This folder is empty.</Trans>
        </p>
      ) : null}
      {entries.map((entry) => (
        <TreeEntry
          key={`${entry.kind}:${entry.path}`}
          entry={entry}
          depth={0}
          list={listFolder}
          onOpen={onOpen}
          onError={onError}
          selected={selected}
          openFolders={folders}
        />
      ))}
    </div>
  );
}
function TreeEntry({
  entry,
  depth,
  list,
  onOpen,
  onError,
  selected,
  openFolders,
}: {
  entry: IdeEntry;
  depth: number;
  list: ListFolder;
  onOpen(path: string): void;
  onError(error: unknown): void;
  selected?: string;
  openFolders: Set<string>;
}) {
  const [expanded, setExpanded] = useState(
    () => entry.kind === "dir" && openFolders.has(entry.path),
  );
  const [children, setChildren] = useState<IdeEntry[] | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!expanded) return;
    let live = true;
    setBusy(true);
    void list(entry.path, () => live)
      .then((rows) => {
        if (live && rows) setChildren(rows);
      })
      .catch((error) => {
        if (live) {
          onError(error);
        }
      })
      .finally(() => {
        if (live) setBusy(false);
      });
    return () => {
      live = false;
    };
  }, [expanded, entry.path, list, onError]);
  const show = (next: boolean) => {
    setExpanded(next);
    if (next) openFolders.add(entry.path);
    else openFolders.delete(entry.path);
  };
  const open = () => (entry.kind === "dir" ? show(!expanded) : onOpen(entry.path));
  return (
    <div
      role="treeitem"
      tabIndex={0}
      aria-label={basename(entry.path)}
      aria-level={depth + 1}
      aria-expanded={entry.kind === "dir" ? expanded : undefined}
      aria-selected={entry.path === selected}
      aria-busy={busy || undefined}
      className="outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        const rows = [
          ...(event.currentTarget
            .closest('[role="tree"]')
            ?.querySelectorAll<HTMLElement>('[role="treeitem"]') ?? []),
        ];
        const index = rows.indexOf(event.currentTarget);
        if (
          ["Enter", " ", "ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End"].includes(
            event.key,
          )
        )
          event.preventDefault();
        if (event.key === "Enter" || event.key === " ") open();
        else if (event.key === "ArrowRight") entry.kind === "dir" ? show(true) : onOpen(entry.path);
        else if (event.key === "ArrowLeft")
          expanded
            ? show(false)
            : event.currentTarget.parentElement?.closest<HTMLElement>('[role="treeitem"]')?.focus();
        else if (event.key === "ArrowDown") rows[index + 1]?.focus();
        else if (event.key === "ArrowUp") rows[index - 1]?.focus();
        else if (event.key === "Home") rows[0]?.focus();
        else if (event.key === "End") rows.at(-1)?.focus();
      }}
    >
      <button
        type="button"
        tabIndex={-1}
        onClick={open}
        title={entry.path}
        style={{ paddingInlineStart: 8 + depth * 14 }}
        className={`flex w-full items-center gap-1.5 py-1.5 pr-2 text-left hover:bg-accent ${entry.path === selected ? "bg-accent" : ""}`}
      >
        {entry.kind === "dir" ? (
          expanded ? (
            <ChevronDown size={14} />
          ) : (
            <ChevronRight size={14} />
          )
        ) : (
          <span className="w-3.5" />
        )}
        {entry.kind === "dir" ? <Folder size={14} /> : <File size={14} />}
        <span className="truncate">{basename(entry.path)}</span>
      </button>
      {expanded && children ? (
        <fieldset className="m-0 min-w-0 border-0 p-0">
          {children.map((child) => (
            <TreeEntry
              key={`${child.kind}:${child.path}`}
              entry={child}
              depth={depth + 1}
              list={list}
              onOpen={onOpen}
              onError={onError}
              selected={selected}
              openFolders={openFolders}
            />
          ))}
        </fieldset>
      ) : null}
    </div>
  );
}
