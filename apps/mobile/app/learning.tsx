import type {
  LearningActionResult,
  LearningInsight,
  LearningJourneyEntry,
  LearningProposal,
  ProposalEvidence,
  SpaceLearningConfig,
} from "@ardurbot/contracts";
import {
  boardClosingProposal,
  LearningJourneyEntrySchema,
  learningApprovalBlock,
  learningJourneyLabel,
} from "@ardurbot/contracts";
import { LOCAL_IMPORT_TOOL_NAMES } from "@ardurbot/contracts/local-import";
import { useFocusEffect, useLocalSearchParams } from "expo-router";
import { useCallback, useRef, useState } from "react";
import {
  ActivityIndicator,
  Button,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { rpc } from "../lib/api";
import { mobileTokens } from "../lib/appearance";
import { useI18n } from "../lib/i18n";
import { LearningCurator } from "../lib/LearningCurator";
import { LearningInsights } from "../lib/LearningInsights";
import { LearningObservations, LearningObservationView } from "../lib/LearningObservations";
import {
  actionMessage,
  learningAction,
  learningBeforeAfter,
  loadLearning,
  loadLearningEvidence,
  loadLearningProposal,
  loadLearningSettings,
} from "../lib/learning";
import { loadLearningInsights } from "../lib/learning-insights";
import { native, useThemedStyles } from "../lib/native";

export default function Learning() {
  const { botId } = useLocalSearchParams<{ botId?: string }>();
  return <LearningInbox key={botId} botId={botId} />;
}

function LearningInbox({ botId }: { botId?: string }) {
  const { t } = useI18n();
  const styles = useThemedStyles(createStyles);
  const [timeline, setTimeline] = useState<LearningJourneyEntry[] | null>(null);
  const [selectedRevision, setSelectedRevision] = useState<LearningJourneyEntry | null>(null);
  const [botNames, setBotNames] = useState<Record<string, string>>({});
  const [items, setItems] = useState<LearningProposal[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selected, setSelected] = useState<LearningProposal | null>(null);
  const [counts, setCounts] = useState({ pendingCount: 0, appliedThisWeek: 0 });
  const [settings, setSettings] = useState<SpaceLearningConfig | null>(null);
  const [insights, setInsights] = useState<LearningInsight[]>([]);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [evidence, setEvidence] = useState<ProposalEvidence | null>(null);
  const [conflict, setConflict] =
    useState<Awaited<ReturnType<typeof learningAction>>["conflict"]>();
  const [unread, setUnread] = useState(false);
  const loadRevision = useRef(0);
  const answered = useRef(0);
  const load = useCallback(async () => {
    const revision = ++loadRevision.current;
    const answer = await Promise.all([
      loadLearning(botId),
      loadLearningSettings(),
      selectedId ? loadLearningProposal(selectedId) : null,
      loadLearningInsights(botId).catch(() => []),
    ]).catch(() => null);
    if (!answer) {
      // A failure counts unless a newer request was answered.
      if (revision > answered.current) setUnread(true);
      return;
    }
    if (revision !== loadRevision.current) return;
    answered.current = revision;
    setUnread(false);
    const [inbox, config, proposal, found] = answer;
    setInsights(found);
    setItems(inbox.proposals);
    setSelected(proposal);
    setBotNames(inbox.botNames);
    setCounts(inbox);
    setSettings(config);
  }, [botId, selectedId]);
  useFocusEffect(
    useCallback(() => {
      void load();
      const timer = setInterval(() => {
        if (!busyRef.current) void load();
      }, 15000);
      return () => {
        answered.current = ++loadRevision.current;
        clearInterval(timer);
      };
    }, [load]),
  );
  /** Shows a close that Reject or Undo left running at once; the reload that follows confirms it. */
  function settle(result: LearningActionResult) {
    const proposal = boardClosingProposal(result);
    if (!proposal) return;
    setItems((current) => current.map((row) => (row.id === proposal.id ? proposal : row)));
    setSelected((current) => (current?.id === proposal.id ? proposal : current));
  }
  async function change(action: () => Promise<unknown>) {
    if (busy) return;
    const revision = ++loadRevision.current;
    setBusy(true);
    setError(null);
    try {
      await action();
      if (revision === loadRevision.current) await load();
    } catch (caught) {
      setError(actionMessage(caught, t("Could not update learning. Try again.")));
    } finally {
      setBusy(false);
    }
  }
  const problem = error ?? (unread ? t("Could not load data") : null);
  return (
    <SafeAreaView edges={["bottom"]} style={styles.screen}>
      <ScrollView contentContainerStyle={styles.content}>
        <Text style={styles.title}>{t("What I learned")}</Text>
        {settings && !settings.enabled ? (
          <Text style={styles.secondary}>{t("Learning is off for this space.")}</Text>
        ) : null}
        {settings?.canConfigure ? (
          <Switch
            accessibilityLabel={t("Learning")}
            value={settings.enabled}
            disabled={busy}
            onValueChange={(enabled) =>
              void change(() =>
                rpc("learning/configure", {
                  enabled,
                  consolidationEnabled: settings.consolidationEnabled,
                  reviewerPin: settings.reviewerPin ?? settings.destination,
                  budgets: settings.budgets,
                }),
              )
            }
          />
        ) : null}
        {!settings?.enabled && settings?.canConfigure ? (
          <Text style={styles.secondary}>
            {settings.destination?.modelId
              ? `${settings.destination.provider} · ${settings.destination.modelId} · ${settings.destination.effort}`
              : t("Connect a model")}
          </Text>
        ) : null}
        {settings?.canConfigure ? (
          <View style={styles.actions}>
            <Text style={styles.body}>{t("Show insights")}</Text>
            <Switch
              accessibilityLabel={t("Show insights")}
              value={settings.insightsEnabled}
              disabled={busy}
              onValueChange={(insightsEnabled) =>
                void change(() =>
                  rpc("learning/configure", {
                    enabled: settings.enabled,
                    consolidationEnabled: settings.consolidationEnabled,
                    insightsEnabled,
                    reviewerPin: settings.reviewerPin,
                    budgets: settings.budgets,
                  }),
                )
              }
            />
          </View>
        ) : null}
        {settings?.canConfigure ? (
          <LearningCurator settings={settings} busy={busy} change={change} />
        ) : null}
        <LearningInsights
          insights={insights}
          settings={settings}
          busy={busy}
          change={change}
          styles={styles}
        />
        {counts.pendingCount > 0 ? (
          <Text style={styles.secondary}>
            {counts.pendingCount} {t("suggestions to review")}
          </Text>
        ) : null}
        {counts.appliedThisWeek > 0 ? (
          <Text style={styles.secondary}>
            {t("learned")} {counts.appliedThisWeek} {t("things this week")}
          </Text>
        ) : null}
        {problem ? (
          <View>
            <Text accessibilityRole="alert" style={styles.error}>
              {problem}
            </Text>
            <Button title={t("Retry")} onPress={() => void change(load)} />
          </View>
        ) : null}
        {busy ? <ActivityIndicator /> : null}
        {!items.length && settings ? (
          <Text style={styles.secondary}>{t("Nothing to review.")}</Text>
        ) : null}
        <Button
          title={timeline ? t("Inbox") : t("Timeline")}
          onPress={() =>
            void change(async () => {
              if (timeline) setTimeline(null);
              else
                setTimeline(
                  LearningJourneyEntrySchema.array().parse(
                    await rpc("learning/journey", { botId }),
                  ),
                );
            })
          }
        />
        {timeline
          ? timeline.map((entry) => (
              <View key={entry.id} style={styles.card}>
                <Text style={styles.body}>
                  {entry.importedFrom
                    ? t(
                        entry.action === "import-removed"
                          ? "Removed import from {tool}"
                          : "Imported from {tool}",
                        { tool: LOCAL_IMPORT_TOOL_NAMES[entry.importedFrom] },
                      )
                    : t(learningJourneyLabel(entry.action))}{" "}
                  · {entry.at}
                </Text>
                {entry.proposalId ? (
                  <Button
                    title={t("Proposal")}
                    onPress={() => {
                      setTimeline(null);
                      if (entry.proposalId !== selectedId) {
                        setSelected(null);
                        setEvidence(null);
                        setConflict(undefined);
                      }
                      setSelectedId(entry.proposalId!);
                      setOpen(entry.proposalId!);
                    }}
                  />
                ) : null}
                {entry.revisionId ? (
                  <Button
                    title={`${t("Revision and observations")} ${entry.revisionId}`}
                    onPress={() => setSelectedRevision(entry)}
                  />
                ) : null}
              </View>
            ))
          : null}
        {timeline && selectedRevision?.documentId && selectedRevision.revisionId ? (
          <LearningObservations
            documentId={selectedRevision.documentId}
            revision={Number(selectedRevision.revisionId.split(":").at(-1))}
          />
        ) : null}
        {!timeline &&
          [...(selected ? [selected] : []), ...items.filter((p) => p.id !== selected?.id)].map(
            (proposal) => {
              const blocked = learningApprovalBlock(proposal);
              const diff = learningBeforeAfter(proposal.diff);
              return (
                <View key={proposal.id} style={styles.card}>
                  <Text numberOfLines={1} style={styles.title}>
                    {proposal.operation === "revert-suggestion"
                      ? t("Possible regression — review undo")
                      : proposal.operation === "consolidation"
                        ? t("Proposed consolidation")
                        : proposal.type === "policy-suggestion"
                          ? proposal.rationale
                          : proposal.type === "board-item"
                            ? proposal.boardItem?.title
                            : (proposal.proposedContent
                                ?.split("\n")
                                .find((line) => line.trim() && line !== "---") ??
                              proposal.typedDelta?.key ??
                              proposal.type)}
                  </Text>
                  <Text style={styles.secondary}>
                    {proposal.scope.botId
                      ? `${t("Bot")}: ${botNames[proposal.scope.botId] ?? proposal.scope.botId}`
                      : t("Personal")}
                  </Text>
                  <View style={styles.actions}>
                    {proposal.status === "pending" ? (
                      <>
                        <Button
                          title={t("Approve")}
                          disabled={busy || !!blocked}
                          onPress={() => void change(() => learningAction("approve", proposal.id))}
                        />
                        <Button
                          title={t("Reject")}
                          disabled={busy}
                          onPress={() =>
                            void change(async () => {
                              const result = await learningAction("reject", proposal.id);
                              settle(result);
                              setConflict(result.conflict);
                              setOpen(proposal.id);
                            })
                          }
                        />
                      </>
                    ) : proposal.status === "applied" ? (
                      <>
                        <Text style={styles.body}>{t("Applied")}</Text>
                        {proposal.appliedRevisionId || proposal.appliedBoardItem ? (
                          <Button
                            title={t("Undo")}
                            disabled={busy}
                            onPress={() =>
                              void change(async () => {
                                const result = await learningAction("revert", proposal.id);
                                settle(result);
                                setConflict(result.conflict);
                                setOpen(proposal.id);
                              })
                            }
                          />
                        ) : null}
                      </>
                    ) : (
                      <Text style={styles.secondary}>
                        {proposal.boardChanged
                          ? t("This board item changed after it was filed. Review it on the Board.")
                          : proposal.boardCloseFailed
                            ? t("A board item filed by a bot could not be closed.")
                            : proposal.boardClosing
                              ? t("Closing on the Board.")
                              : proposal.status === "reverted"
                                ? t("Undone")
                                : proposal.status}
                      </Text>
                    )}
                  </View>
                  {proposal.boardCloseFailed && !proposal.boardChanged ? (
                    <Text style={styles.secondary}>
                      {t(
                        "Ardur tried five times. Close it on the Board, or check that this computer is connected.",
                      )}
                    </Text>
                  ) : null}
                  {blocked ? <Text style={styles.secondary}>{t(blocked)}</Text> : null}
                  <Button
                    title={t("Details")}
                    onPress={() => {
                      setOpen(open === proposal.id ? null : proposal.id);
                      setEvidence(null);
                      setConflict(undefined);
                    }}
                  />
                  {open === proposal.id ? (
                    <View>
                      {proposal.type === "board-item" && proposal.boardItem ? (
                        <>
                          <Text style={styles.title}>{t("Title")}</Text>
                          <Text selectable style={styles.body}>
                            {proposal.boardItem.title}
                          </Text>
                          <Text style={styles.title}>{t("Description")}</Text>
                          <Text selectable style={styles.body}>
                            {proposal.boardItem.description}
                          </Text>
                          <Text style={styles.title}>{t("Acceptance criteria")}</Text>
                          <Text selectable style={styles.body}>
                            {proposal.boardItem.acceptanceCriteria}
                          </Text>
                          {proposal.boardItem.labels?.length ? (
                            <>
                              <Text style={styles.title}>{t("Labels")}</Text>
                              <Text selectable style={styles.body}>
                                {proposal.boardItem.labels.join(", ")}
                              </Text>
                            </>
                          ) : null}
                        </>
                      ) : (
                        <>
                          <Text style={styles.title}>{t("Before")}</Text>
                          <Text selectable style={styles.body}>
                            {diff.before}
                          </Text>
                          <Text style={styles.title}>{t("After")}</Text>
                          <Text selectable style={styles.body}>
                            {diff.after}
                          </Text>
                        </>
                      )}
                      <Text style={styles.body}>{proposal.rationale}</Text>
                      {proposal.observation ? (
                        <LearningObservationView observation={proposal.observation} />
                      ) : null}
                      {proposal.boardOutcome ? (
                        <Text style={styles.secondary}>
                          {proposal.boardOutcome.outcome === "completed"
                            ? t("This board item was completed.")
                            : proposal.boardOutcome.outcome === "closed-other"
                              ? proposal.boardOutcome.closeReason
                                ? t(
                                    "This board item was closed without being completed: {reason}. Review it on the Board.",
                                    { reason: proposal.boardOutcome.closeReason },
                                  )
                                : t(
                                    "This board item was closed without being completed. Review it on the Board.",
                                  )
                              : proposal.boardOutcome.outcome === "closed"
                                ? proposal.boardOutcome.closeReason
                                  ? t("This board item was closed: {reason}.", {
                                      reason: proposal.boardOutcome.closeReason,
                                    })
                                  : t("This board item was closed.")
                                : t("This board item is still open.")}
                        </Text>
                      ) : null}
                      {proposal.confidence ? (
                        <Text style={styles.secondary}>
                          {t("model estimate")}: {Math.round(proposal.confidence.value * 100)}%
                        </Text>
                      ) : null}
                      {proposal.provenance ? (
                        <Text style={styles.secondary}>
                          {proposal.provenance.runId} ·{" "}
                          {proposal.provenance.originatingPin?.modelId} ·{" "}
                          {proposal.provenance.reviewerPin.modelId} ·{" "}
                          {proposal.provenance.reviewerPin.effort} ·{" "}
                          {proposal.provenance.policyVersion}
                        </Text>
                      ) : null}
                      {proposal.evidenceIds.map((id) => (
                        <Button
                          key={id}
                          disabled={busy}
                          title={`${t("Evidence")} ${id.slice(0, 8)}`}
                          onPress={() =>
                            void change(async () =>
                              setEvidence(await loadLearningEvidence(proposal.id, id)),
                            )
                          }
                        />
                      ))}
                      {evidence ? (
                        <Text selectable style={styles.body}>
                          {evidence.excerpt ??
                            `${evidence.outcome?.category}: ${evidence.outcome?.classification}`}
                        </Text>
                      ) : null}
                      {proposal.documentId && proposal.appliedRevisionId ? (
                        <LearningObservations
                          documentId={proposal.documentId}
                          revision={Number(proposal.appliedRevisionId.split(":").at(-1))}
                        />
                      ) : null}
                      {proposal.participatingRevisions?.map((r) => (
                        <Text key={r.documentId} style={styles.secondary}>
                          {t("Source revision")}: {r.documentId}:{r.revision}
                        </Text>
                      ))}
                      {conflict ? (
                        <View>
                          <Text style={styles.error}>
                            {proposal.type === "board-item"
                              ? conflict.code === "board-left-open"
                                ? t(
                                    "This board item changed after it was filed, so it was left open for review on the Board.",
                                  )
                                : conflict.code === "board-already-closed"
                                  ? t("This board item was already closed on the Board.")
                                  : conflict.code === "board-changed" || !conflict.current
                                    ? t(
                                        "This board item changed after it was filed. Review it on the Board.",
                                      )
                                    : conflict.current
                              : t(
                                  "Later edits overlap this change. Review both versions in History.",
                                )}
                          </Text>
                          {proposal.type === "board-item" ? null : (
                            <>
                              <Text style={styles.title}>{t("Before")}</Text>
                              <Text selectable style={styles.body}>
                                {conflict.before}
                              </Text>
                              <Text style={styles.title}>{t("Applied")}</Text>
                              <Text selectable style={styles.body}>
                                {conflict.applied}
                              </Text>
                              <Text style={styles.title}>{t("Current")}</Text>
                              <Text selectable style={styles.body}>
                                {conflict.current}
                              </Text>
                            </>
                          )}
                        </View>
                      ) : null}
                    </View>
                  ) : null}
                </View>
              );
            },
          )}
      </ScrollView>
    </SafeAreaView>
  );
}
function createStyles() {
  const tokens = mobileTokens();
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: native.page },
    content: { padding: 16, gap: 12 },
    card: { borderWidth: 1, borderColor: tokens.border, borderRadius: 12, padding: 12, gap: 8 },
    title: { fontSize: 16, fontWeight: "600", color: native.label },
    secondary: { fontSize: 13, color: native.secondaryLabel },
    body: { fontSize: 14, color: native.label },
    error: { color: tokens.destructive },
    actions: { flexDirection: "row", alignItems: "center", minHeight: 44, gap: 8 },
  });
}
