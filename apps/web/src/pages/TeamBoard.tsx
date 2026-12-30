import type { HostLabel, TeamRow } from "@ardurbot/contracts";
import {
  presenceFreshness,
  runtimeEffortLabel,
  sortTeamRows,
  TEAM_REFRESH_MS,
  teamTaskGoal,
} from "@ardurbot/core";
import { Button } from "@ardurbot/ui-web";
import { Trans, useLingui } from "@lingui/react/macro";
import type { ReactNode } from "react";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { decodeArtifactBase64, downloadArtifactBytes } from "../lib/artifact-open";
import {
  failureCategoryMessages,
  unknownProviderName,
  unknownRuntimeName,
} from "../lib/failure-category-copy";
import { translatedGoalText } from "../lib/goal-display-text";
import { rpc } from "../lib/rpc";
import { localizedTeamDeliveryText } from "../lib/team-delivery-text";
import { ComparisonList } from "./ComparePanel";
import { CompareStart } from "./CompareStart";
import { useTargetName } from "./fleet/target-name";

const PeerMessagesOverlay = lazy(() =>
  import("./PeerMessagesOverlay").then((module) => ({ default: module.PeerMessagesOverlay })),
);

const BOARD_REFRESH_MS = 3000;

export function TeamBoard({ navigation }: { navigation?: ReactNode }) {
  const [rows, setRows] = useState<TeamRow[]>([]);
  const [hostLabel, setHostLabel] = useState<HostLabel>();
  const [error, setError] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [now, setNow] = useState(Date.now());
  const alive = useRef(true);
  const pending = useRef(false);
  const refresh = useCallback(async () => {
    if (pending.current) return;
    pending.current = true;
    try {
      const result = await rpc.team.board({});
      if (alive.current) {
        setRows(sortTeamRows(result.rows));
        setHostLabel(result.hostLabel);
        setLoaded(true);
        setError(false);
      }
    } catch {
      if (alive.current) setError(true);
    } finally {
      pending.current = false;
    }
  }, []);
  useEffect(() => {
    alive.current = true;
    void refresh();
    // Not a live connection per bot: over plain HTTP a browser allows six to one address, so a
    // team of six bots would block every other request of the app, also Stop.
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, BOARD_REFRESH_MS);
    const clock = setInterval(() => setNow(Date.now()), TEAM_REFRESH_MS);
    const onVisible = () => {
      setNow(Date.now());
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive.current = false;
      clearInterval(timer);
      clearInterval(clock);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refresh]);
  const list = useRef<HTMLDivElement>(null);
  const positions = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    const next = new Map<string, number>();
    for (const element of list.current?.querySelectorAll<HTMLElement>("[data-team-bot]") ?? []) {
      const id = element.dataset.teamBot!;
      const top = element.getBoundingClientRect().top;
      const before = positions.current.get(id);
      next.set(id, top);
      if (
        before !== undefined &&
        before !== top &&
        !matchMedia("(prefers-reduced-motion: reduce)").matches
      )
        element.animate(
          [{ transform: `translateY(${before - top}px)` }, { transform: "translateY(0)" }],
          {
            duration: Number.parseFloat(getComputedStyle(element).transitionDuration) * 1000,
            easing: "ease-out",
          },
        );
    }
    positions.current = next;
  }, [rows]);
  return (
    <section className="min-h-0 flex-1 overflow-auto p-4" aria-label="Team">
      <div className="mb-4 flex items-center gap-2">
        {navigation}
        <h1 className="text-lg font-medium">
          <Trans>Team</Trans>
        </h1>
      </div>
      {error ? (
        <Button onClick={() => void refresh()}>
          <Trans>Could not load Team; retry.</Trans>
        </Button>
      ) : null}
      {!loaded && !error ? (
        <div className="h-20 animate-pulse rounded-lg bg-muted motion-reduce:animate-none" />
      ) : null}
      <ComparisonList />
      <div ref={list} className="space-y-2">
        {rows.map((row) => (
          <TeamBoardRow
            key={row.botId}
            row={row}
            hostLabel={hostLabel}
            refresh={refresh}
            now={now}
          />
        ))}
      </div>
    </section>
  );
}
export function TeamBoardRow({
  row,
  hostLabel,
  refresh,
  now = Date.now(),
}: {
  row: TeamRow;
  hostLabel?: HostLabel;
  refresh: () => Promise<void>;
  now?: number;
}) {
  const { t } = useLingui();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [peerOpen, setPeerOpen] = useState(false);
  const navigate = useNavigate();
  const card = row.delegations.find((item) => item.id === row.delegationId)?.card;
  const targetName = useTargetName(hostLabel);
  const computerName = row.computerBuiltin
    ? targetName({ name: row.computerName ?? "", builtin: row.computerBuiltin })
    : row.computerName;
  const act = async (action: "stop" | "accept") => {
    setBusy(true);
    setError(false);
    try {
      if (action === "stop" && row.rootTaskId)
        await rpc.delegations.cancel({ rootTaskId: row.rootTaskId });
      if (action === "accept" && row.delegationId)
        await rpc.delegations.accept({ id: row.delegationId });
      await refresh();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {peerOpen && row.latestPeerBotId ? (
        <Suspense fallback={null}>
          <PeerMessagesOverlay
            botId={row.botId}
            groupId={row.latestDeliveryGroupId}
            botName={row.botName}
            botColor={row.botColor ?? "currentColor"}
            peerBotId={row.latestPeerBotId}
            peerBotName={row.latestPeerBotName ?? "Bot"}
            peerBotColor={row.latestPeerBotColor ?? "currentColor"}
            onClose={() => setPeerOpen(false)}
            onOpenPeerThread={() => {
              setPeerOpen(false);
              navigate(`/app/${row.latestPeerBotId}`);
            }}
          />
        </Suspense>
      ) : null}
      <article
        data-team-bot={row.botId}
        className="rounded-lg border border-border bg-card transition-transform duration-[150ms] ease-out motion-reduce:transition-none"
      >
        <details>
          <summary className="flex min-h-20 cursor-pointer flex-wrap content-center items-center gap-x-3 gap-y-1 px-4 py-3 sm:h-20 sm:flex-nowrap sm:py-0">
            <span className="w-28 shrink-0 truncate font-medium">{row.botName}</span>
            {computerName ? (
              <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground sm:flex-initial">
                {computerName}
              </span>
            ) : null}
            {/* In a phone-size window the task gets its own lines, so people see what they accept. */}
            <span className="line-clamp-3 min-w-0 basis-full wrap-anywhere text-sm sm:block sm:flex-1 sm:basis-0 sm:truncate">
              <TeamStatus row={row} now={now} />
            </span>
          </summary>
          <div className="space-y-4 border-t border-border p-4 text-sm">
            {row.observedAt && presenceFreshness(row.observedAt, now) === "aged" ? (
              <p className="text-muted-foreground">
                <Trans>Updated 1m ago</Trans>
              </p>
            ) : null}
            {(row.activeRunCount ?? 0) > 1 ? (
              <p>
                <Trans>{row.activeRunCount} active tasks</Trans>
              </p>
            ) : null}
            {row.latestDeliveryState ? (
              <p>
                <Trans>Latest message</Trans>: {localizedTeamDeliveryText(row.latestDeliveryState)}
              </p>
            ) : null}
            {row.trafficPaused ? (
              <p>
                <Trans>Team messages paused</Trans>
              </p>
            ) : null}
            {row.latestPeerBotId ? (
              <Button size="sm" variant="outline" onClick={() => setPeerOpen(true)}>
                <Trans>Conversation with {row.latestPeerBotName ?? "Bot"}</Trans>
              </Button>
            ) : null}
            {row.pendingPeerCount ? (
              <p>
                <Trans>{row.pendingPeerCount} peer messages waiting</Trans>
              </p>
            ) : null}
            {row.chain.length ? <p>{row.chain.map((entry) => entry.name).join(" → ")}</p> : null}
            {row.state === "waiting-approval" && row.requesterName ? (
              <p>
                <Trans>
                  Requested by {row.requesterName} — acting as {row.botName}
                </Trans>
              </p>
            ) : null}
            {card ? (
              <>
                <p>{row.sentence}</p>
                <CompareStart botId={row.botId} delegationId={row.delegationId ?? undefined} />
                {card.responsibleUserId ? (
                  <p>
                    <Trans>Responsible human</Trans>: {card.responsibleUserId}
                  </p>
                ) : null}
                <ul>
                  {card.doneWhen.map((item, index) => {
                    const report = card.reports.find((entry) => entry.index === index);
                    return (
                      <li key={`${index}:${item}`}>
                        {item} —{" "}
                        {report ? (
                          <>
                            {report.met ? t`Reported met` : t`Reported unmet`}: {report.report}
                          </>
                        ) : (
                          t`Not reported`
                        )}
                      </li>
                    );
                  })}
                </ul>
                <details>
                  <summary>
                    <Trans>Inputs and boundaries</Trans>
                  </summary>
                  <ul>
                    {card.inputs.map((input, index) => (
                      <li key={`${input.type}:${index}`}>
                        {input.type === "text"
                          ? input.text
                          : input.type === "file"
                            ? input.artifactId
                            : input.type === "url"
                              ? input.url
                              : `${input.documentId} · ${input.revision}`}
                      </li>
                    ))}
                  </ul>
                  <p>{card.approvalBoundaries.scopes.join(", ")}</p>
                  <p>{card.approvalBoundaries.connectors.join(", ")}</p>
                  <p>
                    <Trans>Budget</Trans>: {card.budget.tokens} · {card.budget.deadlineAt}
                  </p>
                </details>
                <details>
                  <summary>
                    <Trans>Timeline</Trans>
                  </summary>
                  <ol>
                    {card.timeline.map((event) => (
                      <li key={event.id}>
                        <time dateTime={event.at}>{new Date(event.at).toLocaleTimeString()}</time> ·{" "}
                        {event.kind}
                        {event.text ? ` — ${translatedGoalText(event.text)}` : ""}
                      </li>
                    ))}
                  </ol>
                </details>
                {card.artifacts.length ? (
                  <div>
                    <Trans>Artifacts</Trans>
                    <ul>
                      {card.artifacts.map((id) => (
                        <li key={id}>
                          <Button
                            variant="link"
                            size="sm"
                            onClick={async () => {
                              try {
                                const artifact = await rpc.artifacts.get({
                                  ...(row.groupId
                                    ? { groupId: row.groupId }
                                    : { botId: row.botId }),
                                  artifactId: id,
                                });
                                downloadArtifactBytes(
                                  artifact.name,
                                  artifact.mimeType,
                                  decodeArtifactBase64(artifact.contentBase64),
                                );
                              } catch {
                                setError(true);
                              }
                            }}
                          >
                            {id}
                          </Button>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </>
            ) : null}
            {row.executing ? (
              <details>
                <summary>
                  <Trans>Executing</Trans>
                </summary>
                <dl className="grid grid-cols-2 gap-2">
                  <dt>
                    <Trans>Provider</Trans>
                  </dt>
                  <dd>{row.executing.pin.provider}</dd>
                  <dt>
                    <Trans>Model</Trans>
                  </dt>
                  <dd>{row.executing.pin.modelId}</dd>
                  <dt>
                    <Trans>Effort</Trans>
                  </dt>
                  <dd>
                    {runtimeEffortLabel(
                      row.executing.pin,
                      row.executing.runtimeInfo,
                      t`requested`,
                    ) ?? "—"}
                  </dd>
                  <dt>
                    <Trans>Runtime</Trans>
                  </dt>
                  <dd>{row.executing.pin.runtimeKind}</dd>
                  <dt>
                    <Trans>Computer</Trans>
                  </dt>
                  <dd>
                    {row.executing.computer.kind} · {row.executing.computer.id ?? "—"}
                  </dd>
                </dl>
              </details>
            ) : null}
            <p>
              <Trans>Tokens</Trans>:{" "}
              {row.usage.tokens === null
                ? t`Unavailable`
                : row.usage.partial
                  ? t`at least ${row.usage.tokens}`
                  : row.usage.tokens}
            </p>
            {row.usage.costs.map((cost, index) => (
              <p key={`${index}:${cost.amount}`}>
                <Trans>Cost</Trans>: {cost.amount} · {cost.provenance}
              </p>
            ))}
          </div>
        </details>
        {row.canStop || row.canAccept || row.action ? (
          <div className="flex min-h-10 items-center gap-2 px-4 pb-2">
            {row.canStop ? (
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => void act("stop")}>
                <Trans>Stop</Trans>
              </Button>
            ) : null}
            {row.canAccept ? (
              <Button size="sm" disabled={busy} onClick={() => void act("accept")}>
                <Trans>Accept</Trans>
              </Button>
            ) : null}
            {row.action ? (
              <Link
                className="text-sm underline"
                to={`/app/${row.chain.find((item) => item.role === "reviewer")?.id ?? row.botId}`}
              >
                {row.state === "waiting-approval" ? t`Review approval` : row.action}
              </Link>
            ) : null}
            {error ? (
              <span role="alert">
                <Trans>Could not update this task; try again.</Trans>
              </span>
            ) : null}
          </div>
        ) : null}
      </article>
    </>
  );
}
function TeamStatus({ row, now }: { row: TeamRow; now: number }) {
  const { i18n, t } = useLingui();
  const goal = teamTaskGoal(row);
  if (
    row.state !== "blocked" &&
    row.state !== "waiting-approval" &&
    (row.availability === "unknown" ||
      row.availability === "unavailable" ||
      (row.observedAt && presenceFreshness(row.observedAt, now) === "unavailable"))
  )
    return <Trans>Status unavailable</Trans>;
  switch (row.state) {
    case "idle":
      return <Trans>Idle</Trans>;
    case "queued":
      return <Trans>Queued</Trans>;
    case "working": {
      const task = row.currentTaskTitle || row.sentence;
      if (task && row.requesterName) {
        return (
          <Trans>
            Working on {task} for {row.requesterName}
          </Trans>
        );
      }
      if (task) {
        return <Trans>Working on {task}</Trans>;
      }
      return <Trans>Working</Trans>;
    }
    case "waiting-approval":
      return <Trans>Waiting for approval</Trans>;
    case "blocked":
      // A categorized reason is the table's sentence, translated here; anything else is
      // the recorded text. The ternary stays an expression so the catalog keeps the
      // positional "Blocked — {0}" entry.
      return (
        <Trans>
          Blocked —{" "}
          {row.blockerKey === "connect-linear"
            ? t`Connect Linear or grant a team member permission to read and write.`
            : row.blockerKey === "connect-github"
              ? t`Connect GitHub or grant a team member permission to read and write.`
              : row.reasonCategory
                ? i18n._({
                    ...failureCategoryMessages[row.reasonCategory],
                    values: {
                      runtime: row.reasonRuntime ?? i18n._(unknownRuntimeName),
                      bot: row.botName,
                      provider: row.reasonProvider ?? i18n._(unknownProviderName),
                    },
                  })
                : row.reason}
        </Trans>
      );
    case "completed":
      return (
        <>
          <Trans>Done — waiting for your OK</Trans>
          {goal ? ` · ${goal}` : null}
        </>
      );
    case "accepted":
      return (
        <>
          <Trans>Accepted</Trans>
          {goal ? ` · ${goal}` : null}
        </>
      );
  }
}
