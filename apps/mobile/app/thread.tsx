import { ChatMarkdown } from "@ardurbot/chat-ui/native";
import type {
  AgentSkillCatalogEntry,
  Connection,
  ConnectionCatalogItem,
  MessageBlock,
  Routine,
  TaughtSkill,
  ThreadSendResult,
} from "@ardurbot/contracts";
import {
  COMPUTER_BOOT_FAILED_MESSAGE,
  COMPUTER_NOT_CONNECTED_MESSAGE,
  COMPUTER_STATES,
  COMPUTER_UNREACHABLE_MESSAGE,
  canReactToThreadMessage,
  DISK_FULL_MESSAGE,
  MESSAGE_REACTIONS,
  type MessageReaction,
  MODEL_CONNECTION_LOST_MESSAGE,
  MODEL_UNREACHABLE_MESSAGE,
  parseProviderError,
  RUN_STALLED_MESSAGE,
  runtimeNames,
  runtimePinMessage,
} from "@ardurbot/contracts";
import type {
  ComposerActionId,
  ComposerCommand,
  ComposerDraft,
  ComposerSkill,
} from "@ardurbot/core";
import {
  abortableDelay,
  answerableAskMessageIds,
  applyChiefReceipt,
  attachmentsForThread,
  buildComposerMentionOptions,
  type ComposerMention,
  canReplyTo,
  cloudAgentHttpsUrl,
  composerCommands,
  composerDrafts,
  composerSkills,
  coordinationBlock,
  isApprovalAskBlock,
  isRunTerminalEvent,
  isSecretAskBlock,
  mentionChipKey,
  messageInboundEvent,
  newClientNonce,
  projectMessageReactions,
  RESTART_ACTION_MESSAGE,
  resolveComposerSendPlan,
  selectedAskActionLabel,
  sendAttempt,
  serializeComposerPrompt,
  userVisibleMessages,
  waitsForScreenRequest,
  workingBotsWithoutVisibleActivity,
} from "@ardurbot/core";
import {
  composerGroupRecipientNames,
  queuedGroupRecipientNames,
} from "@ardurbot/core/group-message-recipients";
import * as Clipboard from "expo-clipboard";
import { useFocusEffect, useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import { useHeaderHeight } from "expo-router/react-navigation";
import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ActionSheetIOS,
  ActivityIndicator,
  Alert,
  AppState,
  FlatList,
  Image,
  Linking,
  Modal,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Platform,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  type TextProps,
  View,
} from "react-native";
import { KeyboardAvoidingView, useKeyboardState } from "react-native-keyboard-controller";
import { useReducedMotion } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppConnectCard } from "../components/AppConnectCard";
import { ApprovalPreview } from "../components/ApprovalPreview";
import { AskActions } from "../components/AskActions";
import { BotAvatar } from "../components/bot-avatar";
import { BotRuntimeLabel } from "../components/bot-runtime-label";
import { ChoiceCard } from "../components/ChoiceCard";
import { CompactWorkRecord } from "../components/compact-work-record";
import { ComposerRecipients } from "../components/composer-recipients";
import { MobileRunContext } from "../components/context-section";
import {
  ChiefDispatchLine,
  ChiefResultBubble,
  CoordinationLine,
} from "../components/coordination-line";
import { DispatchStatus } from "../components/DispatchStatus";
import {
  MarkdownArtifactPreview,
  type MarkdownArtifactPreviewTarget,
} from "../components/markdown-artifact-preview";
import { MessageFeedback } from "../components/message-feedback";
import { NativeSymbol } from "../components/native-symbol";
import { PeerMessageReceipt } from "../components/peer-message-receipt";
import { RunEvidence } from "../components/run-evidence";
import {
  applyMobileThreadEvent,
  blockText,
  copyableMobileMessageText,
  currentApiBase,
  isMobileThreadSnapshotEvent,
  loadSessionToken,
  type MobileBot,
  type MobileGroup,
  type MobileMessage,
  type MobileMessagePage,
  type MobileSnapshot,
  mergeMobileSnapshot,
  messagingProviderLabel,
  prependMobileMessagePage,
  rpc,
  selectedSpaceId,
  selectSpace,
  shouldApplyMobileThreadRefresh,
  subscribeThread,
} from "../lib/api";
import { mobileTokens } from "../lib/appearance";
import { type MobileArtifactTarget, openMobileArtifact } from "../lib/artifact-open";
import { confirmDeleteBot } from "../lib/bot-lifecycle";
import type { ChoiceBlock } from "../lib/choice";
import type { ComposerMenuOption } from "../lib/composer-menu";
import { COMPOSER_MENU_OPTIONS } from "../lib/composer-menu";
import { chiefReceiptText } from "../lib/coordination";
import { eventLineDetail, eventLineLabel } from "../lib/event-line";
import { failureCategoryText, runtimeProblemText } from "../lib/failure-categories";
import { cancelFocusPrompt, focusPromptThreadActive } from "../lib/focus-prompt";
import { groupModelNoticeText } from "../lib/group-model-notice";
import { dateLocaleForUi, t, useI18n } from "../lib/i18n";
import { saveLastBotId } from "../lib/last-bot";
import {
  dismissThreadNotifications,
  resumeLiveNotifications,
  setOpenNotificationThread,
} from "../lib/live-notifications";
import { presentMessageActionSheet } from "../lib/message-action-sheet";
import { shouldRenderSpeakerContext } from "../lib/message-context";
import {
  hasVisibleMessagePresentation,
  isCenteredAgentEvent,
  liveReplyTextStreaming,
  messagePresentationSegments,
} from "../lib/message-presentation";
import { native, useMobileTokens, useResolvedAppearance } from "../lib/native";
import { type PickedAttachment, pickDocuments, pickFromLibrary } from "../lib/pick-attachments";
import { threadRefreshDelayMs } from "../lib/refresh";
import { errorMessage } from "../lib/rpc-error";
import {
  antigravityProblemMessage,
  dismissRefusalRun,
  refusalRunDismissed,
  runtimePinRecovery,
  runtimeRefusalActionLabel,
  runtimeRefusalRecovery,
} from "../lib/runtime-pin-recovery";
import {
  type ThreadScrollAction,
  ThreadScrollBehavior,
  type ThreadScrollState,
} from "../lib/thread-scroll";
import { speakText, stopSpeaking } from "../lib/voice";

const ComposerSheet = lazy(() =>
  import("../components/composer-sheet").then((module) => ({ default: module.ComposerSheet })),
);

type PendingAttachment = PickedAttachment & { threadKey: string };
/** This screen is the only one that stores a reply, and stores the whole message. */
const keptReply = (draft: ComposerDraft) => (draft.reply as MobileMessage | undefined) ?? null;
type AskAction = NonNullable<Extract<MessageBlock, { kind: "ask" }>["actions"]>[number];

function formatApprovalAnswer(
  answer: string | undefined,
  actions: AskAction[] | undefined,
  approval: boolean,
  peerHold?: boolean,
  peerEffectBound?: boolean,
): string {
  if (!answer) return t("Answered");
  const selectedAction = actions?.find((action) => action.id === answer);
  const outcome = selectedAction?.outcome;
  if (approval && outcome === "created") return t("Created");
  if (approval && outcome === "cancelled") return t("Cancelled");
  if (peerHold && answer === "expired") return t("Request expired");
  if (peerHold && !peerEffectBound && answer === "allow") return t("Preparation allowed");
  if (approval && answer === "allow") return t("Allowed once");
  if (approval && answer === "always") return t("Always allowed");
  if (approval && answer === "deny") return t("Denied");
  return t("Answered: {answer}", { answer: selectedAskActionLabel(answer, actions) });
}

function formatAttachmentSkip(item: { name: string; reason: string }): string {
  const name = item.name === "camera" ? t("Camera") : item.name;
  if (item.reason === "permission denied") return t("{name} (permission denied)", { name });
  if (item.reason === "over 10 MiB") return t("{name} (over 10 MiB)", { name });
  if (item.reason === "unsupported type") return t("{name} (unsupported type)", { name });
  const maxMatch = /^max (\d+) attachments$/.exec(item.reason);
  if (maxMatch) {
    return t("{name} (max {count} attachments)", { name, count: maxMatch[1] ?? "" });
  }
  return `${name} (${item.reason})`;
}

function isWorkingStatus(status: string | undefined): boolean {
  return (
    status === "queued" ||
    status === "leased" ||
    status === "running" ||
    status === "waiting_input" ||
    status === "waiting_takeover"
  );
}

type NotificationRouteState = "loading" | "ready" | "failed";

/**
 * The refusal categories whose sentence the thread renders from the failure-category
 * table, with the refusing bot's name filled in.
 */
const RUNTIME_REFUSAL_IDS: ReadonlySet<string> = new Set([
  "experimental-off",
  "computer-unsupported",
  "destinations-bot",
  "destinations-space",
]);

export default function ThreadRoute() {
  const tokens = useMobileTokens();
  const { t } = useI18n();
  const router = useRouter();
  const { spaceId, botId, groupId } = useLocalSearchParams<{
    spaceId?: string | string[];
    botId?: string;
    groupId?: string;
  }>();
  const requestedSpaceId = typeof spaceId === "string" && spaceId ? spaceId : null;
  const invalidSpaceId = spaceId !== undefined && requestedSpaceId === null;
  const routeMatchesSelectedSpace =
    requestedSpaceId === null || selectedSpaceId() === requestedSpaceId;
  const [routeState, setRouteState] = useState<NotificationRouteState>(() => {
    if (invalidSpaceId) return "failed";
    return routeMatchesSelectedSpace ? "ready" : "loading";
  });

  useEffect(() => {
    let cancelled = false;
    if (invalidSpaceId) {
      setRouteState("failed");
      return () => {
        cancelled = true;
      };
    }
    if (!requestedSpaceId || selectedSpaceId() === requestedSpaceId) {
      setRouteState("ready");
      return () => {
        cancelled = true;
      };
    }
    setRouteState("loading");
    void selectSpace(requestedSpaceId).then((selected) => {
      if (!cancelled) setRouteState(selected ? "ready" : "failed");
    });
    return () => {
      cancelled = true;
    };
  }, [invalidSpaceId, requestedSpaceId]);

  if (routeState === "ready" && !invalidSpaceId && routeMatchesSelectedSpace) {
    return <Thread key={groupId ? `group:${groupId}` : `bot:${botId}`} />;
  }
  return (
    <View
      style={{
        flex: 1,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: tokens.background,
      }}
    >
      {routeState === "loading" ? (
        <ActivityIndicator color={tokens.foreground} />
      ) : (
        <Pressable accessibilityRole="button" onPress={() => router.replace("/")}>
          <Text style={{ color: tokens.foreground, fontSize: 16 }}>{t("Return to inbox")}</Text>
        </Pressable>
      )}
    </View>
  );
}

function Thread() {
  const colorScheme = useResolvedAppearance();
  const tokens = mobileTokens();
  const [botActionsOpen, setBotActionsOpen] = useState(false);
  const { t } = useI18n();
  const navigation = useNavigation();
  const router = useRouter();
  const headerHeight = useHeaderHeight();
  const insets = useSafeAreaInsets();
  const keyboardVisible = useKeyboardState((state) => state.isVisible);
  const { botId, groupId, name, messageId } = useLocalSearchParams<{
    botId?: string;
    groupId?: string;
    name?: string;
    messageId?: string;
  }>();
  const inGroup = Boolean(groupId);
  const scroll = useRef<FlatList<MobileMessage>>(null);
  const pinnedScroll = useRef<ScrollView>(null);
  const scrollBehavior = useRef(new ThreadScrollBehavior());
  const userDragging = useRef(false);
  const loadingOlderContent = useRef(false);
  const expandedHistoryThread = useRef<string | null>(null);
  const historyEpoch = useRef(0);
  const refreshRevision = useRef(0);
  // The newest refresh whose answer was applied. Overlapping refreshes of one thread are
  // normal while a run streams, so an answer is dropped only when a newer one already landed.
  const appliedRefresh = useRef(0);
  const jumpGeneration = useRef(0);
  const pinnedAroundRef = useRef<{
    botId?: string;
    groupId?: string;
    messageId: string;
    threadId: string;
    messages: readonly MobileMessage[];
    olderCursor: number | null;
  } | null>(null);
  const jumpScrollTarget = useRef<string | null>(null);
  const activeBotId = useRef(botId);
  const activeGroupId = useRef(groupId);
  useLayoutEffect(() => {
    activeBotId.current = botId;
    activeGroupId.current = groupId;
    return () => {
      activeBotId.current = undefined;
      activeGroupId.current = undefined;
    };
  }, [botId, groupId]);
  const routeName = useRef(name);
  routeName.current = name;
  const mentionBotsRefreshGeneration = useRef(0);
  const mentionBotsAppliedGeneration = useRef(0);
  const readVisibleTarget = useRef<string | null>(null);
  const threadKey = groupId ?? botId;
  const [threadScrollState, setThreadScrollState] = useState<ThreadScrollState>(() =>
    scrollBehavior.current.state(),
  );
  useLayoutEffect(() => {
    scrollBehavior.current.openThread(threadKey ?? "");
    expandedHistoryThread.current = null;
    pinnedAroundRef.current = null;
    jumpScrollTarget.current = null;
    loadingOlderContent.current = false;
    setThreadScrollState(scrollBehavior.current.state());
  }, [threadKey]);
  const reducedMotion = useReducedMotion();
  const artifactTarget: MobileArtifactTarget | undefined = groupId
    ? { groupId }
    : botId
      ? { botId }
      : undefined;
  const [snap, setSnap] = useState<MobileSnapshot | null>(null);
  const activeThreadId = useRef<string | undefined>(undefined);
  const [draftKey, setDraftKey] = useState(threadKey ?? "");
  const [keptDraft] = useState(() => composerDrafts.read(draftKey));
  const [draft, setDraft] = useState(keptDraft.text);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [slashQuery, setSlashQuery] = useState<string | null>(null);
  const [composerSheet, setComposerSheet] = useState<"actions" | "connectors" | "routines" | null>(
    null,
  );
  const [skillsOnly, setSkillsOnly] = useState(false);
  const [taughtSkills, setTaughtSkills] = useState<TaughtSkill[]>([]);
  const [agentSkills, setAgentSkills] = useState<AgentSkillCatalogEntry[]>([]);
  const [mentionBots, setMentionBots] = useState<MobileBot[]>([]);
  const [mentionGroups, setMentionGroups] = useState<MobileGroup[]>([]);
  const [mentionRoutines, setMentionRoutines] = useState<Array<Routine & { botName?: string }>>([]);
  const [mentionConnectors, setMentionConnectors] = useState<
    Array<{
      id: string;
      name: string;
      authStatus: "connected" | "needs_auth";
      connectionId?: string;
    }>
  >([]);
  const [selectedMentions, setSelectedMentions] = useState<ComposerMention[]>(keptDraft.mentions);
  const [selectedSkill, setSelectedSkill] = useState<ComposerSkill | null>(keptDraft.skill);
  const [pendingAttachments, setPendingAttachments] = useState<PendingAttachment[]>([]);
  const [chosenReply, setReplyTarget] = useState(keptReply(keptDraft));
  const shownThread = (groupId ? snap?.groupId === groupId : snap?.botId === botId) ? snap : null;
  // A page around an old message lacks the newest messages, so it cannot say that one is gone.
  const wholeThread =
    pinnedAroundRef.current?.threadId === shownThread?.threadId ? null : shownThread;
  const replyTarget = chosenReply && canReplyTo(chosenReply, wholeThread) ? chosenReply : null;
  const [attachmentNotice, setAttachmentNotice] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [markdownPreview, setMarkdownPreview] = useState<MarkdownArtifactPreviewTarget | null>(
    null,
  );
  const reactionView = useMemo(
    () =>
      projectMessageReactions(
        userVisibleMessages(snap?.messages ?? [], { includePeerReceipts: true }).filter((message) =>
          hasVisibleMessagePresentation(message.blocks),
        ),
      ),
    [snap?.messages],
  );
  const visibleMessages = reactionView.visibleMessages;
  const latestMessageId = visibleMessages.at(-1)?.id ?? null;
  const activePendingAttachments = attachmentsForThread(pendingAttachments, threadKey);
  const composerMentionTargets = useMemo(
    () =>
      buildComposerMentionOptions({
        query: "",
        includeEveryone: inGroup,
        currentGroupId: groupId,
        bots: mentionBots.map((bot) => ({
          id: bot.id,
          name: bot.name,
          color: bot.color,
        })),
        groups: mentionGroups.map((group) => ({
          id: group.id,
          name: group.name,
        })),
        routines: mentionRoutines.map((routine) => ({
          id: routine.id,
          name: routine.name,
          crons: routine.crons,
          botId: routine.botId,
          botName: routine.botName,
        })),
        connectors: mentionConnectors,
      }),
    [groupId, inGroup, mentionBots, mentionConnectors, mentionGroups, mentionRoutines],
  );
  const mentionOptions = useMemo(() => {
    if (mentionQuery === null || composerMentionTargets.length === 0) return [];
    const query = mentionQuery.trim().toLowerCase();
    return composerMentionTargets
      .filter((target) => !query || target.name.toLowerCase().startsWith(query))
      .slice(0, 10);
  }, [composerMentionTargets, mentionQuery]);
  const availableSkills = composerSkills(agentSkills, taughtSkills, botId);
  const slashCommands = composerCommands({
    botAvailable: !inGroup,
    query: slashQuery ?? "",
    skills: availableSkills,
    routines: mentionRoutines.filter((routine) => routine.botId === botId),
    skillsOnly,
  });
  useEffect(() => {
    if (!botId) {
      setTaughtSkills([]);
      return;
    }
    let active = true;
    void rpc<TaughtSkill[]>("skills/list", { botId })
      .then((rows) => {
        if (active) setTaughtSkills(rows);
      })
      .catch(() => {
        if (active) setTaughtSkills([]);
      });
    return () => {
      active = false;
    };
  }, [botId, slashQuery !== null]);
  const currentBot = botId ? mentionBots.find((bot) => bot.id === botId) : undefined;
  const displayName = currentBot?.name ?? name;
  const notificationThreadId = snap?.threadId ?? currentBot?.threadId;
  activeThreadId.current = notificationThreadId;
  const currentBotStatus = snap ? snap.run?.status : currentBot?.status;
  const currentBotRetrying = snap?.run?.providerRetryAt != null;
  const hasLiveProgress = visibleMessages.some((message) => message.id.startsWith("progress:"));
  const workingGroupBots = useMemo(() => {
    if (!inGroup) return [];
    const seen = new Set<string>();
    const working = snap?.activeRuns ?? (snap?.run ? [snap.run] : []);
    const bots = working.flatMap((run) => {
      if (!run.botId || seen.has(run.botId) || !isWorkingStatus(run.status)) return [];
      const member = snap?.members?.find((candidate) => candidate.botId === run.botId);
      if (!member) return [];
      seen.add(run.botId);
      return [{ ...member, status: run.status, retrying: run.providerRetryAt != null }];
    });
    return workingBotsWithoutVisibleActivity(bots, visibleMessages);
  }, [inGroup, snap?.activeRuns, snap?.members, snap?.run, visibleMessages]);
  const working = inGroup ? workingGroupBots.length > 0 : isWorkingStatus(currentBotStatus);

  useEffect(() => {
    void rpc<AgentSkillCatalogEntry[]>("agentSkills/list")
      .then(setAgentSkills)
      .catch(() => setAgentSkills([]));
  }, []);

  useEffect(() => {
    setThreadScrollState(scrollBehavior.current.state());
  }, [threadKey]);

  const refreshMentionBots = useCallback(async () => {
    if (!botId && !groupId) return;
    const generation = ++mentionBotsRefreshGeneration.current;
    const targetBotId = botId;
    try {
      const bots = await rpc<MobileBot[]>("bots/list");
      // Apply any successful response that is still the newest applied so far.
      // A later failed refresh must not discard an earlier success.
      if (generation < mentionBotsAppliedGeneration.current) return;
      if (targetBotId !== activeBotId.current) return;
      mentionBotsAppliedGeneration.current = generation;
      setMentionBots(bots);
      if (targetBotId) {
        const next = bots.find((bot) => bot.id === targetBotId);
        // Read the route name from a ref so renaming does not recreate this
        // callback (and restart the SSE subscription that depends on it).
        if (next?.name && next.name !== routeName.current) {
          router.setParams({ name: next.name });
        }
      }
    } catch {
      // Keep the last known roster if refresh fails.
    }
  }, [botId, groupId, router]);

  useEffect(() => {
    void refreshMentionBots();
    void rpc<MobileGroup[]>("groups/list")
      .then(setMentionGroups)
      .catch(() => setMentionGroups([]));
  }, [refreshMentionBots]);

  useEffect(() => {
    if (mentionBots.length === 0) {
      setMentionRoutines([]);
      setMentionConnectors([]);
      return;
    }
    let cancelled = false;
    const botNameById = new Map(mentionBots.map((bot) => [bot.id, bot.name]));
    void Promise.all(
      mentionBots.map((bot) =>
        rpc<Routine[]>("routines/list", { botId: bot.id })
          .then((rows) =>
            rows.map((routine) => ({
              ...routine,
              botName: botNameById.get(bot.id) ?? bot.name,
            })),
          )
          .catch(() => [] as Array<Routine & { botName?: string }>),
      ),
    ).then((lists) => {
      if (!cancelled) setMentionRoutines(lists.flat());
    });
    void Promise.all([
      rpc<Connection[]>("connections/list").catch(() => [] as Connection[]),
      rpc<ConnectionCatalogItem[]>("connections/catalog", {}).catch(
        () => [] as ConnectionCatalogItem[],
      ),
    ]).then(([connections, catalog]) => {
      if (cancelled) return;
      const connected = connections.filter((row) => row.status === "connected");
      const options: Array<{
        id: string;
        name: string;
        authStatus: "connected" | "needs_auth";
        connectionId?: string;
      }> = connected.map((row) => ({
        id: row.id,
        name: row.displayName,
        authStatus: "connected" as const,
        connectionId: row.id,
      }));
      for (const item of catalog) {
        if (item.connected || item.noAuth) continue;
        if (
          connected.some(
            (row) =>
              row.provider.toLowerCase() === item.slug.toLowerCase() ||
              row.displayName.toLowerCase() === item.name.toLowerCase(),
          )
        ) {
          continue;
        }
        options.push({
          id: `catalog:${item.connectorId}:${item.slug}`,
          name: item.name,
          authStatus: "needs_auth",
        });
      }
      setMentionConnectors(options);
    });
    return () => {
      cancelled = true;
    };
  }, [mentionBots]);

  function isCurrentTarget(targetBotId: string | undefined, targetGroupId: string | undefined) {
    return activeBotId.current === targetBotId && activeGroupId.current === targetGroupId;
  }

  useLayoutEffect(() => {
    navigation.setOptions({
      title: displayName || t("Thread"),
      headerTitle: () => (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={!inGroup && botId ? t("Chat settings") : displayName || t("Thread")}
          disabled={inGroup || !botId}
          onPress={() => {
            if (!botId || inGroup) return;
            router.push({ pathname: "/bot-settings", params: { botId } });
          }}
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 10,
            maxWidth: 220,
          }}
        >
          {!inGroup && currentBot ? (
            <BotAvatar
              color={currentBot.color}
              identity={currentBot.id}
              label={currentBot.name}
              size={34}
              status={currentBotStatus}
              muted={!currentBot.notifyOnFinish}
            />
          ) : null}
          <View style={{ flexShrink: 1 }}>
            <Text
              numberOfLines={1}
              style={{ color: tokens.foreground, fontSize: 18, fontWeight: "600" }}
            >
              {displayName || t("Thread")}
            </Text>
            {!inGroup && currentBot ? (
              <BotRuntimeLabel
                bot={currentBot}
                run={snap?.run?.botId === currentBot.id ? snap.run : null}
              />
            ) : null}
            <MobileRunContext
              snapshot={(snap?.contextRun ?? snap?.run)?.contextSnapshot}
              routingRule={(snap?.contextRun ?? snap?.run)?.routingRule}
            />
          </View>
        </Pressable>
      ),
      headerRight: () =>
        inGroup ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("Group settings")}
            hitSlop={8}
            onPress={() =>
              router.push({
                pathname: "/group-settings",
                params: { groupId: groupId ?? "" },
              })
            }
          >
            <NativeSymbol
              ios="gearshape"
              android="settings-outline"
              size={21}
              color={tokens.foreground}
            />
          </Pressable>
        ) : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("Bot actions")}
            hitSlop={8}
            onPress={showBotActions}
          >
            <NativeSymbol
              ios="ellipsis"
              android="ellipsis-horizontal"
              size={21}
              color={tokens.foreground}
            />
          </Pressable>
        ),
    });
  }, [
    botId,
    currentBot,
    currentBotStatus,
    displayName,
    groupId,
    inGroup,
    navigation,
    router,
    t,
    tokens,
    colorScheme,
  ]);

  function leaveBot() {
    router.dismissAll();
    router.replace("/");
  }

  function clearConversation() {
    if (!botId) return;
    setError(null);
    void rpc("threads/clear", { botId })
      .then(() => {
        expandedHistoryThread.current = null;
        pinnedAroundRef.current = null;
        historyEpoch.current += 1;
        setSnap((current) =>
          current ? { ...current, messages: [], olderCursor: null, run: null } : current,
        );
      })
      .catch((err: unknown) => setError(errorMessage(err, t("Could not clear conversation"))));
  }

  const botActions = [
    {
      text: t("Tasks"),
      onPress: () => router.push({ pathname: "/workspace-tasks", params: { botId: botId ?? "" } }),
    },
    {
      text: t("Files"),
      onPress: () => router.push({ pathname: "/ide", params: { botId: botId ?? "" } }),
    },
    {
      text: t("Git changes"),
      onPress: () => router.push({ pathname: "/git-changes", params: { botId: botId ?? "" } }),
    },
    {
      text: t("Chat settings"),
      onPress: () =>
        router.push({
          pathname: "/bot-settings",
          params: { botId: botId ?? "" },
        }),
    },
    {
      text: t("Open computer"),
      onPress: () =>
        router.push({
          pathname: "/computer",
          params: { botId: botId ?? "", name: displayName ?? t("Bot") },
        }),
    },
    {
      text: t("Clear conversation"),
      destructive: true,
      onPress: () =>
        Alert.alert(
          t("Clear conversation?"),
          t(
            "This removes every message and stops current work. The bot, computer, memory, and routines are kept.",
          ),
          [
            { text: t("Cancel"), style: "cancel" },
            { text: t("Clear"), style: "destructive", onPress: clearConversation },
          ],
        ),
    },
    {
      text: t("Archive"),
      onPress: () =>
        void rpc("bots/archive", { botId })
          .then(leaveBot)
          .catch((error) =>
            Alert.alert(t("Could not archive bot"), errorMessage(error, t("Try again."))),
          ),
    },
    {
      text: t("Delete…"),
      destructive: true,
      onPress: () => confirmDeleteBot({ id: botId ?? "", name: displayName || t("Bot") }, leaveBot),
    },
  ];

  function showBotActions() {
    if (!botId) return;
    if (Platform.OS === "ios") {
      ActionSheetIOS.showActionSheetWithOptions(
        {
          title: name || t("Bot"),
          userInterfaceStyle: colorScheme,
          options: [...botActions.map((action) => action.text), t("Cancel")],
          cancelButtonIndex: botActions.length,
          destructiveButtonIndex: botActions.flatMap((action, index) =>
            action.destructive ? [index] : [],
          ),
        },
        (index) => botActions[index]?.onPress(),
      );
      return;
    }
    setBotActionsOpen(true);
  }

  async function refresh(signal?: AbortSignal) {
    if (!botId && !groupId) return;
    const revision = ++refreshRevision.current;
    const targetBotId = botId;
    const targetGroupId = groupId;
    const epoch = historyEpoch.current;
    const next = await rpc<MobileSnapshot>(
      "threads/get",
      targetGroupId ? { groupId: targetGroupId } : { botId: targetBotId! },
      { signal },
    );
    if (
      signal?.aborted ||
      revision <= appliedRefresh.current ||
      !shouldApplyMobileThreadRefresh({
        requestEpoch: epoch,
        currentEpoch: historyEpoch.current,
        targetBotId,
        targetGroupId,
        activeBotId: activeBotId.current,
        activeGroupId: activeGroupId.current,
      })
    )
      return next;
    appliedRefresh.current = revision;
    setSnap((prev) =>
      mergeMobileSnapshot(prev, next, expandedHistoryThread.current === next.threadId),
    );
    return next;
  }

  async function applyMessageJump(target: { botId?: string; groupId?: string; messageId: string }) {
    const threadTarget = target.groupId ? { groupId: target.groupId } : { botId: target.botId! };
    const epoch = historyEpoch.current;
    // A jump replaces the page, so every refresh already in flight is out of date.
    appliedRefresh.current = ++refreshRevision.current;
    jumpGeneration.current += 1;
    const jumpId = jumpGeneration.current;
    const [snap, page] = await Promise.all([
      rpc<MobileSnapshot>("threads/get", threadTarget),
      rpc<MobileMessagePage>("threads/messages", {
        ...threadTarget,
        around: { messageId: target.messageId },
      }),
    ]);
    // The epoch check drops a jump that raced a conversation clear (or a bot switch); the
    // generation check drops an older same-thread jump that finished after a newer one.
    if (epoch !== historyEpoch.current || jumpId !== jumpGeneration.current) return;
    if (target.groupId && activeGroupId.current !== target.groupId) return;
    if (target.botId && activeBotId.current !== target.botId) return;
    const targetInPage = page.messages.some((message) => message.id === target.messageId);
    expandedHistoryThread.current = targetInPage ? page.threadId : null;
    pinnedAroundRef.current = targetInPage
      ? {
          ...threadTarget,
          messageId: target.messageId,
          threadId: page.threadId,
          messages: [...page.messages],
          olderCursor: page.olderCursor,
        }
      : null;
    jumpScrollTarget.current = targetInPage ? target.messageId : null;
    setSnap({
      ...snap,
      messages: targetInPage ? [...page.messages] : snap.messages,
      olderCursor: targetInPage ? page.olderCursor : snap.olderCursor,
    });
  }

  async function loadOlderMessages() {
    if ((!botId && !groupId) || snap?.olderCursor == null || loadingOlder) return;
    loadingOlderContent.current = true;
    setLoadingOlder(true);
    const epoch = historyEpoch.current;
    try {
      const page = await rpc<MobileMessagePage>("threads/messages", {
        ...(groupId ? { groupId } : { botId: botId! }),
        before: snap.olderCursor,
        includePeerReceipts: true,
      });
      if (epoch !== historyEpoch.current) {
        loadingOlderContent.current = false;
        return;
      }
      expandedHistoryThread.current = page.threadId;
      setSnap((prev) => prependMobileMessagePage(prev, page));
    } catch (err) {
      loadingOlderContent.current = false;
      setError(errorMessage(err, t("Could not load earlier messages")));
    } finally {
      setLoadingOlder(false);
    }
  }

  const markReadIfVisible = useCallback(() => {
    if (AppState.currentState !== "active" || !navigation.isFocused()) return;
    const target = groupId ?? botId;
    if (!target || readVisibleTarget.current === target) return;
    readVisibleTarget.current = target;
    if (activeThreadId.current) {
      void dismissThreadNotifications({ threadId: activeThreadId.current }).catch(() => undefined);
    }
    if (groupId) {
      void rpc("threads/markRead", { groupId }).catch(() => {
        if (readVisibleTarget.current === target) readVisibleTarget.current = null;
      });
      return;
    }
    void rpc("threads/markRead", { botId: botId! }).catch(() => {
      if (readVisibleTarget.current === target) readVisibleTarget.current = null;
    });
  }, [botId, groupId, navigation]);

  useEffect(() => {
    if (!notificationThreadId || AppState.currentState !== "active" || !navigation.isFocused())
      return;
    void setOpenNotificationThread({ botId, threadId: notificationThreadId }).catch(
      () => undefined,
    );
    void dismissThreadNotifications({ threadId: notificationThreadId }).catch(() => undefined);
  }, [botId, navigation, notificationThreadId]);

  // Cancel delayed setup only when leaving this bot's thread (unmount or botId
  // change). Blur alone is not leave — settings/computer push must keep the timer.
  useEffect(() => {
    if (!botId) return;
    return () => {
      cancelFocusPrompt(botId);
    };
  }, [botId]);

  // Covers returning from a pushed screen; the AppState listener covers returning from background.
  useFocusEffect(
    useCallback(() => {
      if (botId) {
        focusPromptThreadActive(botId);
        void saveLastBotId(botId).catch(() => undefined);
      } else {
        // Group thread focus: prior bot screen may stay mounted, so clear any delayed setup.
        cancelFocusPrompt();
      }
      if (AppState.currentState === "active" && notificationThreadId) {
        void setOpenNotificationThread({
          botId,
          threadId: notificationThreadId,
        }).catch(() => undefined);
      }
      void refreshMentionBots();
      markReadIfVisible();
      return () => {
        void setOpenNotificationThread(null).catch(() => undefined);
      };
    }, [botId, markReadIfVisible, notificationThreadId, refreshMentionBots]),
  );

  useEffect(() => {
    const appState = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        if (!navigation.isFocused() || !notificationThreadId) return;
        void setOpenNotificationThread({
          botId,
          threadId: notificationThreadId,
        }).catch(() => undefined);
        markReadIfVisible();
        return;
      }
      void setOpenNotificationThread(null).catch(() => undefined);
    });
    return () => appState.remove();
  }, [botId, markReadIfVisible, navigation, notificationThreadId]);

  // The chat keeps trying to load. Once it is there, the failure before is over.
  useEffect(() => setLoadError(null), [snap]);

  useEffect(() => {
    if (!botId && !groupId) return;
    if (!messageId) {
      pinnedAroundRef.current = null;
      jumpScrollTarget.current = null;
    }
    expandedHistoryThread.current = null;
    historyEpoch.current += 1;
    const abort = new AbortController();
    setLoadError(null);
    void (async () => {
      // Pending search jumps load the around-page separately; avoid replacing it with latest.
      const request = messageId
        ? rpc<MobileSnapshot>("threads/get", groupId ? { groupId } : { botId: botId! }, {
            signal: abort.signal,
          })
        : refresh(abort.signal);
      const revision = refreshRevision.current;
      const next = await request.catch((err: Error) => {
        if (!abort.signal.aborted && revision === refreshRevision.current)
          setLoadError(errorMessage(err, t("Could not load this chat.")));
        return null;
      });
      if (abort.signal.aborted) return;
      let cursor = next?.cursor ?? -1;
      let retryMs = 250;
      while (!abort.signal.aborted) {
        try {
          await subscribeThread(
            groupId ? { groupId } : { botId: botId! },
            cursor,
            (event) => {
              if (abort.signal.aborted) return;
              cursor = Math.max(cursor, event.seq ?? -1);
              retryMs = 250;
              if (isMobileThreadSnapshotEvent(event)) {
                if (event.type === "thread.cleared") {
                  expandedHistoryThread.current = null;
                  pinnedAroundRef.current = null;
                  historyEpoch.current += 1;
                }
                setSnap((prev) => applyMobileThreadEvent(prev, event));
              }
              if (
                event.type === "bot.updated" ||
                event.type === "routine.created" ||
                event.type === "routine.updated"
              ) {
                void refreshMentionBots();
              }
              if (event.type === "thread.message.created" && event.payload?.role === "bot") {
                readVisibleTarget.current = null;
                markReadIfVisible();
              }
              if (
                isRunTerminalEvent(event) ||
                (groupId &&
                  event.type === "thread.message.created" &&
                  event.payload?.role === "user")
              ) {
                void refreshMentionBots();
                if (!jumpScrollTarget.current && !expandedHistoryThread.current) {
                  void refresh(abort.signal).catch(() => undefined);
                }
              }
            },
            abort.signal,
          );
        } catch {
          // A full refresh reconciles visible state; the event cursor still resumes without gaps.
        }
        if (abort.signal.aborted) break;
        if (!jumpScrollTarget.current && !expandedHistoryThread.current) {
          await refresh(abort.signal).catch(() => undefined);
        }
        await abortableDelay(retryMs, abort.signal);
        retryMs = Math.min(retryMs * 2, 5_000);
      }
    })();
    return () => {
      abort.abort();
    };
  }, [botId, groupId, markReadIfVisible, refreshMentionBots]);

  useEffect(() => {
    if (!botId && !groupId) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (
        AppState.currentState === "active" &&
        navigation.isFocused() &&
        !jumpScrollTarget.current &&
        !expandedHistoryThread.current
      ) {
        await refresh(abort.signal).catch(() => undefined);
      }
      if (!abort.signal.aborted) {
        timer = setTimeout(() => void tick(), threadRefreshDelayMs(snap?.run?.status));
      }
    };
    timer = setTimeout(() => void tick(), threadRefreshDelayMs(snap?.run?.status));
    return () => {
      abort.abort();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [botId, groupId, navigation, snap?.run?.status]);

  useEffect(() => {
    if ((!botId && !groupId) || !messageId) return;
    let cancelled = false;
    void applyMessageJump(groupId ? { groupId, messageId } : { botId: botId!, messageId }).catch(
      (err) => {
        if (!cancelled) setError(errorMessage(err, t("Could not open message")));
      },
    );
    return () => {
      cancelled = true;
      jumpGeneration.current += 1;
    };
  }, [botId, groupId, messageId]);

  useEffect(() => {
    setPendingAttachments((current) => attachmentsForThread(current, threadKey));
    const kept = composerDrafts.read(threadKey ?? "");
    setDraftKey(threadKey ?? "");
    setDraft(kept.text);
    setSelectedSkill(kept.skill);
    setSelectedMentions(kept.mentions);
    setMentionQuery(null);
    setSlashQuery(null);
    setReplyTarget(keptReply(kept));
    setAttachmentNotice(null);
    setError(null);
  }, [threadKey]);

  function updateDraft(value: string) {
    setDraft(value);
    const match = /(?:^|\s)@([\w-]*)$/.exec(value);
    setMentionQuery(match ? (match[1] ?? "") : null);
    const slashMatch = selectedSkill === null ? /^\/([^\n]*)$/.exec(value) : null;
    setSlashQuery(slashMatch ? (slashMatch[1] ?? "") : null);
  }

  function insertMention(mention: ComposerMention) {
    setDraft((current) => current.replace(/@([\w-]*)$/, ""));
    setMentionQuery(null);
    setSelectedMentions((current) =>
      current.some((selected) => mentionChipKey(selected) === mentionChipKey(mention))
        ? current
        : [...current, mention],
    );
  }

  function insertSkill(skill: ComposerSkill) {
    setSelectedSkill(skill);
    setDraft("");
    setSlashQuery(null);
  }

  function removeLastChip() {
    if (selectedMentions.length > 0) {
      setSelectedMentions((current) => current.slice(0, -1));
      return;
    }
    if (selectedSkill) setSelectedSkill(null);
  }

  function serializeComposerPromptText(): string {
    return serializeComposerPrompt(draft, selectedSkill, selectedMentions);
  }

  async function runSlashAction(action: ComposerActionId, argument?: string) {
    if (action !== "remember") setDraft("");
    setSlashQuery(null);
    if (action === "help" || action === "skills") {
      setSkillsOnly(action === "skills");
      setSlashQuery("");
      return;
    }
    if (action === "new" && botId && !inGroup) {
      try {
        await rpc("threads/restart", { botId });
        // The new chat exists, so a failed load is not a failed start.
        await refresh().catch(() => setError(t("Could not load this chat.")));
      } catch {
        setError(t("Could not start a new chat"));
      }
      return;
    }
    if (action === "stop") {
      await stop();
      return;
    }
    if (action === "remember" && botId && !inGroup) {
      if (!argument?.trim()) {
        setDraft("/remember ");
        return;
      }
      try {
        await rpc("memory/remember", { botId, text: argument.trim(), nonce: newClientNonce() });
        setDraft((current) => (current === draft ? "" : current));
      } catch {
        setDraft((current) => (current === draft ? `/remember ${argument.trim()}` : current));
        setError(t("Could not save memory"));
      }
      return;
    }
    if (action === "routine" && botId) {
      setSkillsOnly(false);
      setComposerSheet("routines");
      return;
    }
    if (action === "model" && botId) {
      router.push({ pathname: "/bot-settings", params: { botId, focus: "model" } });
      return;
    }
    if (action === "chat-settings") {
      if (inGroup && groupId) {
        router.push({ pathname: "/group-settings", params: { groupId } });
      } else if (botId) {
        router.push({ pathname: "/bot-settings", params: { botId } });
      }
      return;
    }
    router.push({
      pathname: "/account",
      params: action === "settings-usage" ? { focus: "usage" } : undefined,
    });
  }

  const canSend =
    Boolean(draft.trim()) ||
    selectedSkill !== null ||
    selectedMentions.length > 0 ||
    activePendingAttachments.length > 0;

  // The words in the field belong to `draftKey` until the effect above has shown the next chat's.
  useEffect(() => {
    composerDrafts.save(draftKey, {
      text: draft,
      skill: selectedSkill,
      mentions: selectedMentions,
      reply: chosenReply,
    });
  }, [draftKey, draft, selectedSkill, selectedMentions, chosenReply]);
  // The same chat can be open twice in the back stack. The screen in front shows the newest words.
  useFocusEffect(
    useCallback(() => {
      const show = (kept: ComposerDraft) => {
        setDraft(kept.text);
        setSelectedSkill(kept.skill);
        setSelectedMentions(kept.mentions);
        setReplyTarget(keptReply(kept));
      };
      show(composerDrafts.read(draftKey));
      return composerDrafts.follow(draftKey, show);
    }, [draftKey]),
  );

  async function send() {
    const memoryNote = /^\/remember\s+([\s\S]+)$/.exec(draft);
    if (!inGroup && memoryNote?.[1]?.trim()) {
      await runSlashAction("remember", memoryNote[1]);
      return;
    }
    const initialBotTarget = botId;
    const initialGroupTarget = groupId;
    if ((!initialBotTarget && !initialGroupTarget) || sending) return;
    const originThreadKey = initialGroupTarget ?? initialBotTarget;
    const attachments = attachmentsForThread(pendingAttachments, originThreadKey);
    const plan = resolveComposerSendPlan({
      text: serializeComposerPromptText(),
      mentions: selectedMentions,
      hasAttachments: attachments.length > 0,
    });
    if (plan.isNoOp) return;
    const reroutedToGroup = Boolean(
      plan.rerouteGroupId && plan.rerouteGroupId !== initialGroupTarget,
    );
    const groupTarget = plan.rerouteGroupId ?? initialGroupTarget;
    const botTarget = reroutedToGroup ? undefined : initialBotTarget;
    const trimmed = plan.trimmed;
    const dropDelayedSetup = () => {
      // Only after successful engagement so a failed upload/send keeps the setup card.
      // Covers group-mention reroute while the bot thread stays mounted underneath.
      if (initialBotTarget) cancelFocusPrompt(initialBotTarget);
    };
    const sendKey = JSON.stringify([
      groupTarget ?? botTarget,
      trimmed,
      plan.mentionPayload,
      attachments.map((attachment) => attachment.id),
      replyTarget?.id,
    ]);
    const originDraftKey = originThreadKey ?? "";
    const failedBefore = composerDrafts.failedSend(originDraftKey);
    const attempt = sendAttempt(failedBefore, sendKey, plan.routineIds);
    const { nonce: clientNonce, routineNonces } = attempt;
    // Emptied now and put back on a failure, so words written meanwhile are never taken away.
    const putBack = composerDrafts.take(originDraftKey, {
      text: draft,
      skill: selectedSkill,
      mentions: selectedMentions,
      reply: replyTarget,
    });
    setMentionQuery(null);
    setSlashQuery(null);
    setSending(true);
    setError(null);
    try {
      if (plan.shouldRunRoutines) {
        await Promise.all(
          plan.routineIds.map((routineId) =>
            rpc("routines/testRun", {
              routineId,
              clientNonce: `routine-mention:${routineNonces[routineId]}:${routineId}`,
            }),
          ),
        );
      }
      const clearOriginComposer = () => {
        composerDrafts.sent(originDraftKey, attempt, failedBefore);
        setPendingAttachments((current) =>
          current.filter((attachment) => !attachments.includes(attachment)),
        );
        if (!isCurrentTarget(initialBotTarget, initialGroupTarget)) return;
        setAttachmentNotice(null);
      };
      if (!plan.shouldSend) {
        dropDelayedSetup();
        clearOriginComposer();
        if (reroutedToGroup && groupTarget) {
          router.push({
            pathname: "/group-thread",
            params: {
              groupId: groupTarget,
              name: plan.rerouteGroupName ?? t("Group"),
            },
          });
          return;
        }
        if (isCurrentTarget(botTarget, groupTarget)) {
          await refresh().catch(() => undefined);
        }
        return;
      }
      const artifactIds: string[] = [];
      for (const pending of attachments) {
        const artifact = await rpc<{ id: string }>("artifacts/create", {
          ...(groupTarget ? { groupId: groupTarget } : { botId: botTarget! }),
          name: pending.name,
          mimeType: pending.mimeType,
          contentBase64: pending.contentBase64,
        });
        artifactIds.push(artifact.id);
      }
      const sent = await rpc<ThreadSendResult>(
        "threads/send",
        groupTarget
          ? {
              groupId: groupTarget,
              clientNonce,
              text: trimmed || undefined,
              mentions: plan.mentionPayload.length ? plan.mentionPayload : undefined,
              artifactIds: artifactIds.length ? artifactIds : undefined,
              replyToMessageId: reroutedToGroup ? undefined : replyTarget?.id,
            }
          : {
              botId: botTarget!,
              clientNonce,
              text: trimmed || undefined,
              mentions: plan.mentionPayload.length ? plan.mentionPayload : undefined,
              artifactIds: artifactIds.length ? artifactIds : undefined,
              replyToMessageId: replyTarget?.id,
            },
      );
      if (isCurrentTarget(botTarget, groupTarget))
        setSnap((current) => applyChiefReceipt(current, sent.receipt));
      dropDelayedSetup();
      void loadSessionToken()
        .then((token) => resumeLiveNotifications(currentApiBase(), token, selectedSpaceId() ?? ""))
        .catch(() => undefined);
      clearOriginComposer();
      if (reroutedToGroup && groupTarget) {
        router.push({
          pathname: "/group-thread",
          params: {
            groupId: groupTarget,
            name: plan.rerouteGroupName ?? t("Group"),
          },
        });
        return;
      }
      // The message is stored; a failed refresh must not report it as unsent.
      if (isCurrentTarget(botTarget, groupTarget)) {
        await refresh().catch(() => undefined);
      }
    } catch (err) {
      putBack(attempt);
      if (reroutedToGroup && groupTarget) {
        setError(errorMessage(err, t("Failed to send message")));
      } else if (isCurrentTarget(botTarget, groupTarget)) {
        setError(errorMessage(err, t("Failed to send message")));
      }
    } finally {
      setSending(false);
    }
  }

  async function stop() {
    const targetBotId = botId;
    const targetGroupId = groupId;
    if ((!targetBotId && !targetGroupId) || sending) return;
    setSending(true);
    setError(null);
    try {
      await rpc(
        "threads/stop",
        targetGroupId ? { groupId: targetGroupId } : { botId: targetBotId! },
      );
    } catch (err) {
      if (isCurrentTarget(targetBotId, targetGroupId)) {
        setError(errorMessage(err, t("Failed to stop work")));
      }
      setSending(false);
      return;
    }
    try {
      await refresh();
    } catch (err) {
      if (isCurrentTarget(targetBotId, targetGroupId)) {
        const detail = errorMessage(err, t("Failed to refresh"));
        setError(
          t("The stop request was sent, but the thread could not refresh: {detail}", { detail }),
        );
      }
    } finally {
      setSending(false);
    }
  }

  const answerMessage = useCallback(
    async (message: MobileMessage, answer: string) => {
      const targetBotId = botId;
      const targetGroupId = groupId;
      if ((!targetBotId && !targetGroupId) || !message.runId) return;
      await rpc("threads/answer", {
        ...(targetGroupId ? { groupId: targetGroupId } : { botId: targetBotId! }),
        runId: message.runId,
        messageId: message.id,
        answer,
      });
      // The answer is sent. A failure reported now would make people answer twice.
      if (isCurrentTarget(targetBotId, targetGroupId)) await refresh().catch(() => undefined);
    },
    [botId, groupId],
  );

  const openBot = useCallback(
    (id: string, botName: string) =>
      router.push({ pathname: "/thread", params: { botId: id, name: botName } }),
    [router],
  );

  // A new object per start, so that the end of an earlier start does not clear a later one.
  const [spoken, setSpoken] = useState<{ id: string } | null>(null);
  const speak = useCallback(
    (message: MobileMessage) => {
      const started = { id: message.id };
      setSpoken(started);
      void speakMessage(message.botId ?? botId ?? snap?.members?.[0]?.botId ?? "", message)
        .catch((err) => Alert.alert(t("Could not speak"), errorMessage(err, t("Try again."))))
        .finally(() => setSpoken((current) => (current === started ? null : current)));
    },
    [botId, snap?.members],
  );
  const stopReading = useCallback(() => {
    stopSpeaking();
    setSpoken(null);
  }, []);
  // Nothing outside this chat can stop the voice, so it ends when the person leaves the chat,
  // also when another chat opens on top and this one stays mounted.
  useFocusEffect(useCallback(() => stopReading, [stopReading, botId, groupId]));

  function selectComposerAction(option: ComposerMenuOption) {
    setComposerSheet(null);
    if (option === "Files") void addAttachments(pickDocuments);
    if (option === "Photos") void addAttachments(pickFromLibrary);
    if (option === "Slash commands") {
      setSkillsOnly(false);
      setSlashQuery("");
    }
    if (option === "Integrations") setComposerSheet("connectors");
  }
  function showAttachMenu() {
    if (Platform.OS === "ios") {
      ActionSheetIOS.showActionSheetWithOptions(
        {
          options: [...COMPOSER_MENU_OPTIONS.map((option) => t(option)), t("Cancel")],
          cancelButtonIndex: COMPOSER_MENU_OPTIONS.length,
          userInterfaceStyle: colorScheme,
        },
        (index) => {
          const option = COMPOSER_MENU_OPTIONS[index];
          if (option) selectComposerAction(option);
        },
      );
    } else setComposerSheet("actions");
  }
  function selectCommand(command: ComposerCommand) {
    if (command.kind === "skill") {
      insertSkill(command.skill);
      return;
    }
    setSlashQuery(null);
    if (command.kind === "routine" && composerSheet === "routines") {
      setComposerSheet(null);
      router.push({ pathname: "/routine", params: { botId, routineId: command.routine.id } });
      return;
    }
    if (command.kind === "routine") {
      setDraft("");
      void rpc("routines/testRun", {
        routineId: command.routine.id,
        clientNonce: newClientNonce(),
      }).catch(() => setError(t("Could not run routine")));
    } else
      void runSlashAction(
        command.action,
        command.action === "remember"
          ? (/^remember\s+([\s\S]+)$/.exec(slashQuery ?? "")?.[1] ?? "")
          : undefined,
      );
  }

  async function addAttachments(
    picker: (existingCount: number) => Promise<{
      attachments: PickedAttachment[];
      skipped: Array<{ name: string; reason: string }>;
    }>,
  ) {
    const targetKey = groupId ?? botId;
    if (!targetKey) return;
    const result = await picker(activePendingAttachments.length);
    if ((groupId ?? botId) !== targetKey) return;
    if (result.attachments.length) {
      setPendingAttachments((current) => [
        ...current,
        ...result.attachments.map((attachment) => ({
          ...attachment,
          threadKey: targetKey,
        })),
      ]);
    }
    setAttachmentNotice(
      result.skipped.some((item) => item.reason.startsWith("max ") || item.reason === "over 10 MiB")
        ? t("Up to 4 files, 10 MB each")
        : result.skipped.length
          ? t("Skipped {items}", {
              items: result.skipped.map((item) => formatAttachmentSkip(item)).join(", "),
            })
          : null,
    );
  }

  const answerableAskIds = useMemo(() => answerableAskMessageIds(snap), [snap]);
  const openComputer = useCallback(
    (computerBotId: string, name: string) =>
      router.push({ pathname: "/computer", params: { botId: computerBotId, name } }),
    [router],
  );
  const failedRunBotId = snap?.run?.runtimeProblem ? (snap.run.botId ?? botId ?? "") : "";
  // Runs whose refusal the reader fixed by saving the setting it named; the banner hides
  // that run's refusal until a newer run event takes its place, the way the web dismisses
  // the composer error after the same save.
  const [dismissedRefusalRunIds, setDismissedRefusalRunIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  // Turn on Experimental saves the bot's setting the way the bot settings screen does; on
  // success the refusal it named leaves until the next run event.
  async function enableExperimental(targetBotId: string) {
    if (!targetBotId) return;
    try {
      await rpc("bots/update", {
        botId: targetBotId,
        runtimeExperimental: true,
      });
    } catch (err) {
      setError(errorMessage(err, t("Could not save changes. Try again.")));
      return;
    }
    const refusedRunId = snap?.run?.id;
    if (refusedRunId)
      setDismissedRefusalRunIds((current) => dismissRefusalRun(current, refusedRunId));
  }
  const pinRecovery = snap?.run?.runtimeProblem
    ? runtimePinRecovery(snap.run.runtimeProblem, failedRunBotId)
    : null;
  const refusalRecovery = snap?.run?.runtimeProblem
    ? runtimeRefusalRecovery(snap.run.runtimeProblem, failedRunBotId)
    : null;
  const refusalBotName =
    snap?.run?.runtimeProblem && RUNTIME_REFUSAL_IDS.has(snap.run.runtimeProblem.reasonId ?? "")
      ? (memberName(snap?.members, snap.run.botId) ?? name ?? t("This bot"))
      : null;
  const failureMessage = snap?.run?.error;
  const failureKind = snap?.run?.runtimeProblem ? undefined : snap?.run?.providerErrorKind;
  const keyRefused = failureKind === "auth";
  const modelBotId = failureKind === "model-unavailable" ? (snap?.run?.botId ?? botId) : null;
  const computerFailed =
    failureMessage === COMPUTER_BOOT_FAILED_MESSAGE ||
    failureMessage === COMPUTER_UNREACHABLE_MESSAGE ||
    failureMessage === COMPUTER_NOT_CONNECTED_MESSAGE;
  const bootBotId = computerFailed ? (snap?.run?.botId ?? botId) : null;
  const retryableError =
    computerFailed ||
    failureMessage === DISK_FULL_MESSAGE ||
    failureMessage === COMPUTER_STATES.error ||
    failureMessage === RUN_STALLED_MESSAGE ||
    failureMessage === MODEL_UNREACHABLE_MESSAGE ||
    failureMessage === MODEL_CONNECTION_LOST_MESSAGE;
  const runError =
    snap?.run?.status === "failed" && !refusalRunDismissed(dismissedRefusalRunIds, snap.run.id)
      ? snap.run.runtimeProblem
        ? refusalBotName
          ? runtimeProblemText(snap.run.runtimeProblem, refusalBotName)
          : pinRecovery?.message &&
              !snap.run.runtimeProblem.actions.includes("retry") &&
              snap.run.runtimeProblem.reasonId !== "signed-out"
            ? snap.run.runtimeProblem.pin.runtimeKind === "antigravity"
              ? `${antigravityProblemMessage(snap.run.runtimeProblem)} ${t(pinRecovery.message)}`
              : t(pinRecovery.message)
            : snap.run.runtimeProblem.pin.runtimeKind !== "pi" ||
                snap.run.runtimeProblem.code !== "pin-credential-missing"
              ? snap.run.runtimeProblem.pin.runtimeKind === "antigravity"
                ? antigravityProblemMessage(snap.run.runtimeProblem)
                : runtimeProblemText(snap.run.runtimeProblem)
              : runtimePinMessage(snap.run.runtimeProblem.pin)
        : retryableError
          ? t(failureMessage)
          : keyRefused
            ? failureCategoryText("provider-auth-failed", { runtime: runtimeNames.pi })
            : failureMessage
              ? parseProviderError(failureMessage, failureKind).message
              : null
      : null;
  const liveMessages = useMemo(() => [...visibleMessages].reverse(), [visibleMessages]);
  const messagesById = useMemo(
    () => new Map((snap?.messages ?? []).map((message) => [message.id, message])),
    [snap?.messages],
  );
  const pinnedTarget = pinnedAroundRef.current;
  const showPinnedPage = Boolean(
    jumpScrollTarget.current ||
      (pinnedTarget &&
        ((pinnedTarget.botId && pinnedTarget.botId === botId) ||
          (pinnedTarget.groupId && pinnedTarget.groupId === groupId))),
  );

  function performScroll(action: ThreadScrollAction) {
    if (!action || showPinnedPage) return;
    scroll.current?.scrollToOffset({
      offset: 0,
      animated: action === "smooth" && !reducedMotion,
    });
  }

  function updateUserScroll(event: NativeSyntheticEvent<NativeScrollEvent>) {
    // Inverted FlatList: contentOffset.y is distance from the latest messages.
    setThreadScrollState(
      scrollBehavior.current.onUserScroll(Math.max(0, event.nativeEvent.contentOffset.y)),
    );
  }

  async function reactToMessage(
    message: MobileMessage,
    reaction: MessageReaction,
    edit?: { reason?: string; retract?: boolean },
  ) {
    const targetBotId = botId;
    const targetGroupId = groupId;
    if (!targetBotId && !targetGroupId) return;
    try {
      await rpc("threads/react", {
        ...(targetGroupId ? { groupId: targetGroupId } : { botId: targetBotId! }),
        messageId: message.id,
        reaction,
        ...edit,
        clientNonce: newClientNonce(),
      });
    } catch (err) {
      if (!isCurrentTarget(targetBotId, targetGroupId)) return;
      setError(errorMessage(err, t("Could not update reaction")));
    }
  }

  function messageActionProps(message: MobileMessage): MessageActionProps {
    const actions = [
      { name: "reply", text: t("Reply"), onPress: () => setReplyTarget(message) },
      ...(canReactToThreadMessage(message)
        ? [
            {
              name: "react",
              text: t("React"),
              onPress: () =>
                presentMessageActionSheet({
                  cancel: t("Cancel"),
                  more: t("More"),
                  colorScheme,
                  actions: MESSAGE_REACTIONS.map((emoji) => ({
                    name: emoji,
                    text: emoji,
                    onPress: () => void reactToMessage(message, emoji),
                  })),
                }),
            },
          ]
        : []),
      ...(message.role === "bot" && blockText(message)
        ? [
            message.id === spoken?.id
              ? { name: "speak", text: t("Stop reading aloud"), onPress: stopReading }
              : { name: "speak", text: t("Speak message"), onPress: () => speak(message) },
          ]
        : []),
      {
        name: "copy",
        text: t("Copy"),
        onPress: () => {
          const text = copyableMobileMessageText(message);
          if (text) void Clipboard.setStringAsync(text).catch(() => undefined);
        },
      },
    ];
    return {
      onLongPress: () =>
        presentMessageActionSheet({
          actions,
          title: message.createdAt
            ? new Date(message.createdAt).toLocaleTimeString(dateLocaleForUi(), {
                hour: "numeric",
                minute: "2-digit",
              })
            : undefined,
          cancel: t("Cancel"),
          more: t("More"),
          colorScheme,
        }),
      accessibilityActions: actions.map((action) => ({ name: action.name, label: action.text })),
      onAccessibilityAction: (event) => {
        actions.find((action) => action.name === event.nativeEvent.actionName)?.onPress();
      },
    };
  }

  function renderMessageRow(message: MobileMessage, options?: { enableJump?: boolean }) {
    const actionProps = messageActionProps(message);
    const messageReactions = reactionView.reactions.get(message.id);
    const activityBotId =
      !inGroup && message.role === "bot" && message.id.startsWith("progress:")
        ? (message.botId ?? botId)
        : undefined;
    const activityBot = activityBotId
      ? (snap?.members?.find((member) => member.botId === activityBotId) ??
        (currentBot?.id === activityBotId ? currentBot : undefined))
      : undefined;
    const activityStatus = activityBotId
      ? ((
          snap?.activeRuns?.find((run) => message.id === `progress:${run.id}`) ??
          snap?.activeRuns?.find((run) => run.botId === activityBotId)
        )?.status ?? (snap?.run?.botId === activityBotId ? snap.run.status : currentBotStatus))
      : undefined;
    return (
      <View
        key={message.id}
        onLayout={
          options?.enableJump
            ? (event) => {
                if (jumpScrollTarget.current !== message.id) return;
                const y = Math.max(0, event.nativeEvent.layout.y - 24);
                requestAnimationFrame(() => {
                  if (jumpScrollTarget.current !== message.id) return;
                  pinnedScroll.current?.scrollTo({ y, animated: true });
                  jumpScrollTarget.current = null;
                });
              }
            : undefined
        }
        style={{
          marginTop: 12,
          width: "100%",
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 8,
          justifyContent: message.role === "user" ? "flex-end" : "flex-start",
        }}
      >
        {activityBotId ? (
          <View style={{ paddingTop: 22 }}>
            <BotAvatar
              color={activityBot?.color ?? tokens.mutedForeground}
              identity={activityBotId}
              label={activityBot?.name}
              size={inGroup ? 20 : 28}
              status={activityStatus}
            />
          </View>
        ) : null}
        <View
          style={{
            width: isCenteredAgentEvent(message) ? "100%" : undefined,
            maxWidth: isCenteredAgentEvent(message) ? "100%" : activityBotId ? undefined : "90%",
            flex: activityBotId ? 1 : undefined,
            flexShrink: 1,
          }}
        >
          <Pressable accessible={false} onLongPress={actionProps.onLongPress}>
            <MessageBubble
              botId={botId ?? snap?.members?.[0]?.botId ?? ""}
              groupId={groupId}
              message={message}
              botName={displayName}
              bots={mentionBots}
              members={snap?.members}
              replyPreview={
                message.replyToMessageId ? messagesById.get(message.replyToMessageId) : undefined
              }
              canAnswer={
                answerableAskIds.has(message.id) ||
                message.blocks.some(
                  (block) => block.kind === "ask" && block.peerHold && block.status === "pending",
                )
              }
              onAnswer={answerMessage}
              onOpenBot={openBot}
              onOpenMemberModelSettings={(botId: string) =>
                router.push({ pathname: "/bot-settings", params: { botId, focus: "model" } })
              }
              onOpenComputer={openComputer}
              onPreviewMarkdown={setMarkdownPreview}
              actionProps={actionProps}
            />
          </Pressable>
          {message.role === "bot" &&
          message.runId &&
          message ===
            visibleMessages.findLast(
              (entry) => entry.role === "bot" && entry.runId === message.runId,
            ) ? (
            <RunEvidence
              runId={message.runId}
              live={message.id.startsWith("progress:")}
              colorScheme={colorScheme}
            />
          ) : null}
          {message.role === "bot" && message.runId && canReactToThreadMessage(message) ? (
            <MessageFeedback
              onFeedback={(reaction, edit) => reactToMessage(message, reaction, edit)}
            />
          ) : null}
          {messageReactions ? (
            <View
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                gap: 4,
                marginTop: 4,
                justifyContent: message.role === "user" ? "flex-end" : "flex-start",
              }}
            >
              {[...messageReactions].map(([emoji, count]) => (
                <Text
                  key={emoji}
                  style={{
                    color: tokens.foreground,
                    backgroundColor: tokens.muted,
                    borderColor: tokens.border,
                    borderWidth: 1,
                    borderRadius: 16,
                    paddingHorizontal: 8,
                    paddingVertical: 2,
                    fontSize: 13,
                  }}
                >
                  {emoji}
                  {count > 1 ? ` ${count}` : ""}
                </Text>
              ))}
            </View>
          ) : null}
        </View>
      </View>
    );
  }

  const activeRuns = snap?.activeRuns ?? (snap?.run ? [snap.run] : []);
  const restarting = activeRuns.some((run) => run.restarting);
  const workingRuns = activeRuns.filter((run) =>
    ["queued", "leased", "running"].includes(run.status),
  );
  const waitingForScreen =
    workingRuns.length > 0 && workingRuns.every((run) => waitsForScreenRequest(run, activeRuns));
  const workingFooter = restarting ? (
    <Text
      accessibilityRole="text"
      style={{ color: tokens.mutedForeground, fontSize: 13, paddingVertical: 12 }}
    >
      {t("Updating — your bots will continue after the update")}
    </Text>
  ) : waitingForScreen ? (
    <Text
      accessibilityRole="text"
      style={{ color: tokens.mutedForeground, fontSize: 13, paddingVertical: 12 }}
    >
      {t("Waiting until you answer the screen request above")}
    </Text>
  ) : !inGroup && currentBot && isWorkingStatus(currentBotStatus) && !hasLiveProgress ? (
    <View
      accessibilityLabel={
        currentBotRetrying
          ? t("Waiting for the model")
          : t("{name} is working", { name: currentBot.name })
      }
      accessibilityRole="text"
      style={{
        flexDirection: "row",
        alignItems: "center",
        minHeight: 40,
        marginTop: 12,
      }}
    >
      <BotAvatar
        color={currentBot.color}
        identity={currentBot.id}
        label={currentBot.name}
        size={28}
        status={currentBotStatus}
      />
    </View>
  ) : inGroup && workingGroupBots.length > 0 ? (
    <View
      accessibilityLabel={
        workingGroupBots.every((bot) => bot.retrying)
          ? t("Waiting for the model")
          : workingGroupBots.every((bot) => bot.status === "queued" && !bot.retrying)
            ? t("Waiting for a free place")
            : workingGroupBots.length === 1
              ? t("{name} is working", { name: workingGroupBots[0]?.name ?? t("Agent") })
              : t("{count} agents working", { count: workingGroupBots.length })
      }
      accessibilityRole="text"
      style={{
        flexDirection: "row",
        alignItems: "center",
        minHeight: 40,
        marginTop: 12,
      }}
    >
      <View style={{ flexDirection: "row", paddingRight: 8 }}>
        {workingGroupBots.map((bot, index) => (
          <View
            key={bot.botId}
            style={{
              marginLeft: index === 0 ? 0 : -8,
              zIndex: workingGroupBots.length - index,
            }}
          >
            <BotAvatar
              color={bot.color}
              identity={bot.botId}
              label={bot.name}
              size={28}
              status={bot.status}
            />
          </View>
        ))}
      </View>
      {workingGroupBots.every((bot) => bot.retrying) ? (
        <Text style={{ color: tokens.mutedForeground, fontSize: 13 }}>
          {t("Waiting for the model")}
        </Text>
      ) : workingGroupBots.every((bot) => bot.status === "queued" && !bot.retrying) ? (
        <Text style={{ color: tokens.mutedForeground, fontSize: 13 }}>
          {t("Waiting for a free place")}
        </Text>
      ) : null}
    </View>
  ) : null;

  const loadEarlierControl =
    snap?.olderCursor != null ? (
      <Pressable
        accessibilityRole="button"
        disabled={loadingOlder}
        onPress={() => void loadOlderMessages()}
        style={{
          alignSelf: "center",
          paddingHorizontal: 12,
          paddingVertical: 10,
        }}
      >
        <Text style={{ color: tokens.mutedForeground, fontSize: 13 }}>
          {loadingOlder ? t("Loading…") : t("Load earlier messages")}
        </Text>
      </Pressable>
    ) : null;

  return (
    <KeyboardAvoidingView
      behavior="height"
      keyboardVerticalOffset={headerHeight}
      style={{ flex: 1, backgroundColor: tokens.background, paddingHorizontal: 20 }}
    >
      <DispatchStatus />
      {(error ?? loadError) ? (
        <Text style={{ color: tokens.mutedForeground, marginTop: 12 }}>{error ?? loadError}</Text>
      ) : null}
      {runError ? (
        <View style={{ marginTop: 12 }}>
          <Text style={{ color: tokens.destructive }}>{runError}</Text>
          {bootBotId ? (
            <Text
              accessibilityRole="button"
              style={{ color: tokens.destructive, marginTop: 8 }}
              onPress={() =>
                router.push({ pathname: "/bot-settings", params: { botId: bootBotId } })
              }
            >
              {t("Open bot settings")}
            </Text>
          ) : null}
          {modelBotId ? (
            <Text
              accessibilityRole="button"
              style={{ color: tokens.destructive, marginTop: 8 }}
              onPress={() =>
                router.push({
                  pathname: "/bot-settings",
                  params: { botId: modelBotId, focus: "model" },
                })
              }
            >
              {t("Change model")}
            </Text>
          ) : null}
          {keyRefused ? (
            <Text
              accessibilityRole="button"
              style={{ color: tokens.destructive, marginTop: 8 }}
              onPress={() => router.push("/models")}
            >
              {t("Open Settings")}
            </Text>
          ) : null}
          {snap?.run &&
          (retryableError ||
            (failureKind && failureKind !== "model-unavailable") ||
            snap.run.runtimeProblem?.actions.includes("retry")) ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("Retry")}
              onPress={() => {
                setDraft(
                  (current) =>
                    current ||
                    t(
                      "Continue the interrupted run from its saved results. Check any uncertain action before repeating it.",
                    ),
                );
                setDismissedRefusalRunIds((current) => new Set([...current, snap.run!.id]));
              }}
            >
              <Text style={{ color: tokens.destructive, marginTop: 8 }}>{t("Retry")}</Text>
            </Pressable>
          ) : null}
          {snap?.run?.runtimeProblem ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 16, marginTop: 8 }}>
              {refusalRecovery && refusalBotName
                ? refusalRecovery.actions.map((action, index) =>
                    action.kind === "enable-experimental" ? (
                      <Text
                        key="enable-experimental"
                        accessibilityRole="button"
                        style={{ color: tokens.destructive }}
                        onPress={() => void enableExperimental(action.botId)}
                      >
                        {t("Turn on Experimental")}
                      </Text>
                    ) : (
                      <Text
                        key={`${action.pathname}:${index}`}
                        accessibilityRole="button"
                        style={{ color: tokens.destructive }}
                        onPress={() => router.push(action)}
                      >
                        {runtimeRefusalActionLabel(action)}
                      </Text>
                    ),
                  )
                : null}
              {snap.run.runtimeProblem.actions.includes("connect") ? (
                <Text
                  accessibilityRole="button"
                  style={{ color: tokens.destructive }}
                  onPress={() => pinRecovery && router.push(pinRecovery.connect)}
                >
                  {t("Connect")}
                </Text>
              ) : null}
              {!(refusalRecovery && refusalBotName) &&
              snap.run.runtimeProblem.actions.includes("change-pin") ? (
                <Text
                  accessibilityRole="button"
                  style={{ color: tokens.destructive }}
                  onPress={() => pinRecovery && router.push(pinRecovery.changePin)}
                >
                  {t(
                    snap.run.runtimeProblem.source?.kind === "group-member"
                      ? "Group settings"
                      : "Change model",
                  )}
                </Text>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}
      <View style={{ flex: 1, position: "relative" }}>
        {showPinnedPage ? (
          <ScrollView
            key={jumpScrollTarget.current ?? pinnedTarget?.messageId ?? threadKey}
            ref={pinnedScroll}
            style={{ flex: 1, marginTop: 8 }}
            maintainVisibleContentPosition={{ minIndexForVisible: 0 }}
          >
            {loadEarlierControl}
            {visibleMessages.map((message) => renderMessageRow(message, { enableJump: true }))}
            {workingFooter}
          </ScrollView>
        ) : (
          <FlatList
            key={threadKey}
            ref={scroll}
            data={liveMessages}
            inverted
            keyExtractor={(message) => message.id}
            extraData={answerableAskIds}
            style={{ flex: 1, marginTop: 8 }}
            maintainVisibleContentPosition={{ minIndexForVisible: 0 }}
            scrollEventThrottle={16}
            onScrollBeginDrag={() => {
              userDragging.current = true;
            }}
            onScroll={(event) => {
              if (userDragging.current) updateUserScroll(event);
            }}
            onScrollEndDrag={(event) => {
              updateUserScroll(event);
              userDragging.current = false;
            }}
            onMomentumScrollEnd={updateUserScroll}
            onLayout={() => performScroll(scrollBehavior.current.onLayout())}
            onContentSizeChange={() => {
              if (loadingOlderContent.current) {
                loadingOlderContent.current = false;
                return;
              }
              const blocked = Boolean(
                jumpScrollTarget.current ||
                  (pinnedAroundRef.current &&
                    ((pinnedAroundRef.current.botId && pinnedAroundRef.current.botId === botId) ||
                      (pinnedAroundRef.current.groupId &&
                        pinnedAroundRef.current.groupId === groupId))) ||
                  expandedHistoryThread.current === snap?.threadId,
              );
              performScroll(scrollBehavior.current.onContentChanged(blocked, latestMessageId));
              setThreadScrollState(scrollBehavior.current.state());
            }}
            ListFooterComponent={loadEarlierControl}
            ListHeaderComponent={workingFooter}
            renderItem={({ item }) => renderMessageRow(item)}
          />
        )}
        {!showPinnedPage && threadScrollState.detached ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              threadScrollState.unread ? t("Jump to latest, new messages") : t("Jump to latest")
            }
            onPress={() => {
              performScroll(scrollBehavior.current.jumpToLatest());
              setThreadScrollState(scrollBehavior.current.state());
            }}
            style={{
              position: "absolute",
              left: "50%",
              marginLeft: -21,
              bottom: 12,
              width: 42,
              height: 42,
              borderRadius: 21,
              borderWidth: 1,
              borderColor: native.fillPressed,
              backgroundColor: native.fill,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <NativeSymbol
              ios="arrow.down"
              android="arrow-down"
              size={18}
              color={tokens.foreground}
            />
            {threadScrollState.unread ? (
              <View
                style={{
                  position: "absolute",
                  top: 3,
                  right: 3,
                  width: 8,
                  height: 8,
                  borderRadius: 4,
                  backgroundColor: tokens.primary,
                }}
              />
            ) : null}
          </Pressable>
        ) : null}
      </View>
      <View style={{ paddingBottom: keyboardVisible ? 12 : Math.max(insets.bottom + 12, 24) }}>
        {replyTarget ? (
          <View
            style={{
              marginTop: 12,
              borderRadius: 14,
              borderWidth: 1,
              borderColor: tokens.border,
              backgroundColor: tokens.card,
              paddingHorizontal: 12,
              paddingVertical: 10,
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
            }}
          >
            <View style={{ flex: 1 }}>
              <Text style={{ color: tokens.mutedForeground, fontSize: 12 }}>
                {t("Replying to")}
              </Text>
              <Text style={{ color: tokens.foreground, fontSize: 13 }} numberOfLines={1}>
                {previewMessageText(replyTarget)}
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("Cancel reply")}
              onPress={() => setReplyTarget(null)}
            >
              <Text style={{ color: tokens.mutedForeground }}>✕</Text>
            </Pressable>
          </View>
        ) : null}
        {attachmentNotice ? (
          <Text style={{ color: tokens.warning, marginTop: 12, fontSize: 13 }}>
            {attachmentNotice}
          </Text>
        ) : null}
        {activePendingAttachments.length ? (
          <View
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              gap: 8,
              marginTop: 12,
            }}
          >
            {activePendingAttachments.map((attachment) => (
              <View
                key={attachment.id}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                  borderRadius: 999,
                  borderWidth: 1,
                  borderColor: tokens.border,
                  backgroundColor: tokens.card,
                  paddingHorizontal: 12,
                  paddingVertical: 8,
                }}
              >
                {attachment.previewUri ? (
                  <Image
                    source={{ uri: attachment.previewUri }}
                    style={{ width: 28, height: 28, borderRadius: 6 }}
                  />
                ) : (
                  <Text style={{ color: tokens.foreground }}>📎</Text>
                )}
                <Text style={{ color: tokens.foreground, maxWidth: 140 }} numberOfLines={1}>
                  {attachment.name}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("Remove {name}", { name: attachment.name })}
                  onPress={() =>
                    setPendingAttachments((current) =>
                      current.filter((item) => item.id !== attachment.id),
                    )
                  }
                >
                  <NativeSymbol
                    ios="xmark"
                    android="close"
                    size={14}
                    color={tokens.mutedForeground}
                  />
                </Pressable>
              </View>
            ))}
          </View>
        ) : null}
        {mentionOptions.length ? (
          <View
            testID="mention-picker"
            style={{
              marginTop: 12,
              borderRadius: 14,
              borderWidth: 1,
              borderColor: tokens.border,
              backgroundColor: tokens.card,
              overflow: "hidden",
            }}
          >
            {mentionOptions.map((mention) => (
              <Pressable
                key={mentionChipKey(mention)}
                accessibilityRole="button"
                accessibilityLabel={t("@{name}", { name: mention.name })}
                onPress={() => insertMention(mention)}
                style={{
                  flexDirection: "row",
                  alignItems: "flex-start",
                  gap: 10,
                  paddingHorizontal: 14,
                  paddingVertical: 10,
                }}
              >
                <MentionOptionIcon mention={mention} />
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={{ color: tokens.foreground, fontSize: 14 }}>@{mention.name}</Text>
                  {mention.subtitle ? (
                    <Text
                      numberOfLines={1}
                      style={{
                        color: tokens.mutedForeground,
                        fontSize: 12.5,
                        marginTop: 2,
                      }}
                    >
                      {mention.subtitle}
                    </Text>
                  ) : null}
                </View>
              </Pressable>
            ))}
          </View>
        ) : null}
        {slashQuery !== null || composerSheet ? (
          <Suspense fallback={null}>
            <ComposerSheet
              mode={slashQuery !== null ? "slash" : composerSheet!}
              query={slashQuery ?? ""}
              onQuery={setSlashQuery}
              commands={slashCommands}
              onCommand={selectCommand}
              onAction={selectComposerAction}
              onSettings={(connectionId) => {
                setComposerSheet(null);
                router.push({ pathname: "/integrations", params: { connectionId } });
              }}
              onClose={() => {
                setSlashQuery(null);
                setComposerSheet(null);
              }}
            />
          </Suspense>
        ) : null}
        {inGroup ? (
          <ComposerRecipients
            names={
              canSend
                ? composerGroupRecipientNames({
                    group: { members: snap?.members ?? [], groupRouting: snap?.groupRouting },
                    draft,
                    skill: selectedSkill,
                    mentions: selectedMentions,
                    replyBotId: replyTarget?.botId,
                  })
                : []
            }
            queued={queuedGroupRecipientNames({
              members: snap?.members ?? [],
              activeRuns: snap?.activeRuns,
            })}
            color={tokens.mutedForeground}
          />
        ) : null}
        <View
          style={{
            flexDirection: "row",
            gap: 8,
            marginTop: 16,
            alignItems: "flex-end",
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("Add files or photos")}
            onPress={showAttachMenu}
            style={{
              width: 44,
              height: 44,
              borderRadius: 22,
              borderWidth: 1,
              borderColor: tokens.border,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <NativeSymbol ios="plus" android="add" size={18} color={tokens.mutedForeground} />
          </Pressable>
          <View
            style={{
              flex: 1,
              flexDirection: "row",
              flexWrap: "wrap",
              alignItems: "center",
              gap: 6,
              backgroundColor: tokens.card,
              borderRadius: 20,
              paddingHorizontal: 10,
              paddingVertical: 8,
              minHeight: 44,
            }}
          >
            {selectedSkill ? (
              <View
                testID="skill-chip"
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  backgroundColor: tokens.muted,
                  borderRadius: 999,
                  paddingHorizontal: 10,
                  paddingVertical: 5,
                  maxWidth: "100%",
                }}
              >
                <NativeSymbol
                  ios="cube"
                  android="cube-outline"
                  size={13}
                  color={tokens.mutedForeground}
                />
                <Text
                  numberOfLines={1}
                  style={{ color: tokens.foreground, fontSize: 13, flexShrink: 1 }}
                >
                  {selectedSkill.name}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("Remove skill {name}", { name: selectedSkill.name })}
                  hitSlop={8}
                  onPress={() => setSelectedSkill(null)}
                >
                  <NativeSymbol
                    ios="xmark"
                    android="close"
                    size={12}
                    color={tokens.mutedForeground}
                  />
                </Pressable>
              </View>
            ) : null}
            {selectedMentions.map((mention) => (
              <View
                key={mentionChipKey(mention)}
                testID="mention-chip"
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  backgroundColor: tokens.muted,
                  borderRadius: 999,
                  paddingHorizontal: 10,
                  paddingVertical: 5,
                  maxWidth: "100%",
                }}
              >
                <MentionChipIcon mention={mention} />
                <Text
                  numberOfLines={1}
                  style={{ color: tokens.foreground, fontSize: 13, flexShrink: 1 }}
                >
                  {mention.name}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("Remove mention {name}", { name: mention.name })}
                  hitSlop={8}
                  onPress={() =>
                    setSelectedMentions((current) =>
                      current.filter(
                        (selected) => mentionChipKey(selected) !== mentionChipKey(mention),
                      ),
                    )
                  }
                >
                  <NativeSymbol
                    ios="xmark"
                    android="close"
                    size={12}
                    color={tokens.mutedForeground}
                  />
                </Pressable>
              </View>
            ))}
            <TextInput
              value={draft}
              onChangeText={updateDraft}
              accessibilityLabel={
                displayName ? t("Message {name}", { name: displayName }) : t("Message")
              }
              onKeyPress={(event) => {
                if (
                  event.nativeEvent.key === "Backspace" &&
                  draft.length === 0 &&
                  (selectedSkill !== null || selectedMentions.length > 0)
                ) {
                  removeLastChip();
                }
              }}
              placeholder={
                selectedSkill || selectedMentions.length
                  ? undefined
                  : displayName
                    ? t("Message {name}", { name: displayName })
                    : t("Message…")
              }
              placeholderTextColor={tokens.mutedForeground}
              keyboardAppearance={colorScheme}
              multiline
              textAlignVertical="center"
              blurOnSubmit={false}
              style={{
                flexGrow: 1,
                flexShrink: 1,
                minWidth: 96,
                color: tokens.foreground,
                paddingVertical: 2,
                maxHeight: 100,
                writingDirection: "auto",
              }}
            />
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("Send")}
            disabled={sending || !canSend}
            onPress={() => void send()}
            style={{
              backgroundColor: tokens.primary,
              borderRadius: 22,
              width: 44,
              height: 44,
              alignItems: "center",
              justifyContent: "center",
              opacity: sending || !canSend ? 0.5 : 1,
            }}
          >
            <NativeSymbol
              ios="arrow.up"
              android="arrow-up"
              size={18}
              color={tokens.primaryForeground}
            />
          </Pressable>
          {working ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("Stop")}
              disabled={sending}
              onPress={() => void stop()}
              style={{
                borderColor: tokens.border,
                borderWidth: 1,
                borderRadius: 22,
                width: 44,
                height: 44,
                alignItems: "center",
                justifyContent: "center",
                opacity: sending ? 0.5 : 1,
              }}
            >
              <NativeSymbol ios="stop.fill" android="stop" size={15} color={tokens.foreground} />
            </Pressable>
          ) : null}
        </View>
      </View>
      <Modal
        visible={botActionsOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setBotActionsOpen(false)}
      >
        <View
          style={{
            flex: 1,
            justifyContent: "center",
            padding: 24,
            backgroundColor: tokens.overlay,
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("Cancel")}
            onPress={() => setBotActionsOpen(false)}
            style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }}
          />
          <View
            accessibilityViewIsModal
            style={{ backgroundColor: tokens.popover, borderRadius: 24, paddingVertical: 12 }}
          >
            {botActions.map((action) => (
              <Pressable
                key={action.text}
                accessibilityRole="button"
                onPress={() => {
                  setBotActionsOpen(false);
                  action.onPress();
                }}
                style={{ minHeight: 56, justifyContent: "center", paddingHorizontal: 24 }}
              >
                <Text
                  style={{
                    color: action.destructive ? tokens.destructive : tokens.popoverForeground,
                    fontSize: 16,
                  }}
                >
                  {action.text}
                </Text>
              </Pressable>
            ))}
          </View>
        </View>
      </Modal>
      {markdownPreview && artifactTarget ? (
        <MarkdownArtifactPreview
          threadTarget={artifactTarget}
          target={markdownPreview}
          onClose={() => setMarkdownPreview(null)}
        />
      ) : null}
    </KeyboardAvoidingView>
  );
}

function MentionOptionIcon({ mention }: { mention: ComposerMention }) {
  const tokens = useMobileTokens();
  if (mention.kind === "routine") {
    return (
      <NativeSymbol ios="clock" android="time-outline" size={16} color={tokens.mutedForeground} />
    );
  }
  if (mention.kind === "connector") {
    return (
      <NativeSymbol
        ios="puzzlepiece.extension"
        android="extension-puzzle-outline"
        size={16}
        color={tokens.mutedForeground}
      />
    );
  }
  if (mention.kind === "group") {
    return (
      <View
        style={{
          width: 16,
          height: 16,
          borderRadius: 8,
          backgroundColor: tokens.muted,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Text style={{ color: tokens.foreground, fontSize: 9 }}>G</Text>
      </View>
    );
  }
  if (mention.kind === "everyone") {
    return (
      <View
        style={{
          width: 16,
          height: 16,
          borderRadius: 8,
          backgroundColor: tokens.muted,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Text style={{ color: tokens.foreground, fontSize: 9 }}>@</Text>
      </View>
    );
  }
  return (
    <View
      style={{
        width: 16,
        height: 16,
        borderRadius: 4,
        backgroundColor: mention.color ?? tokens.mutedForeground,
      }}
    />
  );
}

function MentionChipIcon({ mention }: { mention: ComposerMention }) {
  const tokens = useMobileTokens();
  if (mention.kind === "routine") {
    return (
      <NativeSymbol ios="clock" android="time-outline" size={13} color={tokens.mutedForeground} />
    );
  }
  if (mention.kind === "connector") {
    return (
      <NativeSymbol
        ios="puzzlepiece.extension"
        android="extension-puzzle-outline"
        size={13}
        color={tokens.mutedForeground}
      />
    );
  }
  if (mention.kind === "group" || mention.kind === "everyone") {
    return (
      <View
        style={{
          width: 14,
          height: 14,
          borderRadius: 7,
          backgroundColor: tokens.muted,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Text style={{ color: tokens.foreground, fontSize: 9 }}>
          {mention.kind === "group" ? "G" : "@"}
        </Text>
      </View>
    );
  }
  return (
    <View
      style={{
        width: 14,
        height: 14,
        borderRadius: 4,
        backgroundColor: mention.color ?? tokens.mutedForeground,
      }}
    />
  );
}

function previewMessageText(message: MobileMessage): string {
  const text = message.blocks
    .flatMap((block) => {
      if (block.kind === "channel_message" && block.text) {
        return [
          `${messagingProviderLabel(block.provider, block.transport)} · ${block.fromLabel}: ${block.text}`,
        ];
      }
      return block.kind === "text" && block.text ? [block.text] : [];
    })
    .join(" ")
    .trim();
  if (text) return text;
  if (message.blocks.some((block) => block.kind === "image" || block.kind === "file")) {
    return t("Attachment");
  }
  return t("Message");
}

function memberName(
  members: MobileSnapshot["members"] | undefined,
  botId: string | undefined,
): string | undefined {
  if (!botId || !members) return undefined;
  return members.find((member) => member.botId === botId)?.name;
}

async function speakMessage(botId: string, message: MobileMessage) {
  const text = blockText(message);
  if (!text.trim()) return;
  if (!(await speakText(text, { botId }))) {
    throw new Error(t("Add a voice provider in Voice settings."));
  }
}

type MessageActionProps = Pick<
  TextProps,
  "onLongPress" | "accessibilityActions" | "onAccessibilityAction"
>;

const MessageBubble = memo(function MessageBubble({
  botId,
  botName,
  bots,
  groupId,
  message,
  members,
  replyPreview,
  canAnswer,
  onAnswer,
  onOpenBot,
  onOpenMemberModelSettings,
  onOpenComputer,
  onPreviewMarkdown,
  actionProps,
}: {
  botId: string;
  botName?: string;
  bots: MobileBot[];
  groupId?: string;
  message: MobileMessage;
  members?: MobileSnapshot["members"];
  replyPreview?: MobileMessage;
  canAnswer: boolean;
  onAnswer: (message: MobileMessage, answer: string) => Promise<void>;
  onOpenBot: (botId: string, name: string) => void;
  onOpenMemberModelSettings: (botId: string) => void;
  onOpenComputer: (botId: string, name: string) => void;
  onPreviewMarkdown: (target: MarkdownArtifactPreviewTarget) => void;
  actionProps: MessageActionProps;
}) {
  const colorScheme = useResolvedAppearance();
  const tokens = mobileTokens();
  const { t } = useI18n();
  const [peerExpanded, setPeerExpanded] = useState(false);
  const artifactTarget: MobileArtifactTarget = groupId ? { groupId } : { botId };
  const cardBotId = message.botId ?? botId;
  const appConnectBlocks = message.blocks.filter(
    (block): block is Extract<MessageBlock, { kind: "app_connect" }> =>
      block.kind === "app_connect",
  );
  const choiceBlocks = message.blocks.filter(
    (block): block is ChoiceBlock => block.kind === "choice",
  );
  const ask = message.blocks.find(
    (block): block is Extract<MessageBlock, { kind: "ask" }> =>
      block.kind === "ask" && !isApprovalAskBlock(block) && !block.actions?.length,
  );

  if (ask) {
    return (
      <View style={{ gap: 8, width: "100%" }}>
        <AskBlock
          ask={ask}
          actionProps={actionProps}
          canAnswer={canAnswer}
          onAnswer={(answer) => onAnswer(message, answer)}
        />
        {appConnectBlocks.map((block, index) => (
          <AppConnectCard
            key={`${block.provider}-${index}`}
            botId={cardBotId}
            block={block}
            accessibilityActions={actionProps.accessibilityActions}
            onAccessibilityAction={actionProps.onAccessibilityAction}
          />
        ))}
      </View>
    );
  }

  const handoff = message.blocks.find((block) => block.kind === "handoff");
  const chiefReceipt = message.blocks.find((block) => block.kind === "chief_receipt");
  const chiefResult = message.blocks.find((block) => block.kind === "chief_result");
  if (chiefResult) return <ChiefResultBubble block={chiefResult} actionProps={actionProps} />;
  if (chiefReceipt?.chiefDispatch)
    return (
      <ChiefDispatchLine
        dispatch={chiefReceipt.chiefDispatch}
        detail={chiefReceipt.text}
        actionProps={actionProps}
      />
    );
  if (chiefReceipt)
    return (
      <Text style={{ color: tokens.foreground, fontSize: 15.5 }} accessibilityLiveRegion="polite">
        {chiefReceiptText(chiefReceipt.key, chiefReceipt.memberName)}
      </Text>
    );
  if (handoff) {
    if (handoff.chiefDispatch)
      return (
        <ChiefDispatchLine
          dispatch={handoff.chiefDispatch}
          detail={handoff.text}
          actionProps={actionProps}
        />
      );
    const from = memberName(members, handoff.fromBotId) ?? t("bot");
    const to = memberName(members, handoff.toBotId) ?? t("bot");
    return (
      <AgentEventLabel
        actionProps={actionProps}
        label={t("{from} messaged {to}", { from, to })}
        detail={handoff.text}
        expanded={peerExpanded}
        onToggle={() => setPeerExpanded((expanded) => !expanded)}
      />
    );
  }
  const inboundEvent = messageInboundEvent(message);
  if (inboundEvent)
    return (
      <AgentEventLabel
        actionProps={actionProps}
        label={eventLineLabel(inboundEvent)}
        detail={eventLineDetail(inboundEvent)}
        expanded={peerExpanded}
        onToggle={() => setPeerExpanded((expanded) => !expanded)}
      />
    );
  const screenRequest = message.blocks.find((block) => block.kind === "computer");
  if (screenRequest?.kind === "computer" && canAnswer) {
    return (
      <View
        style={{
          gap: 8,
          borderRadius: 18,
          borderWidth: 1,
          borderColor: tokens.border,
          backgroundColor: tokens.muted,
          paddingHorizontal: 16,
          paddingVertical: 14,
        }}
      >
        <Text style={{ color: tokens.warning, fontSize: 13 }}>{t("Needs you")}</Text>
        <Text style={{ color: tokens.foreground, fontSize: 15 }}>{screenRequest.text}</Text>
        <Pressable
          accessibilityRole="button"
          onPress={() =>
            onOpenComputer(cardBotId, memberName(members, message.botId) ?? botName ?? t("Bot"))
          }
          style={{
            borderRadius: 12,
            borderWidth: 1,
            borderColor: tokens.border,
            paddingHorizontal: 14,
            paddingVertical: 12,
          }}
        >
          <Text style={{ color: tokens.foreground, fontSize: 15, fontWeight: "600" }}>
            {t("Open computer")}
          </Text>
        </Pressable>
      </View>
    );
  }
  const coordination = coordinationBlock(message.blocks);
  if (coordination) {
    return (
      <CoordinationLine
        block={coordination}
        actionProps={actionProps}
        onOpenMemberSettings={onOpenMemberModelSettings}
      />
    );
  }
  const peerMessage = message.blocks.find(
    (
      block,
    ): block is Extract<MessageBlock, { kind: "bot_message_sent" | "bot_message_received" }> =>
      block.kind === "bot_message_sent" || block.kind === "bot_message_received",
  );
  if (peerMessage) {
    if (peerMessage.kind === "bot_message_sent" && peerMessage.chiefDispatch)
      return (
        <ChiefDispatchLine
          dispatch={peerMessage.chiefDispatch}
          detail={peerMessage.text}
          actionProps={actionProps}
        />
      );
    const sent = peerMessage.kind === "bot_message_sent";
    const peerBotId = sent ? peerMessage.toBotId : peerMessage.fromBotId;
    const peerColor =
      bots.find((bot) => bot.id === peerBotId)?.color ??
      members?.find((member) => member.botId === peerBotId)?.color ??
      tokens.mutedForeground;
    return (
      <PeerMessageReceipt
        block={peerMessage}
        color={peerColor}
        recipientName={groupId ? undefined : botName}
        actionProps={actionProps}
        onOpenPeer={onOpenBot}
        botId={cardBotId}
        groupId={groupId ?? undefined}
      />
    );
  }
  const channelMessage = message.blocks.find(
    (block): block is Extract<MessageBlock, { kind: "channel_message" }> =>
      block.kind === "channel_message",
  );
  if (channelMessage) {
    return (
      <Pressable
        {...actionProps}
        style={{ width: "100%", paddingVertical: 4, alignItems: "center" }}
      >
        <Text style={{ color: tokens.mutedForeground, fontSize: 13.5, textAlign: "center" }}>
          {messagingProviderLabel(channelMessage.provider, channelMessage.transport)} ·{" "}
          {channelMessage.fromLabel}: {channelMessage.text}
        </Text>
      </Pressable>
    );
  }
  const special = message.blocks.find(
    (block) =>
      block.kind === "subagent" || block.kind === "child_bot" || block.kind === "cloud_agent",
  );

  if (special?.kind === "subagent") {
    const running = special.status === "running";
    const failed = special.status === "failed";
    return (
      <Pressable
        {...actionProps}
        style={{
          width: "90%",
          borderRadius: 18,
          borderWidth: 1,
          borderColor: tokens.border,
          backgroundColor: tokens.card,
          paddingHorizontal: 16,
          paddingVertical: 14,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <Text style={{ color: tokens.foreground, fontSize: 15, fontWeight: "600" }}>
            {special.name || t("subagent")}
          </Text>
          <Text
            style={{
              color: failed ? tokens.destructive : running ? tokens.warning : tokens.success,
              fontSize: 13,
            }}
          >
            {running
              ? t("Running")
              : special.status === "failed"
                ? t("Failed")
                : special.status === "completed"
                  ? t("Completed")
                  : special.status}
          </Text>
        </View>
        {special.task ? (
          <Text style={{ color: tokens.mutedForeground, marginTop: 8, fontSize: 13.5 }}>
            {special.task}
          </Text>
        ) : null}
        {special.result || special.progress ? (
          <View style={{ marginTop: 8 }}>
            <ChatMarkdown palette={tokens} colorScheme={colorScheme} streaming={running}>
              {special.result || special.progress || ""}
            </ChatMarkdown>
          </View>
        ) : null}
      </Pressable>
    );
  }
  if (special?.kind === "cloud_agent") {
    const title = special.title || t("Cloud agent");
    const statusLabel =
      special.status === "running"
        ? t("running")
        : special.status === "finished"
          ? t("finished")
          : special.status === "cancelled"
            ? t("cancelled")
            : t("failed");
    const running = special.status === "running";
    const failed = special.status === "failed" || special.status === "cancelled";
    const prHref = cloudAgentHttpsUrl(special.prUrl);
    const href = prHref ?? cloudAgentHttpsUrl(special.url);
    return (
      <Pressable
        onPress={() => {
          if (href) Linking.openURL(href).catch(() => undefined);
        }}
        testID="cloud-agent-card"
        accessibilityRole={href ? "link" : "text"}
        accessibilityLabel={`${title}: ${statusLabel}`}
        disabled={!href}
        style={{
          width: "90%",
          borderRadius: 18,
          borderWidth: 1,
          borderColor: tokens.border,
          backgroundColor: tokens.card,
          paddingHorizontal: 16,
          paddingVertical: 14,
        }}
      >
        <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
          <Text style={{ color: tokens.cardForeground, fontSize: 15, fontWeight: "600" }}>
            {title}
          </Text>
          <Text
            style={{
              color: failed ? tokens.destructive : running ? tokens.warning : tokens.success,
              fontSize: 13,
            }}
          >
            {statusLabel}
          </Text>
        </View>
        {prHref ? (
          <Text style={{ color: tokens.mutedForeground, marginTop: 8, fontSize: 14.5 }}>
            {t("Pull request")}
          </Text>
        ) : special.branch ? (
          <Text style={{ color: tokens.mutedForeground, marginTop: 8, fontSize: 13.5 }}>
            {special.branch}
          </Text>
        ) : null}
      </Pressable>
    );
  }
  if (special?.kind === "child_bot") {
    const removed = special.status === "deleted" || special.status === "archived";
    return (
      <Pressable
        {...actionProps}
        accessibilityRole={removed ? undefined : "button"}
        onPress={
          removed ? undefined : () => onOpenBot(special.botId ?? "", special.name ?? t("Bot"))
        }
        style={{
          width: "90%",
          borderRadius: 18,
          borderWidth: 1,
          borderColor: tokens.border,
          backgroundColor: tokens.card,
          paddingHorizontal: 16,
          paddingVertical: 14,
          opacity: removed ? 0.6 : 1,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <Text style={{ color: tokens.foreground, fontSize: 15, fontWeight: "600" }}>
            {special.name || t("Bot")}
          </Text>
          <Text style={{ color: removed ? tokens.destructive : tokens.success, fontSize: 13 }}>
            {special.status === "archived"
              ? t("archived")
              : special.status === "deleted"
                ? t("deleted")
                : t("bot")}
          </Text>
        </View>
        <Text
          style={{
            color: tokens.mutedForeground,
            marginTop: 8,
            fontSize: 14.5,
            lineHeight: 21,
          }}
        >
          {removed
            ? special.status === "archived"
              ? t("Archived. Chat, memory, and files kept.")
              : t("Removed with chat, computer, and memory.")
            : special.title || t("Opened its thread.")}
        </Text>
      </Pressable>
    );
  }
  if (appConnectBlocks.length > 0 && appConnectBlocks.length === message.blocks.length) {
    return (
      <View style={{ gap: 8, width: "100%" }}>
        {appConnectBlocks.map((block, index) => (
          <AppConnectCard
            key={`${block.provider}-${index}`}
            botId={cardBotId}
            block={block}
            accessibilityActions={actionProps.accessibilityActions}
            onAccessibilityAction={actionProps.onAccessibilityAction}
          />
        ))}
      </View>
    );
  }
  const askBlock = message.blocks.find(
    (block) => block.kind === "ask" && Boolean(block.actions?.length),
  );
  if (askBlock?.kind === "ask" && askBlock.actions?.length) {
    return (
      <View style={{ gap: 8, width: "100%" }}>
        <View
          style={{
            width: "90%",
            borderRadius: 18,
            borderWidth: 1,
            borderColor: tokens.border,
            backgroundColor: tokens.card,
            paddingHorizontal: 16,
            paddingVertical: 14,
          }}
        >
          {askBlock.preformatted ? (
            <ApprovalPreview text={askBlock.text} detail={askBlock.detail} />
          ) : null}
          {askBlock.text && !askBlock.preformatted ? (
            <Text
              {...actionProps}
              style={{ color: tokens.foreground, fontSize: 15.5, lineHeight: 23 }}
            >
              {askBlock.text}
            </Text>
          ) : null}
          {askBlock.detail && !askBlock.preformatted ? (
            <Text
              {...(askBlock.text ? {} : actionProps)}
              style={{
                color: tokens.mutedForeground,
                marginTop: askBlock.text ? 8 : 0,
                fontSize: 12.5,
                fontFamily: "Menlo",
                lineHeight: 20,
              }}
            >
              {askBlock.detail}
            </Text>
          ) : null}
          {askBlock.status === "answered" ? (
            <Text
              {...actionProps}
              style={{
                color:
                  isApprovalAskBlock(askBlock) &&
                  (askBlock.answer === "deny" ||
                    askBlock.answer === "expired" ||
                    askBlock.actions?.find((action) => action.id === askBlock.answer)?.outcome ===
                      "cancelled")
                    ? tokens.mutedForeground
                    : tokens.success,
                marginTop: 12,
                fontSize: 13.5,
                fontWeight: "600",
              }}
            >
              {formatApprovalAnswer(
                askBlock.answer,
                askBlock.actions,
                isApprovalAskBlock(askBlock),
                askBlock.peerHold,
                askBlock.peerEffectBound,
              )}
            </Text>
          ) : canAnswer && onAnswer ? (
            <AskActions
              actions={askBlock.actions}
              peerHold={askBlock.peerHold}
              peerEffectBound={askBlock.peerEffectBound}
              accessibilityActions={actionProps.accessibilityActions}
              onAccessibilityAction={actionProps.onAccessibilityAction}
              onAnswer={(answer) => onAnswer(message, answer)}
            />
          ) : (
            <Text
              {...actionProps}
              style={{ color: tokens.mutedForeground, marginTop: 12, fontSize: 13.5 }}
            >
              {t("No longer active")}
            </Text>
          )}
        </View>
        {appConnectBlocks.map((block, index) => (
          <AppConnectCard
            key={`${block.provider}-${index}`}
            botId={cardBotId}
            block={block}
            accessibilityActions={actionProps.accessibilityActions}
            onAccessibilityAction={actionProps.onAccessibilityAction}
          />
        ))}
      </View>
    );
  }
  const attachments = message.blocks.filter(
    (block) => block.kind === "image" || block.kind === "file",
  );
  const caption = message.blocks
    .flatMap((block) => {
      if (block.kind === "channel_message" && block.text) {
        return [
          `${messagingProviderLabel(block.provider, block.transport)} · ${block.fromLabel}: ${block.text}`,
        ];
      }
      return block.kind === "text" && block.text ? [block.text] : [];
    })
    .join("\n");
  if (attachments.length > 0) {
    const speaker =
      message.role === "bot" ? (memberName(members, message.botId) ?? botName) : undefined;
    return (
      <View
        style={{
          maxWidth: "100%",
          borderRadius: 20,
          borderWidth: 1,
          borderColor: tokens.border,
          backgroundColor: message.role === "user" ? tokens.secondary : tokens.muted,
          paddingHorizontal: 14,
          paddingVertical: 12,
          gap: 8,
        }}
      >
        {speaker ? (
          <Text style={{ color: tokens.mutedForeground, fontSize: 12.5, fontWeight: "600" }}>
            {speaker}
          </Text>
        ) : null}
        {replyPreview || (message.replyToMessageId && message.replyQuote) ? (
          <Text
            style={{
              color: message.role === "user" ? tokens.secondaryForeground : tokens.mutedForeground,
              fontSize: 12.5,
            }}
            numberOfLines={2}
          >
            {message.replyQuote
              ? `“${message.replyQuote}”`
              : replyPreview
                ? previewMessageText(replyPreview)
                : ""}
          </Text>
        ) : null}
        {caption ? (
          <Text
            style={{
              color: message.role === "user" ? tokens.secondaryForeground : tokens.foreground,
              fontSize: 15,
            }}
          >
            {caption}
          </Text>
        ) : null}
        {attachments.map((attachment, index) =>
          attachment.kind === "image" ? (
            <Pressable
              {...actionProps}
              key={`${attachment.artifactId ?? attachment.name ?? "image"}-${index}`}
              accessibilityRole={attachment.artifactId ? "button" : undefined}
              onPress={() =>
                attachment.artifactId
                  ? void openMobileArtifact(
                      artifactTarget,
                      attachment.artifactId,
                      attachment.name ?? t("Image"),
                      attachment.mimeType ?? "image/png",
                    ).catch((err) =>
                      Alert.alert(t("Could not open image"), errorMessage(err, t("Try again."))),
                    )
                  : undefined
              }
            >
              <Text
                style={{
                  color: message.role === "user" ? tokens.secondaryForeground : tokens.foreground,
                  fontSize: 15,
                }}
              >
                🖼 {attachment.name ?? t("Image")}
              </Text>
            </Pressable>
          ) : (
            <Pressable
              {...actionProps}
              key={`${attachment.artifactId ?? attachment.name ?? "file"}-${index}`}
              accessibilityRole={attachment.artifactId ? "button" : undefined}
              onPress={() =>
                attachment.artifactId
                  ? attachment.mimeType === "text/markdown"
                    ? onPreviewMarkdown({
                        artifactId: attachment.artifactId,
                        name: attachment.name ?? t("Markdown file"),
                        mimeType: attachment.mimeType,
                      })
                    : void openMobileArtifact(
                        artifactTarget,
                        attachment.artifactId,
                        attachment.name ?? t("File"),
                        attachment.mimeType ?? "text/plain",
                      ).catch((err) =>
                        Alert.alert(t("Could not open file"), errorMessage(err, t("Try again."))),
                      )
                  : undefined
              }
            >
              <Text
                style={{
                  color: message.role === "user" ? tokens.secondaryForeground : tokens.foreground,
                  fontSize: 15,
                }}
              >
                📎 {attachment.name ?? t("File")}
              </Text>
              {attachment.size ? (
                <Text
                  style={{
                    color:
                      message.role === "user" ? tokens.secondaryForeground : tokens.mutedForeground,
                    marginTop: 4,
                    fontSize: 13,
                  }}
                >
                  {attachment.mimeType ?? "file"} · {attachment.size} bytes
                </Text>
              ) : null}
            </Pressable>
          ),
        )}
        {appConnectBlocks.map((block, index) => (
          <AppConnectCard
            key={`${block.provider}-${index}`}
            botId={cardBotId}
            block={block}
            accessibilityActions={actionProps.accessibilityActions}
            onAccessibilityAction={actionProps.onAccessibilityAction}
          />
        ))}
      </View>
    );
  }
  const segments = messagePresentationSegments(message.blocks);
  const speaker =
    message.role === "bot" ? (memberName(members, message.botId) ?? botName) : undefined;
  const firstContent = segments.findIndex((segment) => segment.kind === "content");
  // Only a group row with no reply bubble needs its own header; otherwise the bubble names the bot.
  const showContext = firstContent === -1 && shouldRenderSpeakerContext(message, members);
  const contextBot =
    showContext && message.botId ? bots.find((b) => b.id === message.botId) : undefined;

  return (
    <View style={{ gap: 8, width: "100%" }}>
      {showContext && speaker ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, marginBottom: -4 }}>
          <BotAvatar
            color={contextBot?.color ?? tokens.mutedForeground}
            identity={message.botId}
            size={22}
          />
          <Text
            style={{
              color: contextBot?.color ?? tokens.mutedForeground,
              fontSize: 13,
              fontWeight: "600",
            }}
          >
            {speaker}
          </Text>
        </View>
      ) : null}
      <CompactWorkRecord blocks={message.blocks} live={message.id.startsWith("progress:")} />
      {segments.map((segment, index) => (
        <MessageTextCard
          key={`${message.id}-content-${index}`}
          message={{ ...message, blocks: segment.blocks }}
          speaker={index === firstContent ? speaker : undefined}
          replyPreview={index === firstContent ? replyPreview : undefined}
          actionProps={actionProps}
        />
      ))}
      {choiceBlocks.map((block, index) => (
        <ChoiceCard
          key={`choice-${index}`}
          botId={cardBotId}
          block={block}
          accessibilityActions={actionProps.accessibilityActions}
          onAccessibilityAction={actionProps.onAccessibilityAction}
        />
      ))}
      {appConnectBlocks.map((block, index) => (
        <AppConnectCard
          key={`${block.provider}-${index}`}
          botId={cardBotId}
          block={block}
          accessibilityActions={actionProps.accessibilityActions}
          onAccessibilityAction={actionProps.onAccessibilityAction}
        />
      ))}
    </View>
  );
});

function MessageTextCard({
  message,
  speaker,
  replyPreview,
  actionProps,
}: {
  message: MobileMessage;
  speaker?: string;
  replyPreview?: MobileMessage;
  actionProps: MessageActionProps;
}) {
  const colorScheme = useResolvedAppearance();
  const tokens = mobileTokens();
  useI18n();
  const contentText = blockText(message, groupModelNoticeText);
  if (!contentText) return null;
  return (
    <Pressable
      {...actionProps}
      style={{
        flexShrink: 1,
        minWidth: 0,
        maxWidth: "100%",
        backgroundColor: message.role === "user" ? tokens.secondary : tokens.muted,
        padding: 12,
        borderRadius: 20,
      }}
    >
      {speaker ? (
        <Text
          style={{
            color: tokens.mutedForeground,
            fontSize: 12.5,
            fontWeight: "600",
            marginBottom: 4,
          }}
        >
          {speaker}
        </Text>
      ) : null}
      {replyPreview || (message.replyToMessageId && message.replyQuote) ? (
        <Text
          style={{
            color: message.role === "user" ? tokens.secondaryForeground : tokens.mutedForeground,
            fontSize: 12.5,
            marginBottom: 6,
          }}
          numberOfLines={2}
        >
          {message.replyQuote
            ? `“${message.replyQuote}”`
            : replyPreview
              ? previewMessageText(replyPreview)
              : ""}
        </Text>
      ) : null}
      {message.role === "user" ? (
        <Text style={{ color: tokens.secondaryForeground, fontSize: 15.5, lineHeight: 23 }}>
          {contentText}
        </Text>
      ) : (
        <ChatMarkdown
          palette={tokens}
          colorScheme={colorScheme}
          streaming={message.id.startsWith("progress:")}
          cursor={liveReplyTextStreaming(message.blocks)}
        >
          {contentText}
        </ChatMarkdown>
      )}
    </Pressable>
  );
}

function AskBlock({
  ask,
  canAnswer,
  onAnswer,
  actionProps,
}: {
  ask: Extract<MobileMessage["blocks"][number], { kind: "ask" }>;
  canAnswer: boolean;
  onAnswer: (answer: string) => Promise<void>;
  actionProps: MessageActionProps;
}) {
  const tokens = useMobileTokens();
  const { t } = useI18n();
  const [answer, setAnswer] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const answered = ask.status === "answered";
  const secretInput = isSecretAskBlock(ask);
  const secretLabel =
    ask.purpose === "password"
      ? t("Password")
      : ask.purpose === "api_key"
        ? t("API key")
        : t("Code");
  const submitLabel = secretInput ? t("Save") : t("Send answer");
  const submittingLabel = secretInput ? t("Saving…") : t("Sending…");

  async function submit() {
    if (submitting) return;
    if (secretInput ? answer.length === 0 : !answer.trim()) return;
    const submitValue = secretInput ? answer : answer.trim();
    setSubmitting(true);
    setError(null);
    if (secretInput) setAnswer("");
    try {
      await onAnswer(submitValue);
    } catch (cause) {
      setError(
        secretInput ? t("Could not send answer") : errorMessage(cause, t("Could not send answer")),
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <View
      style={{
        width: "90%",
        borderRadius: 18,
        borderWidth: 1,
        borderColor: tokens.border,
        backgroundColor: tokens.card,
        paddingHorizontal: 16,
        paddingVertical: 14,
        gap: 10,
      }}
    >
      <Text
        {...actionProps}
        style={{ color: tokens.foreground, fontSize: 15.5, fontWeight: "600" }}
      >
        {ask.text === RESTART_ACTION_MESSAGE
          ? t("This action may already have happened. Check its outcome before trying again.")
          : ask.text}
      </Text>
      {secretInput && ask.credential ? (
        <Text style={{ color: tokens.mutedForeground, fontSize: 13.5 }}>
          {ask.credential.origin}
        </Text>
      ) : null}
      {ask.detail && !secretInput ? (
        <Text style={{ color: tokens.mutedForeground, fontSize: 13.5 }}>{ask.detail}</Text>
      ) : null}
      {answered ? (
        <Text style={{ color: tokens.success, fontSize: 14 }}>
          {secretInput ? t("Saved") : t("Answered: {answer}", { answer: ask.answer ?? t("Done") })}
        </Text>
      ) : canAnswer ? (
        <>
          <TextInput
            accessibilityLabel={secretInput ? secretLabel : t("Answer")}
            value={answer}
            onChangeText={setAnswer}
            placeholder={secretInput ? secretLabel : t("Type your answer")}
            placeholderTextColor={tokens.mutedForeground}
            secureTextEntry={secretInput}
            autoComplete="off"
            autoCorrect={secretInput ? false : undefined}
            autoCapitalize={secretInput ? "none" : "sentences"}
            editable={!submitting}
            onSubmitEditing={() => void submit()}
            style={{
              minHeight: 42,
              borderRadius: 12,
              borderWidth: 1,
              borderColor: tokens.border,
              color: tokens.foreground,
              paddingHorizontal: 12,
              paddingVertical: 9,
            }}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={submitLabel}
            disabled={(secretInput ? answer.length === 0 : !answer.trim()) || submitting}
            onPress={() => void submit()}
            style={{
              alignSelf: "flex-end",
              borderRadius: 999,
              backgroundColor: tokens.foreground,
              opacity: (secretInput ? answer.length === 0 : !answer.trim()) || submitting ? 0.5 : 1,
              paddingHorizontal: 16,
              paddingVertical: 9,
            }}
          >
            <Text style={{ color: tokens.primaryForeground, fontWeight: "600" }}>
              {submitting ? submittingLabel : submitLabel}
            </Text>
          </Pressable>
        </>
      ) : (
        <Text style={{ color: tokens.mutedForeground, fontSize: 13.5 }}>
          {t("Waiting for this bot’s response.")}
        </Text>
      )}
      {error ? <Text style={{ color: tokens.destructive, fontSize: 13 }}>{error}</Text> : null}
    </View>
  );
}

function AgentEventLabel({
  label,
  detail,
  expanded,
  onToggle,
  actionProps,
}: {
  label: string;
  detail?: string;
  expanded: boolean;
  onToggle: () => void;
  actionProps: MessageActionProps;
}) {
  const colorScheme = useResolvedAppearance();
  const tokens = mobileTokens();
  const { t } = useI18n();
  return (
    <Pressable
      {...actionProps}
      onPress={onToggle}
      accessibilityRole="button"
      accessibilityLabel={expanded ? t("Hide {label}", { label }) : t("Show {label}", { label })}
      style={{ width: "100%", paddingVertical: 4, alignItems: "center" }}
    >
      <Text style={{ color: tokens.mutedForeground, fontSize: 13.5, textAlign: "center" }}>
        ↔ {label}
      </Text>
      {expanded && detail ? (
        <View
          style={{
            width: "100%",
            marginTop: 6,
            borderRadius: 14,
            borderWidth: 1,
            borderColor: tokens.border,
            backgroundColor: tokens.card,
            paddingHorizontal: 14,
            paddingVertical: 10,
          }}
        >
          <ChatMarkdown palette={tokens} colorScheme={colorScheme}>
            {detail}
          </ChatMarkdown>
        </View>
      ) : null}
    </Pressable>
  );
}
