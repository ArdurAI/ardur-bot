import { Button } from "@ardurbot/ui-web";
import { Trans } from "@lingui/react/macro";
import type { ReactNode } from "react";
import { Component } from "react";
import { reload } from "../lib/preload-recovery";

/** Without it, React takes the whole app off the page when one part of it fails. */
export class CrashBoundary extends Component<{ children: ReactNode }, { crashed: boolean }> {
  override state = { crashed: false };

  static getDerivedStateFromError() {
    return { crashed: true };
  }

  override render() {
    return this.state.crashed ? <CrashScreen /> : this.props.children;
  }
}

function CrashScreen() {
  return (
    <main
      role="alert"
      className="grid h-full place-content-center justify-items-center gap-6 bg-background p-6 text-center"
    >
      <h1 className="text-2xl font-medium">
        <Trans>Something went wrong</Trans>
      </h1>
      <p className="max-w-md text-muted-foreground">
        <Trans>
          This page stopped working. Your bots keep running. Text that you did not send or save may
          be lost.
        </Trans>
      </p>
      <div className="flex flex-wrap justify-center gap-2">
        <Button onClick={() => void reload()}>
          <Trans>Reload</Trans>
        </Button>
        {/* The same page can fail again, so there is a way to another one. */}
        <Button variant="outline" onClick={() => void reload("/")}>
          <Trans>Back to home</Trans>
        </Button>
      </div>
    </main>
  );
}
