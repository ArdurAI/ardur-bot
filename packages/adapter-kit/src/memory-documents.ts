import type {
  DocumentDelivery,
  DocumentRevision,
  DocumentScope,
  MemoryBundle,
  MemoryDocumentHead,
  MemoryHistoryRevision,
  MemoryImportPreview,
  MemoryModel,
  MemoryPage,
  MemorySyncState,
  RevisionAuthor,
} from "@ardurbot/contracts";
import type {
  AdapterContext,
  AdapterDescriptor,
  MemoryReadRequest,
  MemorySnapshot,
} from "./types.js";

export type {
  DocumentDelivery,
  DocumentRevision,
  DocumentScope,
  MemoryBundle,
  MemoryDocumentHead,
  MemoryHistoryRevision,
  MemoryImportPreview,
  MemoryModel,
  MemoryPage,
  MemorySyncState,
  RevisionAuthor,
};

/** Built from authenticated membership and bot permissions, never tool arguments. */
export interface MemoryAccess extends AdapterContext {
  botIds: readonly string[];
  groupIds?: readonly string[];
  groupId?: string;
  generation?: number;
  threadId?: string;
  model?: MemoryModel;
  knownSecrets?: readonly string[];
  displayName?: string;
  /** Recall uses published facts, never an unmerged proposal. */
  recall?: boolean;
}
export interface DocumentListInput {
  cursor?: string;
  limit?: number;
  scope?: DocumentScope["kind"];
  groupId?: string;
  botId?: string;
  includeDeleted?: boolean;
}
export interface DocumentCommit {
  kind?: "profile" | "preferences" | "topic";
  id?: string;
  scopeKey: DocumentScope;
  path: string;
  content: string;
  expectedRevision: number;
  references?: string[];
  author: RevisionAuthor;
  learning?: DocumentRevision["learning"];
  imported?: DocumentRevision["imported"];
  model?: MemoryModel | null;
  runId?: string | null;
  threadId?: string | null;
  delivery: DocumentDelivery;
  deleted?: boolean;
}
export interface MemoryDocumentStore {
  /** Changes atomically with every durable head mutation, including deletes and imports. */
  recallRevision?(access: MemoryAccess): Promise<string | null>;
  /** Scoped current heads without exporting every document's revision history. */
  readSnapshot?(input: MemoryReadRequest, access: MemoryAccess): Promise<MemorySnapshot>;
  startSession?(access: MemoryAccess): Promise<void>;
  push?(access: MemoryAccess): Promise<void>;
  syncState?(access: MemoryAccess): Promise<MemorySyncState | null>;
  describe(): AdapterDescriptor<{
    network: "none" | "loopback-only" | "remote";
    revisions: true;
    portable: true;
  }>;
  list(input: DocumentListInput, access: MemoryAccess): Promise<MemoryPage>;
  read(id: string, access: MemoryAccess): Promise<MemoryDocumentHead | null>;
  commit(input: DocumentCommit, access: MemoryAccess): Promise<MemoryDocumentHead>;
  delete(
    id: string,
    expectedRevision: number,
    attribution: Omit<DocumentCommit, "scopeKey" | "path" | "content" | "expectedRevision">,
    access: MemoryAccess,
  ): Promise<MemoryDocumentHead>;
  history(
    id: string,
    input: { cursor?: number; limit?: number },
    access: MemoryAccess,
  ): Promise<{ items: MemoryHistoryRevision[]; nextCursor: number | null }>;
  restore(
    id: string,
    revision: number,
    expectedRevision: number,
    attribution: Omit<DocumentCommit, "scopeKey" | "path" | "content" | "expectedRevision">,
    access: MemoryAccess,
  ): Promise<MemoryDocumentHead>;
  exportBundle(access: MemoryAccess): Promise<MemoryBundle>;
  importBundle(
    bundle: MemoryBundle,
    delivery: DocumentDelivery,
    access: MemoryAccess,
  ): Promise<void>;
  setDelivery(
    id: string,
    revision: number,
    delivery: DocumentDelivery,
    access: MemoryAccess,
  ): Promise<void>;
}
export class MemoryConflictError extends Error {
  readonly code = "MEMORY_CONFLICT";
  constructor() {
    super("This document changed. Reload it before saving.");
  }
}
export class MemoryAccessError extends Error {
  readonly code = "MEMORY_ACCESS";
  constructor() {
    super("This memory is not available to you.");
  }
}
export class MemoryRepositoryChangedError extends Error {
  readonly code = "MEMORY_REPOSITORY_CHANGED";
  constructor() {
    super(
      "Repository history changed, so shared notes can't be saved. Move memory to Built-in, review the repository, then connect it again.",
    );
  }
}
export class MemoryGenerationError extends Error {
  readonly code = "MEMORY_GENERATION";
  constructor() {
    super("The memory location changed. Retry this operation.");
  }
}
