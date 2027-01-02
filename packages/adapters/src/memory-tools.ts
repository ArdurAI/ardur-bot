import type { ConnectorTool } from "@ardurbot/adapter-kit";

const SEMANTIC_MEMORY_TOOL_NAMES = new Set(["recall_memory", "save_memory", "forget_memory"]);

/** Without a memory service, notes are found by their words, not by their meaning. */
const WORD_SEARCH =
  'Search the saved notes about the user and their work. Finds a note only when it has one of the words of the query, so give several that it could have, such as "food diet vegetarian allergy". Look here before you plan, choose or write something for the user.';

export function selectMemoryTools(
  tools: ConnectorTool[],
  semanticMemoryConfigured: boolean,
  /** The bot can look up its notes itself, because its prompt does not always have them. */
  recallLocalNotes = false,
): ConnectorTool[] {
  return semanticMemoryConfigured
    ? tools
    : tools.flatMap((tool) => {
        if (!SEMANTIC_MEMORY_TOOL_NAMES.has(tool.name)) return [tool];
        return recallLocalNotes && tool.name === "recall_memory"
          ? [{ ...tool, description: WORD_SEARCH }]
          : [];
      });
}
