import type { ConnectorTool } from "@ardurbot/adapter-kit";

const SEMANTIC_MEMORY_TOOL_NAMES = new Set(["recall_memory", "save_memory", "forget_memory"]);

export function selectMemoryTools(
  tools: ConnectorTool[],
  semanticMemoryConfigured: boolean,
  /** The bot looks up its notes itself, because they are not in its prompt. */
  recallLocalNotes = false,
): ConnectorTool[] {
  return semanticMemoryConfigured
    ? tools
    : tools.filter(
        (tool) =>
          !SEMANTIC_MEMORY_TOOL_NAMES.has(tool.name) ||
          (recallLocalNotes && tool.name === "recall_memory"),
      );
}
