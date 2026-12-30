import type { Bot } from "@ardurbot/contracts";
import type { AppShortcutId } from "@ardurbot/contracts/app-shortcuts";
import { appShortcutLabel } from "@ardurbot/contracts/app-shortcuts";
import {
  Badge,
  BotAvatar,
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
  Kbd,
} from "@ardurbot/ui-web";
import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useEffect, useMemo, useRef, useState } from "react";
import { isApplePlatform } from "../../lib/app-shortcuts";

export type CommandPaletteAction = { id: AppShortcutId; label: string; onSelect: () => void };

function botSearchText(bot: Bot) {
  return `${bot.name} ${bot.title} ${bot.description} ${bot.preview}`.toLowerCase();
}

function botSubtitle(bot: Bot) {
  return bot.description.trim() || bot.preview.trim() || bot.title.trim();
}

function botTitleTag(bot: Bot) {
  const title = bot.title.trim();
  if (!title) return null;
  // Title is already the subtitle when there is no description/preview.
  if (!(bot.description.trim() || bot.preview.trim())) return null;
  return title;
}

export function CommandPalette({
  open,
  onOpenChange,
  bots,
  onSelectBot,
  onOpenTerminal,
  workspaceTabs = [],
  onOpenWorkspaceTab,
  actions = [],
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bots: Bot[];
  onSelectBot: (botId: string) => void;
  onOpenTerminal?: () => void;
  workspaceTabs?: Array<{ id: string; label: string }>;
  onOpenWorkspaceTab?: (id: string) => void;
  actions?: CommandPaletteAction[];
}) {
  const [search, setSearch] = useState("");
  const [apple, setApple] = useState(true);
  // Runs once the palette has closed, so its focus return cannot undo the action's own focus.
  const pendingAction = useRef<(() => void) | null>(null);

  useEffect(() => {
    setApple(isApplePlatform());
  }, []);

  useEffect(() => {
    if (!open) setSearch("");
  }, [open]);

  const filteredBots = useMemo(() => {
    const needle = search.trim().toLowerCase();
    if (!needle) return bots;
    return bots.filter((bot) => botSearchText(bot).includes(needle));
  }, [bots, search]);

  useEffect(() => {
    if (!open) return;
    function onKey(event: KeyboardEvent) {
      if (event.defaultPrevented) return;
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.repeat) {
        return;
      }
      // The number row types other characters on some keyboards, for example a French one.
      const digit = /^Digit[1-9]$/.test(event.code) ? event.code.slice(-1) : event.key;
      if (!/^[1-9]$/.test(digit)) return;
      const bot = filteredBots[Number(digit) - 1];
      if (!bot) return;
      event.preventDefault();
      onSelectBot(bot.id);
      onOpenChange(false);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [filteredBots, onOpenChange, onSelectBot, open]);

  const needle = search.trim().toLowerCase();
  const filteredActions = actions.filter((action) => action.label.toLowerCase().includes(needle));

  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={(value) => {
        const run = pendingAction.current;
        pendingAction.current = null;
        if (!value && run) queueMicrotask(run);
      }}
      title={t`Switch bot`}
      description={t`Search bots and switch conversations`}
      className="sm:max-w-xl"
    >
      <Command
        shouldFilter={false}
        className="rounded-xl! bg-popover"
        data-testid="command-palette"
      >
        <CommandInput
          value={search}
          onValueChange={setSearch}
          placeholder={t`Search`}
          data-testid="command-palette-search"
        />
        <CommandList className="max-h-80" data-testid="command-palette-list">
          <CommandEmpty>
            <Trans>No bots</Trans>
          </CommandEmpty>
          <CommandGroup>
            {filteredBots.map((bot, index) => {
              const subtitle = botSubtitle(bot);
              const titleTag = botTitleTag(bot);
              const shortcut = index < 9 ? `${apple ? "⌘" : "Ctrl+"}${index + 1}` : null;
              return (
                <CommandItem
                  key={bot.id}
                  value={bot.id}
                  data-testid={`command-palette-bot-${bot.id}`}
                  onSelect={() => {
                    onSelectBot(bot.id);
                    onOpenChange(false);
                  }}
                  className="items-center gap-3 rounded-xl! px-2.5 py-2.5"
                >
                  <BotAvatar
                    color={bot.color}
                    identity={bot.id}
                    label={bot.name}
                    size={32}
                    status={bot.status}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="truncate font-medium text-foreground" dir="auto">
                        {bot.name}
                      </span>
                      {titleTag ? (
                        <Badge
                          variant="secondary"
                          className="max-w-[40%] rounded-full px-1.5 py-0 text-[11px] font-normal text-muted-foreground"
                        >
                          <span className="truncate" dir="auto">
                            {titleTag}
                          </span>
                        </Badge>
                      ) : null}
                    </div>
                    {subtitle ? (
                      <div className="mt-0.5 truncate text-[13px] text-muted-foreground" dir="auto">
                        {subtitle}
                      </div>
                    ) : null}
                  </div>
                  {shortcut ? (
                    <CommandShortcut className="tracking-normal">
                      <Kbd>{shortcut}</Kbd>
                    </CommandShortcut>
                  ) : null}
                </CommandItem>
              );
            })}
            {workspaceTabs
              .filter((tab) => tab.label.toLowerCase().includes(search.trim().toLowerCase()))
              .map((tab) => (
                <CommandItem
                  key={tab.id}
                  value={`workspace-${tab.id}`}
                  onSelect={() => {
                    onOpenWorkspaceTab?.(tab.id);
                    onOpenChange(false);
                  }}
                >
                  {tab.label}
                </CommandItem>
              ))}
            {onOpenTerminal &&
            t`Open terminal`.toLowerCase().includes(search.trim().toLowerCase()) ? (
              <CommandItem
                value="open-terminal"
                onSelect={() => {
                  onOpenTerminal();
                  onOpenChange(false);
                }}
              >
                <Trans>Open terminal</Trans>
              </CommandItem>
            ) : null}
          </CommandGroup>
          {filteredActions.length > 0 ? (
            <>
              <CommandSeparator />
              <CommandGroup>
                {filteredActions.map((action) => (
                  <CommandItem
                    key={action.id}
                    value={`action-${action.id}`}
                    data-testid={`command-palette-action-${action.id}`}
                    onSelect={() => {
                      pendingAction.current = action.onSelect;
                      onOpenChange(false);
                    }}
                  >
                    {action.label}
                    <CommandShortcut className="tracking-normal">
                      <Kbd>{appShortcutLabel(action.id, apple)}</Kbd>
                    </CommandShortcut>
                  </CommandItem>
                ))}
              </CommandGroup>
            </>
          ) : null}
        </CommandList>
      </Command>
    </CommandDialog>
  );
}
