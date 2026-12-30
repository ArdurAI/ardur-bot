import type { InboundEvent } from "@ardurbot/core";
import { messagingProviderLabel } from "./api";
import { t } from "./i18n";

export function eventLineLabel(event: InboundEvent): string {
  const label =
    event.source === "github"
      ? t("GitHub event: {name}", { name: event.name })
      : event.source === "messaging"
        ? t("Message from {peer}", { peer: messagingProviderLabel(event.name) })
        : event.name === "webhook"
          ? t("Event from another program")
          : t("Event from another program: {name}", { name: event.name });
  return [label, ...event.routines].join(" · ");
}

/** The event's data as a code block. It comes from outside, so nothing in it may become a link. */
export function eventLineDetail(event: InboundEvent): string {
  const longest = Math.max(0, ...[...event.details.matchAll(/`+/g)].map(([ticks]) => ticks.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}\n${event.details}\n${fence}`;
}
