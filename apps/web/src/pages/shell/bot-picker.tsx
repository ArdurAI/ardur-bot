import type { Bot } from "@ardurbot/contracts";
import {
  BotAvatar,
  Command,
  CommandGroup,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@ardurbot/ui-web";
import { Trans, useLingui } from "@lingui/react/macro";
import { Info, Lock, Plus, Users } from "lucide-react";
import { useMemo, useState } from "react";

const preloadDialogs = () => {
  void import("./dialogs");
};

/** Ready to type or use the arrow keys; on a touch screen this would open the keyboard. */
function focusWithKeyboard(input: HTMLInputElement | null) {
  if (input && window.matchMedia?.("(pointer: fine)").matches) input.focus();
}

function matchingBots(bots: Bot[], query: string) {
  const needle = query.trim().toLowerCase();
  if (!needle) return bots;
  return bots.filter(
    (bot) => bot.name.toLowerCase().includes(needle) || bot.title.toLowerCase().includes(needle),
  );
}

function matchesCreateBot(query: string) {
  const parts = query.trim().toLowerCase().split(/\s+/);
  return parts.every((part) => "create new bot".includes(part));
}

export function BotCreatePicker({
  bots,
  onCreateBot,
  onOpenBot,
  onCreateGroup,
  onCreateSpace,
  onShowGroupInfo,
  onShowSpaceInfo,
}: {
  bots: Bot[];
  onCreateBot: () => void;
  onOpenBot: (botId: string) => void;
  onCreateGroup: () => void;
  onCreateSpace: () => void;
  onShowGroupInfo: () => void;
  onShowSpaceInfo: () => void;
}) {
  const { t } = useLingui();
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState("create-new-bot");
  const matched = useMemo(() => matchingBots(bots, query), [bots, query]);
  const showCreate = matchesCreateBot(query);
  const search = (next: string) => {
    setQuery(next);
    // Enter opens the first match, and does nothing when there is none.
    const first = next.trim() ? matchingBots(bots, next)[0]?.id : undefined;
    setSelected(first ?? (matchesCreateBot(next) ? "create-new-bot" : ""));
  };

  return (
    // The search field is inside the list component, so the arrow keys and Enter work from it.
    <Command
      shouldFilter={false}
      value={selected}
      onValueChange={setSelected}
      data-testid="bot-create-picker"
      className="w-[min(320px,calc(100vw-2rem))] rounded-none! border-0 bg-transparent p-0"
    >
      <label className="flex items-center gap-2 border-b border-border px-3 py-2">
        <span className="shrink-0 text-[13px] text-muted-foreground">
          <Trans>To:</Trans>
        </span>
        <input
          ref={focusWithKeyboard}
          value={query}
          onChange={(event) => search(event.target.value)}
          placeholder={t`Search`}
          aria-label={t`Search`}
          className="min-w-0 flex-1 bg-transparent text-[14px] text-foreground outline-none placeholder:text-muted-foreground"
        />
      </label>
      <CommandList className="max-h-none p-1">
        <CommandGroup>
          {showCreate ? (
            <CommandItem
              value="create-new-bot"
              data-testid="create-new-bot"
              onSelect={() => onCreateBot()}
              className="gap-2"
            >
              <Plus size={16} strokeWidth={1.8} aria-hidden="true" />
              <Trans>Create new Bot</Trans>
            </CommandItem>
          ) : null}
          {/* Only the bots scroll, so the entries below them never drop out of sight. The height
                ends in the middle of a row to show that there is more. */}
          <div data-testid="picker-bots" className="max-h-[min(14rem,35dvh)] overflow-y-auto">
            {query.trim() && matched.length === 0 ? (
              <p role="status" className="px-2 py-1.5 text-[13px] text-muted-foreground">
                <Trans>No bots match</Trans>
              </p>
            ) : null}
            {matched.map((bot) => (
              <CommandItem
                key={bot.id}
                value={bot.id}
                data-testid={`picker-bot-${bot.id}`}
                onSelect={() => onOpenBot(bot.id)}
                className="gap-2"
              >
                <BotAvatar
                  color={bot.color}
                  identity={bot.id}
                  label={bot.name}
                  size={22}
                  status={bot.status}
                />
                <span className="min-w-0 flex-1 truncate">{bot.name}</span>
              </CommandItem>
            ))}
          </div>
        </CommandGroup>
        <CommandSeparator />
        <CommandGroup>
          <CommandItem
            value="create-group"
            data-testid="create-new-group"
            onSelect={() => onCreateGroup()}
            className="gap-2"
          >
            <Users size={16} strokeWidth={1.8} aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">
              <Trans>Create new Group</Trans>
            </span>
            <button
              type="button"
              data-testid="picker-info-group"
              aria-label={t`About groups`}
              title={t`About groups`}
              onPointerEnter={preloadDialogs}
              onFocus={preloadDialogs}
              onPointerDown={(event) => {
                preloadDialogs();
                event.stopPropagation();
              }}
              onMouseDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                event.preventDefault();
                onShowGroupInfo();
              }}
              onKeyDown={(event) => event.stopPropagation()}
              className="-mr-2 shrink-0 rounded p-1 text-muted-foreground/70 opacity-0 transition-opacity duration-[150ms] ease-out group-focus-within/command-item:opacity-100 group-hover/command-item:opacity-100 hover:text-foreground focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-ring"
            >
              <Info size={14} strokeWidth={1.8} aria-hidden="true" />
            </button>
          </CommandItem>
          <CommandItem
            value="create-space"
            data-testid="create-new-space"
            onSelect={() => onCreateSpace()}
            onPointerEnter={preloadDialogs}
            onFocus={preloadDialogs}
            onPointerDown={preloadDialogs}
            className="gap-2"
          >
            <Lock size={14} strokeWidth={1.8} aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">
              <Trans>Create new Space</Trans>
            </span>
            <button
              type="button"
              data-testid="picker-info-space"
              aria-label={t`About spaces`}
              title={t`About spaces`}
              onPointerEnter={preloadDialogs}
              onFocus={preloadDialogs}
              onPointerDown={(event) => {
                preloadDialogs();
                event.stopPropagation();
              }}
              onMouseDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                event.preventDefault();
                onShowSpaceInfo();
              }}
              onKeyDown={(event) => event.stopPropagation()}
              className="-mr-2 shrink-0 rounded p-1 text-muted-foreground/70 opacity-0 transition-opacity duration-[150ms] ease-out group-focus-within/command-item:opacity-100 group-hover/command-item:opacity-100 hover:text-foreground focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-ring"
            >
              <Info size={14} strokeWidth={1.8} aria-hidden="true" />
            </button>
          </CommandItem>
        </CommandGroup>
      </CommandList>
    </Command>
  );
}
