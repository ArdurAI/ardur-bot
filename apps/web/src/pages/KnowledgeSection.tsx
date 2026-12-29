import type {
  AgentSkill,
  AgentSkillCatalogEntry,
  MemoryDocumentHead,
  MemoryPage,
} from "@ardurbot/contracts";
import { memoryDocumentSummary, memoryTopicTitle, parseSkillMd } from "@ardurbot/core";
import {
  Button,
  Skeleton,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea,
} from "@ardurbot/ui-web";
import { selectableRowClasses } from "@ardurbot/ui-web/lib/state-classes";
import { Trans, useLingui } from "@lingui/react/macro";
import { CheckIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { downloadArtifactBytes } from "../lib/artifact-open";
import { actionMessage } from "../lib/orpc-action-message";
import { rpc } from "../lib/rpc";
import { LearningBadge, LearningInbox } from "./LearningInbox";
import { MemoryHistory } from "./MemoryHistory";
import { MemoryImportExport } from "./MemoryImportExport";

const fieldClass = "mt-2 w-full font-mono text-[13px] leading-relaxed";

/** A taught skill is stored as JSON without a name; when to use it tells two of them apart. */
function taughtSkillUse(content: string): string {
  try {
    const { whenToUse } = JSON.parse(content) as { whenToUse?: unknown };
    return typeof whenToUse === "string" ? memoryDocumentSummary(whenToUse) : "";
  } catch {
    return "";
  }
}

/** Memory kept from a deleted bot lies in a folder with that bot's name and id. */
function keptMemory(doc: MemoryDocumentHead): { bot: string; path: string } | null {
  if (doc.scopeKey.kind === "bot") return null;
  const match = /^Archived bots\/([^/]+) \([^/()]+\)\/(.+)$/.exec(doc.path);
  return match ? { bot: match[1]!, path: match[2]! } : null;
}

/**
 * Bot memory and the current user's skills in this space.
 * User-scoped memory shared across bots lives in the Memory settings overlay.
 */
export function KnowledgeSection({
  botId,
  onSkillsChange,
  defaultTab = "memory",
}: {
  botId: string;
  onSkillsChange: (skills: AgentSkillCatalogEntry[]) => void;
  defaultTab?: "memory" | "skills" | "learning";
}) {
  const { t } = useLingui();
  const [tab, setTab] = useState<string>(defaultTab);
  useEffect(() => {
    setTab(defaultTab);
  }, [defaultTab]);

  return (
    <section className="mt-6" data-testid="bot-knowledge">
      <Tabs value={tab} onValueChange={setTab}>
        <TabsList aria-label={t`Knowledge`}>
          <TabsTrigger value="memory">
            <Trans>Memory</Trans>
          </TabsTrigger>
          <TabsTrigger value="skills">
            <Trans>Skills</Trans>
          </TabsTrigger>
          <TabsTrigger value="learning">
            <span>
              <Trans>Learning</Trans>
              <LearningBadge botId={botId} />
            </span>
          </TabsTrigger>
        </TabsList>
        <TabsContent value="learning">
          <LearningInbox botId={botId} />
        </TabsContent>
        <TabsContent value="memory">
          <MemoryDocumentList
            key={botId}
            load={(cursor) => rpc.memory.list({ botId, scope: "bot", cursor })}
            exportFilename="memory.md"
            testId="bot-knowledge-memory"
          />
        </TabsContent>
        <TabsContent value="skills">
          <AgentSkills onSkillsChange={onSkillsChange} />
        </TabsContent>
      </Tabs>
    </section>
  );
}

/** The space's shared memory documents, mounted in the Memory settings overlay. */
export function SpaceMemorySection() {
  const [generation, setGeneration] = useState(0);
  return (
    <div className="mt-6" data-testid="space-memory-documents">
      <Tabs defaultValue="documents">
        <TabsList aria-label="Memory">
          <TabsTrigger value="documents">
            <Trans>Documents</Trans>
          </TabsTrigger>
          <TabsTrigger value="skills">
            <Trans>Skills</Trans>
          </TabsTrigger>
          <TabsTrigger value="learning">
            <span>
              <Trans>Learning</Trans>
              <LearningBadge />
            </span>
          </TabsTrigger>
        </TabsList>
        <div className="h-[440px] overflow-auto">
          <TabsContent value="learning">
            <LearningInbox />
          </TabsContent>
          <TabsContent
            value="documents"
            className="motion-safe:animate-in motion-safe:fade-in duration-[240ms] ease-[cubic-bezier(0.2,0.7,0.2,1)] motion-reduce:animate-none"
          >
            <MemoryImportExport onImported={() => setGeneration((value) => value + 1)} />
            <MemoryDocumentList
              key={generation}
              load={(cursor) => rpc.memory.list({ cursor, includeDeleted: true })}
              showOwner
              exportFilename="space-memory.md"
              testId="space-memory-list"
            />
          </TabsContent>
          <TabsContent
            value="skills"
            className="motion-safe:animate-in motion-safe:fade-in duration-[240ms] ease-[cubic-bezier(0.2,0.7,0.2,1)] motion-reduce:animate-none"
          >
            <AgentSkills onSkillsChange={() => undefined} />
          </TabsContent>
        </div>
      </Tabs>
    </div>
  );
}

function MemoryDocumentList({
  load,
  showOwner = false,
  exportFilename,
  testId,
}: {
  load: (cursor?: string) => Promise<MemoryPage>;
  /** Lists that mix the memory of several bots say whose each document is. */
  showOwner?: boolean;
  exportFilename: string;
  testId: string;
}) {
  const { t } = useLingui();
  const [loading, setLoading] = useState(true);
  const [docs, setDocs] = useState<MemoryDocumentHead[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);
  const [bots, setBots] = useState<Map<string, string> | null>(null);
  useEffect(() => {
    if (!showOwner) return;
    let active = true;
    Promise.all([rpc.bots.list(), rpc.bots.listArchived()]).then(
      (lists) => {
        if (active) setBots(new Map(lists.flat().map((bot) => [bot.id, bot.name])));
      },
      // The documents stay readable without the names of their bots.
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, [showOwner]);
  /** Files are named by id, so a person needs what the document is instead of its path. */
  function documentTitle(stored: MemoryDocumentHead) {
    const doc = { ...stored, path: keptMemory(stored)?.path ?? stored.path };
    if (doc.path.startsWith("skills/")) {
      const skill = parseSkillMd(doc.content);
      return "error" in skill ? taughtSkillUse(doc.content) || t`Skills` : skill.name;
    }
    if (doc.kind === "profile") return t`Profile`;
    if (doc.kind === "preferences" || doc.path.startsWith("preferences/")) return t`Preferences`;
    if (doc.path === "briefs/direct.md") return t`Brief`;
    if (doc.path.startsWith("briefs/")) return t`Group brief`;
    if (doc.path === "MEMORY.md") return t`Memory`;
    if (doc.path.startsWith("learned/") && !/^#[ \t]+\S/m.test(doc.content))
      return memoryDocumentSummary(doc.content) || t`Learning`;
    return memoryTopicTitle(doc);
  }
  function documentOwner(doc: MemoryDocumentHead) {
    const scope = doc.scopeKey;
    const kept = keptMemory(doc)?.bot;
    if (kept) return t`Kept from ${kept}`;
    if (scope.kind === "space-shared") return t`Shared with team`;
    if (scope.kind === "user") return t`My documents`;
    return bots ? (bots.get(scope.botId) ?? t`Unknown bot`) : null;
  }
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    const current = ++generation.current;
    void loadRef
      .current()
      .then((list) => {
        if (current !== generation.current) return;
        setDocs(list.items);
        setCursor(list.nextCursor);
        setLoading(false);
      })
      .catch(() => {
        if (current !== generation.current) return;
        setDocs([]);
        setLoading(false);
        setError(t`Could not load`);
      });
    return () => {
      generation.current += 1;
    };
  }, [t]);

  useEffect(() => {
    if (!docs.some((doc) => doc.gitSync && doc.gitSync.status !== "pushed")) return;
    let active = true;
    const timer = setTimeout(async () => {
      try {
        const pending = new Map(
          docs
            .filter((doc) => doc.gitSync && doc.gitSync.status !== "pushed")
            .map((doc) => [doc.id, doc]),
        );
        const statuses = new Map<string, MemoryDocumentHead["gitSync"]>();
        let next: string | undefined;
        do {
          const page = await loadRef.current(next);
          for (const current of page.items) {
            const displayed = pending.get(current.id);
            if (!displayed) continue;
            if (displayed.revision === current.revision) statuses.set(current.id, current.gitSync);
            else {
              const history = await rpc.memory.history({
                documentId: current.id,
                cursor: displayed.revision + 1,
                limit: 1,
              });
              statuses.set(current.id, history.items[0]?.gitSync);
            }
            pending.delete(current.id);
          }
          next = page.nextCursor ?? undefined;
        } while (next && pending.size && active);
        // Refresh delivery only. An open editor keeps its original optimistic revision.
        if (active)
          setDocs((current) =>
            current.map((doc) =>
              statuses.has(doc.id) ? { ...doc, gitSync: statuses.get(doc.id) } : doc,
            ),
          );
      } catch {
        /* Keep the committed document visible while status is unavailable. */
      }
    }, 3000);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [docs]);

  function openDoc(doc: MemoryDocumentHead) {
    setOpenId(doc.id);
    setHistoryOpen(Boolean(doc.deletedAt));
    setDraft(doc.content);
    setError(null);
  }

  async function save(doc: MemoryDocumentHead) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await rpc.memory.update({
        documentId: doc.id,
        content: draft,
        expectedRevision: doc.revision,
      });
      setDocs((current) => current.map((entry) => (entry.id === updated.id ? updated : entry)));
      setOpenId(null);
    } catch (cause) {
      setError(actionMessage(cause, t`Could not save`));
    } finally {
      setBusy(false);
    }
  }

  async function exportMarkdown() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      // Re-fetch through the section's own loader so the file is current,
      // then sync the list so the export matches what is displayed.
      const fresh: MemoryDocumentHead[] = [];
      let after: string | undefined;
      do {
        const page = await loadRef.current(after);
        fresh.push(...page.items);
        after = page.nextCursor ?? undefined;
      } while (after);
      generation.current += 1;
      setDocs(fresh);
      setCursor(null);
      const markdown = fresh
        .filter((doc) => !doc.deletedAt)
        .map((doc) => `# ${doc.path}\n\n${doc.content}`)
        .join("\n\n");
      downloadArtifactBytes(exportFilename, "text/markdown", new TextEncoder().encode(markdown));
    } catch {
      setError(t`Could not load`);
    } finally {
      setBusy(false);
    }
  }

  async function loadMore() {
    if (!cursor || busy) return;
    setBusy(true);
    try {
      const page = await loadRef.current(cursor);
      setDocs((current) => [...current, ...page.items]);
      setCursor(page.nextCursor);
    } catch {
      setError(t`Could not load`);
    } finally {
      setBusy(false);
    }
  }
  async function changeDocument(action: () => Promise<MemoryDocumentHead>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await action();
      setDocs((current) => current.map((entry) => (entry.id === updated.id ? updated : entry)));
      if (updated.deletedAt) {
        setDraft("");
        setHistoryOpen(true);
      }
    } catch {
      setError(t`Could not change this document. Reload and try again.`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div data-testid={testId}>
      {error ? <div className="px-2.5 pb-2 text-[13px] text-destructive">{error}</div> : null}
      {loading ? <Skeleton className="h-10 w-full" /> : null}
      {!loading && docs.length === 0 && !error ? (
        <div className="px-2.5 py-1 text-[13.5px] text-muted-foreground">
          <Trans>Nothing remembered yet</Trans>
        </div>
      ) : null}
      {docs.map((doc) => (
        <div key={doc.id}>
          <Button
            variant="ghost"
            type="button"
            disabled={busy}
            onClick={() => (openId === doc.id ? setOpenId(null) : openDoc(doc))}
            className={selectableRowClasses(
              openId === doc.id,
              "h-auto w-full justify-start whitespace-normal px-2.5 py-2.5 text-start",
            )}
            aria-expanded={openId === doc.id}
          >
            <span className="flex w-full items-center justify-between gap-3">
              <span className="min-w-0" title={doc.path}>
                <span className="block truncate text-[14px] text-foreground" dir="auto">
                  {documentTitle(doc)}
                </span>
                {showOwner ? (
                  <span className="block truncate text-[12px] text-muted-foreground" dir="auto">
                    {[documentOwner(doc), doc.deletedAt ? t`Deleted` : null]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                ) : null}
              </span>
              <div className="flex shrink-0 items-center gap-2">
                <span className="text-[12px] text-muted-foreground">
                  <Trans>Version {doc.revision}</Trans>
                </span>
                {openId === doc.id ? (
                  <CheckIcon className="size-4 shrink-0 text-foreground" />
                ) : null}
              </div>
            </span>
          </Button>
          {doc.gitSync && doc.gitSync.status !== "pushed" ? (
            <div className="flex items-center gap-2 px-2.5 text-xs text-muted-foreground">
              <span>
                {doc.gitSync.status === "failed"
                  ? t`Saved locally. GitHub sync failed.`
                  : t`Saved locally. Sync pending.`}
              </span>
              <Button
                variant="ghost"
                disabled={busy}
                onClick={() => void changeDocument(() => rpc.memory.retry({ documentId: doc.id }))}
              >
                <Trans>Retry</Trans>
              </Button>
            </div>
          ) : null}
          {doc.delivery.status !== "delivered" ? (
            <div className="flex items-center gap-2 px-2.5 text-xs text-muted-foreground">
              <span>
                {doc.delivery.status === "failed" ? (
                  <Trans>Saved locally. Indexing failed.</Trans>
                ) : (
                  <Trans>Saved locally. Indexing pending.</Trans>
                )}
              </span>
              <Button
                variant="ghost"
                disabled={busy}
                onClick={() => void changeDocument(() => rpc.memory.retry({ documentId: doc.id }))}
              >
                <Trans>Retry</Trans>
              </Button>
            </div>
          ) : null}
          {openId === doc.id ? (
            <div className="px-2.5 pb-2">
              <div className="mb-2 flex gap-2">
                <Button
                  variant="ghost"
                  onClick={() => setHistoryOpen(false)}
                  disabled={Boolean(doc.deletedAt)}
                >
                  <Trans>Document</Trans>
                </Button>
                <Button variant="ghost" onClick={() => setHistoryOpen(true)}>
                  <Trans>History</Trans>
                </Button>
              </div>
              {historyOpen ? (
                <MemoryHistory
                  document={doc}
                  onChange={(updated) => {
                    setDocs((current) =>
                      current.map((entry) => (entry.id === updated.id ? updated : entry)),
                    );
                    setDraft(updated.content);
                    setHistoryOpen(false);
                  }}
                />
              ) : (
                <div className="h-80">
                  <Textarea
                    aria-label={documentTitle(doc)}
                    disabled={busy}
                    value={draft}
                    onChange={(event) => setDraft(event.target.value)}
                    rows={Math.min(16, Math.max(4, draft.split("\n").length + 1))}
                    className={`${fieldClass} h-full resize-none`}
                    dir="auto"
                  />
                </div>
              )}
              <div className="mt-2 flex gap-2">
                <Button
                  variant="ghost"
                  type="button"
                  disabled={busy || historyOpen || Boolean(doc.deletedAt) || draft === doc.content}
                  onClick={() => void save(doc)}
                  className="rounded-lg bg-muted px-3 py-1.5 text-[13px] text-foreground disabled:opacity-50"
                >
                  <Trans>Save</Trans>
                </Button>
                <Button
                  variant="ghost"
                  type="button"
                  disabled={busy}
                  onClick={() => setOpenId(null)}
                  className="rounded-lg px-3 py-1.5 text-[13px] text-muted-foreground"
                >
                  <Trans>Cancel</Trans>
                </Button>
                {!doc.deletedAt ? (
                  <Button
                    variant="ghost"
                    className="text-destructive"
                    disabled={busy}
                    onClick={() =>
                      void changeDocument(() =>
                        rpc.memory.delete({ documentId: doc.id, expectedRevision: doc.revision }),
                      )
                    }
                  >
                    <Trans>Delete</Trans>
                  </Button>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
      ))}
      {cursor ? (
        <Button variant="ghost" disabled={busy} onClick={() => void loadMore()}>
          <Trans>More documents</Trans>
        </Button>
      ) : null}
      {docs.length ? (
        <Button
          variant="ghost"
          type="button"
          disabled={busy}
          onClick={() => void exportMarkdown()}
          className="mt-2 px-2.5 text-[13px] text-muted-foreground hover:text-foreground"
        >
          <Trans>Download as markdown</Trans>
        </Button>
      ) : null}
    </div>
  );
}

const NEW_SKILL_TEMPLATE = `---
name: my-skill
description: What this skill does and when the agent should use it.
---

Steps the agent should follow.
`;

const ignoreSkillsChange = () => undefined;
export function AgentSkills({
  onSkillsChange = ignoreSkillsChange,
}: {
  onSkillsChange?: (skills: AgentSkillCatalogEntry[]) => void;
}) {
  const { t } = useLingui();
  const [loading, setLoading] = useState(true);
  const [skills, setSkills] = useState<AgentSkillCatalogEntry[]>([]);
  const [open, setOpen] = useState<AgentSkill | null>(null);
  const [creating, setCreating] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const generation = useRef(0);
  const selection = useRef(0);

  async function refresh() {
    const current = ++generation.current;
    const list = await rpc.agentSkills.list();
    if (current !== generation.current) return;
    setSkills(list);
    onSkillsChange(list);
  }

  useEffect(() => {
    const current = ++generation.current;
    void rpc.agentSkills
      .list()
      .then((list) => {
        if (current !== generation.current) return;
        setSkills(list);
        setLoading(false);
      })
      .catch(() => {
        if (current !== generation.current) return;
        setSkills([]);
        setLoading(false);
        setError(t`Could not load`);
      });
    return () => {
      generation.current += 1;
      selection.current += 1;
    };
  }, [t]);

  async function openSkill(entry: AgentSkillCatalogEntry) {
    if (busy) return;
    const current = ++selection.current;
    setCreating(false);
    setConfirmingDelete(false);
    setError(null);
    try {
      const skill = await rpc.agentSkills.get({ skillId: entry.id });
      // A slower response must not clobber a newer selection or a fresh draft.
      if (current !== selection.current) return;
      setOpen(skill);
      setDraft(skill.content);
    } catch {
      if (current !== selection.current) return;
      setError(t`Could not load skill`);
    }
  }

  async function save() {
    if (busy || !draft.trim()) return;
    setBusy(true);
    setError(null);
    try {
      if (creating) {
        await rpc.agentSkills.create({ content: draft });
      } else if (open) {
        await rpc.agentSkills.update({
          skillId: open.id,
          expectedRevision: open.activeRevision ?? 1,
          content: draft,
        });
      }
      setOpen(null);
      setCreating(false);
      setConfirmingDelete(false);
      try {
        await refresh();
      } catch {
        setError(t`Could not load`);
      }
    } catch (cause) {
      setError(actionMessage(cause, t`Could not save skill`));
    } finally {
      setBusy(false);
    }
  }

  async function remove(skill: AgentSkill) {
    if (busy) return;
    if (!confirmingDelete) {
      setConfirmingDelete(true);
      return;
    }
    const skillId = skill.id;
    setBusy(true);
    setError(null);
    try {
      await rpc.agentSkills.remove({ skillId });
      if (open?.id === skillId) {
        setOpen(null);
        setConfirmingDelete(false);
      }
      try {
        await refresh();
      } catch {
        setError(t`Could not load`);
      }
    } catch {
      setError(t`Could not delete skill`);
    } finally {
      setBusy(false);
    }
  }

  const editorOpen = creating || open;
  return (
    <div data-testid="bot-knowledge-skills">
      {error ? <div className="px-2.5 pb-2 text-[13px] text-destructive">{error}</div> : null}
      {loading ? <Skeleton className="h-10 w-full" /> : null}
      {!loading && skills.length === 0 && !editorOpen && !error ? (
        <div className="px-2.5 py-1 text-[13.5px] text-muted-foreground">
          <Trans>No skills yet</Trans>
        </div>
      ) : null}
      {!editorOpen
        ? skills.map((entry) => (
            <Button
              variant="ghost"
              key={entry.id}
              type="button"
              disabled={busy}
              onClick={() => void openSkill(entry)}
              className={selectableRowClasses(
                false,
                "h-auto w-full justify-start whitespace-normal px-2.5 py-2.5 text-start block",
              )}
            >
              <span className="flex w-full items-baseline justify-between gap-3">
                <span className="min-w-0 truncate text-[14px] text-foreground" dir="auto">
                  {entry.name}
                </span>
                {entry.readOnly ? (
                  <span className="shrink-0 text-[12px] text-muted-foreground">
                    <Trans>read-only</Trans>
                  </span>
                ) : null}
              </span>
              <span
                className="mt-0.5 block truncate text-[12.5px] text-muted-foreground"
                dir="auto"
              >
                {entry.description}
              </span>
            </Button>
          ))
        : null}
      {editorOpen ? (
        <div className="px-2.5 pb-2">
          {open ? (
            <div className="pb-1 text-[14px] text-foreground" dir="auto">
              {open.name}
            </div>
          ) : null}
          <Textarea
            aria-label="SKILL.md"
            disabled={busy}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            rows={Math.min(20, Math.max(8, draft.split("\n").length + 1))}
            readOnly={Boolean(open?.readOnly)}
            className={fieldClass}
            dir="auto"
          />
          <div className="mt-2 flex items-center gap-2">
            {!open?.readOnly ? (
              <Button
                variant="ghost"
                type="button"
                disabled={busy || !draft.trim() || (!creating && draft === open?.content)}
                onClick={() => void save()}
                className="rounded-lg bg-muted px-3 py-1.5 text-[13px] text-foreground disabled:opacity-50"
              >
                <Trans>Save</Trans>
              </Button>
            ) : null}
            <Button
              variant="ghost"
              type="button"
              disabled={busy}
              onClick={() => {
                selection.current += 1;
                setOpen(null);
                setCreating(false);
                setConfirmingDelete(false);
              }}
              className="rounded-lg px-3 py-1.5 text-[13px] text-muted-foreground"
            >
              {open?.readOnly ? <Trans>Close</Trans> : <Trans>Cancel</Trans>}
            </Button>
            {open && !open.readOnly ? (
              <Button
                variant="ghost"
                type="button"
                disabled={busy}
                onClick={() => void remove(open)}
                className={`ms-auto rounded-lg px-3 py-1.5 text-[13px] ${
                  confirmingDelete ? "bg-destructive/10 text-destructive" : "text-destructive"
                }`}
              >
                {confirmingDelete ? <Trans>Confirm delete</Trans> : <Trans>Delete</Trans>}
              </Button>
            ) : null}
          </div>
        </div>
      ) : (
        <Button
          variant="ghost"
          type="button"
          disabled={busy}
          onClick={() => {
            selection.current += 1;
            setOpen(null);
            setCreating(true);
            setConfirmingDelete(false);
            setDraft(NEW_SKILL_TEMPLATE);
            setError(null);
          }}
          className="mt-2 px-2.5 text-[13px] text-muted-foreground hover:text-foreground"
        >
          <Trans>New skill</Trans>
        </Button>
      )}
    </div>
  );
}
