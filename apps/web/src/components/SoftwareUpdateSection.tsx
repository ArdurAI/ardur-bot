import type { ServerUpdateCheck, ServerUpdateRun, ServerUpdateStatus } from "@ardurbot/contracts";
import { Button } from "@ardurbot/ui-web";
import { t as message } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useRef, useState } from "react";
import { desktopBridge } from "../lib/desktop";
import { errorMessage } from "../lib/orpc-action-message";
import { rpc } from "../lib/rpc";
import {
  confirmUpdaterRecreate,
  isLikelyUpdaterRecreateDisconnect,
  recreateWaitTimeoutError,
} from "../lib/updater-recreate";
import { SuccessPop } from "./ai/primitives";

const RECREATE_POLL_MS = 2_000;
const RECREATE_WAIT_MS = 180_000;
// The updater may need this long while the server is away: 90 seconds to stop it and five minutes
// to start the new version, and as much again to put the old one back.
const AWAY_WAIT_MS = 15 * 60_000;
// A request sent while the server is being replaced may never get an answer. The server itself
// gives its updater 15 seconds.
const STATUS_ANSWER_TIMEOUT_MS = 20_000;

/** Follows an update until the updater reports its result. Null when the page has gone meanwhile. */
async function waitForUpdateResult(
  finishedBefore: string | null,
  gone: AbortSignal,
  onSlow: (slow: boolean) => void,
): Promise<{ status: ServerUpdateStatus; reason: "unchanged" | "changed" | "failed" } | null> {
  let sawApi = false;
  let sawSidecar = false;
  let changed = Date.now();
  for (
    let attempt = 0;
    Date.now() - changed < (sawApi ? RECREATE_WAIT_MS : AWAY_WAIT_MS);
    attempt += 1
  ) {
    if (attempt > 0) {
      await new Promise((resolve) => setTimeout(resolve, RECREATE_POLL_MS));
    }
    if (gone.aborted) return null;
    try {
      const next = await rpc.updater.status(undefined, {
        signal: AbortSignal.timeout(STATUS_ANSWER_TIMEOUT_MS),
      });
      if (!sawApi) changed = Date.now();
      sawApi = true;
      onSlow(false);
      const reason = confirmUpdaterRecreate({
        finishedBefore,
        running: next.running,
        supported: next.supported,
        installKind: next.installKind,
        lastRun: next.lastRun,
      });
      if (reason === "waiting") continue;
      sawSidecar = true;
      if (reason === "running") {
        // A build takes as long as it takes. The updater limits its own steps.
        changed = Date.now();
        continue;
      }
      return { status: next, reason };
    } catch {
      // The server is still restarting.
      if (sawApi) changed = Date.now();
      sawApi = false;
      sawSidecar = false;
      onSlow(Date.now() - changed >= RECREATE_WAIT_MS);
    }
  }
  throw recreateWaitTimeoutError({ sawApi, sawSidecar });
}

const BOT_WORKING = "Update paused because a bot is still working. Try again.";
const STILL_PAUSED = "Bot work is still paused after the update. Try again.";

/** What a failed update means for the server. The step that failed is in the updater's log. */
export function updateFailure(run: Pick<ServerUpdateRun, "error" | "restart"> | null): string {
  if (!run || run.restart === "manual")
    return message`The update failed, and the server may need repair. The updater's log says why.`;
  if (run.error === BOT_WORKING || run.error === STILL_PAUSED) return run.error;
  return message`The update did not work. The server still runs the version it had. The updater's log says why.`;
}

/** Presentational body for the sidecar update path (unit-testable without RPC). */
export function SoftwareUpdatePanel({
  check,
  busy,
  slow = false,
  error,
  done,
  onCheck,
  onApply,
}: {
  check: ServerUpdateCheck | null;
  busy: "check" | "apply" | null;
  slow?: boolean;
  error: string | null;
  done: string | null;
  onCheck: () => void;
  onApply: () => void;
}) {
  const { t } = useLingui();
  const updateAvailable = check?.status === "available";

  return (
    <div className="mt-3 space-y-3">
      <div className="flex flex-wrap gap-2">
        <Button
          variant="secondary"
          className="rounded-full"
          disabled={busy !== null}
          onClick={onCheck}
        >
          {busy === "check" ? <Trans>Checking…</Trans> : <Trans>Check for updates</Trans>}
        </Button>
        {updateAvailable ? (
          <Button className="rounded-full" disabled={busy !== null} onClick={onApply}>
            {busy === "apply" ? <Trans>Updating…</Trans> : <Trans>Update</Trans>}
          </Button>
        ) : null}
      </div>
      {busy === "apply" ? (
        <p role="status" className="text-sm text-muted-foreground">
          {slow ? (
            <Trans>
              The server does not answer yet. If the new version cannot start, the updater puts the
              old one back. This can take up to 15 minutes. Keep this page open.
            </Trans>
          ) : (
            <Trans>Updating — your bots will continue after the update</Trans>
          )}
        </p>
      ) : null}
      {check ? <CheckSummary check={check} updating={busy === "apply"} /> : null}
      {error ? (
        <p role="alert" className="text-[12.5px] text-destructive">
          {error === BOT_WORKING
            ? t`Update paused because a bot is still working. Try again.`
            : error === STILL_PAUSED
              ? t`Bot work is still paused after the update. Try again.`
              : error}
        </p>
      ) : null}
      {done ? <SuccessPop label={done} /> : null}
    </div>
  );
}

export function SoftwareUpdateSection({ isDeploymentOwner }: { isDeploymentOwner: boolean }) {
  const { t } = useLingui();
  const [status, setStatus] = useState<ServerUpdateStatus | null>(null);
  const [check, setCheck] = useState<ServerUpdateCheck | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<"check" | "apply" | null>(null);
  const [slow, setSlow] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const pageRef = useRef(new AbortController());
  const followRef = useRef<typeof follow>(async () => {});

  useEffect(() => {
    if (!isDeploymentOwner) return;
    let cancelled = false;
    const page = new AbortController();
    pageRef.current = page;
    setLoading(true);
    setBusy(null);
    setDone(null);
    setError(null);
    void rpc.updater
      .status()
      .then((next) => {
        if (cancelled) return;
        setStatus(next);
        const run = next.lastRun;
        if (next.running) void followRef.current(run?.finishedAt ?? null, page.signal);
        // Somebody may have pressed Update and left. Another version since then ends the matter.
        else if (run && !run.ok && (next.imageTag === run.fromTag || next.imageTag === run.toTag))
          setError(updateFailure(run));
      })
      .catch((err) => {
        if (!cancelled) {
          setError(errorMessage(err, t`Could not load the update status. Refresh this page.`));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      page.abort();
    };
  }, [isDeploymentOwner, t]);

  async function follow(finishedBefore: string | null, gone: AbortSignal) {
    setBusy("apply");
    setSlow(false);
    try {
      const result = await waitForUpdateResult(finishedBefore, gone, setSlow);
      if (!result) return;
      setStatus(result.status);
      setCheck(null);
      setDone(result.reason === "changed" ? t`Updated` : null);
      setError(
        result.reason === "changed"
          ? null
          : result.reason === "failed"
            ? updateFailure(result.status.lastRun)
            : t`The server is back, but the update did not finish. Check the server's logs.`,
      );
    } catch (waitError) {
      setDone(null);
      setError(
        errorMessage(waitError, t`The server did not come back. The updater's log says why.`),
      );
    } finally {
      if (!gone.aborted) setBusy(null);
    }
  }
  followRef.current = follow;

  if (!isDeploymentOwner) return null;

  if (loading) {
    // Settings offers this page to a server only when it can update itself, so the section will
    // follow. In the desktop app it may not, and the app's own updates fill the page meanwhile.
    if (desktopBridge()?.update) return null;
    return (
      <p role="status" className="text-sm text-muted-foreground">
        <Trans>Loading…</Trans>
      </p>
    );
  }
  if (!status) {
    if (!error) return null;
    return (
      <section
        data-testid="software-update-settings"
        className="mt-5 rounded-xl border border-border bg-card px-4 py-4"
      >
        <h3 className="text-[15px] font-medium text-foreground">
          <Trans>Software update</Trans>
        </h3>
        <p role="alert" className="mt-3 text-[12.5px] text-destructive">
          {error}
        </p>
      </section>
    );
  }
  if (status.installKind !== "sidecar") return null;

  async function runCheck() {
    setBusy("check");
    setError(null);
    setDone(null);
    try {
      setCheck(await rpc.updater.check({}));
    } catch (err) {
      setError(errorMessage(err, t`Could not check for updates. Try again.`));
    } finally {
      setBusy(null);
    }
  }

  async function finishAfterPossibleRecreate(
    action: () => Promise<Pick<ServerUpdateRun, "ok" | "error" | "restart">>,
  ) {
    // Read right before pressing on: another tab may have run an update since this page loaded.
    let finishedBefore: string | null = null;
    try {
      const before = await rpc.updater.status();
      finishedBefore = before.lastRun?.finishedAt ?? null;
      setStatus(before);
    } catch (err) {
      // The updater was not asked for anything yet, so there is no update to wait for.
      setError(errorMessage(err, t`The update failed. Try again.`));
      return;
    }
    try {
      const run = await action();
      setStatus(await rpc.updater.status());
      setCheck(null);
      if (run.ok) {
        setError(null);
        setDone(t`Updated`);
      } else {
        setDone(null);
        setError(updateFailure(run));
      }
    } catch (err) {
      if (!isLikelyUpdaterRecreateDisconnect(err)) {
        setError(errorMessage(err, t`The update failed. Try again.`));
        return;
      }
      setDone(t`Waiting for the server to come back…`);
      await follow(finishedBefore, pageRef.current.signal);
    }
  }

  async function runApply() {
    setBusy("apply");
    setSlow(false);
    setError(null);
    setDone(null);
    try {
      await finishAfterPossibleRecreate(() => rpc.updater.apply({}));
    } finally {
      setBusy(null);
    }
  }

  return (
    <section
      data-testid="software-update-settings"
      className="mt-5 rounded-xl border border-border bg-card px-4 py-4"
    >
      <h3 className="text-[15px] font-medium text-foreground">
        <Trans>Software update</Trans>
      </h3>
      <SoftwareUpdatePanel
        check={check}
        busy={busy}
        slow={slow}
        error={error}
        done={done}
        onCheck={() => void runCheck()}
        onApply={() => void runApply()}
      />
    </section>
  );
}

function CheckSummary({ check, updating }: { check: ServerUpdateCheck; updating: boolean }) {
  if (check.status === "up-to-date") {
    return (
      <p className="text-[12.5px] text-muted-foreground">
        <Trans>Up to date</Trans>
      </p>
    );
  }
  if (check.status === "available") {
    return (
      <>
        <p className="text-[12.5px] text-foreground/75">
          <Trans>Update available</Trans>
        </p>
        {updating ? null : (
          <p className="text-[12.5px] text-muted-foreground">
            <Trans>
              Make a backup before you update. Without one, you may not be able to go back to this
              version.
            </Trans>
          </p>
        )}
      </>
    );
  }
  if (check.status === "dirty") {
    return (
      <p className="text-[12.5px] text-destructive">
        <Trans>Checkout has local changes. Clean it before updating.</Trans>
      </p>
    );
  }
  return (
    <p className="text-[12.5px] text-destructive">{check.reason ?? <Trans>Unavailable</Trans>}</p>
  );
}
