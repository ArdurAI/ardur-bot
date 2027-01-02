import type { ReactNode } from "react";

/** A part of the self-hosting guide, for steps that depend on how the server was installed. */
export function ServerGuideLink({ section, children }: { section: string; children: ReactNode }) {
  return (
    <a
      href={`https://github.com/ArdurAI/ardur-bot/blob/dev/docs/self-host.md#${section}`}
      target="_blank"
      rel="noopener noreferrer"
      className="underline"
    >
      {children}
    </a>
  );
}
