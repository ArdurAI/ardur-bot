import type { ProjectBoardProvider } from "@ardurbot/adapter-kit";
import type {
  BoardClaimFilter,
  BoardComment,
  BoardCreate,
  BoardFilter,
  BoardGraph,
  BoardPatch,
  BoardRun,
  BoardRunResult,
  BoardWorkspace,
  WorkItem,
} from "@ardurbot/contracts/board";
import {
  BoardClaimFilterSchema,
  BoardCreateSchema,
  BoardError,
  BoardFilingSchema,
  BoardFilterSchema,
  BoardItemIdSchema,
  BoardPatchSchema,
  BoardRunResultSchema,
  WorkItemSchema,
} from "@ardurbot/contracts/board";
import { getLogger } from "@ardurbot/logging";
import { z } from "zod";
import { filingBotName } from "./filing.js";
import {
  goalBoardMarker,
  goalBoardMetadataArg,
  goalBoardMetadataName,
  parseGoalBoardLedger,
} from "./goal-delivery-key.js";

export type BoardTransport = (request: BoardRun) => Promise<BoardRunResult>;
const rawObject = z.record(z.string(), z.unknown());
const str = (value: unknown, fallback = "") => (typeof value === "string" ? value : fallback);
const num = (value: unknown, fallback = 0) => (typeof value === "number" ? value : fallback);
const array = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const records = (value: unknown) => beadsRecords(value);
function beadsRecords(data: unknown) {
  return (data == null ? [] : Array.isArray(data) ? data : [data]).map((item) =>
    rawObject.parse(item),
  );
}
function metadata(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try {
      return rawObject.parse(JSON.parse(value));
    } catch {
      return {};
    }
  }
  return rawObject.safeParse(value).success ? rawObject.parse(value) : {};
}
export function parseBeadsComment(value: unknown): BoardComment {
  const raw = rawObject.parse(value);
  return {
    id: str(raw.id),
    author: str(raw.author),
    text: str(raw.text),
    createdAt: str(raw.created_at),
  };
}
/** list/export use edge records; show uses hydrated issues with dependency_type. */
export function parseBeadsItem(value: unknown): WorkItem {
  const raw = rawObject.parse(value);
  const id = z.string().min(1).parse(raw.id);
  const dependencies: WorkItem["dependencies"] = records(raw.dependencies).map((edge) => ({
    id: str(edge.depends_on_id ?? edge.id),
    type: str(edge.type ?? edge.dependency_type, "blocks"),
    direction: "outgoing" as const,
  }));
  dependencies.push(
    ...records(raw.dependents).map((edge) => ({
      id: str(edge.issue_id ?? edge.id),
      type: str(edge.type ?? edge.dependency_type, "blocks"),
      direction: "incoming" as const,
    })),
  );
  const labels = array(raw.labels).map((label) => z.string().parse(label));
  const meta = metadata(raw.metadata);
  const runId = str(meta.ardur_run_id);
  const botId = str(meta.ardur_bot_id);
  const botName = str(meta.ardur_filed_by);
  const filed =
    runId && botId && botName
      ? BoardFilingSchema.safeParse({ botId, botName, runId, groupId: null, messageId: null })
      : null;
  return WorkItemSchema.parse({
    id,
    title: z.string().parse(raw.title),
    description: str(raw.description),
    acceptanceCriteria: str(raw.acceptance_criteria),
    type: str(raw.issue_type, "task"),
    status: str(raw.status, "open"),
    priority: num(raw.priority, 2),
    assignee: str(raw.assignee) || null,
    labels,
    parent:
      str(raw.parent) ||
      dependencies.find((edge) => edge.type === "parent-child" && edge.direction === "outgoing")
        ?.id ||
      null,
    dependencies,
    dueAt: str(raw.due_at) || null,
    deferUntil: str(raw.defer_until) || null,
    estimateMinutes: typeof raw.estimated_minutes === "number" ? raw.estimated_minutes : null,
    externalRef: str(raw.external_ref) || null,
    createdAt: str(raw.created_at),
    updatedAt: str(raw.updated_at),
    closedAt: str(raw.closed_at) || null,
    closeReason: str(raw.close_reason),
    commentCount: num(raw.comment_count, array(raw.comments).length),
    comments: array(raw.comments).map(parseBeadsComment),
    history: [],
    closeWhenDone: meta.ardur_close_when_done === true,
    filedBy: filed?.success ? filed.data : null,
  });
}
export class BeadsBoardProvider implements ProjectBoardProvider {
  constructor(
    private readonly options: {
      workspace: BoardWorkspace;
      actor: string;
      run: BoardTransport;
      observe?: (items: WorkItem[]) => Promise<void>;
    },
  ) {}
  private target() {
    const workspace = this.options.workspace;
    return workspace.kind === "space"
      ? { kind: "space" as const }
      : { kind: "folder" as const, path: workspace.path };
  }
  private async request(
    action: BoardRun["action"],
    argv: string[] = [],
    actor = this.options.actor,
  ) {
    const result = BoardRunResultSchema.parse(
      await this.options.run({
        action,
        argv,
        actor,
        workspaceId: this.options.workspace.id,
        workspace: this.target(),
      }),
    );
    if (!result.ok) throw new BoardError(result.problem);
    return result;
  }
  private async json(argv: string[], actor?: string): Promise<unknown> {
    const result = await this.request("command", argv, actor);
    try {
      return JSON.parse(result.stdout ?? "null");
    } catch {
      throw new BoardError({
        code: "invalid_response",
        message: "Beads returned an unreadable response.",
      });
    }
  }
  private async items(argv: string[], actor?: string) {
    const data = await this.json(argv, actor);
    let items: WorkItem[];
    try {
      items = beadsRecords(data).map(parseBeadsItem);
    } catch {
      throw new BoardError({
        code: "invalid_response",
        message: "Beads returned an unreadable work item.",
      });
    }
    await this.options.observe?.(items);
    return items;
  }
  private filter(input: BoardFilter = {}, ready = false) {
    const filter = BoardFilterSchema.parse(input);
    return Object.entries(filter).flatMap(([key, value]) =>
      ready && key === "status" ? [] : [`--${key}`, String(value)],
    );
  }
  async listWorkspaces() {
    return (await this.request("discover")).workspaces ?? [];
  }
  ready(filter?: BoardFilter) {
    return this.items(["ready", "--limit", "0", ...this.filter(filter, true)]);
  }
  blocked() {
    return this.items(["blocked"]);
  }
  list(filter?: BoardFilter) {
    return this.items(["list", "--all", "--limit", "0", ...this.filter(filter)]);
  }
  async show(id: string) {
    BoardItemIdSchema.parse(id);
    const item = (await this.items(["show", "--include-comments", "--include-dependents", id]))[0];
    if (!item)
      throw new BoardError({ code: "item_not_found", message: "This work item was not found." });
    const history = records(await this.json(["history", id, "--limit", "100"]));
    item.history = history.map((entry) => {
      const state = rawObject.safeParse(entry.Issue);
      return {
        id: str(entry.CommitHash),
        author: str(entry.Committer),
        message: state.success ? `${str(state.data.status)} · ${str(state.data.title)}` : "",
        createdAt: str(entry.CommitDate),
      };
    });
    return item;
  }
  private fields(input: BoardPatch, create = false) {
    const names: Record<string, string> = {
      title: "title",
      description: "description",
      acceptanceCriteria: "acceptance",
      type: "type",
      status: "status",
      priority: "priority",
      assignee: "assignee",
      parent: "parent",
      dueAt: "due",
      deferUntil: "defer",
      estimateMinutes: "estimate",
      externalRef: "external-ref",
    };
    const argv = Object.entries(input).flatMap(([key, value]) =>
      names[key] ? [`--${names[key]}`, value == null ? "" : String(value)] : [],
    );
    if (input.labels !== undefined)
      argv.push(create ? "--labels" : "--set-labels", input.labels.join(","));
    if (!create && input.closeWhenDone !== undefined)
      argv.push("--set-metadata", `ardur_close_when_done=${input.closeWhenDone}`);
    return argv;
  }
  async create(input: BoardCreate) {
    const item = BoardCreateSchema.parse(input);
    const created = (await this.items(["create", ...this.fields(item, true)]))[0];
    if (!created)
      throw new BoardError({
        code: "invalid_response",
        message: "Beads did not return the new item.",
      });
    try {
      // Explicit dep add avoids the create --deps blocks shorthand, which reverses direction in 1.2.2.
      for (const dependency of item.dependencies ?? [])
        await this.link(created.id, dependency.id, dependency.type);
      if (item.closeWhenDone) await this.update(created.id, { closeWhenDone: true });
      return await this.show(created.id);
    } catch {
      throw new BoardError({
        code: "created_incomplete",
        message: `Item ${created.id} was created, but its details could not finish. Open it before retrying.`,
        itemId: created.id,
      });
    }
  }
  async update(id: string, patch: BoardPatch) {
    BoardItemIdSchema.parse(id);
    const parsed = BoardPatchSchema.parse(patch);
    if (Object.keys(parsed).length) await this.json(["update", id, ...this.fields(parsed)]);
    return this.show(id);
  }
  async claim(idOrFilter: string | BoardClaimFilter, actor: string) {
    const argv =
      typeof idOrFilter === "string"
        ? ["update", BoardItemIdSchema.parse(idOrFilter), "--claim"]
        : ["ready", "--claim", ...this.filter(BoardClaimFilterSchema.parse(idOrFilter), true)];
    return (await this.items(argv, actor))[0] ?? null;
  }
  async close(ids: string[], reason: string) {
    z.array(BoardItemIdSchema).min(1).max(50).parse(ids);
    return this.items(["close", ...ids, "--reason", reason]);
  }
  async comment(id: string, text: string) {
    BoardItemIdSchema.parse(id);
    const comment = parseBeadsComment(await this.json(["comments", "add", "--", id, text]));
    if (this.options.observe)
      await this.show(id).catch((error) => getLogger().error("board comment observation", error));
    return comment;
  }
  async noteFiling(
    id: string,
    filing: { runId: string; botId: string; botName: string },
  ): Promise<WorkItem> {
    BoardItemIdSchema.parse(id);
    if (
      !/^[A-Za-z0-9_-]{1,128}$/.test(filing.runId) ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(filing.botId)
    )
      throw new BoardError({
        code: "forbidden",
        message: "This run cannot be recorded on the board.",
      });
    // Beads 1.2 repeats --set-metadata within one update, so the link is written at once.
    await this.json([
      "update",
      id,
      "--set-metadata",
      `ardur_run_id=${filing.runId}`,
      "--set-metadata",
      `ardur_bot_id=${filing.botId}`,
      "--set-metadata",
      `ardur_filed_by=${filingBotName(filing.botName)}`,
    ]);
    return this.show(id);
  }
  async link(from: string, to: string, type: string) {
    BoardItemIdSchema.parse(from);
    BoardItemIdSchema.parse(to);
    await this.json(["dep", "add", from, to, "--type", type]);
  }
  async graph(rootId?: string): Promise<BoardGraph> {
    const data = await this.json([
      "graph",
      ...(rootId ? [BoardItemIdSchema.parse(rootId)] : ["--all"]),
    ]);
    const graphs = records(Array.isArray(data) ? data : data ? [data] : []);
    const items = new Map<string, WorkItem>();
    const edges = new Map<string, BoardGraph["edges"][number]>();
    for (const graph of graphs) {
      for (const raw of array(graph.Issues)) {
        const item = parseBeadsItem(raw);
        items.set(item.id, item);
      }
      for (const raw of records(graph.Dependencies)) {
        const edge = { from: str(raw.issue_id), to: str(raw.depends_on_id), type: str(raw.type) };
        edges.set(`${edge.from}:${edge.to}:${edge.type}`, edge);
      }
    }
    return { items: [...items.values()], edges: [...edges.values()] };
  }
  search(text: string) {
    return this.items(["search", "--query", text, "--status", "all", "--limit", "0"]);
  }
  async export() {
    const result = await this.request("export");
    if (!result.path)
      throw new BoardError({
        code: "invalid_response",
        message: "Beads did not return an export path.",
      });
    return result.stdout === undefined
      ? { path: result.path }
      : { path: result.path, content: result.stdout };
  }
  async deliverKeyed(input: {
    itemId: string;
    hash: string;
    generation: number;
    comment: string;
    close: boolean;
    closeReason: string;
    beforeWrite?: () => Promise<void>;
  }) {
    BoardItemIdSchema.parse(input.itemId);
    if (!/^[a-f0-9]{16}$/.test(input.hash) || input.generation < 1)
      throw new BoardError({ code: "forbidden", message: "This board command is not allowed." });
    const guard = async () => {
      await input.beforeWrite?.();
    };
    const write = async (argv: string[]) => {
      await guard();
      return this.json(argv);
    };
    const shown = await this.itemRecord(["show", "--include-comments", input.itemId]);
    const item = parseBeadsItem(shown);
    const ledger = parseGoalBoardLedger(
      metadata(shown.metadata)[goalBoardMetadataName(input.hash)],
    );
    const marker = goalBoardMarker(input.hash);
    const existing = item.comments.find((entry) => entry.text.startsWith(marker));
    const blank = {
      commentId: existing?.id || null,
      commented: Boolean(existing),
      closedByThisDelivery: false,
      alreadyClosed: false,
      leftOpen: false,
      discrepancy: false,
      expired: false,
    };
    if (ledger && ledger.generation > input.generation) return { ...blank, expired: true };
    if (ledger?.commented && !existing) return { ...blank, discrepancy: true };
    let commentId = existing?.id || null;
    if (!existing) {
      await write([
        "update",
        input.itemId,
        "--set-metadata",
        goalBoardMetadataArg(input.hash, {
          generation: input.generation,
          commented: false,
          close: "open",
        }),
      ]);
      await guard();
      commentId = (await this.comment(input.itemId, input.comment)).id;
      await write([
        "update",
        input.itemId,
        "--set-metadata",
        goalBoardMetadataArg(input.hash, {
          generation: input.generation,
          commented: true,
          close: "open",
        }),
      ]);
    }
    if (!input.close) {
      return { ...blank, commentId, commented: true, leftOpen: true };
    }
    if (ledger?.close === "closing") {
      // Intent is not a receipt. Resolve from board state without issuing a second close.
      if (item.status === "closed") {
        await this.stamp(input, true, "already-closed", guard);
        return { ...blank, commentId, commented: true, alreadyClosed: true };
      }
      if (await this.closedThenReopened(input.itemId, input.closeReason, existing?.createdAt)) {
        await this.stamp(input, true, "left-open", guard);
        return { ...blank, commentId, commented: true, leftOpen: true };
      }
      throw new BoardError({ code: "timeout", message: "Board close outcome is uncertain." });
    }
    if (ledger && ledger.close !== "open") {
      return {
        ...blank,
        commentId,
        commented: true,
        alreadyClosed: item.status === "closed",
        leftOpen: item.status !== "closed",
      };
    }
    const current = await this.show(input.itemId);
    if (current.status === "closed") {
      await this.stamp(input, true, "already-closed", guard);
      return { ...blank, commentId, commented: true, alreadyClosed: true };
    }
    await guard();
    const consent = parseBeadsItem(
      await this.itemRecord(["show", "--include-comments", input.itemId]),
    );
    if (consent.status === "closed") {
      await this.stamp(input, true, "already-closed", guard);
      return { ...blank, commentId, commented: true, alreadyClosed: true };
    }
    if (!consent.closeWhenDone) {
      await this.stamp(input, true, "left-open", guard);
      return { ...blank, commentId, commented: true, leftOpen: true };
    }
    if (
      existing &&
      (await this.closedThenReopened(input.itemId, input.closeReason, existing.createdAt))
    ) {
      await this.stamp(input, true, "left-open", guard);
      return { ...blank, commentId, commented: true, leftOpen: true };
    }
    // The receipt has to exist before close. A lost close response must not close again.
    await this.stamp(input, true, "closing", guard);
    await guard();
    const closed = await this.close([input.itemId], input.closeReason);
    if (!closed.some((entry) => entry.id === input.itemId && entry.status === "closed"))
      throw new BoardError({ code: "timeout", message: "Board close outcome is uncertain." });
    const after = await this.show(input.itemId);
    if (after.status !== "closed")
      throw new BoardError({ code: "timeout", message: "Board close outcome is uncertain." });
    await this.stamp(input, true, "closed", guard);
    return { ...blank, commentId, commented: true, closedByThisDelivery: true };
  }
  private async itemRecord(argv: string[]) {
    const [shown] = beadsRecords(await this.json(argv));
    if (!shown)
      throw new BoardError({ code: "item_not_found", message: "This work item was not found." });
    return shown;
  }
  /** A committed close whose receipt was lost, then the owner reopened the item. */
  private async closedThenReopened(itemId: string, closeReason: string, after?: string) {
    const entries = records(await this.json(["history", itemId, "--limit", "100"]));
    return entries.some((entry) => {
      const issue = rawObject.safeParse(entry.Issue ?? entry);
      if (!issue.success) return false;
      if (str(issue.data.status) !== "closed" || str(issue.data.close_reason) !== closeReason)
        return false;
      const when = str(entry.CommitDate);
      return !after || !when || when >= after;
    });
  }
  private stamp(
    input: { itemId: string; hash: string; generation: number },
    commented: boolean,
    close: "open" | "closed" | "already-closed" | "left-open" | "closing",
    guard: () => Promise<void> = async () => {},
  ) {
    return guard().then(() =>
      this.json([
        "update",
        input.itemId,
        "--set-metadata",
        goalBoardMetadataArg(input.hash, { generation: input.generation, commented, close }),
      ]),
    );
  }
}
