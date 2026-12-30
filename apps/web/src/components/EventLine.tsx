import type { InboundEvent } from "@ardurbot/core";
import { useLingui } from "@lingui/react/macro";
import { ChevronDown, ChevronRight, Zap } from "lucide-react";
import { useState } from "react";
import { messageProviderLabel } from "../lib/messaging";

/** An event from another program: one quiet line, with the data it brought one click away. */
export function EventLine({ event, createdAt }: { event: InboundEvent; createdAt: string }) {
  const { t, i18n } = useLingui();
  const [expanded, setExpanded] = useState(false);
  const { name } = event;
  const peer = messageProviderLabel(name);
  const label =
    event.source === "github"
      ? t`GitHub event: ${name}`
      : event.source === "messaging"
        ? t`Message from ${peer}`
        : name === "webhook"
          ? t`Event from another program`
          : t`Event from another program: ${name}`;
  const time = new Date(createdAt).toLocaleTimeString(i18n.locale || "en", {
    hour: "numeric",
    minute: "2-digit",
  });
  return (
    <div className="my-1 text-[13px] text-muted-foreground" data-testid="event-line">
      <button
        type="button"
        className="flex min-h-11 w-full items-center justify-center gap-2 md:min-h-7"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <Zap aria-hidden className="h-3.5 w-3.5 shrink-0" />
        <span className="min-w-0 truncate" dir="auto">
          {[label, ...event.routines, time].join(" · ")}
        </span>
        {expanded ? (
          <ChevronDown aria-hidden className="h-3.5 w-3.5 shrink-0" />
        ) : (
          <ChevronRight aria-hidden className="h-3.5 w-3.5 shrink-0 rtl:rotate-180" />
        )}
      </button>
      {expanded ? (
        <pre
          // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region needs the keyboard.
          tabIndex={0}
          dir="ltr"
          className="mx-auto mt-1 max-h-64 max-w-xl overflow-auto whitespace-pre-wrap wrap-anywhere rounded-lg border border-border bg-muted px-3 py-2 text-xs"
        >
          {event.details}
        </pre>
      ) : null}
    </div>
  );
}
