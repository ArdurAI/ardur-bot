import type {
  BoardClaimFilter,
  BoardComment,
  BoardCreate,
  BoardFilter,
  BoardGraph,
  BoardPatch,
  BoardWorkspace,
  WorkItem,
} from "@ardurbot/contracts/board";

/** One provider instance addresses one workspace; discovery returns reachable workspaces. */
export interface ProjectBoardProvider {
  listWorkspaces(): Promise<BoardWorkspace[]>;
  ready(filter?: BoardFilter): Promise<WorkItem[]>;
  blocked(): Promise<WorkItem[]>;
  list(filter?: BoardFilter): Promise<WorkItem[]>;
  show(id: string): Promise<WorkItem>;
  create(input: BoardCreate): Promise<WorkItem>;
  update(id: string, patch: BoardPatch): Promise<WorkItem>;
  claim(idOrFilter: string | BoardClaimFilter, actor: string): Promise<WorkItem | null>;
  close(ids: string[], reason: string): Promise<WorkItem[]>;
  comment(id: string, text: string): Promise<BoardComment>;
  link(from: string, to: string, type: string): Promise<void>;
  graph(rootId?: string): Promise<BoardGraph>;
  search(text: string): Promise<WorkItem[]>;
  /** `content` is the text written to `path`; a host app that predates it sends only the path. */
  export(): Promise<{ path: string; content?: string }>;
  /**
   * Optional exactly-once comment and conditional close, keyed by a stable delivery hash.
   * Providers that omit this stay uncertain: callers read back and do not write.
   */
  deliverKeyed?(input: {
    itemId: string;
    hash: string;
    generation: number;
    comment: string;
    close: boolean;
    closeReason: string;
    /** Checked before every board write. Throw to stop a stale claim before the next write. */
    beforeWrite?: () => Promise<void>;
  }): Promise<{
    commentId: string | null;
    commented: boolean;
    closedByThisDelivery: boolean;
    alreadyClosed: boolean;
    leftOpen: boolean;
    discrepancy: boolean;
    expired: boolean;
  }>;
}
