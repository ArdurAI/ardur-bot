import type { MessageBlock } from "@ardurbot/contracts";
import { t } from "./i18n";

export type ChoiceBlock = Extract<MessageBlock, { kind: "choice" }>;

/** The person closed the card without an answer. */
const DISMISSED = "_dismissed";

/** The first question of a new bot is stored in English, so its words are translated here. */
function focusWords(): Record<string, string> {
  return {
    "What do you want me on first?": t("What do you want me on first?"),
    "Day-to-day work": t("Day-to-day work"),
    "Inbox & email": t("Inbox & email"),
    "Research & writing": t("Research & writing"),
    "A bit of everything": t("A bit of everything"),
  };
}

/** What the card shows, or null once it was closed. After an answer only that answer stays. */
export function choicePresentation(block: ChoiceBlock) {
  if (block.answerId === DISMISSED) return null;
  const words = focusWords();
  return {
    question: words[block.question] ?? block.question,
    subtitle: block.subtitle,
    answered: Boolean(block.answerId),
    options: block.options
      .filter((option) => !block.answerId || option.id === block.answerId)
      .map((option) => ({ ...option, label: words[option.label] ?? option.label })),
  };
}
