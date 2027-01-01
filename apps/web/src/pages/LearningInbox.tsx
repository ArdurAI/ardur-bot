import type {
  LearningActionResult,
  LearningGrant,
  LearningGrantInput,
  LearningProposal,
  ProposalEvidence,
  SpaceLearningConfig,
} from "@ardurbot/contracts";
import { boardClosingProposal, learningApprovalBlock } from "@ardurbot/contracts";
import {
  Button,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea,
} from "@ardurbot/ui-web";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { boardCloseFailedTitle, boardCloseTriedBody } from "../lib/board-close-copy";
import { actionMessage } from "../lib/orpc-action-message";
import { lazy } from "../lib/preload-recovery";
import { rpc } from "../lib/rpc";
import { LearningCurator } from "./LearningCurator";
import { LearningObservations, LearningObservationView } from "./LearningObservation";
import { LearningTimeline } from "./LearningTimeline";
import { learningItemTitle } from "./learning-item-text";

const LearningInsights = lazy(() => import("./LearningInsights"));

type Inbox = Awaited<ReturnType<typeof rpc.learning.list>>;
type Conflict = NonNullable<Awaited<ReturnType<typeof rpc.learning.revert>>["conflict"]>;
export function LearningBadge({ botId }: { botId?: string }) {
  const [counts, setCounts] = useState<Pick<Inbox, "pendingCount" | "appliedThisWeek"> | null>(
    null,
  );
  useEffect(() => {
    let active = true;
    const refresh = () =>
      void rpc.learning
        .summary({ botId })
        .then((value) => {
          if (active) setCounts(value);
        })
        .catch(() => undefined);
    refresh();
    window.addEventListener("learning-changed", refresh);
    const timer = window.setInterval(() => {
      if (!document.hidden) refresh();
    }, 15000);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener("learning-changed", refresh);
    };
  }, [botId]);
  if (!counts) return null;
  const pending = counts.pendingCount;
  const learned = counts.appliedThisWeek;
  return (
    <span className="block min-w-0 break-words text-xs text-muted-foreground">
      {pending > 0 ? (
        <Plural value={pending} one="# suggestion to review" other="# suggestions to review" />
      ) : null}
      {pending > 0 && learned > 0 ? " · " : null}
      {learned > 0 ? (
        <Plural
          value={learned}
          one="learned # thing this week"
          other="learned # things this week"
        />
      ) : null}
    </span>
  );
}
export function LearningInbox({ botId }: { botId?: string }) {
  const { t } = useLingui();
  const [tab, setTab] = useState("inbox");
  const [inbox, setInbox] = useState<Inbox | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selected, setSelected] = useState<LearningProposal | null>(null);
  const [settings, setSettings] = useState<SpaceLearningConfig | null>(null);
  const [grants, setGrants] = useState<LearningGrant[]>([]);
  const [offers, setOffers] = useState<Array<Pick<LearningGrantInput, "category" | "scope">>>([]);
  const [actionError, setError] = useState<string | null>(null);
  const [unread, setUnread] = useState(false);
  const error = actionError ?? (unread ? t`Could not load learning. Try again.` : null);
  const [busy, setBusy] = useState(false);
  const [conflicts, setConflicts] = useState<Record<string, Conflict | null>>({});
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const request = useRef(0);
  const answered = useRef(0);
  // Set when a person opens a proposal, cleared once that open chooses the tab.
  const openedProposalId = useRef<string | null>(null);
  const load = useCallback(async () => {
    const current = ++request.current;
    try {
      const [list, config, consent, proposal] = await Promise.all([
        rpc.learning.list({ botId }),
        rpc.learning.settings(),
        rpc.learning.grants(),
        selectedId ? rpc.learning.proposal({ proposalId: selectedId }) : null,
      ]);
      if (current !== request.current) return;
      answered.current = current;
      setInbox(list);
      setSelected(proposal);
      setSettings(config);
      setGrants(consent.grants);
      setOffers(consent.offers);
      setUnread(false);
    } catch (error) {
      // A failure counts unless a newer request was answered; one that only started may hang too.
      if (current > answered.current) throw error;
    }
  }, [botId, selectedId]);
  useEffect(() => {
    let active = true;
    void load().catch(() => {
      if (active) setUnread(true);
    });
    const timer = window.setInterval(() => {
      if (!document.hidden && !busyRef.current) void load().catch(() => undefined);
    }, 15000);
    return () => {
      active = false;
      answered.current = ++request.current;
      window.clearInterval(timer);
    };
  }, [load]);
  /** Shows a close that Reject or Undo left running at once; the reload that follows confirms it. */
  const settle = useCallback((result: LearningActionResult) => {
    const proposal = boardClosingProposal(result);
    if (!proposal) return;
    setInbox((current) =>
      current
        ? {
            ...current,
            proposals: current.proposals.map((row) => (row.id === proposal.id ? proposal : row)),
          }
        : current,
    );
    setSelected((current) => (current?.id === proposal.id ? proposal : current));
  }, []);
  const rows = [
    ...(selected ? [selected] : []),
    ...(inbox?.proposals.filter((item) => item.id !== selected?.id) ?? []),
  ];
  const waiting = rows.filter((item) => item.status === "pending");
  const decided = rows.filter((item) => item.status !== "pending");
  useEffect(() => {
    if (!selected || selected.id !== selectedId || openedProposalId.current !== selected.id) return;
    openedProposalId.current = null;
    setTab(selected.status === "pending" ? "inbox" : "timeline");
  }, [selected, selectedId]);
  async function change(action: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
      // The change is saved now, so a failed read is not a failed change.
      await load().catch(() => setUnread(true));
      window.dispatchEvent(new Event("learning-changed"));
    } catch (error) {
      setError(actionMessage(error, t`Could not update learning. Try again.`));
    } finally {
      setBusy(false);
    }
  }
  async function retry() {
    setError(null);
    try {
      await load();
      window.dispatchEvent(new Event("learning-changed"));
    } catch {
      setUnread(true);
    }
  }
  const renderCard = (proposal: LearningProposal) => (
    <LearningCard
      key={proposal.id}
      proposal={proposal}
      botName={proposal.scope.botId ? inbox?.botNames?.[proposal.scope.botId] : undefined}
      expanded={proposal.id === selectedId}
      busy={busy}
      change={change}
      settle={settle}
      conflict={conflicts[proposal.id] ?? null}
      onConflict={(conflict) =>
        setConflicts((current) => ({ ...current, [proposal.id]: conflict }))
      }
    />
  );
  return (
    <section
      aria-label={t`What I learned`}
      data-testid="learning-inbox"
      className="min-w-0 max-w-full space-y-3 py-3"
    >
      <h3 className="text-sm font-medium">
        <Trans>What I learned</Trans>
      </h3>
      {settings ? (
        <div className="space-y-2">
          {!settings.enabled ? (
            <p className="text-sm text-muted-foreground">
              <Trans>Learning is off for this space.</Trans>
            </p>
          ) : null}
          {settings.canConfigure ? (
            <div className="flex items-center gap-3 text-sm">
              <Switch
                aria-label={t`Learning for this space`}
                checked={settings.enabled}
                disabled={busy}
                onCheckedChange={(enabled) =>
                  void change(() =>
                    rpc.learning.configure({
                      enabled,
                      consolidationEnabled: settings.consolidationEnabled,
                      reviewerPin: settings.reviewerPin ?? settings.destination,
                      budgets: settings.budgets,
                    }),
                  )
                }
              />
              <span aria-hidden>
                <Trans>Learning for this space</Trans>
              </span>
            </div>
          ) : null}
        </div>
      ) : null}
      {settings?.canConfigure && !settings.enabled ? (
        <details className="text-xs text-muted-foreground">
          <summary>
            <Trans>Review destination</Trans>
          </summary>
          {settings.destination?.modelId ? (
            <>
              <p>
                {settings.destination.provider} · {settings.destination.modelId} ·{" "}
                {settings.destination.effort}
              </p>
              <p>
                <Trans>Reviews use this connection and may incur model charges.</Trans>
              </p>
            </>
          ) : (
            <p>
              <Trans>Connect a model</Trans>
            </p>
          )}
        </details>
      ) : null}
      {error ? (
        <div role="alert">
          <p>{error}</p>
          <Button variant="ghost" onClick={() => void retry()}>
            <Trans>Retry</Trans>
          </Button>
        </div>
      ) : null}
      {settings?.canConfigure ? (
        <div className="flex items-center gap-3 text-sm">
          <Switch
            aria-label={t`Show insights`}
            checked={settings.insightsEnabled}
            disabled={busy}
            onCheckedChange={(insightsEnabled) =>
              void change(() =>
                rpc.learning.configure({
                  enabled: settings.enabled,
                  consolidationEnabled: settings.consolidationEnabled,
                  insightsEnabled,
                  reviewerPin: settings.reviewerPin,
                  budgets: settings.budgets,
                }),
              )
            }
          />
          <span aria-hidden>
            <Trans>Show insights</Trans>
          </span>
        </div>
      ) : null}
      {settings?.canConfigure ? (
        <LearningCurator settings={settings} busy={busy} change={change} />
      ) : null}
      <Suspense fallback={null}>
        <LearningInsights botId={botId} />
      </Suspense>
      <Tabs value={tab} onValueChange={setTab}>
        <TabsList aria-label={t`Learning views`}>
          <TabsTrigger value="inbox">
            <Trans>Inbox</Trans>
          </TabsTrigger>
          <TabsTrigger value="timeline">
            <Trans>Timeline</Trans>
          </TabsTrigger>
        </TabsList>
        <TabsContent value="timeline">
          <div data-testid="learning-decided" className="space-y-3">
            {decided.map(renderCard)}
            <LearningTimeline
              botId={botId}
              openProposal={(id) => {
                openedProposalId.current = id;
                setSelectedId(id);
                if (selected?.id === id) {
                  openedProposalId.current = null;
                  setTab(selected.status === "pending" ? "inbox" : "timeline");
                }
              }}
            />
          </div>
        </TabsContent>
        <TabsContent value="inbox">
          <div data-testid="learning-waiting" className="space-y-3">
            <LearningBadge botId={botId} />
            {decided.map((proposal) => {
              const conflict = conflicts[proposal.id];
              if (!conflict) return null;
              return <LearningConflict key={proposal.id} proposal={proposal} conflict={conflict} />;
            })}
            {inbox && waiting.length === 0 && inbox.pendingCount === 0 ? (
              <p className="text-sm text-muted-foreground">
                <Trans>Nothing to review.</Trans>
              </p>
            ) : null}
            {waiting.map(renderCard)}
          </div>
        </TabsContent>
      </Tabs>
      {offers
        .filter((offer) => !botId || (offer.scope.kind === "bot" && offer.scope.botId === botId))
        .map((offer) => (
          <div
            key={`${offer.category}:${offer.scope.kind === "bot" ? offer.scope.botId : "user"}`}
            className="rounded-lg border p-3 text-sm"
          >
            <p>
              {offer.category === "memory"
                ? offer.scope.kind === "bot"
                  ? t`Apply memory suggestions for this bot automatically`
                  : t`Apply memory suggestions for me automatically`
                : offer.scope.kind === "bot"
                  ? t`Apply skill suggestions for this bot automatically`
                  : t`Apply skill suggestions for me automatically`}
            </p>
            {offer.scope.kind === "bot" ? (
              <span className="text-xs text-muted-foreground">
                {inbox?.botNames?.[offer.scope.botId] ?? offer.scope.botId}
              </span>
            ) : null}
            <div className="flex gap-2">
              <Button
                disabled={busy}
                onClick={() =>
                  void change(() =>
                    rpc.learning.createGrant({ ...offer, limits: { maxPerDay: 5 } }),
                  )
                }
              >
                <Trans>Turn on</Trans>
              </Button>
              <Button
                variant="ghost"
                disabled={busy}
                onClick={() => void change(() => rpc.learning.declineGrant(offer))}
              >
                <Trans>Not now</Trans>
              </Button>
            </div>
          </div>
        ))}
      {grants
        .filter(
          (grant) =>
            !grant.revokedAt && (!grant.expiresAt || new Date(grant.expiresAt) > new Date()),
        )
        .map((grant) => (
          <div key={grant.id} className="flex items-center justify-between gap-3 text-sm">
            <span>
              {grant.category} ·{" "}
              {grant.scope.kind === "bot"
                ? (inbox?.botNames?.[grant.scope.botId] ?? grant.scope.botId)
                : t`Personal`}{" "}
              · {t`${grant.limits.maxPerDay} per day`}
            </span>
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() => void change(() => rpc.learning.revokeGrant({ grantId: grant.id }))}
            >
              <Trans>Revoke</Trans>
            </Button>
          </div>
        ))}
    </section>
  );
}
function LearningConflict({
  proposal,
  conflict,
}: {
  proposal: LearningProposal;
  conflict: Conflict;
}) {
  return (
    <div role="alert" className="mt-3 text-sm">
      {proposal.type === "board-item" ? (
        <p>
          {conflict.code === "board-left-open" ? (
            <Trans>
              This board item changed after it was filed, so it was left open for review on the
              Board.
            </Trans>
          ) : conflict.code === "board-already-closed" ? (
            <Trans>This board item was already closed on the Board.</Trans>
          ) : conflict.code === "board-changed" || !conflict.current ? (
            <Trans>This board item changed after it was filed. Review it on the Board.</Trans>
          ) : (
            conflict.current
          )}
        </p>
      ) : (
        <p>
          <Trans>Later edits overlap this change. Review both versions in History.</Trans>
        </p>
      )}
      {proposal.type === "board-item" ? null : (
        <>
          <p>
            <Trans>Before</Trans>
          </p>
          <pre className="break-words whitespace-pre-wrap">{conflict.before}</pre>
          <p>
            <Trans>Applied</Trans>
          </p>
          <pre className="break-words whitespace-pre-wrap">{conflict.applied}</pre>
          <p>
            <Trans>Current</Trans>
          </p>
          <pre className="break-words whitespace-pre-wrap">{conflict.current}</pre>
        </>
      )}
    </div>
  );
}
function LearningCard({
  proposal,
  botName,
  expanded = false,
  busy,
  change,
  settle,
  conflict,
  onConflict,
}: {
  proposal: LearningProposal;
  botName?: string;
  expanded?: boolean;
  busy: boolean;
  change: (action: () => Promise<unknown>) => Promise<void>;
  settle: (result: LearningActionResult) => void;
  conflict: Conflict | null;
  onConflict: (conflict: Conflict | null) => void;
}) {
  const { t, i18n } = useLingui();
  const [detailsOpen, setDetailsOpen] = useState(expanded);
  useEffect(() => {
    if (expanded) setDetailsOpen(true);
  }, [expanded]);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(proposal.proposedContent ?? "");
  const [settingValue, setSettingValue] = useState(proposal.typedDelta?.value === true);
  const [evidence, setEvidence] = useState<ProposalEvidence | null>(null);
  const blocked = learningApprovalBlock(proposal);
  const pending = proposal.status === "pending";
  return (
    <article
      className="min-w-0 max-w-full break-words rounded-lg border p-3 motion-safe:animate-in motion-safe:fade-in duration-[240ms] ease-[cubic-bezier(0.2,0.7,0.2,1)] motion-reduce:animate-none"
      data-status={proposal.status}
      id={`learning-${proposal.id}`}
    >
      <p className="break-words text-sm font-medium" data-testid="learning-item-title">
        {proposal.operation === "revert-suggestion"
          ? t`Possible regression — review undo`
          : proposal.operation === "consolidation"
            ? t`Proposed consolidation`
            : learningItemTitle(proposal)}
      </p>
      <p className="text-xs text-muted-foreground">
        {proposal.scope.botId
          ? t`Bot: ${botName ?? proposal.scope.botId}`
          : proposal.scope.userId
            ? t`Personal`
            : t`Shared`}
      </p>
      <div className="flex min-h-10 items-center gap-2">
        {pending ? (
          <>
            <Button
              disabled={busy || !!blocked || editing}
              onClick={() => void change(() => rpc.learning.approve({ proposalId: proposal.id }))}
            >
              <Trans>Approve</Trans>
            </Button>
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() =>
                void change(async () => {
                  const result = await rpc.learning.reject({ proposalId: proposal.id });
                  settle(result);
                  onConflict(result.conflict ?? null);
                })
              }
            >
              <Trans>Reject</Trans>
            </Button>
            <Button
              variant="ghost"
              disabled={
                busy ||
                !!blocked ||
                !!proposal.operation ||
                proposal.type === "policy-suggestion" ||
                proposal.type === "board-item"
              }
              onClick={() => setEditing((value) => !value)}
            >
              <Trans>Edit</Trans>
            </Button>
          </>
        ) : proposal.status === "applied" ? (
          <>
            <span className="text-sm">
              <Trans>Applied</Trans>
            </span>
            {proposal.appliedRevisionId || proposal.appliedBoardItem ? (
              <Button
                variant="ghost"
                disabled={busy}
                onClick={() =>
                  void change(async () => {
                    const result = await rpc.learning.revert({ proposalId: proposal.id });
                    settle(result);
                    onConflict(result.conflict ?? null);
                  })
                }
              >
                <Trans>Undo</Trans>
              </Button>
            ) : null}
          </>
        ) : (
          <span className="text-sm">
            {proposal.boardChanged ? (
              <Trans>This board item changed after it was filed. Review it on the Board.</Trans>
            ) : proposal.boardCloseFailed ? (
              i18n._(boardCloseFailedTitle)
            ) : proposal.boardClosing ? (
              <Trans>Closing on the Board.</Trans>
            ) : proposal.status === "reverted" ? (
              t`Undone`
            ) : proposal.status === "rejected" ? (
              t`Rejected`
            ) : proposal.status === "superseded" ? (
              t`Superseded`
            ) : (
              t`Expired`
            )}
          </span>
        )}
      </div>
      {proposal.boardCloseFailed && !proposal.boardChanged ? (
        <p className="text-xs text-muted-foreground">{i18n._(boardCloseTriedBody)}</p>
      ) : null}
      {blocked ? <p className="text-xs text-muted-foreground">{blocked}</p> : null}
      {editing ? (
        <div>
          {proposal.typedDelta ? (
            <Switch
              aria-label={proposal.typedDelta.key}
              checked={settingValue}
              onCheckedChange={setSettingValue}
            />
          ) : (
            <Textarea
              aria-label={t`Suggested content`}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
            />
          )}
          <Button
            disabled={busy}
            onClick={() =>
              void change(async () => {
                await rpc.learning.edit({
                  proposalId: proposal.id,
                  edits: proposal.typedDelta
                    ? { typedDelta: { key: proposal.typedDelta.key, value: settingValue } }
                    : { proposedContent: draft },
                });
                setEditing(false);
              })
            }
          >
            <Trans>Save</Trans>
          </Button>
          <Button variant="ghost" onClick={() => setEditing(false)}>
            <Trans>Cancel</Trans>
          </Button>
        </div>
      ) : null}
      <details
        open={detailsOpen}
        className="mt-2 text-xs"
        onToggle={(event) => setDetailsOpen(event.currentTarget.open)}
      >
        <summary>
          <Trans>Details</Trans>
        </summary>
        {proposal.type === "board-item" && proposal.boardItem ? (
          <div className="max-h-64 space-y-1 overflow-auto py-2">
            <p>
              <Trans>Title</Trans>: {proposal.boardItem.title}
            </p>
            <p>
              <Trans>Description</Trans>: {proposal.boardItem.description}
            </p>
            <p>
              <Trans>Acceptance criteria</Trans>: {proposal.boardItem.acceptanceCriteria}
            </p>
            {proposal.boardItem.labels?.length ? (
              <p>
                <Trans>Labels</Trans>: {proposal.boardItem.labels.join(", ")}
              </p>
            ) : null}
          </div>
        ) : (
          <pre className="max-h-64 min-w-0 max-w-full overflow-auto break-words whitespace-pre-wrap py-2">
            {proposal.diff}
          </pre>
        )}
        <p>{proposal.rationale}</p>
        {proposal.observation ? (
          <LearningObservationView observation={proposal.observation} />
        ) : null}
        {proposal.boardOutcome ? (
          <p>
            {proposal.boardOutcome.outcome === "completed" ? (
              <Trans>This board item was completed.</Trans>
            ) : proposal.boardOutcome.outcome === "closed-other" ? (
              proposal.boardOutcome.closeReason ? (
                <Trans>
                  This board item was closed without being completed:{" "}
                  {proposal.boardOutcome.closeReason}. Review it on the Board.
                </Trans>
              ) : (
                <Trans>
                  This board item was closed without being completed. Review it on the Board.
                </Trans>
              )
            ) : proposal.boardOutcome.outcome === "closed" ? (
              proposal.boardOutcome.closeReason ? (
                <Trans>This board item was closed: {proposal.boardOutcome.closeReason}.</Trans>
              ) : (
                <Trans>This board item was closed.</Trans>
              )
            ) : (
              <Trans>This board item is still open.</Trans>
            )}
          </p>
        ) : null}
        {proposal.confidence ? (
          <p>
            <Trans>model estimate</Trans>: {Math.round(proposal.confidence.value * 100)}%
          </p>
        ) : null}
        <p>
          <Trans>Base revision</Trans>: {proposal.expectedBaseRevision ?? 0}
        </p>
        {proposal.evidenceIds.map((id) => (
          <Button
            key={id}
            variant="ghost"
            disabled={busy}
            onClick={() =>
              void change(async () =>
                setEvidence(
                  await rpc.learning.evidence({ proposalId: proposal.id, evidenceId: id }),
                ),
              )
            }
          >
            <Trans>Evidence</Trans> {id.slice(0, 8)}
          </Button>
        ))}
        {evidence ? (
          <div>
            <p>
              {evidence.sourceClass} · {evidence.runId}
            </p>
            <p>
              {evidence.excerpt ??
                `${evidence.outcome?.category}: ${evidence.outcome?.classification}`}
            </p>
          </div>
        ) : null}
        {proposal.provenance ? (
          <div className="space-y-1">
            <p>
              <Trans>Originating run</Trans>: {proposal.provenance.runId} ·{" "}
              {proposal.provenance.originatingPin?.modelId} ·{" "}
              {proposal.provenance.originatingPin?.effort}
            </p>
            <p>
              <Trans>Reviewer</Trans>: {proposal.provenance.reviewerPin.provider} ·{" "}
              {proposal.provenance.reviewerPin.modelId} · {proposal.provenance.reviewerPin.effort}
            </p>
            <p>
              <Trans>Policy version</Trans>: {proposal.provenance.policyVersion}
            </p>
          </div>
        ) : null}
        {proposal.appliedRevisionId ? (
          <p>
            <Trans>Revision</Trans>: {proposal.appliedRevisionId}
          </p>
        ) : null}
        {proposal.participatingRevisions?.map((r) => (
          <p key={r.documentId}>
            <Trans>Source revision</Trans>: {r.documentId}:{r.revision}
          </p>
        ))}
        {detailsOpen && proposal.documentId && proposal.appliedRevisionId ? (
          <LearningObservations
            documentId={proposal.documentId}
            revision={Number(proposal.appliedRevisionId.split(":").at(-1))}
          />
        ) : null}
      </details>
      {conflict ? <LearningConflict proposal={proposal} conflict={conflict} /> : null}
    </article>
  );
}
