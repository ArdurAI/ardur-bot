import { ChatMarkdown } from "@ardurbot/chat-ui/web";
import type {
  AgentSkillCatalogEntry,
  Bot,
  BotSection,
  ComputerMode,
  ComputerReleaseReason,
  ComputerStatus,
  Goal,
  Group,
  InsightAction,
  Me,
  MessageReaction,
  ModelCatalogEntry,
  ProductEvent,
  ProviderErrorKind,
  Routine,
  RuntimeProblem,
  SearchHit,
  Space,
  SpaceMemoryConfig,
  TaughtSkill,
  ThreadMessage,
  ThreadSnapshot,
  VoiceStatus,
  WorkspaceContext,
  WorkspaceLayout,
  WorkspaceOpenIntent,
  WorkspaceViewId,
} from "@ardurbot/contracts";
import {
  ATTACHMENT_ALLOWED_MIME_TYPES,
  canReactToThreadMessage,
  errorDataCode,
  MESSAGE_REACTIONS,
  normalizeCreateBotProfile,
} from "@ardurbot/contracts";
import type { ComposerActionId, ComposerMention, ComposerSkill } from "@ardurbot/core";
import {
  answerableAskMessageIds,
  answeredAskBlocks,
  applyChiefReceipt,
  attachmentsForThread,
  buildComposerMentionOptions,
  canAddComposerFolder,
  canReplyTo,
  chatListTime,
  composerDrafts,
  composerSkills,
  coordinationBlock,
  cronFromPreset,
  deletedOrGone,
  groupBotsForSidebar,
  inferAttachmentMimeType,
  isActive,
  isInterimNarrationAt,
  isPeerReceiptBlocks,
  isReasoningSummaryBlock,
  isRunTerminalEvent,
  isToolActivityBlock,
  mentionChipKey,
  messageInboundEvent,
  newClientNonce,
  projectMessageReactions,
  reorderBotTo,
  resolveComposerSendPlan,
  resolveMentionPickerKey,
  runThreadSubscription,
  searchHitThreadTarget,
  sendAttempt,
  serializeComposerPrompt,
  speechFromBlocks,
  userVisibleMessages,
  waitsForScreenRequest,
  workRecordEntries,
} from "@ardurbot/core";
import type { GroupRecipientContext } from "@ardurbot/core/group-message-recipients";
import type { GroupAvatarMember } from "@ardurbot/ui-web";
import {
  AvatarStyleProvider,
  BotAvatar,
  Button,
  cn,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  GroupAvatar,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Skeleton,
  SlidingPanel,
} from "@ardurbot/ui-web";
import { copyText } from "@ardurbot/ui-web/lib/copy-text";
import { i18n } from "@lingui/core";
import { t } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import {
  ArrowDown,
  ArrowUp,
  Bell,
  Box,
  ChevronDown,
  Clock,
  Copy,
  Lock,
  Menu,
  Mic,
  Monitor,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  Paperclip,
  Pencil,
  Plus,
  Puzzle,
  Reply,
  Search,
  Settings,
  Smile,
  Square,
  TextQuote,
  Trash2,
  X,
} from "lucide-react";
import type { ClipboardEvent, DragEvent, MutableRefObject, RefObject } from "react";
import {
  memo,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { createPortal, flushSync } from "react-dom";
import { useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { ArtifactFileCard } from "../components/ArtifactFileCard";
import { AskCard } from "../components/AskCard";
import { ActiveBotGlyph } from "../components/ai/CollaborationMarker";
import { CompactWorkRecord } from "../components/ai/CompactWorkRecord";
import {
  ChiefDispatchLine,
  ChiefReceiptText,
  CoordinationLine,
} from "../components/ai/CoordinationLine";
import { NarrationBlocks } from "../components/ai/NarrationBlocks";
import { CloudAgentCard } from "../components/CloudAgentCard";
import { ComputerMaintenanceActions } from "../components/ComputerMaintenanceActions";
import {
  ComputersUnavailableHint,
  computersAreUnavailable,
} from "../components/ComputersUnavailableHint";
import { ComputerUpdateProgress } from "../components/ComputerUpdateProgress";
import { RunContext } from "../components/ContextEntry";
import type { PendingAttachment } from "../components/composer/attachments";
import { prepareComposerAttachments } from "../components/composer/attachments";
import { ComposerTools } from "../components/composer/ComposerTools";
import { runComposerAction } from "../components/composer/composer-actions";
import {
  composerFolderError,
  pickComposerFolder,
  splitComposerDrop,
} from "../components/composer/folders";
import { useComposerCommands } from "../components/composer/use-composer-commands";
import { EventLine } from "../components/EventLine";
import type { FeedbackEdit } from "../components/MessageFeedback";
import { MessageHoverMetadata } from "../components/MessageHoverMetadata";
import { PeerMessageReceipt } from "../components/PeerMessageReceipt";
import { SkillDraftCard } from "../components/teach/SkillDraftCard";
import {
  emptyTeachInputQueue,
  settleTeachInput,
  TeachCaptureOverlay,
} from "../components/teach/TeachCaptureOverlay";
import { TeachComputerOverlayControl } from "../components/teach/TeachComputerOverlay";
import { TeachRecordingChrome, TeachStopButton } from "../components/teach/TeachRecordingChrome";
import { readActivityMode, writeActivityMode } from "../lib/activity-mode";
import type { AppShortcutHandlers } from "../lib/app-shortcuts";
import { hasPrimaryKey, shortcutAria, useAppShortcuts } from "../lib/app-shortcuts";
import type { ArtifactTarget } from "../lib/artifact-open";
import { authClient } from "../lib/auth";
import { takeInitialBootstrap } from "../lib/bootstrap";
import {
  BOTS_SIDEBAR_EDGE_DRAG_PX,
  readBotsSidebarCollapsed,
  writeBotsSidebarCollapsed,
} from "../lib/bots-sidebar-pref";
import {
  embeddableScreenUrl,
  loadComputerScreen,
  screenIframeSandbox,
} from "../lib/computer-screen";
import { desktopBridge } from "../lib/desktop";
import { countOwnerWaiting, openDockSnapshot, publishDockWaitingCount } from "../lib/dock-badge";
import { scheduleFocusPrompt } from "../lib/focus-prompt";
import { translatedGoalText } from "../lib/goal-display-text";
import { useHasBoard } from "../lib/has-board";
import { INSIGHT_ACTION_EVENT, openInsightAction } from "../lib/insight-actions";
import { localTimezone } from "../lib/local-timezone";
import {
  copyableMessageText,
  narrationBubbleBlocks,
  replyMarkdownProps,
  workingBotsWithoutVisibleActivity,
} from "../lib/message-text";
import { messageProviderLabel } from "../lib/messaging";
import { NewReplies } from "../lib/new-replies";
import { actionMessage, errorMessage } from "../lib/orpc-action-message";
import { pageConnectionSignal } from "../lib/page-connection";
import {
  isFileDrag,
  isFilePaste,
  revokePendingAttachmentPreviews,
} from "../lib/pending-attachments";
import { markAfterPaint, markOnce } from "../lib/performance";
import { lazy, unsent } from "../lib/preload-recovery";
import { quoteDraftForSelection } from "../lib/quote-selection";
import { readUntilAnswered } from "../lib/read-until-answered";
import { clearSpaceSelection, rpc, selectedSpaceId, selectSpace } from "../lib/rpc";
import { readSeenRunErrorIds, rememberSeenRunErrorId } from "../lib/run-error-storage";
import type {} from "../lib/scoreboard-trace";
import { ServerOwnerContext } from "../lib/server-owner";
import { sharedInflight } from "../lib/shared-inflight";
import {
  activeMemberRun,
  activeThreadRuns,
  applyThreadSendReceipt,
  clearActiveThreadRuns,
  computerPanelNeedsMaintenance,
  computerTakeoverBlocked,
  isComputerStatusEvent,
  isGroupMemberModelPinEvent,
  isThreadSnapshotEvent,
  prependThreadMessagePage,
  reconcileRefreshedThread,
  reduceComputerStatus,
  reduceThreadSnapshot,
  refusalRunBotName,
  threadRunError,
  userHoldsComputerControl,
} from "../lib/thread-events";
import {
  transcriptCanSnapAfterFrame,
  transcriptFollowsAfterPress,
  transcriptIsNearEnd,
  transcriptMovedDown,
  transcriptPress,
  transcriptSize,
  useTranscriptFollowSnap,
} from "../lib/transcript-scroll";
import { whenSpeakerReady, withSpeaker } from "../lib/tts-lazy";
import { runSettingsMessage } from "../lib/use-can-run";
import { useModelSettings } from "../lib/use-model-settings";
import { useNotifications } from "../lib/use-notifications";
import type { WorkingIndicatorBot } from "../lib/working-indicator";
import { waitingIndicatorLabel, workingIndicatorLabel } from "../lib/working-indicator";
import type { ContextMenuPosition } from "./BotContextMenu";
import { ConnectorSuggestion } from "./capabilities/ConnectorSuggestion";
import { DashboardPage } from "./dashboard/DashboardPage";
import { useAccountMenu } from "./dashboard/use-account-menu";
import { CreateGroupForm, GroupGoalStrip, GroupSettings, memberName } from "./GroupPanel";
import { HostComputerPrompt } from "./HostComputerPrompt";
import type { RoutineDraftState } from "./RoutineEditor";
import {
  draftArmsOneShot,
  draftFromRoutine,
  emptyRoutineDraft,
  RoutineEditor,
  RoutineListHeader,
  RoutineListRow,
  routineChanges,
} from "./RoutineEditor";
import type { SettingsSection } from "./SettingsOverlay";
import { SpaceSearchResults, useSpaceSearch } from "./SpaceSearch";
import { BotModelChip } from "./shell/bot-model-chip";
import {
  initialComputerErrorState,
  reduceComputerError,
  visibleComputerError,
} from "./shell/computer-error-state";
import { ComputerScreenError } from "./shell/computer-screen-error";
import { useComputerTerminal } from "./shell/computer-terminal";
import { getEffectiveWorkspaceTab, isComputerVisible } from "./shell/computer-visibility";
import { GroupParticipantModels } from "./shell/group-participants";
import {
  AppConnectCard,
  ArtifactImage,
  ChartBlockView,
  ChoiceCard,
  McpApprovalCard,
} from "./shell/message-cards";
import { ProviderErrorMessage } from "./shell/provider-error-message";
import {
  hasSharedPanelHeader,
  isSettingsPanel,
  PanelHeaderTitle,
  SettingsPanelToggle,
  ThreadSettingsMenuItem,
} from "./shell/settings-chrome";
import {
  botsSidebarCollapsedForPage,
  sidebarSearchFocusRequested,
  useSidebarSearchFocus,
} from "./shell/sidebar-search-focus";
import { TakeControlButton } from "./shell/take-control-button";
import { useComputerTerminalOpen } from "./shell/use-computer-terminal-open";
import { useTakeControl } from "./shell/use-take-control";
import { handleWorkspaceOpenRun } from "./shell/workspace-run";
import { SystemDictation } from "./system/SystemDictation";
import { WindowChrome } from "./WindowChrome";
import { workspaceFilesSnapshot } from "./workspace/file-sessions";
import {
  closeWorkspaceView,
  openWorkspaceView,
  useWorkspaceLayout,
  workspaceLayoutKey,
} from "./workspace/layout-state";
import {
  checkedWorkspaceIntent,
  workspaceFileIntentFromHref,
  workspaceIntentFromHref,
} from "./workspace/open-intent";
import { terminalSupported } from "./workspace/terminal-controller";
import { leaveWithoutAsking } from "./workspace/unsaved";
import { availableWorkspaceViews, isWorkspaceViewId } from "./workspace/view-registry";
import { WorkspaceFileGuard } from "./workspace/WorkspaceFileGuard";

const ChiefResultBubble = lazy(() =>
  import("../components/ai/ChiefResultBubble").then((module) => ({
    default: module.ChiefResultBubble,
  })),
);
const BotSettings = lazy(() =>
  import("./shell/bot-panel").then((module) => ({ default: module.BotSettings })),
);
const CreateBotForm = lazy(() =>
  import("./shell/bot-panel").then((module) => ({ default: module.CreateBotForm })),
);

const TeamBoard = lazy(() =>
  import("./TeamBoard").then((module) => ({ default: module.TeamBoard })),
);
const RunEvidence = lazy(() => import("../components/RunEvidence"));
const MessageFeedback = lazy(() =>
  import("../components/MessageFeedback").then((module) => ({ default: module.MessageFeedback })),
);

const ActivityList = lazy(() =>
  import("./ActivityList").then((module) => ({ default: module.ActivityList })),
);
const CompareStart = lazy(() =>
  import("./CompareStart").then((module) => ({ default: module.CompareStart })),
);
const BotContextMenu = lazy(() =>
  import("./BotContextMenu").then((module) => ({ default: module.BotContextMenu })),
);
const MessagingSettingsOverlay = lazy(() =>
  import("./MessagingSettingsOverlay").then((module) => ({
    default: module.MessagingSettingsOverlay,
  })),
);
const SettingsOverlay = lazy(() =>
  import("./SettingsOverlay").then((module) => ({ default: module.SettingsOverlay })),
);
const PlacementNotice = lazy(() =>
  import("./fleet/PlacementNotice").then((module) => ({ default: module.PlacementNotice })),
);
const PeerMessagesOverlay = lazy(() =>
  import("./PeerMessagesOverlay").then((module) => ({ default: module.PeerMessagesOverlay })),
);
const CallView = lazy(() => import("./CallView").then((module) => ({ default: module.CallView })));
// Both pickers sit behind a click and pull the command-menu dependency, so they
// load on demand; the hotkey listener stays local to keep the palette shortcut instant.
const loadBotCreatePicker = () => import("./shell/bot-picker");
const BotCreatePicker = lazy(() =>
  loadBotCreatePicker().then((module) => ({ default: module.BotCreatePicker })),
);
const preloadBotCreatePicker = () => {
  void loadBotCreatePicker();
};
const CommandPalette = lazy(() =>
  import("./shell/command-palette").then((module) => ({ default: module.CommandPalette })),
);
// Every dialog opens from a click, so the shared dialog module loads on demand.
const loadDialogs = () => import("./shell/dialogs");
const preloadDialogs = () => {
  void loadDialogs();
};
const ClearConversationDialog = lazy(() =>
  loadDialogs().then((module) => ({
    default: module.ClearConversationDialog,
  })),
);
const DeleteBotDialog = lazy(() =>
  loadDialogs().then((module) => ({ default: module.DeleteBotDialog })),
);
const DeleteItemDialog = lazy(() =>
  loadDialogs().then((module) => ({ default: module.DeleteItemDialog })),
);
const NewBotSectionDialog = lazy(() =>
  loadDialogs().then((module) => ({ default: module.NewBotSectionDialog })),
);
const NewSpaceDialog = lazy(() =>
  loadDialogs().then((module) => ({ default: module.NewSpaceDialog })),
);
const PickerInfoDialog = lazy(() =>
  loadDialogs().then((module) => ({ default: module.PickerInfoDialog })),
);
const RenameBotSectionDialog = lazy(() =>
  loadDialogs().then((module) => ({ default: module.RenameBotSectionDialog })),
);

type Panel =
  | "computer"
  | "settings"
  | "routine"
  | "routines"
  | "create"
  | "create-group"
  | "group-settings"
  | null;

const RoutinesPanel = lazy(() => import("../components/composer/RoutinesPanel"));
const WorkspacePane = lazy(() =>
  import("./workspace/WorkspacePane").then((module) => ({ default: module.WorkspacePane })),
);
const GroupRecipients = lazy(() => import("../components/composer/GroupRecipients"));
const SlashPicker = lazy(() => import("../components/composer/SlashPicker"));
const ViewControls = lazy(() =>
  import("./workspace/ViewControls").then((module) => ({ default: module.ViewControls })),
);
const GoalNamedResult = lazy(() =>
  import("./GoalNamedResult").then((module) => ({ default: module.GoalNamedResult })),
);

const ATTACHMENT_ACCEPT = ATTACHMENT_ALLOWED_MIME_TYPES.join(",");
/** Identity colour for bots the roster no longer knows about. */
const FALLBACK_BOT_COLOR = "#85858A";
const THREAD_SNAPSHOT_TIMEOUT_MS = 2_000;
/** Bound Settings leave so a hung voice status refresh cannot block dismissal. */
const VOICE_STATUS_REFRESH_TIMEOUT_MS = 10_000;
const MOBILE_SIDEBAR_SWIPE_EDGE_PX = 32;
const MOBILE_SIDEBAR_SWIPE_DISTANCE_PX = 56;

function threadSnapshotSignal(parent: AbortSignal): AbortSignal {
  return AbortSignal.any([parent, AbortSignal.timeout(THREAD_SNAPSHOT_TIMEOUT_MS)]);
}

function voiceStatusRefreshTimeout(): Promise<never> {
  return new Promise((_, reject) => {
    AbortSignal.timeout(VOICE_STATUS_REFRESH_TIMEOUT_MS).addEventListener("abort", () => {
      reject(new DOMException("Voice status refresh timed out", "TimeoutError"));
    });
  });
}

/** Another person who signs in on this page must not find somebody's unsent words. */
function composerDraftKey(userId: string | undefined, threadKey: string | null | undefined) {
  return `${userId}:${threadKey}`;
}

function collapsedSidebarSectionsStorageKey(userId: string | null | undefined): string | null {
  if (!userId) return null;
  return `ardurbot:collapsed-sidebar-sections:${userId}`;
}

function readCollapsedSidebarSections(userId: string | null | undefined): Set<string> {
  const storageKey = collapsedSidebarSectionsStorageKey(userId);
  if (!storageKey) return new Set();
  try {
    const value = window.localStorage.getItem(storageKey);
    const keys: unknown = value ? JSON.parse(value) : [];
    return new Set(
      Array.isArray(keys) ? keys.filter((key): key is string => typeof key === "string") : [],
    );
  } catch {
    return new Set();
  }
}

export function ShellPage({
  team = false,
  board = false,
  dashboard = false,
}: {
  team?: boolean;
  board?: boolean;
  dashboard?: boolean;
}) {
  dashboard ||= board;
  const TaskPage = TeamBoard;
  const { t } = useLingui();
  const teamView = useRef(team || board || dashboard);
  teamView.current = team || board || dashboard;
  const { botId, groupId } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  // A person who signs in after confirming their email lands on the start page, not in the setup.
  // Team, the board and a Dashboard that was asked for stay open without a bot.
  const startsSetup = useRef(false);
  startsSetup.current =
    !teamView.current || (location.pathname === "/app" && !searchParams.has("view"));
  // Mirrors searchParams for effects that only need to read it once on run,
  // not re-run on every unrelated query-param change (e.g. the SSE subscribe
  // effect below, which should only restart when the active bot changes).
  const searchParamsRef = useRef(searchParams);
  searchParamsRef.current = searchParams;
  const session = authClient.useSession();
  const userId = session.data?.user.id;
  const [groups, setGroups] = useState<Group[]>([]);
  const [goal, setGoal] = useState<Goal | null>(null);
  const [bots, setBots] = useState<Bot[]>([]);
  const botsRef = useRef(bots);
  botsRef.current = bots;
  const botOrderEpochRef = useRef(0);
  const pendingBotOrderRef = useRef<string[] | null>(null);
  // The order the server has, to go back to when a new one could not be saved.
  const savedBotOrderRef = useRef<string[]>([]);
  const savingBotOrderRef = useRef(false);
  const [botSections, setBotSections] = useState<BotSection[]>([]);
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [archivedBots, setArchivedBots] = useState<Bot[]>([]);
  const [archivedGroups, setArchivedGroups] = useState<Group[]>([]);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [collapsedSidebarSections, setCollapsedSidebarSections] = useState(() => new Set<string>());

  useEffect(() => {
    setCollapsedSidebarSections(readCollapsedSidebarSections(userId));
  }, [userId]);
  const [sidebarPrefReady, setSidebarPrefReady] = useState(false);
  // A search from the Board arrives on the next page. Open the list before focusing it,
  // and save that, or the stored preference closes the list again once the request is cleared.
  useEffect(() => {
    const stored = readBotsSidebarCollapsed(userId);
    const requested = sidebarSearchFocusRequested(location.state);
    setBotsSidebarCollapsed(botsSidebarCollapsedForPage(stored, requested, dashboard));
    if (requested && !dashboard && stored) writeBotsSidebarCollapsed(userId, false);
    setSidebarPrefReady(true);
  }, [userId, dashboard, location.state]);
  const [query, setQuery] = useState("");
  const [snapshot, setSnapshot] = useState<ThreadSnapshot | null>(null);
  const cancelTracePaint = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    if (!globalThis.__ardurTrace) return;
    let cancelled = false;
    void import("../lib/scoreboard-trace")
      .then(({ paintThreadTrace }) => {
        if (!cancelled) cancelTracePaint.current = paintThreadTrace(snapshot);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [snapshot]);
  useEffect(
    () => () => {
      cancelTracePaint.current?.();
    },
    [snapshot?.threadId],
  );
  const snapshotRef = useRef<ThreadSnapshot | null>(null);
  const [pendingAttachments, setPendingAttachments] = useState<PendingAttachment[]>([]);
  const pendingAttachmentsRef = useRef(pendingAttachments);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(sending);
  pendingAttachmentsRef.current = pendingAttachments;
  sendingRef.current = sending;
  useEffect(() => {
    unsent.any = () =>
      composerDrafts.any() || pendingAttachmentsRef.current.length > 0 || sendingRef.current;
    // The files go away with this page, the words do not.
    return () => {
      unsent.any = composerDrafts.any;
    };
  }, []);
  /** The message that the unsent text of each chat answers. */
  const [replies, setReplies] = useState<
    Record<string, { message: ThreadMessage; quote: string | null }>
  >({});
  const [sendError, setSendError] = useState<string | null>(null);
  const [chatListError, setChatListError] = useState<string | null>(null);
  const [attachmentNotice, setAttachmentNotice] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [panel, setPanelUnchecked] = useState<Panel>(null);
  const terminalCloseGuard = useRef<(() => boolean) | null>(null);
  const workspaceLayoutUpdateRef = useRef<
    ((change: (layout: WorkspaceLayout) => WorkspaceLayout) => void) | null
  >(null);
  const panelRef = useRef(panel);
  panelRef.current = panel;
  const registerTerminalCloseGuard = useCallback((guard: (() => boolean) | null) => {
    terminalCloseGuard.current = guard;
  }, []);
  const setPanel = useCallback(
    (next: Panel | ((current: Panel) => Panel)) => {
      const target = typeof next === "function" ? next(panelRef.current) : next;
      if (target !== panelRef.current) {
        if (panelRef.current === "computer") {
          const files = workspaceFilesSnapshot();
          if (files.saving || (files.dirty && !window.confirm(t`Unsaved changes`))) return false;
        }
        if (terminalCloseGuard.current && !terminalCloseGuard.current()) return false;
      }
      panelRef.current = target;
      setPanelUnchecked(target);
      workspaceLayoutUpdateRef.current?.((layout) =>
        target === "computer"
          ? { ...(layout.open.length ? layout : openWorkspaceView(layout, "tasks")), visible: true }
          : { ...layout, visible: false, expanded: false },
      );
      return true;
    },
    [t],
  );
  const paneReturnFocus = useRef<HTMLElement | null>(null);
  const workspaceVisibleRef = useRef(false);
  const workspaceScopeRef = useRef<string | null>(null);
  const [workspaceOverlay, setWorkspaceOverlay] = useState(false);
  const [workspaceControlsHost, setWorkspaceControlsHost] = useState<HTMLDivElement | null>(null);
  const [workspaceFocusRequest, setWorkspaceFocusRequest] = useState<{
    scope: string | null;
    view: WorkspaceViewId | null;
  } | null>(null);
  const [terminalRequestedKey, setTerminalRequestedKey] = useState<string | null>(null);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        workspaceVisibleRef.current &&
        event.target instanceof Element &&
        event.target.closest("[data-workspace-chrome]")
      ) {
        event.preventDefault();
        if (!setPanel(null)) return;
        setWorkspaceExpanded(false);
        setWorkspaceFocusRequest({ scope: workspaceScopeRef.current, view: null });
        return;
      }
      if (
        !hasPrimaryKey(event) ||
        !event.shiftKey ||
        event.altKey ||
        event.repeat ||
        event.isComposing ||
        event.code !== "KeyE"
      )
        return;
      if (
        event.target instanceof Element &&
        event.target.closest('[role="dialog"], [data-terminal-root]')
      )
        return;
      if (!activeBotId.current) return;
      event.preventDefault();
      if (workspaceVisibleRef.current) {
        if (!setPanel(null)) return;
        setWorkspaceExpanded(false);
        setWorkspaceFocusRequest({ scope: workspaceScopeRef.current, view: null });
      } else {
        paneReturnFocus.current =
          document.activeElement instanceof HTMLElement ? document.activeElement : null;
        setPanel("computer");
        setWorkspaceFocusRequest({ scope: workspaceScopeRef.current, view: "tasks" });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [panel]);
  const [modelFocusRequest, setModelFocusRequest] = useState(0);
  const [runtimeFocusRequest, setRuntimeFocusRequest] = useState(0);
  const [destinationsFocusRequest, setDestinationsFocusRequest] = useState(0);
  const [computerFocusRequest, setComputerFocusRequest] = useState(0);
  useEffect(() => {
    if (panel !== "settings") setModelFocusRequest(0);
  }, [panel]);
  function openBotModelSettings() {
    setModelFocusRequest((request) => request + 1);
    setPanel("settings");
  }
  function openBotDestinationsSettings() {
    setDestinationsFocusRequest((request) => request + 1);
    setPanel("settings");
  }
  function openBotComputerSettings() {
    setComputerFocusRequest((request) => request + 1);
    setPanel("settings");
  }
  const [peerConversation, setPeerConversation] = useState<{
    peerBotId: string;
    peerBotName: string;
  } | null>(null);
  const [routines, setRoutines] = useState<Routine[]>([]);
  const [routinesBotId, setRoutinesBotId] = useState<string | null>(null);
  const routineReads = useRef({ started: 0, taken: 0 });
  const [taughtSkills, setTaughtSkills] = useState<TaughtSkill[]>([]);
  const [taughtSkillsBotId, setTaughtSkillsBotId] = useState<string | null>(null);
  const [agentSkills, setAgentSkills] = useState<AgentSkillCatalogEntry[]>([]);
  const [mentionRoutines, setMentionRoutines] = useState<Array<Routine & { botName?: string }>>([]);
  const [mentionConnectors, setMentionConnectors] = useState<
    Array<{
      id: string;
      name: string;
      authStatus: "connected" | "needs_auth";
      connectionId?: string;
    }>
  >([]);
  const [teachBusy, setTeachBusy] = useState(false);
  const teachInputQueue = useRef(emptyTeachInputQueue());
  const [computer, setComputer] = useState<ComputerStatus | null>(null);
  const computerRef = useRef<ComputerStatus | null>(null);
  const threadRefreshEpoch = useRef(0);
  const groupRefreshEpoch = useRef(0);
  const botsRefreshEpoch = useRef(0);
  const botsRefreshApplied = useRef(0);
  const chatListRead = useRef(false);
  const archivedBotsRefreshEpoch = useRef(0);
  const botsRefreshInFlight = useRef(0);
  // A very fast run can finish over SSE while its threads.send response is still
  // returning. Do not let that late receipt resurrect terminal work as queued.
  const terminalRunReceipts = useRef(new Set<string>());
  // Last-known computer/screen per bot, so switching back to an already-seen
  // bot paints its computer pane instantly instead of blanking it while the
  // thread + screen RPCs round-trip again (see refreshThread / refreshComputerScreen).
  const computerCacheRef = useRef(
    new Map<string, { computer: ComputerStatus | null; screenUrl: string | null }>(),
  );
  // Caps computerCacheRef so a long session that opens many distinct bots
  // over time doesn't accumulate one entry per bot forever. Re-inserting on
  // every update keeps Map iteration order as least-recently-used first, so
  // eviction drops the bot that's been out of view longest.
  const COMPUTER_CACHE_LIMIT = 20;

  function cacheComputerFor(
    botId: string,
    patch: Partial<{ computer: ComputerStatus | null; screenUrl: string | null }>,
  ) {
    const cache = computerCacheRef.current;
    const prev = cache.get(botId) ?? { computer: null, screenUrl: null };
    cache.delete(botId);
    cache.set(botId, { ...prev, ...patch });
    if (cache.size > COMPUTER_CACHE_LIMIT) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
  }

  function commitSnapshot(next: ThreadSnapshot | null) {
    snapshotRef.current = next;
    setSnapshot(next);
  }

  function commitComputer(next: ComputerStatus | null) {
    computerRef.current = next;
    setComputer(next);
  }

  // Visibility judged from the computer identity that owns the screen right now —
  // commitComputer can run mid-refresh, before React re-renders with the new state.
  function computerScreenVisible(targetBotId: string): boolean {
    if (computerOpenRef.current) {
      const modalBotId = computerBotIdRef.current ?? computerRef.current?.botId;
      if (modalBotId !== targetBotId) return false;
      return computerTabRef.current === "screen";
    }
    if (panelRef.current !== "computer" || !workspaceVisibleRef.current) return false;
    const computer = computerRef.current;
    if (computer?.botId !== targetBotId) return false;
    const effectiveTab = getEffectiveWorkspaceTab(
      workspaceTabRef.current,
      computer?.capabilities?.graphical,
    );
    return effectiveTab === "screen" || effectiveTab === "computer";
  }

  function updateSnapshot(update: (prev: ThreadSnapshot | null) => ThreadSnapshot | null) {
    commitSnapshot(update(snapshotRef.current));
  }
  const [integrationFocus, setIntegrationFocus] = useState<string>();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("general");
  const [messagingSettingsOpen, setMessagingSettingsOpen] = useState(false);
  const [messagingSurfaceEnabled, setMessagingSurfaceEnabled] = useState(false);
  const [messagingProviders, setMessagingProviders] = useState<string[]>([]);
  const [memoryProviderConfig, setMemoryProviderConfig] = useState<
    SpaceMemoryConfig | null | undefined
  >(undefined);
  const memoryProviderConfigRevision = useRef(0);
  const [callBotId, setCallBotId] = useState<string | null>(null);
  const [voiceStatus, setVoiceStatus] = useState<VoiceStatus | null>(null);
  const [speakingMessageId, setSpeakingMessageId] = useState<string | null>(null);
  const [dismissedRunErrorIds, setDismissedRunErrorIds] =
    useState<ReadonlySet<string>>(readSeenRunErrorIds);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const mobileSidebarSwipeRef = useRef<{ startX: number; startY: number } | null>(null);
  const [draggedBotId, setDraggedBotId] = useState<string | null>(null);
  const [createMenuOpen, setCreateMenuOpen] = useState(false);
  const [botsSidebarCollapsed, setBotsSidebarCollapsed] = useState(false);
  const focusPromptAbortRef = useRef<AbortController | null>(null);
  const focusPromptBotIdRef = useRef<string | null>(null);
  const botsSidebarEdgeDragRef = useRef<{ startX: number; mode: "expand" | "collapse" } | null>(
    null,
  );
  const [newSpaceOpen, setNewSpaceOpen] = useState(false);
  const [pickerInfoTopic, setPickerInfoTopic] = useState<"group" | "space" | null>(null);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  // The palette mounts on first use so its command-menu code stays out of startup.
  const [commandPaletteUsed, setCommandPaletteUsed] = useState(false);
  const commandPaletteOpenRef = useRef(false);
  const setCommandPaletteState = useCallback((open: boolean) => {
    commandPaletteOpenRef.current = open;
    setCommandPaletteOpen(open);
    if (open) setCommandPaletteUsed(true);
  }, []);

  useEffect(() => {
    if (dashboard) setMobileSidebarOpen(false);
  }, [dashboard]);

  useEffect(() => {
    const desktop = window.matchMedia("(min-width: 768px)");
    function closeMobileSidebar() {
      if (desktop.matches) setMobileSidebarOpen(false);
    }
    closeMobileSidebar();
    desktop.addEventListener("change", closeMobileSidebar);
    return () => desktop.removeEventListener("change", closeMobileSidebar);
  }, []);
  const [activityMode, setActivityMode] = useState(readActivityMode);
  const toggleActivityMode = useCallback(() => {
    setActivityMode((on) => {
      const next = !on;
      writeActivityMode(next);
      return next;
    });
  }, []);
  const [botMenu, setBotMenu] = useState<{
    kind: "bot" | "group";
    id: string;
    position: ContextMenuPosition;
  } | null>(null);
  // The context menu anchors to the pointer, so return focus to the row that opened it.
  const botMenuAnchor = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (botMenu || !botMenuAnchor.current) return;
    botMenuAnchor.current.focus();
    botMenuAnchor.current = null;
  }, [botMenu]);
  const [deleteTarget, setDeleteTarget] = useState<Bot | null>(null);
  const [deleteGroupTarget, setDeleteGroupTarget] = useState<Group | null>(null);
  const [deleteSpaceTarget, setDeleteSpaceTarget] = useState<Space | null>(null);
  const [spaceMenu, setSpaceMenu] = useState<{
    id: string;
    position: ContextMenuPosition;
  } | null>(null);
  const spaceMenuAnchor = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (spaceMenu || !spaceMenuAnchor.current) return;
    spaceMenuAnchor.current.focus();
    spaceMenuAnchor.current = null;
  }, [spaceMenu]);
  const closeSpaceMenu = useCallback(() => setSpaceMenu(null), []);
  const [clearTarget, setClearTarget] = useState<
    { kind: "bot"; chat: Bot } | { kind: "group"; chat: Group } | null
  >(null);
  const [newSectionTarget, setNewSectionTarget] = useState<
    { kind: "bot"; chat: Bot } | { kind: "group"; chat: Group } | null
  >(null);
  const [renameSectionTarget, setRenameSectionTarget] = useState<{
    section: BotSection;
    spaceId: string;
  } | null>(null);
  const [sectionMenu, setSectionMenu] = useState<{
    section: BotSection;
    spaceId: string;
    position: ContextMenuPosition;
  } | null>(null);
  const sectionMenuAnchor = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (sectionMenu || !sectionMenuAnchor.current) return;
    sectionMenuAnchor.current.focus();
    sectionMenuAnchor.current = null;
  }, [sectionMenu]);
  const closeSectionMenu = useCallback(() => setSectionMenu(null), []);
  const [booting, setBooting] = useState(false);
  const { takingControl, takeControl } = useTakeControl(bootComputer);
  const [loadingOlder, setLoadingOlder] = useState(false);
  /** The place in a chat whose earlier messages could not be loaded. */
  const [olderFailed, setOlderFailed] = useState<{ threadId: string; before: number } | null>(null);
  const [initialBotsLoaded, setInitialBotsLoaded] = useState(false);
  const [firstLoadFailed, setFirstLoadFailed] = useState(false);
  const [bootstrapMe, setBootstrapMe] = useState<Me | null>();
  const hasBoard = useHasBoard(userId, bootstrapMe?.isDeploymentOwner);
  const modelSettings = useModelSettings(bootstrapMe?.spaceId, settingsOpen, Boolean(bootstrapMe));
  const [routineDraft, setRoutineDraft] = useState<RoutineDraftState>(emptyRoutineDraft());
  const [routineWebhookSecret, setRoutineWebhookSecret] = useState<string | null>(null);
  const [editingRoutine, setEditingRoutine] = useState<Routine | null>(null);
  const [deleteRoutineTarget, setDeleteRoutineTarget] = useState<Routine | null>(null);
  const [savingRoutine, setSavingRoutine] = useState(false);
  const [runningRoutine, setRunningRoutine] = useState(false);
  const [routineError, setRoutineError] = useState<string | null>(null);
  const [screenUrl, setScreenUrl] = useState<string | null>(null);
  const [computerOpen, setComputerOpen] = useState(false);
  const [computerBotId, setComputerBotId] = useState<string | undefined>();
  const computerOpenRef = useRef(false);
  const teachStopRef = useRef<HTMLButtonElement>(null);
  const computerBotIdRef = useRef<string | undefined>(undefined);
  const computerTabRef = useRef<"screen" | "terminal">("screen");
  // Latest panel/tab identity for guards that run before React re-renders.
  const workspaceTabRef = useRef<string>("tasks");
  const computerBootEpoch = useRef(0);
  const openComputerRef = useRef<(botId?: string) => Promise<void>>(async () => {});
  const [computerViewport, setComputerViewport] = useState<{
    height: number;
    offsetTop: number;
  } | null>(null);
  const [computerErrorState, dispatchComputerError] = useReducer(
    reduceComputerError,
    initialComputerErrorState,
  );
  useEffect(() => {
    if (!computerOpen) {
      setComputerViewport(null);
      return;
    }
    const viewport = window.visualViewport;
    if (!viewport) return;
    const sync = () => {
      setComputerViewport({ height: viewport.height, offsetTop: viewport.offsetTop });
    };
    sync();
    viewport.addEventListener("resize", sync);
    viewport.addEventListener("scroll", sync);
    return () => {
      viewport.removeEventListener("resize", sync);
      viewport.removeEventListener("scroll", sync);
    };
  }, [computerOpen]);
  useEffect(() => {
    if (!userId) return;
    return readUntilAnswered(
      () => rpc.messaging.status(),
      (status) => {
        setMessagingSurfaceEnabled(status.enabled);
        setMessagingProviders(status.providers);
      },
    );
  }, [userId]);
  const [usage, setUsage] = useState<{
    inputTokens: number;
    outputTokens: number;
    runs: number;
    records?: number;
    runCount?: number;
  } | null>(null);
  const accountMenu = useAccountMenu(
    async () => {
      const { error } = await authClient.signOut();
      if (error) throw error;
      clearSpaceSelection();
      navigate("/");
    },
    () => {
      // "/app" alone can open the bots, and the Board has the same path.
      const { pathname, search } = window.location;
      const dashboard = "/app?view=dashboard";
      if (!["/app", dashboard].includes(pathname + search)) navigate(dashboard);
    },
  );
  const routineSavePending = useRef(false);
  const webhookSecretProvisionRef = useRef(new Map<string, Promise<string>>());
  const ensureWebhookSecret = (botId: string) =>
    sharedInflight(webhookSecretProvisionRef.current, botId, async () => {
      const result = await rpc.bots.rotateWebhookSecret({ botId });
      setRoutineWebhookSecret(result.secret);
      setBots((current) =>
        current.map((bot) => (bot.id === botId ? { ...bot, webhookConfigured: true } : bot)),
      );
      return result.secret;
    });
  const routineSaveRequest = useRef(0);
  const routineRunPending = useRef(false);
  const bootstrappedThread = useRef<ThreadSnapshot | null>(null);
  const expandedHistoryThread = useRef<string | null>(null);
  const historyEpoch = useRef(0);
  const jumpGeneration = useRef(0);
  const urlJump = useRef<{ key: string; abort: AbortController } | null>(null);
  const latestSearch = useRef({ params: searchParams, set: setSearchParams });
  latestSearch.current = { params: searchParams, set: setSearchParams };
  useEffect(
    () => () => {
      urlJump.current?.abort.abort();
      urlJump.current = null;
    },
    [],
  );
  const initiallyScrolledThread = useRef<string | null>(null);
  const messageScroll = useRef<HTMLDivElement>(null);
  const [transcriptSends, setTranscriptSends] = useState(0);
  const pinnedAroundRef = useRef<{
    botId?: string;
    groupId?: string;
    messageId: string;
    threadId: string;
    messages: ThreadMessage[];
    olderCursor: number | null;
  } | null>(null);
  const manuallyUnread = useRef(new Set<string>());
  const readVisibleGroups = useRef(new Set<string>());
  const computerVisible = useRef(false);

  const newReplies = useRef(new NewReplies());

  const inGroup = Boolean(groupId);
  // The live strip for this group; also the fallback when a result link is stale.
  const liveGoalStrip =
    inGroup && goal && groupId && goal.groupId === groupId ? (
      <GroupGoalStrip
        goal={goal}
        members={groups.find((candidate) => candidate.id === goal.groupId)?.members}
        onRefresh={async () => {
          setGoal(await rpc.goals.get({ groupId: goal.groupId }));
        }}
        onStop={async () => {
          setGoal(await rpc.goals.stop({ goalId: goal.id }));
        }}
      />
    ) : null;
  const active =
    team || board || dashboard || inGroup
      ? undefined
      : (bots.find((b) => b.id === botId) ?? bots[0]);
  const computerBot =
    (computerBotId ? bots.find((bot) => bot.id === computerBotId) : undefined) ?? active;
  const workspaceKey =
    userId && active ? workspaceLayoutKey(userId, active.spaceId, active.id) : null;
  workspaceScopeRef.current = workspaceKey;
  const { layout: workspaceLayout, update: updateWorkspaceLayout } =
    useWorkspaceLayout(workspaceKey);
  workspaceLayoutUpdateRef.current = updateWorkspaceLayout;
  const workspaceTab = workspaceLayout.active ?? "tasks";
  const workspaceExpanded = workspaceLayout.expanded;
  const workspaceShown = panel === "computer" && workspaceLayout.visible;
  workspaceVisibleRef.current = workspaceShown;
  const backToChat = () => {
    updateWorkspaceLayout((layout) => ({ ...layout, visible: false, expanded: false }));
    setWorkspaceFocusRequest({ scope: workspaceKey, view: null });
  };
  const setWorkspaceExpanded = (next: boolean | ((current: boolean) => boolean)) =>
    updateWorkspaceLayout((layout) => ({
      ...layout,
      expanded: typeof next === "function" ? next(layout.expanded) : next,
    }));
  const setWorkspaceTab = (tab: string) => {
    if (tab === "terminal") setTerminalRequestedKey(workspaceKey);
    if (isWorkspaceViewId(tab)) updateWorkspaceLayout((layout) => openWorkspaceView(layout, tab));
  };
  const [workspacePanelKey, setWorkspacePanelKey] = useState(workspaceKey);
  if (workspacePanelKey !== workspaceKey) {
    setWorkspacePanelKey(workspaceKey);
    if (panel === null || panel === "computer")
      setPanelUnchecked(workspaceLayout.visible ? "computer" : null);
    setTerminalRequestedKey(null);
  }
  const openWorkspace = (tab: string) => {
    if (!isWorkspaceViewId(tab) || !setPanel("computer")) return;
    paneReturnFocus.current = document.activeElement?.closest('[data-slot="dropdown-menu-content"]')
      ? document.querySelector<HTMLElement>("[data-workspace-trigger]")
      : document.activeElement instanceof HTMLElement && document.activeElement !== document.body
        ? document.activeElement
        : null;
    setWorkspaceTab(tab);
    setWorkspaceFocusRequest({ scope: workspaceKey, view: tab });
  };
  const closeWorkspace = (tab: string) => {
    if (!isWorkspaceViewId(tab)) return;
    if (tab === "terminal" && terminalCloseGuard.current && !terminalCloseGuard.current()) return;
    if (tab === "ide" || tab === "files") {
      const files = workspaceFilesSnapshot();
      if (files.saving || (files.dirty && !window.confirm(t`Unsaved changes`))) return;
    }
    const next = closeWorkspaceView(workspaceLayout, tab);
    updateWorkspaceLayout(() => next);
    if (!next.open.length) setPanelUnchecked(null);
    setWorkspaceFocusRequest({ scope: workspaceKey, view: next.active });
  };
  useLayoutEffect(() => {
    const requested = workspaceFocusRequest?.scope === workspaceKey;
    if (!requested && !(workspaceShown && workspaceOverlay)) return;
    if (!workspaceShown || (requested && !workspaceFocusRequest?.view)) {
      if (paneReturnFocus.current?.isConnected) paneReturnFocus.current.focus();
      else document.querySelector<HTMLElement>("[data-workspace-trigger]")?.focus();
      setWorkspaceFocusRequest(null);
      return;
    }
    const pane = document.querySelector<HTMLElement>('[data-panel="computer"]');
    if (!requested && pane?.contains(document.activeElement)) return;
    const focus = () => {
      const selected = pane?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
      if (!selected) return false;
      selected.focus();
      if (requested) setWorkspaceFocusRequest(null);
      return true;
    };
    if (focus() || !pane) return;
    const observer = new MutationObserver(() => {
      if (focus()) observer.disconnect();
    });
    observer.observe(pane, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [workspaceFocusRequest, workspaceKey, workspaceShown, workspaceOverlay]);
  const workspaceBotId = inGroup ? undefined : active?.id;
  const [workspaceRevision, setWorkspaceRevision] = useState(0);
  const workspaceLocationKey = JSON.stringify([
    workspaceBotId,
    computer?.computerId,
    computer?.connectionId,
    computer?.kind,
    computer?.state,
    computer?.homeRevision,
    workspaceRevision,
  ]);
  const [workspaceState, setWorkspaceState] = useState<{
    key: string;
    context: WorkspaceContext | null;
  } | null>(null);
  useEffect(() => {
    if (!workspaceBotId) return;
    const abort = new AbortController();
    void rpc.workspace
      .describe({ botId: workspaceBotId }, { signal: abort.signal })
      .then((context) => {
        if (!abort.signal.aborted) setWorkspaceState({ key: workspaceLocationKey, context });
      })
      .catch(() => {
        if (!abort.signal.aborted) setWorkspaceState({ key: workspaceLocationKey, context: null });
      });
    return () => abort.abort();
  }, [workspaceBotId, workspaceLocationKey]);
  const workspaceContext =
    workspaceState?.key === workspaceLocationKey &&
    workspaceState.context &&
    workspaceState.context.botId === workspaceBotId &&
    workspaceState.context.computerId === (computer?.computerId ?? null)
      ? workspaceState.context
      : null;
  const workspaceContextLoading =
    Boolean(workspaceBotId) && workspaceState?.key !== workspaceLocationKey;
  const intentScope = useRef(workspaceLocationKey);
  const intentRequest = useRef(0);
  if (intentScope.current !== workspaceLocationKey) {
    intentScope.current = workspaceLocationKey;
    intentRequest.current++;
  }
  const [workspaceTarget, setWorkspaceTarget] = useState<{
    scope: string;
    intent: Extract<WorkspaceOpenIntent, { target: unknown }>;
    requestId: number;
  } | null>(null);
  const openWorkspaceTarget = async (value: unknown, sourceBotId: string) => {
    const intent = checkedWorkspaceIntent(value, sourceBotId, workspaceContext);
    if (!intent || !active || sourceBotId !== active.id || !("target" in intent)) {
      setSendError(t`Could not open file`);
      return;
    }
    const requestId = ++intentRequest.current;
    try {
      await rpc.ide.target(intent.target);
      if (requestId !== intentRequest.current) return;
      openWorkspace(intent.view.type);
      setWorkspaceTarget({ scope: workspaceLocationKey, intent, requestId });
    } catch {
      if (requestId === intentRequest.current) setSendError(t`Could not open file`);
    }
  };
  const targetIntent =
    workspaceTarget?.scope === workspaceLocationKey ? workspaceTarget.intent : null;
  const fileLocation = useMemo(
    () =>
      targetIntent && "path" in targetIntent
        ? {
            path: targetIntent.path,
            line: targetIntent.line,
            requestId: workspaceTarget!.requestId,
          }
        : undefined,
    [targetIntent, workspaceTarget],
  );
  const changeLocation = useMemo(
    () =>
      targetIntent && "changeId" in targetIntent
        ? {
            changeId: targetIntent.changeId,
            since: targetIntent.since,
            until: targetIntent.until,
            requestId: workspaceTarget!.requestId,
          }
        : undefined,
    [targetIntent, workspaceTarget],
  );
  const effectiveWorkspaceTab = getEffectiveWorkspaceTab(
    workspaceTab,
    computer?.capabilities?.graphical,
    true,
    terminalSupported(computer),
  );
  const visiblePanel = panel === "computer" && !workspaceShown ? null : panel;
  const isVisible = isComputerVisible(computerOpen, visiblePanel, effectiveWorkspaceTab);
  computerVisible.current = isVisible;
  computerOpenRef.current = computerOpen;
  computerBotIdRef.current = computerBotId ?? active?.id;
  panelRef.current = panel;
  workspaceTabRef.current = workspaceTab;
  const activeGroup = groups.find((group) => group.id === groupId);
  useLayoutEffect(() => {
    if (panel === "group-settings" && !inGroup) setPanel(active ? "settings" : null);
    else if (panel === "settings" && inGroup) setPanel("group-settings");
  }, [inGroup, active?.id, panel, setPanel]);
  useEffect(() => {
    setGoal(null);
    if (!groupId || !bootstrapMe?.isDeploymentOwner) return;
    let live = true;
    const refresh = () => {
      void rpc.goals
        .get({ groupId })
        .then((value) => {
          if (live) setGoal(value);
        })
        .catch(() => undefined);
    };
    refresh();
    const timer = window.setInterval(refresh, 15_000);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, [groupId, bootstrapMe?.isDeploymentOwner]);
  const activePendingAttachments = useMemo(
    () => attachmentsForThread(pendingAttachments, inGroup ? groupId : active?.id),
    [active?.id, groupId, inGroup, pendingAttachments],
  );
  const routinesLoaded = !inGroup && routinesBotId === active?.id;
  const activeRoutines = routinesLoaded ? routines : [];
  const activeTaughtSkills = taughtSkillsBotId === active?.id ? taughtSkills : [];
  const recordingSkill = activeTaughtSkills.find((skill) => skill.status === "recording") ?? null;
  const routeBotId = useRef<string | undefined>(botId);
  routeBotId.current = botId;
  const routeGroupId = useRef<string | undefined>(groupId);
  routeGroupId.current = groupId;
  const activeBotId = useRef<string | undefined>(inGroup ? undefined : active?.id);
  activeBotId.current = inGroup ? undefined : active?.id;
  const activeGroupId = useRef<string | undefined>(groupId);
  activeGroupId.current = groupId;
  const screenRequest = useRef(0);
  const contextBot =
    botMenu?.kind === "bot" ? bots.find((bot) => bot.id === botMenu.id) : undefined;
  const contextGroup =
    botMenu?.kind === "group" ? groups.find((group) => group.id === botMenu.id) : undefined;
  const contextChat = contextBot ?? contextGroup;
  const closeBotMenu = useCallback(() => setBotMenu(null), []);
  const updateBotUnread = useCallback((id: string, unread: boolean) => {
    setBots((current) => {
      const bot = current.find((candidate) => candidate.id === id);
      if (!bot || bot.unread === unread) return current;
      return current.map((candidate) =>
        candidate.id === id ? { ...candidate, unread } : candidate,
      );
    });
  }, []);
  const markBotRead = useCallback(
    async (id: string) => {
      await rpc.threads.markRead({ botId: id });
      manuallyUnread.current.delete(id);
      updateBotUnread(id, false);
    },
    [updateBotUnread],
  );
  const markBotUnread = useCallback(
    async (id: string) => {
      manuallyUnread.current.add(id);
      try {
        await rpc.threads.markUnread({ botId: id });
      } catch (err) {
        manuallyUnread.current.delete(id);
        throw err;
      }
      updateBotUnread(id, true);
    },
    [updateBotUnread],
  );
  // A bot the user marked unread by hand stays unread until they open it again,
  // otherwise the auto-read below would undo the action on the next window focus.
  const markBotReadIfVisible = useCallback(
    (id: string) => {
      if (manuallyUnread.current.has(id)) return;
      if (document.visibilityState === "visible" && document.hasFocus()) {
        void markBotRead(id).catch(() => undefined);
      }
    },
    [markBotRead],
  );

  const refreshBots = useCallback(
    async (includeArchived = false, replaceBotOrder = false) => {
      markOnce("rk:renderer:bots-request-start");
      const request = ++botsRefreshEpoch.current;
      const botOrderEpoch = botOrderEpochRef.current;
      const preserveBotOrder = savingBotOrderRef.current || pendingBotOrderRef.current !== null;
      const archivedRequest = includeArchived ? ++archivedBotsRefreshEpoch.current : null;
      botsRefreshInFlight.current += 1;
      try {
        const [navigation, archived, archivedGroupList] = await Promise.all([
          rpc.spaces.list(),
          includeArchived ? rpc.bots.listArchived() : Promise.resolve(null),
          includeArchived ? rpc.groups.listArchived() : Promise.resolve(null),
        ]);
        const { bots: list, botSections: sections, groups: groupList } = navigation.current;
        markOnce("rk:renderer:bots-response");
        const botsFresh = request === botsRefreshEpoch.current;
        const archivedFresh =
          archivedRequest != null && archivedRequest === archivedBotsRefreshEpoch.current;
        // A newer non-archived refresh can win the bots epoch while an older
        // includeArchived request still owns archivedBotsRefreshEpoch — apply
        // whichever slices are still current.
        if (!botsFresh && !archivedFresh) return;
        if (archivedFresh && archived) setArchivedBots(archived);
        if (archivedFresh && archivedGroupList) setArchivedGroups(archivedGroupList);
        if (!botsFresh) return;
        if (
          botOrderEpoch === botOrderEpochRef.current &&
          (replaceBotOrder || (!preserveBotOrder && !savingBotOrderRef.current))
        ) {
          setBots(list);
        }
        setBotSections(sections);
        setGroups(groupList);
        setSpaces(navigation.spaces);
        setInitialBotsLoaded(true);
        botsRefreshApplied.current = request;
        // Deleting the last bot on the start page must not open the setup, which makes a new one.
        const opensSetup = chatListRead.current ? !teamView.current : startsSetup.current;
        const hasContent = navigation.spaces.some((space) => space.hasContent);
        // An empty list without the archived ones does not decide yet.
        if (includeArchived || hasContent || list.length + groupList.length > 0)
          chatListRead.current = true;
        if (
          opensSetup &&
          includeArchived &&
          list.length === 0 &&
          archived?.length === 0 &&
          groupList.length === 0 &&
          archivedGroupList?.length === 0 &&
          !hasContent
        ) {
          // Only the very first bot everywhere needs onboarding. An empty
          // current space with content elsewhere stays in the app so the
          // space can be switched to or deleted instead of trapping the user.
          navigate("/onboarding", { replace: true });
          return;
        }
        if (teamView.current) return;
        const currentGroupId = routeGroupId.current;
        if (currentGroupId) {
          if (!groupList.some((group) => group.id === currentGroupId)) {
            navigate(firstThreadRoute(list, groupList), { replace: true });
          }
          return;
        }
        const currentBotId = routeBotId.current;
        if (!currentBotId || !list.some((bot) => bot.id === currentBotId)) {
          navigate(firstThreadRoute(list, groupList), { replace: true });
        }
      } finally {
        botsRefreshInFlight.current -= 1;
      }
    },
    [navigate],
  );

  function snapTranscriptToEndAfterFrame() {
    const queuedElement = messageScroll.current;
    if (!queuedElement) return;
    const queuedScrollTop = queuedElement.scrollTop;
    window.requestAnimationFrame(() => {
      const element = messageScroll.current;
      if (transcriptCanSnapAfterFrame(element, queuedElement, queuedScrollTop)) {
        queuedElement.scrollTop = queuedElement.scrollHeight;
      }
    });
  }

  async function refreshGroupThread(id: string, signal?: AbortSignal) {
    const scrollElement = messageScroll.current;
    const stickToEnd = !scrollElement || transcriptIsNearEnd(scrollElement);
    markOnce("rk:renderer:thread-request-start");
    const request = ++groupRefreshEpoch.current;
    const epoch = historyEpoch.current;
    const snap = await rpc.threads.get({ groupId: id }, signal ? { signal } : undefined);
    markOnce("rk:renderer:thread-response");
    if (
      signal?.aborted ||
      activeGroupId.current !== id ||
      epoch !== historyEpoch.current ||
      request !== groupRefreshEpoch.current
    )
      return snap;
    const reconciled = reconcileRefreshedThread(
      snapshotRef.current,
      snap,
      computerRef.current,
      expandedHistoryThread.current === snap.threadId,
    );
    commitSnapshot(reconciled.snapshot);
    if (!computerOpenRef.current) commitComputer(null);
    setRoutines([]);
    setRoutinesBotId(null);
    // Keep the search-jump viewport; expandedHistoryThread merge still accepts live messages.
    if (
      stickToEnd &&
      (!scrollElement || transcriptIsNearEnd(scrollElement)) &&
      expandedHistoryThread.current !== snap.threadId
    ) {
      snapTranscriptToEndAfterFrame();
    }
    return snap;
  }

  async function refreshRoutines(id: string) {
    const read = ++routineReads.current.started;
    const rows = await rpc.routines.list({ botId: id }).catch(() => null);
    // An answer that was overtaken by a newer one is old.
    if (!rows || activeBotId.current !== id || read < routineReads.current.taken) return;
    routineReads.current.taken = read;
    setRoutines(rows);
    setRoutinesBotId(id);
  }

  async function refreshThread(id: string, signal?: AbortSignal) {
    const scrollElement = messageScroll.current;
    const stickToEnd = !scrollElement || transcriptIsNearEnd(scrollElement);
    markOnce("rk:renderer:thread-request-start");
    const epoch = historyEpoch.current;
    const request = ++threadRefreshEpoch.current;
    // Apply threads.get as soon as it returns so stop/takeover status is not held behind
    // routines/skills/screen fetches (progress can advance the cursor meanwhile).
    const snap = await rpc.threads.get({ botId: id }, signal ? { signal } : undefined);
    markOnce("rk:renderer:thread-response");
    if (
      signal?.aborted ||
      activeBotId.current !== id ||
      epoch !== historyEpoch.current ||
      request !== threadRefreshEpoch.current
    ) {
      return snap;
    }
    const reconciled = reconcileRefreshedThread(
      snapshotRef.current,
      snap,
      computerRef.current,
      expandedHistoryThread.current === snap.threadId,
    );
    commitSnapshot(reconciled.snapshot);
    commitComputer(reconciled.computer);
    cacheComputerFor(id, { computer: reconciled.computer });
    if (
      stickToEnd &&
      (!scrollElement || transcriptIsNearEnd(scrollElement)) &&
      expandedHistoryThread.current !== snap.threadId
    ) {
      snapTranscriptToEndAfterFrame();
    }
    void refreshRoutines(id);
    void Promise.all([
      rpc.skills.list({ botId: id }).catch(() => null),
      refreshComputerScreen(id).catch(() => null),
    ]).then(([skills]) => {
      if (
        activeBotId.current !== id ||
        epoch !== historyEpoch.current ||
        request !== threadRefreshEpoch.current
      ) {
        return;
      }
      if (skills) {
        setTaughtSkills(skills);
        setTaughtSkillsBotId(id);
      }
    });
    return snap;
  }

  async function refreshComputerScreen(id: string, explicitRetry = false) {
    if (!computerVisible.current || !computerScreenVisible(id)) return null;
    const request = ++screenRequest.current;
    dispatchComputerError({
      type: "screen-requested",
      requestId: request,
      computerId: id,
      retryErrorId: explicitRetry ? computerErrorState.operation?.errorId : undefined,
    });
    return loadComputerScreen({
      load: () => rpc.computer.screenUrl({ botId: id }),
      observe: (result) =>
        dispatchComputerError({
          type: "screen-result",
          requestId: request,
          computerId: id,
          result,
        }),
      isCurrent: () =>
        request === screenRequest.current &&
        (activeBotId.current === id || computerBotIdRef.current === id) &&
        computerVisible.current,
      commit: (screen) => {
        setScreenUrl(screen.url);
        cacheComputerFor(id, { screenUrl: screen.url });
      },
      fallbackError: t`Could not connect to the computer screen`,
    });
  }

  function invalidateHistory() {
    expandedHistoryThread.current = null;
    pinnedAroundRef.current = null;
    historyEpoch.current += 1;
  }

  async function loadOlderMessages() {
    const targetBotId = inGroup ? undefined : active?.id;
    const targetGroupId = inGroup ? groupId : undefined;
    const snapshotMatchesTarget = targetGroupId
      ? snapshot?.groupId === targetGroupId
      : snapshot?.botId === targetBotId;
    if (
      (!targetBotId && !targetGroupId) ||
      !snapshotMatchesTarget ||
      snapshot?.olderCursor == null ||
      loadingOlder
    )
      return;
    pinnedAroundRef.current = null;
    const epoch = historyEpoch.current;
    const { olderCursor: before, threadId } = snapshot;
    setLoadingOlder(true);
    setOlderFailed(null);
    try {
      const page = await rpc.threads.messages({
        ...(targetGroupId ? { groupId: targetGroupId } : { botId: targetBotId! }),
        before,
      });
      if (
        epoch !== historyEpoch.current ||
        activeBotId.current !== targetBotId ||
        activeGroupId.current !== targetGroupId
      )
        return;
      expandedHistoryThread.current = page.threadId;
      const scrollElement = messageScroll.current;
      const fromEnd = scrollElement ? scrollElement.scrollHeight - scrollElement.scrollTop : 0;
      // Drawn at once, so that the place is set after the older messages are there, on every
      // computer, and nobody sees the text jump.
      flushSync(() => updateSnapshot((prev) => prependThreadMessagePage(prev, page)));
      const element = messageScroll.current;
      // Some browsers already moved the text themselves, so set the place instead of adding.
      if (element) element.scrollTop = element.scrollHeight - fromEnd;
    } catch (error) {
      setOlderFailed({ threadId, before });
      throw error;
    } finally {
      setLoadingOlder(false);
    }
  }

  useEffect(() => {
    const revision = memoryProviderConfigRevision.current;
    const apply = (config: SpaceMemoryConfig | null) => {
      if (memoryProviderConfigRevision.current === revision) setMemoryProviderConfig(config);
    };
    return readUntilAnswered(
      () => rpc.memory.providerConfig(),
      apply,
      () => apply(null),
    );
  }, []);

  useEffect(() => {
    let cancelled = false;
    const appliedAtStart = botsRefreshApplied.current;
    void takeInitialBootstrap(botId)
      .then((bootstrap) => {
        if (cancelled) return;
        const groupList = bootstrap.groups;
        setBootstrapMe(bootstrap.me);
        // Skip list/route writes only if a later refreshBots() successfully
        // committed (failed refreshes bump epoch but not botsRefreshApplied).
        const applyBotLists = appliedAtStart === botsRefreshApplied.current;
        if (applyBotLists) {
          setBots(bootstrap.bots);
          setBotSections(bootstrap.botSections);
          setArchivedBots(bootstrap.archivedBots);
          setArchivedGroups(bootstrap.archivedGroups);
          setGroups(groupList);
          setSpaces(bootstrap.spaces);
          setInitialBotsLoaded(true);
        }
        const firstRead = !chatListRead.current;
        chatListRead.current = true;
        // Bootstrap may finish after navigation or a newer snapshot/SSE update.
        // Seed only the selected DM, and use the same cursor guard as refreshes.
        const currentGroupId = routeGroupId.current;
        const currentBotId = routeBotId.current;
        if (
          !currentGroupId &&
          !teamView.current &&
          bootstrap.thread &&
          bootstrap.thread.botId === (currentBotId ?? bootstrap.bots[0]?.id)
        ) {
          const reconciled = reconcileRefreshedThread(
            snapshotRef.current,
            bootstrap.thread,
            computerRef.current,
            expandedHistoryThread.current === bootstrap.thread.threadId,
          );
          if (!activeBotId.current) bootstrappedThread.current = reconciled.snapshot;
          commitSnapshot(reconciled.snapshot);
          commitComputer(reconciled.computer);
          setRoutines(bootstrap.routines);
          setRoutinesBotId(bootstrap.thread.botId ?? null);
          markOnce("rk:renderer:bots-response");
          markOnce("rk:renderer:thread-response");
        }
        // A newer list may have come first. If it was empty, it knew no archived bots, so this
        // answer decides. If it had something, this answer is too old to open the setup.
        if (
          startsSetup.current &&
          firstRead &&
          bootstrap.bots.length === 0 &&
          bootstrap.archivedBots.length === 0 &&
          groupList.length === 0 &&
          bootstrap.archivedGroups.length === 0 &&
          !bootstrap.spaces.some((space) => space.hasContent)
        ) {
          navigate("/onboarding", { replace: true });
          return;
        }
        if (!applyBotLists || teamView.current) return;
        if (currentGroupId) {
          if (!groupList.some((group) => group.id === currentGroupId)) {
            navigate(firstThreadRoute(bootstrap.bots, groupList), { replace: true });
          }
          return;
        }
        if (currentBotId && bootstrap.bots.some((bot) => bot.id === currentBotId)) return;
        const selectedBotId = bootstrap.thread?.botId ?? bootstrap.bots[0]?.id;
        if (selectedBotId && selectedBotId !== currentBotId) {
          navigate(`/app/${selectedBotId}`, { replace: true });
        }
      })
      .catch(() => {
        if (cancelled) return;
        setBootstrapMe(null);
        refreshBots(true).catch(() => setFirstLoadFailed(true));
      });
    let refreshTimer: number | undefined;
    const refreshVisibleBots = () => {
      if (document.visibilityState !== "visible") return;
      window.clearTimeout(refreshTimer);
      refreshTimer = window.setTimeout(() => void refreshBots().catch(() => undefined), 50);
    };
    window.addEventListener("focus", refreshVisibleBots);
    document.addEventListener("visibilitychange", refreshVisibleBots);
    // Poll skips while a refresh is in flight; focus/visibility and event-driven
    // callers still bump botsRefreshEpoch so only the latest response applies.
    const poll = window.setInterval(() => {
      if (botsRefreshInFlight.current > 0) return;
      refreshVisibleBots();
    }, 5_000);
    return () => {
      cancelled = true;
      window.clearTimeout(refreshTimer);
      window.clearInterval(poll);
      window.removeEventListener("focus", refreshVisibleBots);
      document.removeEventListener("visibilitychange", refreshVisibleBots);
    };
  }, []);

  // The first answer also says who this person is. Without it the owner's settings stay hidden,
  // so ask for that part again until it is known.
  useEffect(() => {
    if (bootstrapMe !== null) return;
    return readUntilAnswered(
      () => rpc.me(),
      (me) => setBootstrapMe((current) => current ?? me),
    );
  }, [bootstrapMe]);

  useEffect(() => {
    let cancelled = false;
    void rpc.agentSkills
      .list()
      .then((skills) => {
        if (!cancelled) setAgentSkills(skills);
      })
      .catch(() => {
        if (!cancelled) setAgentSkills([]);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const refreshAgentSkills = useCallback(() => {
    void rpc.agentSkills
      .list()
      .then(setAgentSkills)
      .catch(() => undefined);
  }, []);

  // Replies offer "Speak" only when this is known.
  const voiceUnknown = voiceStatus === null;
  useEffect(() => {
    if (!voiceUnknown) return;
    return readUntilAnswered(
      () => rpc.voice.status(),
      (status) => setVoiceStatus((current) => current ?? status),
    );
  }, [voiceUnknown]);

  useEffect(() => {
    // Mirrors playback state for message rows without loading the speaker module.
    const unsubscribe = whenSpeakerReady((speaker) =>
      speaker.subscribe((state) => {
        setSpeakingMessageId(state.status === "idle" ? null : (state.messageId ?? null));
      }),
    );
    return unsubscribe;
  }, []);

  // Leaving the chat ends its call. Otherwise the microphone would be on again on the way back.
  const callOpen = callBotId !== null && callBotId === active?.id;
  useEffect(() => {
    if (!callOpen) setCallBotId(null);
  }, [callOpen, callBotId]);

  useEffect(() => {
    if (!active || !snapshot || snapshot.botId !== active.id) return;
    const news = newReplies.current;
    if (callOpen || !active.autoSpeak) {
      news.forget();
      return;
    }
    news.follow(snapshot);
    if (snapshot.run && ["running", "queued", "leased"].includes(snapshot.run.status)) return;
    const texts: string[] = [];
    let messageId: string | undefined;
    for (let message = news.next(snapshot); message; message = news.next(snapshot)) {
      const text = speechFromBlocks(message.blocks);
      if (!text) continue;
      texts.push(text);
      messageId = message.id;
    }
    if (!messageId) return;
    withSpeaker((speaker) => speaker.speak(texts, { botId: active.id, messageId }));
  }, [
    snapshot?.messages,
    snapshot?.run?.status,
    snapshot?.botId,
    snapshot?.threadId,
    active?.autoSpeak,
    active?.id,
    callOpen,
  ]);

  useEffect(() => {
    if (!active) return;
    // Opening a bot clears the manual unread flag so it can auto-read again.
    manuallyUnread.current.delete(active.id);
    const markVisibleBotRead = () => {
      markBotReadIfVisible(active.id);
    };
    markVisibleBotRead();
    window.addEventListener("focus", markVisibleBotRead);
    document.addEventListener("visibilitychange", markVisibleBotRead);
    return () => {
      window.removeEventListener("focus", markVisibleBotRead);
      document.removeEventListener("visibilitychange", markVisibleBotRead);
    };
  }, [active?.id, markBotReadIfVisible]);

  useEffect(() => {
    if (!active) return;
    const pendingJump = searchParamsRef.current.get("m");
    if (!pendingJump) {
      pinnedAroundRef.current = null;
    }
    screenRequest.current += 1;
    dispatchComputerError({ type: "dismiss" });
    const cached = computerCacheRef.current.get(active.id);
    if (cached) {
      // Paint the last-known computer instantly; refreshThread/refreshComputerScreen
      // below still run and reconcile with fresh data in the background.
      setScreenUrl(cached.screenUrl);
      commitComputer(cached.computer);
    } else {
      setScreenUrl(null);
    }
    expandedHistoryThread.current = null;
    historyEpoch.current += 1;
    const abort = new AbortController();
    const connection = pageConnectionSignal(abort.signal);
    void runThreadSubscription({
      signal: abort.signal,
      loadInitial: async () => {
        const primed = bootstrappedThread.current;
        bootstrappedThread.current = null;
        // Pending search jumps load the around-page separately; avoid replacing it with latest.
        return primed?.botId === active.id
          ? primed
          : pendingJump
            ? rpc.threads.get({ botId: active.id }, { signal: threadSnapshotSignal(abort.signal) })
            : refreshThread(active.id, threadSnapshotSignal(abort.signal));
      },
      loadHead: () =>
        rpc.threads.head({ botId: active.id }, { signal: threadSnapshotSignal(abort.signal) }),
      refresh: () => refreshThread(active.id, threadSnapshotSignal(abort.signal)),
      currentSnapshot: () => snapshotRef.current,
      subscribe: (cursor) =>
        rpc.threads.subscribe({ botId: active.id, cursor }, { signal: connection() }),
      beforeEvent: (event) => {
        if (isRunTerminalEvent(event) && event.runId) {
          terminalRunReceipts.current.add(event.runId);
          if (terminalRunReceipts.current.size > 100) {
            const oldest = terminalRunReceipts.current.values().next().value;
            if (oldest !== undefined) terminalRunReceipts.current.delete(oldest);
          }
        }
      },
      applyEvent: (event) =>
        applyThreadEvent(event, commitSnapshot, commitComputer, snapshotRef, computerRef),
      onEvent: (event) => {
        if (event.type === "thread.cleared") invalidateHistory();
        if (event.type === "bot.archived") {
          void refreshBots(true).catch(() => undefined);
        } else if (
          event.type === "bot.spawned" ||
          event.type === "bot.deleted" ||
          event.type === "bot.updated" ||
          event.type === "run.started" ||
          isRunTerminalEvent(event) ||
          event.type === "thread.cleared"
        ) {
          void refreshBots().catch(() => undefined);
        }
        if (event.type === "thread.message.created") {
          const blocks = (event.payload.blocks as Array<{ kind?: string }>) ?? [];
          if (blocks.some((block) => block.kind === "child_bot")) {
            void refreshBots().catch(() => undefined);
          }
          if (event.payload.role === "bot") markBotReadIfVisible(active.id);
        }
        // From another device or from the bot itself. A deleted one is told as updated.
        if (event.type === "routine.created" || event.type === "routine.updated") {
          void refreshRoutines(active.id);
        }
        if (
          isRunTerminalEvent(event) ||
          event.type === "run.waiting_input" ||
          event.type === "computer.placement.requested" ||
          event.type === "skill.teaching.stopped"
        ) {
          // waiting_input: reconcile ask cards if a stale post-send refresh raced SSE.
          void refreshThread(active.id).catch(() => undefined);
        } else if (isComputerStatusEvent(event)) {
          void refreshComputerScreen(active.id).catch(() => undefined);
        }
      },
    });
    return () => {
      abort.abort();
    };
  }, [active?.id, markBotReadIfVisible]);

  useEffect(() => {
    if (!groupId || !activeGroup) return;
    manuallyUnread.current.delete(activeGroup.id);
    readVisibleGroups.current.delete(groupId);
    const markVisibleGroupRead = () => {
      if (
        document.visibilityState !== "visible" ||
        !document.hasFocus() ||
        readVisibleGroups.current.has(groupId)
      )
        return;
      readVisibleGroups.current.add(groupId);
      void rpc.threads
        .markRead({ groupId })
        .then(() => {
          setGroups((current) => {
            const group = current.find((candidate) => candidate.id === groupId);
            if (!group?.unread) return current;
            return current.map((candidate) =>
              candidate.id === groupId ? { ...candidate, unread: false } : candidate,
            );
          });
        })
        .catch(() => {
          readVisibleGroups.current.delete(groupId);
        });
    };
    markVisibleGroupRead();
    window.addEventListener("focus", markVisibleGroupRead);
    document.addEventListener("visibilitychange", markVisibleGroupRead);
    const pendingJump = searchParamsRef.current.get("m");
    if (!pendingJump) {
      pinnedAroundRef.current = null;
      expandedHistoryThread.current = null;
    }
    historyEpoch.current += 1;
    const abort = new AbortController();
    const connection = pageConnectionSignal(abort.signal);
    void runThreadSubscription({
      signal: abort.signal,
      loadInitial: () =>
        pendingJump
          ? rpc.threads.get({ groupId }, { signal: threadSnapshotSignal(abort.signal) })
          : refreshGroupThread(groupId, threadSnapshotSignal(abort.signal)),
      loadHead: () => rpc.threads.head({ groupId }, { signal: threadSnapshotSignal(abort.signal) }),
      refresh: () => refreshGroupThread(groupId, threadSnapshotSignal(abort.signal)),
      currentSnapshot: () => snapshotRef.current,
      subscribe: (cursor) => rpc.threads.subscribe({ groupId, cursor }, { signal: connection() }),
      applyEvent: (event) =>
        applyThreadEvent(
          event,
          commitSnapshot,
          (next) => {
            if (isComputerStatusEvent(event) && event.botId !== computerBotIdRef.current) return;
            commitComputer(next);
          },
          snapshotRef,
          computerRef,
        ),
      onEvent: (event) => {
        if (event.type === "thread.cleared") invalidateHistory();
        if (isGroupMemberModelPinEvent(event)) {
          void refreshBots().catch(() => undefined);
        }
        if (event.type === "thread.message.created" && event.payload.role === "bot") {
          readVisibleGroups.current.delete(groupId);
          markVisibleGroupRead();
        }
        if (
          event.type === "run.started" ||
          event.type === "bot.updated" ||
          isRunTerminalEvent(event)
        ) {
          void refreshBots().catch(() => undefined);
        }
        if (
          isRunTerminalEvent(event) ||
          (event.type === "thread.message.created" && event.payload.role === "user") ||
          event.type === "run.waiting_input" ||
          event.type === "computer.placement.requested"
        ) {
          // waiting_input: reconcile ask cards if a stale post-send refresh raced SSE.
          void refreshGroupThread(groupId).catch(() => undefined);
        }
      },
    });
    return () => {
      window.removeEventListener("focus", markVisibleGroupRead);
      document.removeEventListener("visibilitychange", markVisibleGroupRead);
      abort.abort();
    };
  }, [activeGroup?.id, groupId]);

  const sidebarGroups = useMemo(() => {
    const needle = query.toLowerCase();
    const sidebarSpaces =
      spaces.length > 0
        ? spaces.map((space) =>
            space.id === bootstrapMe?.spaceId ? { ...space, bots, groups, botSections } : space,
          )
        : bootstrapMe
          ? [
              {
                id: bootstrapMe.spaceId,
                name: "Personal",
                isDefault: true,
                hasContent: true,
                canDelete: false,
                bots,
                groups,
                botSections,
              },
            ]
          : [];
    const showSpaceNames = sidebarSpaces.length > 1;
    return sidebarSpaces.flatMap((space) => {
      const visibleBots = space.bots.filter((bot) =>
        `${bot.name} ${bot.title ?? ""} ${bot.preview ?? ""}`.toLowerCase().includes(needle),
      );
      const visibleGroups = space.groups.filter((group) =>
        `${group.name} ${group.preview}`.toLowerCase().includes(needle),
      );
      const sections = groupBotsForSidebar(
        [
          ...visibleBots.map((chat) => ({ kind: "bot" as const, chat })),
          ...visibleGroups.map((chat) => ({ kind: "group" as const, chat })),
        ].map((item) => ({ ...item, pinned: item.chat.pinned, sectionId: item.chat.sectionId })),
        space.botSections,
      ).map((group, index) => ({
        ...group,
        sectionId: group.key.startsWith("section:") ? group.key.slice("section:".length) : null,
        key: showSpaceNames ? `space:${space.id}:${group.key}` : group.key,
        title: showSpaceNames
          ? group.title
            ? `${space.name} · ${group.title}`
            : space.name
          : group.title,
        showLock: showSpaceNames,
        emptySpaceId: undefined as string | undefined,
        spaceId: space.id,
        spaceName: space.name,
        canDeleteSpace: index === 0 && space.canDelete === true,
      }));
      if (sections.length > 0) return sections;
      // Keep empty spaces selectable; chat clicks are the only switch control.
      if (!showSpaceNames) return [];
      if (needle && (space.bots.length > 0 || space.groups.length > 0)) return [];
      return [
        {
          key: `space:${space.id}:empty`,
          title: space.name,
          bots: [],
          sectionId: null,
          showLock: true,
          emptySpaceId: space.id,
          spaceId: space.id,
          spaceName: space.name,
          canDeleteSpace: space.canDelete === true,
        },
      ];
    });
  }, [bootstrapMe, botSections, bots, groups, spaces, query]);

  /** Changing the space loads the page anew. Whether the person gives up what is open here. */
  const mayChangeSpace = useCallback(() => {
    const files = workspaceFilesSnapshot();
    if (files.saving || (files.dirty && !window.confirm(t`Unsaved changes`))) return false;
    return !terminalCloseGuard.current || terminalCloseGuard.current();
  }, [t]);
  const openSpaceChat = useCallback(
    (spaceId: string, path: string) => {
      setMobileSidebarOpen(false);
      const boundaryChanged = (selectedSpaceId() ?? bootstrapMe?.spaceId) !== spaceId;
      // Ask first: after a no, the requests of this page still have to name its own space.
      if (boundaryChanged && !mayChangeSpace()) return;
      // Persist the active space (including primary) so voice/RPC headers match the chat.
      const selectionStored = selectSpace(spaceId);
      if (!selectionStored) return;
      // Soft-navigate within the same space; reload only when the auth boundary changes
      // so bootstrapped bots/groups match the request header.
      if (boundaryChanged) {
        leaveWithoutAsking();
        window.location.assign(path);
        return;
      }
      navigate(path);
    },
    [bootstrapMe?.spaceId, mayChangeSpace, navigate],
  );
  useNotifications(({ spaceId, path }) => {
    setSettingsOpen(false);
    openSpaceChat(spaceId, path);
  });
  const chatListFailed = useCallback(
    (error: unknown) =>
      setChatListError(runSettingsMessage(actionMessage(error, t`Could not save. Try again.`))),
    [t],
  );
  const changeChatList = (
    request: Promise<unknown>,
    changed: () => unknown = () => refreshBots(),
  ) => {
    setChatListError(null);
    // Only the change itself is reported. A list that could not be read again did not undo it.
    void request.then(async () => {
      await Promise.resolve(changed()).catch(() => undefined);
    }, chatListFailed);
  };
  const flushBotOrder = useCallback(async () => {
    if (savingBotOrderRef.current) return;
    savingBotOrderRef.current = true;
    try {
      while (pendingBotOrderRef.current) {
        const botIds = pendingBotOrderRef.current;
        pendingBotOrderRef.current = null;
        try {
          await rpc.bots.reorder({ botIds });
          savedBotOrderRef.current = botIds;
          setChatListError(null);
        } catch (error) {
          // Keep a newer order queued during this failed save; only roll back
          // when nothing else is pending.
          if (pendingBotOrderRef.current === null) {
            chatListFailed(error);
            // Without a server the list cannot be read again, so go back first.
            const place = new Map(savedBotOrderRef.current.map((id, index) => [id, index]));
            setBots((list) =>
              [...list].sort(
                (a, b) => (place.get(a.id) ?? place.size) - (place.get(b.id) ?? place.size),
              ),
            );
            await refreshBots(false, true).catch(() => undefined);
          }
        }
      }
    } finally {
      savingBotOrderRef.current = false;
      // A reorder may have arrived while saving=true and returned early.
      if (pendingBotOrderRef.current) {
        void flushBotOrder();
      }
    }
  }, [chatListFailed, refreshBots]);
  const reorderRosterBot = useCallback(
    (sourceId: string, targetId: string, groupBotIds: string[]) => {
      if (!groupBotIds.includes(sourceId) || !groupBotIds.includes(targetId)) return;
      const current = botsRef.current;
      const reordered = reorderBotTo(current, sourceId, targetId);
      if (reordered === current) return;
      const next = [...reordered];
      if (!savingBotOrderRef.current) savedBotOrderRef.current = current.map((bot) => bot.id);
      botOrderEpochRef.current += 1;
      botsRef.current = next;
      setBots(next);
      pendingBotOrderRef.current = next.map((bot) => bot.id);
      void flushBotOrder();
    },
    [flushBotOrder],
  );
  const toggleSidebarSection = useCallback(
    (key: string) => {
      setCollapsedSidebarSections((previous) => {
        const next = new Set(previous);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        const storageKey = collapsedSidebarSectionsStorageKey(userId);
        if (storageKey) {
          try {
            window.localStorage.setItem(storageKey, JSON.stringify([...next]));
          } catch {
            // Keep the UI usable when storage is unavailable.
          }
        }
        return next;
      });
    },
    [userId],
  );
  const spaceQuery = query.trim();
  const showSpaceSearch = spaceQuery.length > 0;

  const spaceSearch = useSpaceSearch(spaceQuery);

  async function jumpToSearchHit(hit: SearchHit) {
    setQuery("");
    const params = new URLSearchParams();
    if (hit.messageId) params.set("m", hit.messageId);
    if (hit.routineId) params.set("routine", hit.routineId);
    navigate({
      pathname: hit.groupId ? `/app/g/${hit.groupId}` : `/app/${hit.botId}`,
      search: params.toString() ? `?${params.toString()}` : undefined,
    });
  }

  async function jumpToMessage(
    target: { botId?: string; groupId?: string; messageId: string },
    signal?: AbortSignal,
  ): Promise<"applied" | "superseded" | "stale"> {
    const threadTarget = searchHitThreadTarget(target);
    const epoch = historyEpoch.current;
    jumpGeneration.current += 1;
    const jumpId = jumpGeneration.current;
    const [snap, page] = await Promise.all([
      rpc.threads.get(threadTarget, { signal }),
      rpc.threads.messages(
        { ...threadTarget, around: { messageId: target.messageId } },
        { signal },
      ),
    ]);
    if (signal?.aborted || jumpId !== jumpGeneration.current) return "superseded";
    if (target.groupId && activeGroupId.current !== target.groupId) return "superseded";
    if (target.botId && activeBotId.current !== target.botId) return "superseded";
    // Never pin a page fetched before a clear. Only a still-current jump can retry.
    if (epoch !== historyEpoch.current) return "stale";
    const targetInPage = userVisibleMessages(page.messages, { includePeerReceipts: true }).some(
      (message) => message.id === target.messageId,
    );
    expandedHistoryThread.current = targetInPage ? page.threadId : null;
    // The newest messages come back below the old page later. They are not new then. The old page
    // may overlap with one from an earlier jump, so it does not count as old by itself.
    if (targetInPage) {
      newReplies.current.skip(snap);
      newReplies.current.skip({ ...snap, messages: page.messages });
    }
    pinnedAroundRef.current = targetInPage
      ? {
          ...threadTarget,
          messageId: target.messageId,
          threadId: page.threadId,
          messages: page.messages,
          olderCursor: page.olderCursor,
        }
      : null;
    if (targetInPage) initiallyScrolledThread.current = page.threadId;
    commitSnapshot({
      ...snap,
      messages: targetInPage ? page.messages : snap.messages,
      olderCursor: targetInPage ? page.olderCursor : snap.olderCursor,
    });
    if (threadTarget.botId) {
      commitComputer(snap.computer ?? null);
      // Don't block parent-scroll on routines metadata; a list failure must not abort the jump.
      void refreshRoutines(threadTarget.botId);
    } else {
      commitComputer(null);
      setRoutines([]);
      setRoutinesBotId(null);
    }
    window.requestAnimationFrame(() => {
      if (epoch !== historyEpoch.current || jumpId !== jumpGeneration.current) return;
      if (!targetInPage) {
        const element = messageScroll.current;
        if (element) {
          element.scrollTop = element.scrollHeight;
          initiallyScrolledThread.current = page.threadId;
        }
        return;
      }
      document
        .querySelector(`[data-message-id="${target.messageId}"]`)
        ?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
    return "applied";
  }

  // The routine panel copies a routine's data into local draft state at click time
  // rather than deriving it from `active`, so it goes stale across a bot switch —
  // without this, Save on bot B could silently update bot A's routine.
  // It stands before the effects that open a routine: a bot can arrive together with its
  // routines, and then those must have the last word.
  useEffect(() => {
    setEditingRoutine(null);
    setDeleteRoutineTarget(null);
    setPanel((current) => (current === "routine" ? null : current));
  }, [active?.id]);

  useEffect(() => {
    const messageId = searchParams.get("m");
    const routineId = searchParams.get("routine");
    // Wait for the subscription to initialize history before fetching the page.
    // Routines and unrelated query changes must not restart the same jump.
    const wanted =
      activeGroup && messageId
        ? { groupId: activeGroup.id, messageId }
        : messageId && botId && active?.id === botId
          ? { botId, messageId }
          : null;
    const wantedKey = JSON.stringify(wanted);
    if (urlJump.current && urlJump.current.key !== wantedKey) {
      urlJump.current.abort.abort();
      urlJump.current = null;
    }
    if (wanted && !urlJump.current) {
      const jump = { key: wantedKey, abort: new AbortController() };
      urlJump.current = jump;
      const jumpFromUrl = async () => {
        // Retry once if history changed. Keep the key until the URL changes, even
        // if routines update before the router commits the replacement.
        for (let attempt = 0; attempt < 2; attempt++) {
          const result = await jumpToMessage(wanted, jump.abort.signal).catch(() => null);
          const { params, set } = latestSearch.current;
          if (urlJump.current !== jump || params.get("m") !== wanted.messageId) return;
          if (result === "stale" && attempt === 0) continue;
          // As before, a finished jump consumes only the jump parameter, whether its page was
          // committed, a newer in-page jump took over, the request failed or the retry ran out.
          const next = new URLSearchParams(params);
          next.delete("m");
          set(next, { replace: true });
          return;
        }
      };
      void jumpFromUrl();
    }
    if (!active) return;
    if (routineId && routinesBotId === active.id) {
      const routine = routines.find((item) => item.id === routineId);
      if (routine) {
        setRoutineDraft(draftFromRoutine(routine));
        setRoutineWebhookSecret(null);
        setEditingRoutine(routine);
        setPanel("routine");
      } else {
        setWorkspaceTab("routines");
        setPanel("computer");
      }
      const next = new URLSearchParams(searchParams);
      next.delete("routine");
      setSearchParams(next, { replace: true });
    }
  }, [active?.id, activeGroup?.id, botId, routines, routinesBotId, searchParams, setSearchParams]);
  const activeSnapshot = inGroup
    ? snapshot?.groupId === groupId
      ? snapshot
      : null
    : snapshot?.botId === active?.id
      ? snapshot
      : null;
  const dockWaitingCount = useMemo(() => {
    const view = openDockSnapshot(
      Boolean(active) || inGroup,
      activeSnapshot
        ? { threadId: activeSnapshot.threadId, runs: activeThreadRuns(activeSnapshot) }
        : null,
    );
    return countOwnerWaiting({
      bots,
      groups,
      spaces,
      currentSpaceId: bootstrapMe?.spaceId,
      snapshot: view.snapshot,
      viewingThreadId: view.viewingThreadId,
    });
  }, [active, activeSnapshot, bots, bootstrapMe?.spaceId, groups, inGroup, spaces]);
  useEffect(() => {
    if (!initialBotsLoaded) return;
    publishDockWaitingCount(dockWaitingCount);
  }, [dockWaitingCount, initialBotsLoaded]);
  const activeDraftKey = composerDraftKey(userId, inGroup ? groupId : active?.id);
  const keptReply = replies[activeDraftKey];
  // A page around an old message lacks the newest messages, so it cannot say that one is gone.
  const wholeSnapshot =
    pinnedAroundRef.current?.threadId === activeSnapshot?.threadId ? null : activeSnapshot;
  const activeReply = keptReply && canReplyTo(keptReply.message, wholeSnapshot) ? keptReply : null;
  const storedReply = keptReply?.message ?? null;
  const activeReplyTarget = activeReply?.message ?? null;
  const activeReplyQuote = activeReply?.quote ?? null;
  const replyTo = (message: ThreadMessage, quote: string | null) =>
    setReplies((current) => ({ ...current, [activeDraftKey]: { message, quote } }));
  const clearReply = useCallback((draftKey: string, sent?: ThreadMessage | null) => {
    setReplies((current) => {
      // Another reply may have been chosen while the message was sent.
      if (!current[draftKey] || (sent !== undefined && current[draftKey].message.id !== sent?.id))
        return current;
      const { [draftKey]: _, ...others } = current;
      return others;
    });
  }, []);
  const currentRuns = activeThreadRuns(activeSnapshot);
  const answerableAskIds = useMemo(() => answerableAskMessageIds(activeSnapshot), [activeSnapshot]);
  const workingRuns = currentRuns.filter((run) =>
    ["running", "queued", "leased"].includes(run.status),
  );
  const transcriptRunning = workingRuns.length > 0;
  const composerRunning = currentRuns.some((run) => isActive(run.status));
  const runError = threadRunError(activeSnapshot, dismissedRunErrorIds);
  const displayedRunError = !sendError ? runError : null;
  const displayedRunErrorId = displayedRunError ? (activeSnapshot?.run?.id ?? null) : null;
  const handleRunErrorPresented = useCallback((runId: string) => {
    rememberSeenRunErrorId(runId);
  }, []);
  const transcriptMessages = useMemo(
    () => userVisibleMessages(activeSnapshot?.messages ?? [], { includePeerReceipts: true }),
    [activeSnapshot?.messages],
  );
  const transcriptArtifactTarget = useMemo<ArtifactTarget>(
    () => (inGroup ? { groupId: groupId ?? "" } : { botId: active?.id ?? "" }),
    [active?.id, groupId, inGroup],
  );
  const transcriptMembers = activeSnapshot?.members ?? activeGroup?.members;
  const resolveTranscriptBot = useCallback(
    (botId: string) => {
      const bot = bots.find((candidate) => candidate.id === botId);
      if (bot) return bot;
      return transcriptMembers?.find((member) => member.botId === botId);
    },
    [bots, transcriptMembers],
  );
  // A bot can have a second run waiting; it is still one bot.
  const workingBotIds = [...new Set(workingRuns.map((run) => run.botId))];
  const workingBots: (GroupAvatarMember & WorkingIndicatorBot)[] = workingBotIds.map((botId) => {
    const run = activeMemberRun(workingRuns, botId)!;
    const bot = resolveTranscriptBot(run.botId);
    return {
      botId: run.botId,
      color: bot?.color ?? FALLBACK_BOT_COLOR,
      name: bot?.name,
      status: run.status,
      retrying: run.providerRetryAt != null,
      waitsForScreen: waitsForScreenRequest(run, currentRuns),
    };
  });
  const resolveTranscriptMemberName = useCallback(
    (botId: string | undefined) => memberName(transcriptMembers, botId),
    [transcriptMembers],
  );
  const replyTargetName = activeReplyTarget
    ? activeReplyTarget.role === "user"
      ? t`You`
      : (resolveTranscriptMemberName(activeReplyTarget.botId) ?? active?.name ?? t`Bot`)
    : undefined;
  const composerMentionTargets = useMemo(
    () =>
      buildComposerMentionOptions({
        query: "",
        includeEveryone: inGroup,
        currentGroupId: groupId,
        bots: bots.map((bot) => ({ id: bot.id, name: bot.name, color: bot.color })),
        groups: groups.map((group) => ({ id: group.id, name: group.name })),
        routines: mentionRoutines.map((routine) => ({
          id: routine.id,
          name: routine.name,
          crons: routine.crons,
          botId: routine.botId,
          botName: routine.botName,
        })),
        connectors: mentionConnectors,
      }),
    [bots, groupId, groups, inGroup, mentionConnectors, mentionRoutines],
  );
  const shellReady =
    initialBotsLoaded &&
    (dashboard ||
      team ||
      board ||
      (inGroup
        ? Boolean(activeGroup && activeSnapshot)
        : bots.length === 0 || Boolean(active && activeSnapshot)));
  const refreshThreadRef = useRef(refreshThread);
  refreshThreadRef.current = refreshThread;
  const refreshGroupThreadRef = useRef(refreshGroupThread);
  refreshGroupThreadRef.current = refreshGroupThread;
  const loadOlderMessagesRef = useRef(loadOlderMessages);
  loadOlderMessagesRef.current = loadOlderMessages;
  const jumpToMessageRef = useRef(jumpToMessage);
  jumpToMessageRef.current = jumpToMessage;

  const mentionBotsKey = useMemo(
    () => bots.map((bot) => `${bot.id}:${bot.name}`).join(","),
    [bots],
  );
  const botsForMentionsRef = useRef(bots);
  botsForMentionsRef.current = bots;
  const [connectionChanges, setConnectionChanges] = useState(0);
  useEffect(() => {
    const changed = () => setConnectionChanges((count) => count + 1);
    window.addEventListener("connections:changed", changed);
    return () => window.removeEventListener("connections:changed", changed);
  }, []);
  const [mentionListOpened, setMentionListOpened] = useState(0);
  const connectionsUnread = useRef(false);
  /** Routines change while the page is open. Connections only need it after a failed read. */
  const refreshMentions = useCallback(() => {
    setMentionListOpened((count) => count + 1);
    if (connectionsUnread.current) setConnectionChanges((count) => count + 1);
  }, []);

  useEffect(() => {
    const bots = botsForMentionsRef.current;
    if (!initialBotsLoaded || bots.length === 0) {
      setMentionRoutines([]);
      return;
    }
    // With many bots, a list that opens again must not wait for the reads before it.
    const abort = new AbortController();
    const botNameById = new Map(bots.map((bot) => [bot.id, bot.name]));
    void Promise.all(
      bots.map((bot) =>
        rpc.routines
          .list({ botId: bot.id }, { signal: abort.signal })
          .then((rows) =>
            rows.map((routine) => ({
              ...routine,
              botName: botNameById.get(bot.id) ?? bot.name,
            })),
          )
          .catch(() => null),
      ),
    ).then((lists) => {
      if (abort.signal.aborted) return;
      // A bot whose routines could not be read keeps the ones that are known.
      setMentionRoutines((known) => {
        const knownOf = (botId: string) => known.filter((routine) => routine.botId === botId);
        return bots.flatMap((bot, index) => lists[index] ?? knownOf(bot.id));
      });
    });
    return () => abort.abort();
  }, [initialBotsLoaded, mentionBotsKey, mentionListOpened]);

  useEffect(() => {
    if (!initialBotsLoaded || botsForMentionsRef.current.length === 0) {
      setMentionConnectors([]);
      return;
    }
    let cancelled = false;
    void Promise.all([
      rpc.connections.list().catch(() => null),
      rpc.connections.catalog({}).catch(() => null),
    ]).then(([connections, catalog]) => {
      if (cancelled) return;
      connectionsUnread.current = !connections || !catalog;
      if (!connections) return;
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
      for (const item of catalog ?? []) {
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
  }, [initialBotsLoaded, mentionBotsKey, connectionChanges]);

  useLayoutEffect(() => {
    if (initialBotsLoaded) {
      markOnce("rk:renderer:bots-committed");
      markAfterPaint("rk:renderer:bots-painted");
    }
    if (active && snapshot?.botId === active.id) {
      markOnce("rk:renderer:thread-committed");
      markAfterPaint("rk:renderer:thread-painted");
    }
    if (shellReady) {
      markOnce("rk:renderer:shell-ready");
      markAfterPaint("rk:renderer:shell-painted");
    }
  }, [active, initialBotsLoaded, shellReady, snapshot?.botId]);

  useLayoutEffect(() => {
    const pin = pinnedAroundRef.current;
    if (inGroup) {
      if (!groupId || !snapshot || snapshot.groupId !== groupId) return;
      if (initiallyScrolledThread.current === snapshot.threadId) return;
      if (expandedHistoryThread.current === snapshot.threadId) return;
      if (pin?.groupId === groupId) return;
    } else {
      if (!active || !snapshot || snapshot.botId !== active.id) return;
      if (initiallyScrolledThread.current === snapshot.threadId) return;
      if (expandedHistoryThread.current === snapshot.threadId) return;
      if (pin?.botId === active.id) return;
    }
    const element = messageScroll.current;
    if (!element) return;
    element.scrollTop = element.scrollHeight;
    initiallyScrolledThread.current = snapshot.threadId;
  }, [active, groupId, inGroup, snapshot?.botId, snapshot?.groupId, snapshot?.threadId]);

  const openBot = useCallback((id: string) => navigate(`/app/${id}`), [navigate]);
  const loadOlder = useCallback(() => loadOlderMessagesRef.current(), []);
  const jumpToReplyMessage = useCallback((messageId: string) => {
    const existing = document.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`);
    if (existing) {
      // Cancel any in-flight around-fetch so it cannot overwrite this scroll.
      jumpGeneration.current += 1;
      existing.scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }
    const groupId = activeGroupId.current;
    if (groupId) {
      void jumpToMessageRef.current({ groupId, messageId });
      return;
    }
    const botId = activeBotId.current;
    if (botId) void jumpToMessageRef.current({ botId, messageId });
  }, []);
  const answerMessage = useCallback(async (message: ThreadMessage, text: string) => {
    const botId = activeBotId.current;
    const groupId = activeGroupId.current;
    if (!botId && !groupId) return;
    await rpc.threads.answer({
      ...(groupId ? { groupId } : { botId: botId! }),
      runId: message.runId ?? "",
      messageId: message.id,
      answer: text,
    });
    // The card closes now, also when the news from the server is late.
    updateSnapshot((current) =>
      current
        ? {
            ...current,
            messages: current.messages.map((item) =>
              item.id === message.id
                ? { ...item, blocks: answeredAskBlocks(item.blocks, text) }
                : item,
            ),
          }
        : current,
    );
    // The answer is sent. A failure reported now would make people answer twice.
    if (groupId && activeGroupId.current === groupId) {
      await refreshGroupThreadRef.current(groupId).catch(() => undefined);
    } else if (botId && activeBotId.current === botId) {
      await refreshThreadRef.current(botId).catch(() => undefined);
    }
  }, []);
  const reactToMessage = useCallback(
    async (message: ThreadMessage, reaction: MessageReaction, edit?: FeedbackEdit) => {
      const botId = activeBotId.current;
      const groupId = activeGroupId.current;
      if (!botId && !groupId) return;
      try {
        await rpc.threads.react({
          ...(groupId ? { groupId } : { botId: botId! }),
          messageId: message.id,
          reaction,
          ...edit,
          clientNonce: newClientNonce(),
        });
      } catch (error) {
        const stillHere = groupId
          ? activeGroupId.current === groupId
          : activeBotId.current === botId;
        if (!stillHere) return;
        setSendError(actionMessage(error, t`Could not update reaction`));
      }
    },
    [t],
  );
  const onAttachmentPick = useCallback(
    async (files: FileList | readonly File[] | null) => {
      const threadKey = activeGroupId.current ?? activeBotId.current;
      if (!threadKey || !files?.length) return;
      const existing = attachmentsForThread(pendingAttachmentsRef.current, threadKey);
      const {
        attachments: next,
        skipped,
        limitHit,
      } = prepareComposerAttachments(existing.length, Array.from(files), threadKey);
      if (next.length) {
        pendingAttachmentsRef.current = [...pendingAttachmentsRef.current, ...next];
        setPendingAttachments(pendingAttachmentsRef.current);
      }
      setAttachmentNotice(
        limitHit
          ? t`Up to 4 files, 10 MB each`
          : skipped.length
            ? t`Unsupported file type: ${skipped.join(", ")}`
            : null,
      );
      if (fileInputRef.current) fileInputRef.current.value = "";
    },
    [t],
  );
  const removeAttachment = useCallback((attachment: PendingAttachment) => {
    revokePendingAttachmentPreviews([attachment]);
    setPendingAttachments((current) => current.filter((item) => item.id !== attachment.id));
  }, []);
  /** Resolves to false when the message was not sent, so the composer can put it back. */
  const sendMessage = useCallback(
    async (text: string, mentions: ComposerMention[] = []): Promise<boolean> => {
      const initialBotTarget = activeBotId.current;
      const initialGroupTarget = activeGroupId.current;
      if ((!initialBotTarget && !initialGroupTarget) || sending) return false;
      const originThreadKey = initialGroupTarget ?? initialBotTarget;
      const attachments = attachmentsForThread(pendingAttachments, originThreadKey);
      const plan = resolveComposerSendPlan({
        text,
        mentions,
        hasAttachments: attachments.length > 0,
      });
      if (plan.isNoOp) return false;
      const reroutedToGroup = Boolean(
        plan.rerouteGroupId && plan.rerouteGroupId !== initialGroupTarget,
      );
      const groupTarget = plan.rerouteGroupId ?? initialGroupTarget;
      const botTarget = reroutedToGroup ? undefined : initialBotTarget;
      const trimmed = plan.trimmed;
      const sendKey = JSON.stringify([
        groupTarget ?? botTarget,
        trimmed,
        plan.mentionPayload,
        attachments.map((attachment) => attachment.id),
        activeReplyTarget?.id,
        activeReplyQuote,
      ]);
      const draftKey = composerDraftKey(userId, originThreadKey);
      const failedBefore = composerDrafts.failedSend(draftKey);
      const attempt = sendAttempt(failedBefore, sendKey, plan.routineIds);
      const { nonce: clientNonce, routineNonces } = attempt;
      const keepFailedSend = () => composerDrafts.setFailedSend(draftKey, attempt);
      setSending(true);
      setSendError(null);
      const dropDelayedSetup = () => {
        // Only after successful engagement so a failed upload/send keeps the setup card.
        if (initialBotTarget && focusPromptBotIdRef.current === initialBotTarget) {
          cancelFocusPrompt();
        }
      };
      try {
        if (plan.shouldRunRoutines) {
          await Promise.all(
            plan.routineIds.map((routineId) =>
              rpc.routines.testRun({
                routineId,
                clientNonce: `routine-mention:${routineNonces[routineId]}:${routineId}`,
              }),
            ),
          );
        }
        if (!plan.shouldSend) {
          composerDrafts.sent(draftKey, attempt, failedBefore);
          dropDelayedSetup();
          clearReply(draftKey, storedReply);
          revokePendingAttachmentPreviews(attachments);
          setPendingAttachments((current) =>
            current.filter((attachment) => !attachments.includes(attachment)),
          );
          setAttachmentNotice(null);
          if (reroutedToGroup && groupTarget) {
            navigate(`/app/g/${groupTarget}`);
            return true;
          }
          if (groupTarget && activeGroupId.current === groupTarget) {
            void refreshGroupThreadRef.current(groupTarget).catch(() => undefined);
          } else if (botTarget && activeBotId.current === botTarget) {
            void refreshThreadRef.current(botTarget).catch(() => undefined);
          }
          return true;
        }
        const artifactIds: string[] = [];
        for (const pending of attachments) {
          const mimeType = inferAttachmentMimeType(pending.file.name, pending.file.type);
          if (!mimeType) {
            keepFailedSend();
            setSendError(t`Unsupported file type: ${pending.file.name}`);
            return false;
          }
          const contentBase64 = await readFileAsBase64(pending.file);
          const artifact = await rpc.artifacts.create(
            groupTarget
              ? { groupId: groupTarget, name: pending.file.name, mimeType, contentBase64 }
              : { botId: botTarget!, name: pending.file.name, mimeType, contentBase64 },
          );
          artifactIds.push(artifact.id);
        }
        // An upload can end after the person has opened another chat, which must stay where it is.
        if (groupTarget ? activeGroupId.current === groupTarget : activeBotId.current === botTarget)
          setTranscriptSends((count) => count + 1);
        if (groupTarget) {
          const sent = await rpc.threads.send({
            groupId: groupTarget,
            clientNonce,
            text: trimmed || undefined,
            mentions: plan.mentionPayload.length ? plan.mentionPayload : undefined,
            artifactIds: artifactIds.length ? artifactIds : undefined,
            replyToMessageId: reroutedToGroup ? undefined : activeReplyTarget?.id,
            replyQuote: reroutedToGroup ? undefined : (activeReplyQuote ?? undefined),
          });
          if (activeGroupId.current === groupTarget) {
            updateSnapshot((current) => applyChiefReceipt(current, sent.receipt));
          }
        } else if (botTarget) {
          const sent = await rpc.threads.send({
            botId: botTarget,
            clientNonce,
            text: trimmed || undefined,
            mentions: plan.mentionPayload.length ? plan.mentionPayload : undefined,
            artifactIds: artifactIds.length ? artifactIds : undefined,
            replyToMessageId: activeReplyTarget?.id,
            replyQuote: activeReplyQuote ?? undefined,
          });
          if (activeBotId.current === botTarget && sent.kind !== "receipt-only") {
            updateSnapshot((current) =>
              applyThreadSendReceipt(
                current,
                {
                  botId: botTarget,
                  runId: sent.runId,
                  taskId: sent.taskId,
                },
                terminalRunReceipts.current,
              ),
            );
          }
        }
        composerDrafts.sent(draftKey, attempt, failedBefore);
        dropDelayedSetup();
        clearReply(draftKey, storedReply);
        revokePendingAttachmentPreviews(attachments);
        setPendingAttachments((current) =>
          current.filter((attachment) => !attachments.includes(attachment)),
        );
        // Refresh sidebar status even when a bot→group reroute navigates away below.
        void refreshBots().catch(() => undefined);
        if (reroutedToGroup && groupTarget) {
          navigate(`/app/g/${groupTarget}`);
          return true;
        }
        if (groupTarget && activeGroupId.current === groupTarget) setAttachmentNotice(null);
        if (botTarget && activeBotId.current === botTarget) setAttachmentNotice(null);
        // The write is acknowledged; a display refresh must not block the next send
        // or report a stored message as a failed submission.
        if (groupTarget) void refreshGroupThreadRef.current(groupTarget).catch(() => undefined);
        else if (botTarget) void refreshThreadRef.current(botTarget).catch(() => undefined);
        return true;
      } catch (error) {
        keepFailedSend();
        const message = actionMessage(error, t`Could not send your message; try again.`);
        if (reroutedToGroup && groupTarget) {
          setSendError(message);
        } else if (groupTarget && activeGroupId.current === groupTarget) {
          setSendError(message);
        } else if (botTarget && activeBotId.current === botTarget) {
          setSendError(message);
        }
        return false;
      } finally {
        setSending(false);
      }
    },
    [
      activeReplyTarget?.id,
      activeReplyQuote,
      storedReply,
      clearReply,
      navigate,
      pendingAttachments,
      sending,
      t,
      userId,
    ],
  );
  const followUpMessage = useCallback(async (text: string) => {
    const id = activeBotId.current;
    if (!id) return;
    await rpc.threads.followUp({ botId: id, text });
    // It is sent, so a failed read must not make a caller say it again.
    await refreshThreadRef.current(id).catch(() => undefined);
  }, []);
  const stopRun = useCallback(async () => {
    if (sending) return;
    setSending(true);
    try {
      const botTarget = activeBotId.current;
      const groupTarget = activeGroupId.current;
      if (groupTarget) {
        setSendError(null);
        try {
          await rpc.threads.stop({ groupId: groupTarget });
        } catch (error) {
          if (activeGroupId.current === groupTarget) {
            setSendError(actionMessage(error, t`Failed to stop`));
          }
          return;
        }
        // Stop has no terminal event; clear run UI before refresh races with in-flight gets.
        if (activeGroupId.current === groupTarget) {
          updateSnapshot((prev) =>
            prev && prev.groupId === groupTarget ? clearActiveThreadRuns(prev) : prev,
          );
        }
        await refreshGroupThreadRef.current(groupTarget).catch(() => undefined);
        return;
      }
      if (!botTarget) return;
      setSendError(null);
      try {
        await rpc.threads.stop({ botId: botTarget });
      } catch (error) {
        if (activeBotId.current === botTarget) {
          setSendError(actionMessage(error, t`Failed to stop`));
        }
        return;
      }
      // Stop does not emit a terminal thread event. Clear local run/busy immediately so a
      // superseded in-flight refresh (older cursor) cannot leave Stop enabled / Take control
      // blocked while the API is already idle.
      if (activeBotId.current === botTarget) {
        updateSnapshot((prev) =>
          !prev || (prev.botId !== botTarget && prev.botId) ? prev : clearActiveThreadRuns(prev),
        );
        const currentComputer = computerRef.current;
        if (currentComputer?.busyBotName) {
          commitComputer({ ...currentComputer, busyBotName: null });
        }
      }
      await refreshThreadRef.current(botTarget).catch(() => undefined);
    } finally {
      setSending(false);
    }
  }, [sending, t]);
  const stopTeaching = useCallback(async () => {
    const id = activeBotId.current;
    if (!id || teachBusy) return;
    const recording = taughtSkills.find(
      (skill) => skill.status === "recording" && taughtSkillsBotId === id,
    );
    if (!recording) return;
    setTeachBusy(true);
    try {
      setSendError(null);
      await settleTeachInput(teachInputQueue);
      await rpc.skills.stop({ skillId: recording.id });
      await refreshThreadRef.current(id).catch(() => undefined);
      setComputerOpen(false);
    } catch (error) {
      if (activeBotId.current === id)
        setSendError(actionMessage(error, t`Could not stop teaching. Try again.`));
    } finally {
      setTeachBusy(false);
    }
  }, [teachBusy, taughtSkills, taughtSkillsBotId, t]);
  // Transcript and MessageView are memoized; these must stay referentially stable or every
  // Shell state change re-renders the whole transcript.
  const refreshActiveThread = useCallback(async () => {
    const groupId = activeGroupId.current;
    if (groupId) {
      await refreshGroupThreadRef.current(groupId);
      return;
    }
    const id = activeBotId.current;
    if (!id) return;
    await refreshThreadRef.current(id);
  }, []);
  // Teach chrome needs skills applied before this resolves — refreshThread only
  // kicks skills.list off in the background, so Stop teaching would never mount
  // if that background call failed or lagged behind local recovery.
  const refreshActiveTeaching = useCallback(async () => {
    const id = activeBotId.current;
    if (!id) return;
    await refreshThreadRef.current(id);
    const skills = await rpc.skills.list({ botId: id });
    if (activeBotId.current !== id) return;
    setTaughtSkills(skills);
    setTaughtSkillsBotId(id);
  }, []);
  const addSkillRoutine = useCallback((name: string, prompt: string) => {
    setRoutineDraft({ ...emptyRoutineDraft(), name, prompt });
    setRoutineWebhookSecret(null);
    setEditingRoutine(null);
    setPanel("routine");
  }, []);
  /** A call reads what is new, so it starts at the end of the chat, not at an old message. */
  async function openCall(id: string) {
    if (expandedHistoryThread.current) {
      invalidateHistory();
      await refreshThread(id).catch(() => undefined);
      if (activeBotId.current !== id) return;
    }
    setCallBotId(id);
  }

  async function openVoice(id: string) {
    let status = voiceStatus;
    if (!status) {
      // Not read yet, or reading it failed. That does not mean that voice is not set up.
      const answer = Promise.race([rpc.voice.status(), voiceStatusRefreshTimeout()]);
      status = await answer.catch(() => null);
      if (status) setVoiceStatus(status);
      if (activeBotId.current !== id) return;
    }
    if (status?.ready) await openCall(id);
    else openSettings("voice");
  }

  const speakingMessageIdRef = useRef(speakingMessageId);
  speakingMessageIdRef.current = speakingMessageId;
  const speakMessage = useCallback(
    (message: ThreadMessage) => {
      if (speakingMessageIdRef.current === message.id) {
        withSpeaker((speaker) => speaker.stop());
        return;
      }
      const text = speechFromBlocks(message.blocks);
      const id = message.botId ?? activeBotId.current;
      if (!text || !id) return;
      const chat = activeGroupId.current ?? activeBotId.current;
      const report = (problem: string) => {
        if (chat === (activeGroupId.current ?? activeBotId.current)) setSendError(problem);
      };
      setSendError(null);
      void withSpeaker(
        async (speaker) => {
          await speaker.speak(text, { botId: id, messageId: message.id });
          if (speaker.state.error) report(speaker.state.error);
        },
        () => report(t`Voice failed`),
      );
    },
    [t],
  );

  async function createGroup(input: { name: string; botIds: string[] }) {
    const group = await rpc.groups.create(input);
    setGroups((current) =>
      current.some((item) => item.id === group.id) ? current : [group, ...current],
    );
    navigate(`/app/g/${group.id}`);
    setPanel(null);
    await refreshBots().catch(() => undefined);
  }

  function cancelFocusPrompt() {
    focusPromptAbortRef.current?.abort();
    focusPromptAbortRef.current = null;
    focusPromptBotIdRef.current = null;
  }

  function setBotsSidebarCollapsedPref(collapsed: boolean) {
    setBotsSidebarCollapsed(collapsed);
    writeBotsSidebarCollapsed(userId, collapsed);
  }

  useEffect(
    () =>
      desktopBridge()?.integrations?.onReturn((id) => {
        setIntegrationFocus(id || undefined);
        setSettingsSection("integrations");
        setSettingsOpen(true);
      }),
    [],
  );

  const [settingsProvider, setSettingsProvider] = useState<string | undefined>();
  function openSettings(
    section: SettingsSection = "general",
    provider?: string,
    integration?: string,
  ) {
    setIntegrationFocus(integration);
    setSettingsProvider(provider);
    setSettingsSection(section);
    setSettingsOpen(true);
  }

  // An insight opens the exact place to act; the bot-scoped ones wait for that bot to be active.
  const [insightAction, setInsightAction] = useState<InsightAction | null>(null);
  useEffect(() => {
    const listener = (event: Event) => {
      const action = (event as CustomEvent<InsightAction>).detail;
      if (action.kind === "memory-settings") openSettings("memory");
      else if (action.kind === "learning-settings") openSettings("learning");
      else if (action.kind === "connection") openSettings("models", action.provider);
      else if (action.kind === "bot-model" || action.kind === "routine") {
        setSettingsOpen(false);
        setInsightAction(action);
        navigate(`/app/${action.botId}`);
      }
    };
    window.addEventListener(INSIGHT_ACTION_EVENT, listener);
    return () => window.removeEventListener(INSIGHT_ACTION_EVENT, listener);
    // openSettings and navigate only forward to state setters here; nothing this
    // listener reads goes stale, so it mounts once like the file's other listeners.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (!insightAction || !("botId" in insightAction) || active?.id !== insightAction.botId) return;
    setInsightAction(null);
    if (insightAction.kind === "bot-model") openBotModelSettings();
    else if (insightAction.kind === "routine") {
      const name = insightAction.prompt.split("\n")[0]!.slice(0, 60);
      setRoutineDraft({ ...emptyRoutineDraft(), name, prompt: insightAction.prompt });
      setRoutineWebhookSecret(null);
      setEditingRoutine(null);
      setPanel("routine");
    }
  }, [insightAction, active?.id]);

  async function createBot(input: {
    name: string;
    title: string;
    description: string;
    computerMode: ComputerMode;
    isolatedComputer?: { connectionId: string | null };
    computerLocation: "host" | "sandbox";
  }) {
    const isFirstBot = botsRef.current.length === 0;
    const bot = await rpc.bots.create({
      ...normalizeCreateBotProfile(input),
      notifyOnFinish: true,
      computerMode: input.computerMode,
      computerLocation: input.computerLocation,
      isolatedComputer: input.isolatedComputer,
    });
    setBots((current) =>
      current.some((item) => item.id === bot.id) ? current : [bot, ...current],
    );
    navigate(`/app/${bot.id}`);
    setPanel(null);
    // Register cancellation before awaiting start so leaving the bot during
    // startup cannot miss the abort and still schedule a late focus card.
    cancelFocusPrompt();
    const controller = new AbortController();
    focusPromptAbortRef.current = controller;
    focusPromptBotIdRef.current = bot.id;
    const started = await rpc.onboarding
      .start({ botId: bot.id })
      .then(() => true)
      .catch(() => false);
    if (!started || controller.signal.aborted || focusPromptBotIdRef.current !== bot.id) {
      if (focusPromptAbortRef.current === controller) {
        focusPromptAbortRef.current = null;
        focusPromptBotIdRef.current = null;
      }
      await refreshBots().catch(() => undefined);
      return;
    }
    void scheduleFocusPrompt({
      immediate: isFirstBot,
      signal: controller.signal,
      prompt: async () => {
        if (focusPromptBotIdRef.current !== bot.id || activeBotId.current !== bot.id) return;
        await rpc.onboarding.promptFocus({ botId: bot.id }).catch(() => undefined);
      },
    }).finally(() => {
      if (focusPromptAbortRef.current === controller) {
        focusPromptAbortRef.current = null;
        focusPromptBotIdRef.current = null;
      }
    });
    await refreshBots().catch(() => undefined);
  }

  async function bootComputer({
    botId: targetBotId,
    takeControl,
    overlay,
    force = false,
  }: {
    botId: string;
    takeControl: boolean;
    overlay: boolean;
    force?: boolean;
  }) {
    const epoch = ++computerBootEpoch.current;
    const stillThisBoot = () => computerBootEpoch.current === epoch;
    const stillThisBot = () =>
      computerBotIdRef.current === targetBotId || activeBotId.current === targetBotId;
    const cached = computerCacheRef.current.get(targetBotId);
    const targetComputer = computer?.botId === targetBotId ? computer : (cached?.computer ?? null);
    const targetScreen = computer?.botId === targetBotId ? screenUrl : (cached?.screenUrl ?? null);
    const needsBoot = force || targetComputer?.state !== "running" || !targetScreen;
    if (overlay && needsBoot) setBooting(true);
    dispatchComputerError({ type: "boot-started" });
    try {
      if (needsBoot) {
        const status = await rpc.computer.boot({ botId: targetBotId });
        if (!stillThisBoot() || !stillThisBot()) return;
        commitComputer(status);
        cacheComputerFor(targetBotId, { computer: status });
      }
      if (takeControl) {
        await rpc.computer.takeover({ botId: targetBotId });
        if (!stillThisBoot() || !stillThisBot()) return;
      }
      await refreshComputerFor(targetBotId);
    } catch (error) {
      if (!stillThisBoot() || !stillThisBot()) return;
      dispatchComputerError({
        type: "operation-failed",
        message: errorMessage(error, t`Could not take control`),
        code: errorDataCode(error),
      });
      throw error;
    } finally {
      if (stillThisBoot()) setBooting(false);
    }
  }

  async function refreshComputerFor(targetBotId: string) {
    if (activeBotId.current === targetBotId) {
      await refreshThread(targetBotId);
      return;
    }
    if (computerBotIdRef.current !== targetBotId) return;
    const status = await rpc.computer.status({ botId: targetBotId });
    if (computerBotIdRef.current !== targetBotId) return;
    commitComputer(status);
    cacheComputerFor(targetBotId, { computer: status });
    await refreshComputerScreen(targetBotId);
  }

  useEffect(() => {
    setComputerOpen(false);
    dispatchComputerError({ type: "dismiss" });
    setComputerBotId(active?.id);
  }, [active?.id]);

  useEffect(() => {
    if (focusPromptBotIdRef.current && focusPromptBotIdRef.current !== active?.id) {
      cancelFocusPrompt();
    }
  }, [active?.id]);

  useEffect(() => () => cancelFocusPrompt(), []);

  useEffect(() => {
    if (!computer?.busyBotName) {
      dispatchComputerError({ type: "screen-dismissed" });
    }
  }, [computer?.busyBotName]);

  useEffect(() => {
    if (panel !== "routine") {
      routineSaveRequest.current += 1;
      setRoutineError(null);
    }
  }, [panel]);

  useEffect(() => {
    setAttachmentNotice(null);
    setSendError(null);
    setChatListError(null);
  }, [active?.id, groupId, inGroup]);

  useEffect(() => {
    if (!computerOpen) return;
    function onKey(event: KeyboardEvent) {
      if (
        event.target instanceof Element &&
        event.target.closest("[data-terminal-root], [data-teach-capture]")
      )
        return;
      if (event.key === "Escape") setComputerOpen(false);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [computerOpen]);

  const sidebarSearchRef = useRef<HTMLInputElement>(null);
  const narrowLayout = () => window.matchMedia("(max-width: 767px)").matches;
  const requestSidebarSearch = useSidebarSearchFocus({
    dashboard,
    hidden: botsSidebarCollapsed && !mobileSidebarOpen,
    ready: sidebarPrefReady,
    reveal: () => {
      if (narrowLayout()) setMobileSidebarOpen(true);
      else setBotsSidebarCollapsedPref(false);
    },
    inputRef: sidebarSearchRef,
  });
  const shortcutHandlers = {
    // Nothing opens over a call, where Escape would also hang up. The browser must not get the
    // key either: its address bar would take Space and Escape away from the call.
    commandPalette: () => {
      if (!callOpen) setCommandPaletteState(!commandPaletteOpenRef.current);
    },
    newBot: () => {
      setCreateMenuOpen(false);
      setMobileSidebarOpen(false);
      setPanel("create");
    },
    focusMessage:
      team || dashboard
        ? undefined
        : () => {
            setMobileSidebarOpen(false);
            requestAnimationFrame(() =>
              document.querySelector<HTMLTextAreaElement>('textarea[name="chat-message"]')?.focus(),
            );
          },
    find: () => {
      // The Board shell unmounts on the way to the bots list, so the request has to
      // travel with the route. Remember the list open before that page reads the preference.
      if (dashboard) writeBotsSidebarCollapsed(userId, false);
      requestSidebarSearch();
    },
    toggleSidebar: dashboard
      ? undefined
      : () => {
          if (narrowLayout()) setMobileSidebarOpen((open) => !open);
          else setBotsSidebarCollapsedPref(!botsSidebarCollapsed);
        },
    // React Router numbers its entries; index 0 is where this tab entered the app.
    back: () => {
      const index = (window.history.state as { idx?: unknown } | null)?.idx;
      if (typeof index === "number" && index > 0) navigate(-1);
    },
    forward: () => navigate(1),
    settings: () => {
      if (!callOpen) openSettings("general");
    },
  } satisfies AppShortcutHandlers;
  useAppShortcuts(shortcutHandlers);

  useEffect(() => {
    const heartbeatBotId = computerBot?.id ?? active?.id;
    if (
      !isComputerVisible(computerOpen, visiblePanel, effectiveWorkspaceTab) ||
      !heartbeatBotId ||
      computer?.state !== "running"
    )
      return;
    const ping = () =>
      void rpc.computer.heartbeat({ botId: heartbeatBotId }).catch(() => undefined);
    ping();
    const timer = window.setInterval(ping, 60_000);
    return () => window.clearInterval(timer);
    // The capability-driven tab resolution decides visibility: a computer that
    // stops being graphical resolves a retained Screen tab to Tasks and must
    // stop the heartbeat, and one that gains a capability must start it again.
  }, [
    visiblePanel,
    effectiveWorkspaceTab,
    computerOpen,
    computerBot?.id,
    active?.id,
    computer?.state,
  ]);

  async function openComputer(botId?: string, viewOnly = false) {
    const id = botId ?? active?.id;
    if (!id) return;
    const bot = botsRef.current.find((candidate) => candidate.id === id);
    if (!bot) return;
    computerBotIdRef.current = id;
    setComputerBotId(id);
    const cached = computerCacheRef.current.get(id);
    const targetComputer = computer?.botId === id ? computer : (cached?.computer ?? null);
    const targetScreen = computer?.botId === id ? screenUrl : (cached?.screenUrl ?? null);
    if (computer?.botId !== id) {
      commitComputer(targetComputer);
      setScreenUrl(targetScreen);
    }
    setComputerOpen(true);
    setWorkspaceExpanded(false);
    computerVisible.current = true;
    const needsTakeover = !userHoldsComputerControl(targetComputer, id);
    const blocked = computerTakeoverBlocked(targetComputer, currentRuns, id);
    try {
      await bootComputer({
        botId: id,
        takeControl: !viewOnly && needsTakeover && !blocked,
        overlay: (needsTakeover && !blocked) || targetComputer?.state !== "running",
        force: targetComputer?.state !== "running",
      });
    } catch {
      // computerError already set in bootComputer
    }
  }
  openComputerRef.current = openComputer;
  const onOpenComputer = useCallback((botId?: string) => {
    void openComputerRef.current(botId);
  }, []);

  const releaseComputer = useCallback(
    async (reason?: ComputerReleaseReason) => {
      const botId = computerBotIdRef.current ?? activeBotId.current;
      if (!botId) return;
      try {
        await rpc.computer.release({ botId, reason });
        if (computerBotIdRef.current !== botId && activeBotId.current !== botId) return;
        setComputerOpen(false);
        const groupId = activeGroupId.current;
        if (groupId) {
          await refreshGroupThreadRef.current(groupId).catch(() => undefined);
        } else {
          await refreshThreadRef.current(botId).catch(() => undefined);
        }
      } catch {
        if (computerBotIdRef.current !== botId && activeBotId.current !== botId) return;
        dispatchComputerError({ type: "operation-failed", message: t`Could not continue` });
      }
    },
    [t],
  );

  function dismissComposerError() {
    // The strip shows one message at a time, so only dismiss the run failure when it is the
    // one on screen; otherwise a live run would be silenced before it has even failed.
    const failedRunId = displayedRunErrorId;
    setSendError(null);
    if (failedRunId) {
      rememberSeenRunErrorId(failedRunId);
      setDismissedRunErrorIds((current) => new Set(current).add(failedRunId));
    }
  }

  const embeddedScreenUrl = embeddableScreenUrl(screenUrl);
  const hasControl = userHoldsComputerControl(computer, computerBot?.id);
  const terminalSurface = useComputerTerminal({
    computer,
    botId: computerBot?.id,
    hasControl,
    working: composerRunning,
    open: computerOpen,
    onTakeControl: async () => {
      if (computerBot) {
        await rpc.computer.takeover({ botId: computerBot.id });
        await refreshComputerFor(computerBot.id);
      }
    },
    onStop: stopRun,
    onOpen: useComputerTerminalOpen(setComputerOpen, setWorkspaceExpanded),
    onTabChange: (nextTab) => {
      computerTabRef.current = nextTab;
    },
  });
  computerTabRef.current = terminalSurface.tab;
  const displayedComputerError = visibleComputerError(
    computerErrorState,
    Boolean(embeddedScreenUrl),
  );
  useEffect(() => {
    if (isVisible && !embeddedScreenUrl && computer?.state === "running") {
      const targetId = computerBot?.id ?? active?.id;
      if (targetId) void refreshComputerScreen(targetId);
    }
  }, [isVisible, embeddedScreenUrl, computer?.state, computerBot?.id, active?.id]);
  const computerScreenError = displayedComputerError ? (
    <ComputerScreenError
      message={displayedComputerError.message}
      code={displayedComputerError.code}
      onRetryProvision={() => {
        if (!computerBot) return;
        void bootComputer({
          botId: computerBot.id,
          takeControl: false,
          overlay: true,
          force: true,
        }).catch(() => undefined);
      }}
      onRetryScreen={() => {
        if (computerBot) void refreshComputerScreen(computerBot.id, true);
      }}
    />
  ) : null;

  const userName = session.data?.user.name ?? t`You`;

  const shell = (
    <div
      data-testid="shell-root"
      data-ready={shellReady}
      onClickCapture={(event) => {
        if (!(event.target instanceof Element)) return;
        const link = event.target.closest<HTMLAnchorElement>("a[href]");
        const message = link?.closest<HTMLElement>("[data-message-id]");
        if (!link || !message) return;
        const href = link.getAttribute("href") ?? "";
        const value =
          workspaceIntentFromHref(href) ?? workspaceFileIntentFromHref(href, workspaceContext);
        if (value === null) return;
        event.preventDefault();
        event.stopPropagation();
        void openWorkspaceTarget(value, message.dataset.messageBotId || active?.id || "");
      }}
      // `clip`, not `hidden`: a closed side panel waits outside the edge, and a hidden overflow can
      // still be scrolled to it, for example by selecting text to the right.
      className="relative flex min-h-0 min-w-0 flex-1 overflow-clip bg-background text-foreground/90"
      onTouchStartCapture={(event) => {
        if (
          dashboard ||
          mobileSidebarOpen ||
          event.touches.length !== 1 ||
          window.matchMedia("(min-width: 768px)").matches
        ) {
          mobileSidebarSwipeRef.current = null;
          return;
        }
        const touch = event.touches[0];
        if (!touch) return;
        const rtl = document.documentElement.getAttribute("dir") === "rtl";
        const startsAtEdge = rtl
          ? touch.clientX >= window.innerWidth - MOBILE_SIDEBAR_SWIPE_EDGE_PX
          : touch.clientX <= MOBILE_SIDEBAR_SWIPE_EDGE_PX;
        mobileSidebarSwipeRef.current = startsAtEdge
          ? { startX: touch.clientX, startY: touch.clientY }
          : null;
      }}
      onTouchEndCapture={(event) => {
        const swipe = mobileSidebarSwipeRef.current;
        mobileSidebarSwipeRef.current = null;
        const touch = event.changedTouches[0];
        if (
          !swipe ||
          !touch ||
          mobileSidebarOpen ||
          window.matchMedia("(min-width: 768px)").matches
        ) {
          return;
        }
        const rtl = document.documentElement.getAttribute("dir") === "rtl";
        const horizontal = rtl ? swipe.startX - touch.clientX : touch.clientX - swipe.startX;
        const vertical = Math.abs(touch.clientY - swipe.startY);
        if (horizontal >= MOBILE_SIDEBAR_SWIPE_DISTANCE_PX && horizontal > vertical * 1.25) {
          setMobileSidebarOpen(true);
        }
      }}
      onTouchCancelCapture={() => {
        mobileSidebarSwipeRef.current = null;
      }}
    >
      <WorkspaceFileGuard />
      {bootstrapMe !== undefined ? (
        <HostComputerPrompt initialMe={bootstrapMe ?? undefined} />
      ) : null}
      {mobileSidebarOpen ? (
        <button
          type="button"
          aria-label={t`Close navigation`}
          onClick={() => setMobileSidebarOpen(false)}
          className="absolute inset-y-0 end-0 start-[min(calc(100%-48px),316px)] z-40 bg-overlay md:hidden"
        />
      ) : null}
      {!mobileSidebarOpen && !dashboard ? (
        <div
          data-testid="mobile-sidebar-swipe-edge"
          aria-hidden="true"
          className="absolute bottom-20 start-0 top-16 z-20 w-8 touch-none md:hidden"
        />
      ) : null}
      <aside
        data-testid="bots-sidebar"
        data-collapsed={botsSidebarCollapsed ? "true" : "false"}
        inert={botsSidebarCollapsed && !mobileSidebarOpen ? true : undefined}
        className={`${dashboard ? "hidden" : "flex"} absolute inset-y-0 start-0 z-40 w-[calc(100%-48px)] max-w-[316px] shrink-0 flex-col border-e border-sidebar-border bg-sidebar transition-[transform,opacity] motion-reduce:transition-none md:static md:z-auto md:translate-x-0 ${
          mobileSidebarOpen ? "translate-x-0" : "-translate-x-full rtl:translate-x-full"
        } ${
          botsSidebarCollapsed
            ? "md:w-0 md:max-w-0 md:overflow-hidden md:border-e-0 md:opacity-0 md:pointer-events-none"
            : "md:w-[316px]"
        }`}
      >
        <div className="app-drag flex items-center justify-between px-[18px] pb-3 pt-4">
          <WindowChrome />
          <div className="relative flex items-center gap-2.5">
            <button
              type="button"
              aria-label={t`Activity`}
              aria-pressed={activityMode}
              title={t`Activity`}
              data-activity-mode={activityMode ? "on" : "off"}
              onClick={toggleActivityMode}
              className={`app-no-drag flex h-7 w-7 items-center justify-center rounded-full ${
                activityMode
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:text-foreground/75"
              }`}
            >
              <Bell
                size={15}
                strokeWidth={1.8}
                fill={activityMode ? "currentColor" : "none"}
                aria-hidden="true"
              />
            </button>
            <button
              type="button"
              className="app-no-drag hidden h-7 w-7 items-center justify-center rounded-full text-muted-foreground hover:text-foreground/75 md:inline-flex"
              aria-label={t`Minimize bots`}
              title={t`Minimize bots`}
              data-testid="minimize-bots-sidebar"
              aria-keyshortcuts={shortcutAria("toggleSidebar")}
              onClick={() => setBotsSidebarCollapsedPref(true)}
            >
              <PanelLeftClose size={15} strokeWidth={1.8} aria-hidden="true" />
            </button>
            <Popover open={createMenuOpen} onOpenChange={setCreateMenuOpen}>
              <PopoverTrigger
                className="app-no-drag text-[21px] text-muted-foreground hover:text-foreground/75"
                title={t`Create`}
                data-testid="create-menu-trigger"
                onPointerEnter={preloadBotCreatePicker}
                onFocus={preloadBotCreatePicker}
                onPointerDown={preloadBotCreatePicker}
                onClick={preloadBotCreatePicker}
              >
                +
              </PopoverTrigger>
              {/* Unmount with the state change so the panel it opens never coexists with the menu.
                  The width is set here because the picker loads later: a frame that grows after it
                  was placed can reach past the edge of a phone. */}
              {createMenuOpen ? (
                <PopoverContent
                  align="end"
                  className="app-no-drag w-[min(320px,calc(100vw-2rem))] gap-0 overflow-hidden p-0 data-closed:animate-none"
                >
                  <Suspense fallback={null}>
                    <BotCreatePicker
                      bots={bots}
                      onCreateBot={() => {
                        setCreateMenuOpen(false);
                        setMobileSidebarOpen(false);
                        setPanel("create");
                      }}
                      onOpenBot={(id) => {
                        setCreateMenuOpen(false);
                        setMobileSidebarOpen(false);
                        navigate(`/app/${id}`);
                      }}
                      onCreateGroup={() => {
                        setCreateMenuOpen(false);
                        setMobileSidebarOpen(false);
                        setPanel("create-group");
                      }}
                      onCreateSpace={() => {
                        setCreateMenuOpen(false);
                        setMobileSidebarOpen(false);
                        setNewSpaceOpen(true);
                      }}
                      onShowGroupInfo={() => {
                        setCreateMenuOpen(false);
                        setMobileSidebarOpen(false);
                        setPickerInfoTopic("group");
                      }}
                      onShowSpaceInfo={() => {
                        setCreateMenuOpen(false);
                        setMobileSidebarOpen(false);
                        setPickerInfoTopic("space");
                      }}
                    />
                  </Suspense>
                </PopoverContent>
              ) : null}
            </Popover>
          </div>
        </div>

        <InputGroup
          data-testid="sidebar-search"
          className="mx-2.5 mb-3 w-auto rounded-xl bg-card dark:bg-input border border-border text-muted-foreground focus-within:border-ring"
        >
          <InputGroupAddon>
            <Search size={16} strokeWidth={1.8} aria-hidden="true" />
          </InputGroupAddon>
          <InputGroupInput
            ref={sidebarSearchRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t`Search`}
            autoComplete="off"
            name="sidebar-search"
            aria-keyshortcuts={shortcutAria("find")}
          />
        </InputGroup>
        {/* It comes with the bots, so nothing that can already be pressed may stand below it. */}
        {bots.length >= 2 ? (
          <Button
            variant="ghost"
            className="mx-2.5 mb-2"
            aria-pressed={team}
            onClick={() => {
              navigate("/app/team");
              setMobileSidebarOpen(false);
            }}
          >
            <Trans>Team</Trans>
          </Button>
        ) : null}
        {chatListError ? (
          <div
            role="alert"
            data-testid="chat-list-error"
            className="px-5 pb-2 text-[13px] text-destructive"
          >
            {chatListError}
          </div>
        ) : null}
        <div className="rk-scroll flex flex-1 flex-col gap-0.5 overflow-y-auto px-2.5 pb-2.5">
          {showSpaceSearch ? (
            <SpaceSearchResults
              search={spaceSearch}
              onRetry={() => sidebarSearchRef.current?.focus()}
              onSelect={(hit) => void jumpToSearchHit(hit)}
            />
          ) : (
            <>
              {activityMode ? (
                <Suspense
                  fallback={
                    <div className="px-2.5 py-2 text-[13px] text-muted-foreground">
                      <Trans>Loading activity…</Trans>
                    </div>
                  }
                >
                  <ActivityList
                    onOpenRun={(run) => {
                      setMobileSidebarOpen(false);
                      if (run.groupId) navigate(`/app/g/${run.groupId}`);
                      else navigate(`/app/${run.botId}`);
                    }}
                  />
                </Suspense>
              ) : null}
              {sidebarGroups.map((group) => {
                const collapsed = Boolean(group.title) && collapsedSidebarSections.has(group.key);
                const groupBotIds = group.bots.flatMap((item) =>
                  item.kind === "bot" ? [item.chat.id] : [],
                );
                return (
                  <div key={group.key} data-sidebar-group={group.key}>
                    {group.title ? (
                      <div className="flex items-center pt-3 pb-0.5">
                        <button
                          type="button"
                          className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-lg px-2.5 py-1 text-[11px] font-semibold tracking-wider uppercase text-muted-foreground hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring"
                          onClick={() => {
                            if (group.emptySpaceId) {
                              openSpaceChat(group.emptySpaceId, "/onboarding");
                              return;
                            }
                            toggleSidebarSection(group.key);
                          }}
                          onContextMenu={
                            group.sectionId
                              ? (event) => {
                                  event.preventDefault();
                                  // Prefer section rename over delete-space when both apply;
                                  // the dedicated space-actions button still opens the space menu.
                                  const sections =
                                    group.spaceId === bootstrapMe?.spaceId
                                      ? botSections
                                      : (spaces.find((space) => space.id === group.spaceId)
                                          ?.botSections ?? []);
                                  const section = sections.find(
                                    (item) => item.id === group.sectionId,
                                  );
                                  if (!section) return;
                                  sectionMenuAnchor.current = event.currentTarget;
                                  setSectionMenu({
                                    section,
                                    spaceId: group.spaceId,
                                    position: { x: event.clientX, y: event.clientY },
                                  });
                                }
                              : group.canDeleteSpace
                                ? (event) => {
                                    event.preventDefault();
                                    spaceMenuAnchor.current = event.currentTarget;
                                    setSpaceMenu({
                                      id: group.spaceId,
                                      position: { x: event.clientX, y: event.clientY },
                                    });
                                  }
                                : undefined
                          }
                          aria-expanded={group.emptySpaceId ? undefined : !collapsed}
                          aria-label={
                            group.emptySpaceId
                              ? t`Open ${group.title}`
                              : collapsed
                                ? t`Expand ${group.title}`
                                : t`Collapse ${group.title}`
                          }
                        >
                          <span className="flex min-w-0 items-center gap-1.5 truncate">
                            {group.showLock ? (
                              <Lock size={11} strokeWidth={2} aria-hidden="true" />
                            ) : null}
                            <span className="truncate">{group.title}</span>
                          </span>
                          {group.emptySpaceId ? null : (
                            <ChevronDown
                              size={14}
                              strokeWidth={1.8}
                              className={
                                collapsed
                                  ? "-rotate-90 transition-transform"
                                  : "transition-transform"
                              }
                              aria-hidden="true"
                            />
                          )}
                        </button>
                        {group.canDeleteSpace ? (
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={t`Actions for ${group.spaceName}`}
                            onClick={(event) => {
                              const rect = event.currentTarget.getBoundingClientRect();
                              spaceMenuAnchor.current = event.currentTarget;
                              setSpaceMenu({
                                id: group.spaceId,
                                position: { x: rect.left, y: rect.bottom },
                              });
                            }}
                          >
                            <MoreHorizontal size={14} aria-hidden="true" />
                          </Button>
                        ) : null}
                      </div>
                    ) : null}
                    {!collapsed &&
                      group.bots.map((item) => (
                        <button
                          key={`${item.kind}:${item.chat.id}`}
                          type="button"
                          draggable={item.kind === "bot"}
                          data-roster-bot-id={item.kind === "bot" ? item.chat.id : undefined}
                          aria-keyshortcuts={
                            item.kind === "bot" ? "Alt+ArrowUp Alt+ArrowDown" : undefined
                          }
                          onDragStart={(event) => {
                            if (item.kind !== "bot") return;
                            setDraggedBotId(item.chat.id);
                            event.dataTransfer.effectAllowed = "move";
                            event.dataTransfer.setData("text/plain", item.chat.id);
                          }}
                          onDragOver={(event) => {
                            if (
                              item.kind === "bot" &&
                              draggedBotId &&
                              groupBotIds.includes(draggedBotId)
                            ) {
                              event.preventDefault();
                              event.dataTransfer.dropEffect = "move";
                            }
                          }}
                          onDrop={(event) => {
                            if (item.kind !== "bot" || !draggedBotId) return;
                            event.preventDefault();
                            reorderRosterBot(draggedBotId, item.chat.id, groupBotIds);
                            setDraggedBotId(null);
                          }}
                          onDragEnd={() => setDraggedBotId(null)}
                          onKeyDown={(event) => {
                            if (
                              item.kind !== "bot" ||
                              !event.altKey ||
                              (event.key !== "ArrowUp" && event.key !== "ArrowDown")
                            )
                              return;
                            const index = groupBotIds.indexOf(item.chat.id);
                            const target = groupBotIds[index + (event.key === "ArrowUp" ? -1 : 1)];
                            if (!target) return;
                            event.preventDefault();
                            reorderRosterBot(item.chat.id, target, groupBotIds);
                          }}
                          onClick={() => {
                            openSpaceChat(
                              item.chat.spaceId,
                              item.kind === "bot"
                                ? `/app/${item.chat.id}`
                                : `/app/g/${item.chat.id}`,
                            );
                          }}
                          onContextMenu={(event) => {
                            if (item.chat.spaceId !== bootstrapMe?.spaceId) return;
                            event.preventDefault();
                            botMenuAnchor.current = event.currentTarget;
                            setBotMenu({
                              kind: item.kind,
                              id: item.chat.id,
                              position: { x: event.clientX, y: event.clientY },
                            });
                          }}
                          className={`flex w-full items-center gap-3 rounded-xl px-2.5 py-[10px] text-start ${
                            item.kind === "bot" ? "cursor-grab active:cursor-grabbing" : ""
                          } ${
                            (item.kind === "bot" && !inGroup && active?.id === item.chat.id) ||
                            (item.kind === "group" && inGroup && activeGroup?.id === item.chat.id)
                              ? "bg-sidebar-accent"
                              : "hover:bg-sidebar-accent"
                          }`}
                          style={{
                            opacity:
                              item.kind === "bot" && draggedBotId === item.chat.id ? 0.55 : 1,
                          }}
                        >
                          {item.kind === "bot" ? (
                            <BotAvatar
                              color={item.chat.color}
                              identity={item.chat.id}
                              label={item.chat.name}
                              size={38}
                              status={item.chat.status}
                            />
                          ) : (
                            <GroupAvatar
                              members={
                                item.chat.id === activeSnapshot?.groupId
                                  ? (activeSnapshot.members ?? item.chat.members)
                                  : item.chat.members
                              }
                              size={38}
                            />
                          )}
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center justify-between gap-1.5">
                              <div className="flex min-w-0 items-center gap-1.5 overflow-hidden">
                                <span
                                  dir="auto"
                                  data-roster-bot-name={item.kind === "bot" ? "" : undefined}
                                  className={`min-w-0 truncate text-[14px] text-foreground ${
                                    item.chat.unread ? "font-semibold" : "font-medium"
                                  }`}
                                >
                                  {item.chat.name}
                                </span>
                                {item.chat.unread ? (
                                  <span className="sr-only">
                                    <Trans> (unread)</Trans>
                                  </span>
                                ) : null}
                              </div>
                              <div className="flex shrink-0 items-center gap-1.5">
                                <span className="text-[11.5px] text-muted-foreground tabular-nums">
                                  {formatRosterTime(chatListTime(item.chat))}
                                </span>
                                {item.chat.unread ? (
                                  <span
                                    aria-hidden="true"
                                    className="inline-block h-2 w-2 rounded-full bg-foreground"
                                  />
                                ) : null}
                              </div>
                            </div>
                            {item.kind === "bot" && item.chat.title ? (
                              <div className="mt-1 flex">
                                <span className="max-w-full truncate rounded-md border border-border bg-muted px-2 py-0.5 text-[11px] font-normal text-muted-foreground">
                                  {item.chat.title}
                                </span>
                              </div>
                            ) : null}
                            <div
                              dir="auto"
                              className={`mt-1 line-clamp-2 text-[12.5px] break-words whitespace-normal ${
                                item.chat.unread
                                  ? "font-medium text-foreground/75"
                                  : "text-muted-foreground"
                              }`}
                            >
                              {item.kind === "bot"
                                ? item.chat.preview ||
                                  (item.chat.status !== "idle" ? item.chat.status : "")
                                : item.chat.preview ||
                                  item.chat.members.map((member) => member.name).join(", ")}
                            </div>
                          </div>
                        </button>
                      ))}
                  </div>
                );
              })}
            </>
          )}
          {archivedBots.length + archivedGroups.length > 0 && !showSpaceSearch ? (
            <div className="mt-2 border-t border-border pt-2">
              <button
                type="button"
                aria-expanded={archivedOpen}
                onClick={() => setArchivedOpen((open) => !open)}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-[13.5px] text-muted-foreground hover:bg-sidebar-accent"
              >
                <span>
                  <Trans>Archived</Trans>
                </span>
                <span>{archivedBots.length + archivedGroups.length}</span>
              </button>
              {archivedOpen ? (
                <>
                  {archivedBots.map((bot) => (
                    <div key={bot.id} className="flex items-center gap-2 rounded-lg px-2.5 py-2">
                      <BotAvatar
                        color={bot.color}
                        identity={bot.id}
                        label={bot.name}
                        size={28}
                        status={bot.status}
                      />
                      <span
                        className="min-w-0 flex-1 truncate text-[14px] text-foreground/75"
                        dir="auto"
                      >
                        {bot.name}
                      </span>
                      <Button
                        variant="ghost"
                        size="xs"
                        onClick={() =>
                          changeChatList(rpc.bots.restore({ botId: bot.id }), () =>
                            refreshBots(true),
                          )
                        }
                      >
                        <Trans>Restore</Trans>
                      </Button>
                      <Button
                        variant="ghost"
                        size="xs"
                        className="text-destructive hover:text-destructive"
                        aria-label={t`Delete ${bot.name}`}
                        onPointerEnter={preloadDialogs}
                        onFocus={preloadDialogs}
                        onPointerDown={preloadDialogs}
                        onClick={() => setDeleteTarget(bot)}
                      >
                        <Trans>Delete</Trans>
                      </Button>
                    </div>
                  ))}
                  {archivedGroups.map((group) => (
                    <div key={group.id} className="flex items-center gap-2 rounded-lg px-2.5 py-2">
                      <GroupAvatar members={group.members} size={28} />
                      <span
                        className="min-w-0 flex-1 truncate text-[14px] text-foreground/75"
                        dir="auto"
                      >
                        {group.name}
                      </span>
                      <Button
                        variant="ghost"
                        size="xs"
                        onClick={() =>
                          changeChatList(rpc.groups.restore({ groupId: group.id }), () =>
                            refreshBots(true),
                          )
                        }
                      >
                        <Trans>Restore</Trans>
                      </Button>
                      <Button
                        variant="ghost"
                        size="xs"
                        className="text-destructive hover:text-destructive"
                        aria-label={t`Delete ${group.name}`}
                        onPointerEnter={preloadDialogs}
                        onFocus={preloadDialogs}
                        onPointerDown={preloadDialogs}
                        onClick={() => setDeleteGroupTarget(group)}
                      >
                        <Trans>Delete</Trans>
                      </Button>
                    </div>
                  ))}
                </>
              ) : null}
            </div>
          ) : null}
        </div>
      </aside>

      {dashboard ? null : (
        <button
          type="button"
          data-testid="bots-sidebar-edge"
          aria-label={botsSidebarCollapsed ? t`Show bots` : t`Hide bots`}
          aria-pressed={!botsSidebarCollapsed}
          className={`absolute inset-y-0 z-50 hidden w-2 cursor-ew-resize touch-none border-0 bg-transparent p-0 md:block ${
            botsSidebarCollapsed ? "start-0" : "start-[308px]"
          }`}
          onPointerDown={(event) => {
            event.currentTarget.setPointerCapture(event.pointerId);
            botsSidebarEdgeDragRef.current = {
              startX: event.clientX,
              mode: botsSidebarCollapsed ? "expand" : "collapse",
            };
          }}
          onPointerMove={(event) => {
            const drag = botsSidebarEdgeDragRef.current;
            if (!drag) return;
            const rtl =
              typeof document !== "undefined" &&
              document.documentElement.getAttribute("dir") === "rtl";
            const delta = rtl ? drag.startX - event.clientX : event.clientX - drag.startX;
            if (drag.mode === "expand" && delta >= BOTS_SIDEBAR_EDGE_DRAG_PX) {
              botsSidebarEdgeDragRef.current = null;
              setBotsSidebarCollapsedPref(false);
            } else if (drag.mode === "collapse" && delta <= -BOTS_SIDEBAR_EDGE_DRAG_PX) {
              botsSidebarEdgeDragRef.current = null;
              setBotsSidebarCollapsedPref(true);
            }
          }}
          onPointerUp={(event) => {
            const drag = botsSidebarEdgeDragRef.current;
            botsSidebarEdgeDragRef.current = null;
            if (!drag) return;
            if (Math.abs(event.clientX - drag.startX) < BOTS_SIDEBAR_EDGE_DRAG_PX) {
              setBotsSidebarCollapsedPref(!botsSidebarCollapsed);
            }
          }}
          onPointerCancel={() => {
            botsSidebarEdgeDragRef.current = null;
          }}
        />
      )}

      <div
        className={`relative flex min-h-0 min-w-0 flex-1 ${workspaceShown && workspaceLayout.position === "bottom" && !workspaceOverlay ? "flex-col" : ""}`}
      >
        {dashboard ? (
          <main className="flex min-h-0 min-w-0 flex-1 flex-col">
            {/* Key only the board and panels by space so bootstrap can't replace a pressed button. */}
            <DashboardPage
              scope={bootstrapMe ? `${userId}:${bootstrapMe.spaceId}` : ""}
              spaceId={bootstrapMe?.spaceId}
              hasBoard={hasBoard}
              account={{
                name: userName,
                ...accountMenu,
                onUsage: () => {
                  void rpc.usage
                    .summary()
                    .then(setUsage)
                    .catch(() => undefined);
                  openSettings("usage");
                },
              }}
              openSettings={(section) =>
                section === "messaging" ? setMessagingSettingsOpen(true) : openSettings(section)
              }
            />
          </main>
        ) : null}
        {team ? (
          <main
            aria-hidden={mobileSidebarOpen || undefined}
            inert={mobileSidebarOpen}
            className="flex min-h-0 min-w-0 flex-1 flex-col bg-background"
          >
            <Suspense fallback={<Skeleton className="m-4 h-20 rounded-lg" />}>
              <TaskPage
                navigation={
                  <Button
                    variant="ghost"
                    size="icon"
                    className={botsSidebarCollapsed ? "" : "md:hidden"}
                    aria-label={t`Open navigation`}
                    onClick={() => {
                      setMobileSidebarOpen(window.matchMedia("(max-width: 767px)").matches);
                      setBotsSidebarCollapsedPref(false);
                    }}
                  >
                    <Menu size={19} />
                  </Button>
                }
              />
            </Suspense>
          </main>
        ) : null}
        <main
          aria-hidden={mobileSidebarOpen || (workspaceShown && workspaceOverlay) || undefined}
          inert={mobileSidebarOpen || (workspaceShown && workspaceOverlay)}
          className={`${team || board || dashboard ? "hidden" : "flex"} min-h-0 min-w-0 flex-1 flex-col bg-background`}
        >
          <div className="app-drag flex flex-nowrap items-center justify-between border-b border-sidebar-border px-3 py-[17px] md:px-[22px]">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              {/* Collapsed bots sidebar: this header is the leading edge for window chrome. */}
              {botsSidebarCollapsed && desktopBridge() ? <WindowChrome /> : null}
              <button
                type="button"
                aria-label={t`Open navigation`}
                onClick={() => setMobileSidebarOpen(true)}
                className="app-no-drag grid h-8 w-8 shrink-0 place-items-center rounded-lg text-foreground/75 hover:bg-accent md:hidden"
              >
                <Menu size={19} strokeWidth={1.7} />
              </button>
              {botsSidebarCollapsed ? (
                <button
                  type="button"
                  data-testid="restore-bots-sidebar"
                  aria-label={t`Show bots`}
                  aria-keyshortcuts={shortcutAria("toggleSidebar")}
                  title={t`Show bots`}
                  onClick={() => setBotsSidebarCollapsedPref(false)}
                  className="app-no-drag hidden h-8 w-8 shrink-0 place-items-center rounded-lg text-foreground/75 hover:bg-accent md:grid"
                >
                  <PanelLeftOpen size={19} strokeWidth={1.7} aria-hidden="true" />
                </button>
              ) : null}
              <button
                type="button"
                data-testid="bot-settings-trigger"
                onClick={() => {
                  setModelFocusRequest(0);
                  setPanel(inGroup ? "group-settings" : "settings");
                }}
                className="app-no-drag flex max-w-48 shrink-0 items-center gap-3"
              >
                {inGroup ? (
                  <GroupAvatar
                    members={activeSnapshot?.members ?? activeGroup?.members ?? []}
                    size={26}
                  />
                ) : active ? (
                  <BotAvatar
                    color={active.color}
                    identity={active.id}
                    label={active.name}
                    size={26}
                    status={active.status}
                  />
                ) : null}
                <span className="min-w-0">
                  <span
                    className="block break-words text-[16px] font-medium text-foreground"
                    dir="auto"
                  >
                    {inGroup
                      ? (activeGroup?.name ?? activeSnapshot?.groupName ?? t`Group`)
                      : (active?.name ?? (initialBotsLoaded ? t`Select a bot` : null))}
                  </span>
                </span>
              </button>
              {active ? (
                <BotModelChip
                  bot={active}
                  settings={modelSettings}
                  run={activeSnapshot?.run?.botId === active.id ? activeSnapshot.run : null}
                  onClick={openBotModelSettings}
                />
              ) : null}
              {inGroup && activeGroup ? (
                <GroupParticipantModels
                  activeGroup={activeGroup}
                  bots={bots}
                  currentRuns={currentRuns}
                  modelSettings={modelSettings}
                />
              ) : null}
              <RunContext run={activeSnapshot?.contextRun ?? activeSnapshot?.run} />
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {(inGroup ? activeGroup : active) ? (
                <Suspense fallback={null}>
                  <ViewControls
                    capabilities={inGroup ? null : { computer, context: workspaceContext }}
                    layout={workspaceLayout}
                    visible={workspaceShown}
                    onOpen={(view) => {
                      if (workspaceShown && workspaceLayout.active === view) backToChat();
                      else openWorkspace(view);
                    }}
                    onPosition={(position) =>
                      updateWorkspaceLayout((layout) => ({ ...layout, position }))
                    }
                  >
                    {!inGroup && active ? (
                      <DropdownMenuCheckboxItem
                        checked={workspaceShown}
                        aria-checked={workspaceShown}
                        closeOnClick
                        data-workspace-toggle
                        onClick={() => {
                          const next = workspaceShown ? null : "computer";
                          if (workspaceShown) backToChat();
                          else openWorkspace(workspaceTab);
                          if (next === "computer" && active) {
                            // Refresh run/computer so Take control isn't stuck on a stale busyBotName.
                            void refreshThread(active.id).catch(() => undefined);
                          }
                        }}
                      >
                        <Monitor size={16} strokeWidth={1.6} aria-hidden="true" />
                        {t`Workspace pane`}
                      </DropdownMenuCheckboxItem>
                    ) : null}
                    <ThreadSettingsMenuItem
                      group={inGroup}
                      panel={panel}
                      onPanel={(next) => {
                        setModelFocusRequest(0);
                        setPanel(next);
                      }}
                    />
                  </ViewControls>
                </Suspense>
              ) : null}
            </div>
          </div>
          <div ref={setWorkspaceControlsHost} />
          {inGroup && groupId && searchParams.get("goal") && searchParams.get("revision") ? (
            <Suspense fallback={null}>
              <GoalNamedResult
                groupId={groupId}
                goalId={searchParams.get("goal")!}
                revisionId={searchParams.get("revision")!}
                fallback={liveGoalStrip}
              />
            </Suspense>
          ) : (
            liveGoalStrip
          )}
          {bootstrapMe?.isDeploymentOwner
            ? currentRuns.map((run) =>
                run.status === "waiting_input" && run.placement?.status === "pending" ? (
                  <Suspense key={run.id} fallback={null}>
                    <PlacementNotice
                      run={run}
                      hostLabel={computer?.hostLabel}
                      onOpen={() => openSettings("computer")}
                    />
                  </Suspense>
                ) : null,
              )
            : null}
          {firstLoadFailed && !initialBotsLoaded ? (
            <div
              role="alert"
              className="grid flex-1 place-content-center justify-items-center gap-2"
            >
              <Trans>Could not load</Trans>
              <Button
                variant="secondary"
                onClick={() => void refreshBots(true).catch(() => undefined)}
              >
                <Trans>Retry</Trans>
              </Button>
            </div>
          ) : !active && !activeGroup && initialBotsLoaded ? (
            <div className="grid flex-1 place-items-center">
              <Button onClick={() => setPanel("create")}>
                <Plus size={16} aria-hidden="true" />
                <Trans>Create new Bot</Trans>
              </Button>
            </div>
          ) : (
            <Transcript
              key={activeSnapshot?.threadId}
              scrollRef={messageScroll}
              sends={transcriptSends}
              artifactTarget={transcriptArtifactTarget}
              messages={transcriptMessages}
              olderCursor={activeSnapshot?.olderCursor ?? null}
              loadingOlder={loadingOlder}
              olderFailed={
                olderFailed !== null &&
                olderFailed.threadId === snapshot?.threadId &&
                olderFailed.before === snapshot.olderCursor
              }
              answerableAskIds={answerableAskIds}
              running={transcriptRunning}
              workingBots={workingBots}
              restarting={workingRuns.some((run) => run.restarting)}
              room={inGroup}
              onLoadOlder={loadOlder}
              onOpenBot={openBot}
              onAnswer={answerMessage}
              onReply={(message) => replyTo(message, null)}
              onQuote={replyTo}
              onReact={reactToMessage}
              onJumpToMessage={jumpToReplyMessage}
              onOpenPeerMessages={(peer) => {
                setPeerConversation(peer);
              }}
              memberName={resolveTranscriptMemberName}
              peerBot={resolveTranscriptBot}
              onRefresh={refreshActiveThread}
              onBotChanged={refreshBots}
              onAddRoutine={addSkillRoutine}
              voiceReady={Boolean(voiceStatus?.ready)}
              speakingMessageId={speakingMessageId}
              onSpeak={speakMessage}
              onOpenComputer={onOpenComputer}
              onOpenMcp={(serverId) => openSettings("mcp", undefined, serverId)}
              onOpenMemberModelSettings={(botId) => openInsightAction({ kind: "bot-model", botId })}
            />
          )}
          {recordingSkill ? (
            <div className="px-6 pb-2 text-center text-[13px] text-destructive">
              <Trans>Teaching in progress. Stop teaching before sending a new message.</Trans>
            </div>
          ) : null}
          {active || activeGroup ? (
            <Composer
              key={activeDraftKey}
              draftKey={activeDraftKey}
              comparisonBotId={!inGroup && bots.length >= 2 ? active?.id : undefined}
              groupRecipients={
                inGroup
                  ? {
                      members: transcriptMembers ?? [],
                      groupRouting: activeSnapshot?.groupRouting,
                      activeRuns: currentRuns,
                    }
                  : undefined
              }
              activeName={inGroup ? (activeGroup?.name ?? activeSnapshot?.groupName) : active?.name}
              refusalBotName={refusalRunBotName(activeSnapshot, bots, transcriptMembers)}
              running={composerRunning}
              disabled={Boolean(recordingSkill)}
              pendingAttachments={activePendingAttachments}
              attachmentNotice={attachmentNotice}
              sendError={sendError}
              runError={displayedRunError}
              providerErrorKind={sendError ? undefined : activeSnapshot?.run?.providerErrorKind}
              runtimeProblem={sendError ? undefined : activeSnapshot?.run?.runtimeProblem}
              modelCatalog={modelSettings?.catalog}
              onConnectPin={() =>
                openSettings(
                  "models",
                  activeSnapshot?.run?.runtimeProblem?.pin.provider ?? undefined,
                )
              }
              onEnableExperimental={() => {
                const botId = activeSnapshot?.run?.botId ?? active?.id;
                const bot = botId ? bots.find((candidate) => candidate.id === botId) : undefined;
                if (!botId || !bot) {
                  // The refusing bot is gone, so the save has nothing to land on; say so
                  // instead of dropping the click silently.
                  setSendError(t`Could not save. Try again.`);
                  return;
                }
                void (async () => {
                  try {
                    await rpc.bots.update({ botId, runtimeExperimental: true });
                    await refreshBots().catch(() => undefined);
                  } catch {
                    setSendError(t`Could not save. Try again.`);
                    return;
                  }
                  // The banner leaves with the setting it named; a fresh run needs a fresh send.
                  dismissComposerError();
                })();
              }}
              onOpenBotDestinations={() => {
                const botId = activeSnapshot?.run?.botId ?? active?.id;
                if (botId && botId !== active?.id) navigate(`/app/${botId}`);
                openBotDestinationsSettings();
              }}
              onOpenBotComputer={() => {
                const botId = activeSnapshot?.run?.botId ?? active?.id;
                if (botId && botId !== active?.id) navigate(`/app/${botId}`);
                openBotComputerSettings();
              }}
              onOpenSpaceModels={() => openSettings("models")}
              runErrorId={displayedRunErrorId}
              onRunErrorPresented={handleRunErrorPresented}
              onDismissError={dismissComposerError}
              onChangeModel={() => {
                const source = activeSnapshot?.run?.runtimeProblem?.source;
                if (source?.kind === "group-member") {
                  if (groupId !== source.groupId) navigate(`/app/g/${source.groupId}`);
                  setPanel("group-settings");
                  return;
                }
                const botId = activeSnapshot?.run?.runtimeProblem
                  ? activeSnapshot.run.botId
                  : active?.id;
                if (botId && botId !== active?.id) navigate(`/app/${botId}`);
                openBotModelSettings();
              }}
              sending={sending}
              fileInputRef={fileInputRef}
              onAttachmentPick={onAttachmentPick}
              onRemoveAttachment={removeAttachment}
              onSend={sendMessage}
              onStop={stopRun}
              onVoice={
                !inGroup && active
                  ? () => {
                      void openVoice(active.id);
                    }
                  : undefined
              }
              replyTarget={activeReplyTarget}
              replyQuote={activeReplyQuote}
              replyTargetName={replyTargetName}
              onClearReply={() => clearReply(activeDraftKey)}
              mentionTargets={composerMentionTargets}
              skills={composerSkills(agentSkills, activeTaughtSkills, active?.id)}
              routines={activeRoutines}
              runsOnHost={workspaceContext?.runsOnHost === true}
              botAvailable={!inGroup}
              onComposerError={setAttachmentNotice}
              onManage={(connectionId) => openSettings("integrations", undefined, connectionId)}
              onRoutine={(routineId) => {
                return rpc.routines
                  .testRun({ routineId, clientNonce: newClientNonce() })
                  .then(() => true)
                  .catch(() => {
                    setSendError(t`Could not run routine`);
                    return false;
                  });
              }}
              onSlashOpen={refreshAgentSkills}
              onMentionOpen={refreshMentions}
              onSlashAction={(action, argument) =>
                runComposerAction(action, argument, {
                  botId: !inGroup ? active?.id : undefined,
                  onRefresh: refreshThreadRef.current,
                  onStop: stopRun,
                  onRoutines: () => setPanel("routines"),
                  onModel: openBotModelSettings,
                  onChatSettings: () => setPanel(inGroup ? "group-settings" : "settings"),
                  onSettings: openSettings,
                  onUsage: setUsage,
                  onError: setSendError,
                })
              }
            />
          ) : null}
        </main>

        <SlidingPanel
          open={
            Boolean(panel && (active || activeGroup || panel === "create")) &&
            (panel !== "computer" || workspaceShown)
          }
          panel={panel ?? "closed"}
          size={isSettingsPanel(panel) ? "wide" : "narrow"}
          workspace={panel === "computer"}
          expanded={panel === "computer" && workspaceExpanded}
          width={panel === "computer" ? workspaceLayout.width : undefined}
          height={workspaceLayout.height}
          position={panel === "computer" ? workspaceLayout.position : "right"}
          onWidthChange={(width) => updateWorkspaceLayout((layout) => ({ ...layout, width }))}
          onHeightChange={(height) => updateWorkspaceLayout((layout) => ({ ...layout, height }))}
          onOverlayChange={setWorkspaceOverlay}
          keepMounted={panel === "computer" && workspaceLayout.open.length > 0}
          resizeLabel={t`Resize pane`}
        >
          {panel && (active || activeGroup || panel === "create") ? (
            <div
              className={
                panel === "computer"
                  ? "flex h-full min-h-0 w-full flex-col overflow-hidden px-3 py-3"
                  : "rk-scroll h-full min-w-0 w-full overflow-y-auto px-5 py-[17px] has-[[data-save-bar]]:scroll-pb-24"
              }
            >
              {hasSharedPanelHeader(panel) && panel !== "computer" ? (
                <div className="mb-4 flex shrink-0 items-center justify-between gap-2">
                  <PanelHeaderTitle
                    panel={panel}
                    activeBot={active}
                    computerState={computer?.state}
                  />
                  <div className="flex gap-1">
                    {active ? (
                      <SettingsPanelToggle
                        open={panel === "settings"}
                        onToggle={() => setPanel(panel === "settings" ? "computer" : "settings")}
                      />
                    ) : null}
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={t`Close panel`}
                      onClick={() => {
                        if (!setPanel(null)) return;
                        setWorkspaceExpanded(false);
                      }}
                    >
                      <X size={16} strokeWidth={1.8} />
                    </Button>
                  </div>
                </div>
              ) : null}
              {panel === "computer" && active ? (
                <Suspense fallback={null}>
                  <WorkspacePane
                    key={workspaceKey}
                    bot={active}
                    computer={computer}
                    context={workspaceContext}
                    onContextChange={(context) =>
                      setWorkspaceState((current) =>
                        current?.key === workspaceLocationKey &&
                        current.context === workspaceContext
                          ? { key: workspaceLocationKey, context }
                          : current,
                      )
                    }
                    contextLoading={workspaceContextLoading}
                    tab={workspaceTab}
                    fileLocation={fileLocation}
                    changeLocation={changeLocation}
                    onTabChange={setWorkspaceTab}
                    openViews={workspaceLayout.open}
                    visible={workspaceShown}
                    compact={workspaceOverlay || workspaceLayout.width < 480}
                    onBackToChat={workspaceOverlay && !workspaceExpanded ? backToChat : undefined}
                    hiddenControlsHost={workspaceControlsHost}
                    allowTerminalStart={terminalRequestedKey === workspaceKey}
                    expanded={workspaceExpanded}
                    onExpand={() => setWorkspaceExpanded((value) => !value)}
                    onClose={closeWorkspace}
                    onClosePanel={() => {
                      if (!setPanel(null)) return;
                      setWorkspaceFocusRequest({ scope: workspaceKey, view: null });
                    }}
                    onRetry={() => {
                      setWorkspaceRevision((value) => value + 1);
                      void refreshThread(active.id).catch(() => undefined);
                    }}
                    headerActions={
                      <>
                        {!computerOpen &&
                        computerPanelNeedsMaintenance(
                          computer?.state,
                          booting,
                          Boolean(computerErrorState.operation),
                        ) ? (
                          <ComputerMaintenanceActions
                            botId={active.id}
                            computer={computer}
                            onChanged={async () => {
                              await refreshThread(active.id);
                            }}
                          />
                        ) : null}
                        <SettingsPanelToggle open={false} onToggle={() => setPanel("settings")} />
                      </>
                    }
                    terminal={
                      computer
                        ? {
                            working: composerRunning,
                            userId,
                            registerCloseGuard: registerTerminalCloseGuard,
                            onTakeControl: async () => {
                              await rpc.computer.takeover({ botId: active.id });
                              await refreshComputerFor(active.id);
                            },
                            onStop: stopRun,
                            onStart: async () => {
                              await bootComputer({
                                botId: active.id,
                                takeControl: false,
                                overlay: false,
                              });
                            },
                            onReleased: () => {
                              void refreshComputerFor(active.id).catch(() => undefined);
                            },
                          }
                        : null
                    }
                    onOpenRun={(run) =>
                      handleWorkspaceOpenRun({
                        run,
                        navigate,
                        closePanel: () => setPanel(null),
                      })
                    }
                    screen={{
                      computer,
                      open: computerOpen,
                      url: embeddedScreenUrl,
                      error: computerScreenError,
                      status:
                        !embeddedScreenUrl || computer?.state !== "running" ? (
                          computersAreUnavailable(bootstrapMe?.sandboxProvider) ? (
                            <ComputersUnavailableHint />
                          ) : (
                            computerPlaceholder(
                              computer?.state,
                              booting,
                              computerLabel(computer?.mode, active.name),
                              computer?.imagePulling ? computer.imagePullPercent : undefined,
                            )
                          )
                        ) : null,
                      onOpen: () => void openComputer(undefined, true),
                    }}
                    routines={
                      <div>
                        <RoutineListHeader
                          onCreate={() => {
                            setRoutineDraft(emptyRoutineDraft());
                            setRoutineWebhookSecret(null);
                            setEditingRoutine(null);
                            setRoutineError(null);
                            setPanel("routine");
                          }}
                        />
                        {routinesLoaded && activeRoutines.length === 0 ? (
                          <p className="px-2.5 text-sm text-muted-foreground">
                            <Trans>
                              No routines yet; a routine runs this bot on a schedule or when an
                              event arrives.
                            </Trans>
                          </p>
                        ) : null}
                        {activeRoutines.map((routine) => (
                          <RoutineListRow
                            key={routine.id}
                            routine={routine}
                            running={
                              snapshot?.run?.routineId === routine.id &&
                              isActive(snapshot.run.status)
                            }
                            onOpen={() => {
                              setRoutineDraft(draftFromRoutine(routine));
                              setRoutineWebhookSecret(null);
                              setEditingRoutine(routine);
                              setRoutineError(null);
                              setPanel("routine");
                            }}
                            onStop={() => void stopRun()}
                          />
                        ))}
                      </div>
                    }
                  />
                </Suspense>
              ) : null}
              {panel === "create-group" ? (
                <CreateGroupForm
                  bots={bots}
                  onCancel={() => setPanel(null)}
                  onCreate={(input) => createGroup(input)}
                />
              ) : null}
              {panel === "group-settings" && activeGroup ? (
                <GroupSettings
                  key={activeGroup.id}
                  group={activeGroup}
                  bots={bots}
                  modelSettings={modelSettings}
                  onModelPin={async (member, pin, expectedBotModelPinRevision) => {
                    if (!member.memberId) return;
                    const target = {
                      groupId: activeGroup.id,
                      botId: member.botId,
                      memberId: member.memberId,
                      expectedRevision: member.modelPinRevision ?? 0,
                    };
                    const updated = pin
                      ? await rpc.groups.setMemberModelPin({
                          ...target,
                          expectedBotModelPinRevision:
                            expectedBotModelPinRevision ??
                            bots.find((b) => b.id === member.botId)?.modelPinRevision ??
                            0,
                          pin,
                        })
                      : await rpc.groups.clearMemberModelPin(target);
                    setGroups((current) =>
                      current.map((group) => (group.id === updated.id ? updated : group)),
                    );
                    await refreshGroupThread(activeGroup.id).catch(() => undefined);
                  }}
                  onReloadMember={async (member) => {
                    const [groups] = await Promise.all([rpc.groups.list(), refreshBots()]);
                    const latest = groups.find((group) => group.id === activeGroup.id);
                    if (!latest) return undefined;
                    setGroups((current) =>
                      current.map((group) => (group.id === latest.id ? latest : group)),
                    );
                    return latest.members.find(
                      (item) => item.memberId === member.memberId || item.botId === member.botId,
                    );
                  }}
                  goal={goal?.groupId === activeGroup.id ? goal : null}
                  canManageGoal={Boolean(bootstrapMe?.isDeploymentOwner)}
                  onStartGoal={async (input) => {
                    setGoal(await rpc.goals.start(input));
                    setPanel(null);
                  }}
                  onSave={async (input) => {
                    const updated = await rpc.groups.update({ groupId: activeGroup.id, ...input });
                    setGroups((current) =>
                      current.map((group) => (group.id === updated.id ? updated : group)),
                    );
                    setPanel(null);
                    await Promise.all([refreshBots(), refreshGroupThread(activeGroup.id)]).catch(
                      () => undefined,
                    );
                  }}
                  onRemove={() => setDeleteGroupTarget(activeGroup)}
                />
              ) : null}
              {panel === "create" ? (
                <Suspense fallback={null}>
                  <CreateBotForm
                    onCancel={() => setPanel(null)}
                    onCreate={(input) => createBot(input)}
                    onSetupComputer={() => openSettings("computer")}
                  />
                </Suspense>
              ) : null}
              {panel === "settings" && active ? (
                <Suspense fallback={null}>
                  <BotSettings
                    key={active.id}
                    bot={active}
                    modelFocusRequest={modelFocusRequest}
                    runtimeFocusRequest={runtimeFocusRequest}
                    destinationsFocusRequest={destinationsFocusRequest}
                    computerFocusRequest={computerFocusRequest}
                    modelSettings={modelSettings}
                    overrideGroups={groups}
                    onOpenGroup={(id) => {
                      navigate(`/app/g/${id}`);
                      setPanel("group-settings");
                    }}
                    memoryProviderConfigured={
                      memoryProviderConfig != null && memoryProviderConfig.provider !== "builtin"
                    }
                    onSkillsChange={setAgentSkills}
                    onSave={async ({ computerMode, ...patch }) => {
                      if (computerMode && computerMode !== active.computerMode) {
                        await rpc.bots.setComputer({
                          botId: active.id,
                          mode: computerMode,
                        });
                      }
                      const updated = await rpc.bots.update({ botId: active.id, ...patch });
                      setBots((current) =>
                        current.map((bot) => (bot.id === updated.id ? updated : bot)),
                      );
                      // It is saved, also when the list cannot be read again.
                      await refreshBots().catch(() => undefined);
                      return updated;
                    }}
                    onExport={async () => {
                      const { path } = await rpc.export.bot({ botId: active.id });
                      const anchor = document.createElement("a");
                      anchor.href = path;
                      anchor.download = "bot-v2.tar.gz";
                      anchor.click();
                    }}
                    onClear={() => setClearTarget({ kind: "bot", chat: active })}
                  />
                </Suspense>
              ) : null}
              {panel === "routines" && active ? (
                <Suspense fallback={null}>
                  <RoutinesPanel
                    routines={activeRoutines}
                    loaded={routinesLoaded}
                    runningId={
                      snapshot?.run && isActive(snapshot.run.status)
                        ? (snapshot.run.routineId ?? undefined)
                        : undefined
                    }
                    onStop={() => void stopRun()}
                    onCreate={() => {
                      setRoutineDraft(emptyRoutineDraft());
                      setEditingRoutine(null);
                      setRoutineWebhookSecret(null);
                      setPanel("routine");
                    }}
                    onOpen={(routine) => {
                      setRoutineDraft(draftFromRoutine(routine));
                      setEditingRoutine(routine);
                      setRoutineWebhookSecret(null);
                      setPanel("routine");
                    }}
                  />
                </Suspense>
              ) : null}
              {panel === "routine" && active ? (
                <RoutineEditor
                  draft={routineDraft}
                  onChange={setRoutineDraft}
                  editing={editingRoutine}
                  timezone={editingRoutine?.timezone ?? localTimezone()}
                  webhook={{
                    path:
                      typeof window !== "undefined"
                        ? `${window.location.origin}/api/v1/bots/${active.id}/webhook`
                        : `/api/v1/bots/${active.id}/webhook`,
                    secret: routineWebhookSecret,
                    configured: active.webhookConfigured || Boolean(routineWebhookSecret),
                  }}
                  githubPath={
                    typeof window !== "undefined"
                      ? `${window.location.origin}/api/v1/bots/${active.id}/github`
                      : `/api/v1/bots/${active.id}/github`
                  }
                  messageProviders={messagingProviders}
                  saving={savingRoutine}
                  running={runningRoutine}
                  latestRun={
                    snapshot?.run && snapshot.run.routineId === editingRoutine?.id
                      ? `${snapshot.run.id} ${snapshot.run.status}`
                      : undefined
                  }
                  error={routineError}
                  onBack={() => {
                    setWorkspaceTab("routines");
                    setPanel("computer");
                  }}
                  onClose={() => setPanel(null)}
                  onEnsureWebhook={async () => {
                    await ensureWebhookSecret(active.id);
                  }}
                  onRotateKey={async () => {
                    const targetBotId = active.id;
                    setRoutineError(null);
                    try {
                      await ensureWebhookSecret(targetBotId);
                    } catch (error) {
                      if (activeBotId.current === targetBotId)
                        setRoutineError(
                          errorMessage(error, t`Could not change this setting; try again.`),
                        );
                    }
                  }}
                  onSave={async () => {
                    if (routineSavePending.current) return;
                    const targetBotId = active.id;
                    const targetRoutine = editingRoutine;
                    if (targetRoutine && targetRoutine.botId !== targetBotId) return;
                    if (
                      !routineDraft.schedules.length &&
                      !routineDraft.webhookEnabled &&
                      !routineDraft.githubEnabled &&
                      !routineDraft.messageProvider
                    ) {
                      setRoutineError(t`Add a schedule, webhook, GitHub, or message trigger`);
                      return;
                    }
                    const saveRequest = ++routineSaveRequest.current;
                    routineSavePending.current = true;
                    setSavingRoutine(true);
                    setRoutineError(null);
                    try {
                      if (
                        (routineDraft.webhookEnabled || routineDraft.githubEnabled) &&
                        !active.webhookConfigured &&
                        !routineWebhookSecret
                      ) {
                        await ensureWebhookSecret(targetBotId);
                      }
                      const crons = routineDraft.schedules.map(cronFromPreset);
                      let saved: Routine;
                      if (targetRoutine) {
                        const armOneShot = draftArmsOneShot(targetRoutine, routineDraft);
                        let runAt: string | undefined;
                        if (armOneShot) {
                          if (!routineDraft.runAtLocal) {
                            setRoutineError(t`Choose when this one-time routine runs.`);
                            return;
                          }
                          const parsed = new Date(routineDraft.runAtLocal);
                          if (
                            !Number.isFinite(parsed.getTime()) ||
                            parsed.getTime() <= Date.now()
                          ) {
                            setRoutineError(t`Run time must be in the future.`);
                            return;
                          }
                          runAt = parsed.toISOString();
                        }
                        saved = await rpc.routines.update({
                          ...routineChanges(targetRoutine, routineDraft),
                          routineId: targetRoutine.id,
                          ...(armOneShot ? { active: true, runAt } : {}),
                        });
                      } else {
                        saved = await rpc.routines.create({
                          botId: targetBotId,
                          clientNonce: routineDraft.clientNonce,
                          name: routineDraft.name || t`Routine`,
                          prompt: routineDraft.prompt || t`Check in.`,
                          crons,
                          timezone: localTimezone(),
                          active: routineDraft.active,
                          notify: true,
                          webhookEnabled: routineDraft.webhookEnabled,
                          githubEnabled: routineDraft.githubEnabled,
                          messageProvider: routineDraft.messageProvider,
                        });
                      }
                      if (
                        routineSaveRequest.current === saveRequest &&
                        activeBotId.current === targetBotId
                      ) {
                        setEditingRoutine(saved);
                        setRoutineDraft(draftFromRoutine(saved));
                      }
                    } catch (error) {
                      if (
                        routineSaveRequest.current !== saveRequest ||
                        activeBotId.current !== targetBotId
                      ) {
                        return;
                      }
                      setRoutineError(errorMessage(error, t`Could not save routine`));
                      return;
                    } finally {
                      routineSavePending.current = false;
                      setSavingRoutine(false);
                    }
                    if (
                      routineSaveRequest.current !== saveRequest ||
                      activeBotId.current !== targetBotId
                    ) {
                      return;
                    }
                    await refreshThread(targetBotId).catch(() => undefined);
                  }}
                  onTestRun={async () => {
                    if (routineRunPending.current) return;
                    const targetBotId = active.id;
                    const targetRoutine = editingRoutine;
                    if (!targetRoutine) return;
                    routineRunPending.current = true;
                    setRunningRoutine(true);
                    setRoutineError(null);
                    try {
                      await rpc.routines.testRun({ routineId: targetRoutine.id });
                      // It runs now. A message about a failure would make people run it twice.
                      await refreshThread(targetBotId).catch(() => undefined);
                    } catch (error) {
                      if (activeBotId.current === targetBotId) {
                        setRoutineError(errorMessage(error, t`Could not run routine`));
                      }
                    } finally {
                      routineRunPending.current = false;
                      setRunningRoutine(false);
                    }
                  }}
                  onDelete={() => {
                    if (editingRoutine) {
                      setDeleteRoutineTarget(editingRoutine);
                      return;
                    }
                    setWorkspaceTab("routines");
                    setPanel("computer");
                  }}
                />
              ) : null}
            </div>
          ) : null}
        </SlidingPanel>
      </div>

      <Suspense fallback={null}>
        {contextChat && botMenu ? (
          <BotContextMenu
            bot={contextChat}
            position={botMenu.position}
            onClose={closeBotMenu}
            sections={botSections}
            onTogglePinned={() => {
              setBotMenu(null);
              const request = contextBot
                ? rpc.bots.update({ botId: contextBot.id, pinned: !contextBot.pinned })
                : rpc.groups.update({
                    groupId: contextGroup!.id,
                    pinned: !contextGroup!.pinned,
                  });
              changeChatList(request);
            }}
            onToggleUnread={() => {
              const unread = !contextChat.unread;
              setBotMenu(null);
              if (contextBot) {
                changeChatList(
                  unread ? markBotUnread(contextBot.id) : markBotRead(contextBot.id),
                  () => undefined,
                );
              } else {
                const request = unread
                  ? rpc.threads.markUnread({ groupId: contextGroup!.id })
                  : rpc.threads.markRead({ groupId: contextGroup!.id });
                changeChatList(request, () =>
                  setGroups((current) =>
                    current.map((group) =>
                      group.id === contextGroup!.id ? { ...group, unread } : group,
                    ),
                  ),
                );
              }
            }}
            onMoveToSection={(sectionId) => {
              setBotMenu(null);
              if (sectionId === contextChat.sectionId) return;
              const request = contextBot
                ? rpc.bots.update({ botId: contextBot.id, sectionId })
                : rpc.groups.update({ groupId: contextGroup!.id, sectionId });
              changeChatList(request);
            }}
            onCreateSection={() => {
              setNewSectionTarget(
                contextBot
                  ? { kind: "bot", chat: contextBot }
                  : { kind: "group", chat: contextGroup! },
              );
              setBotMenu(null);
            }}
            onRenameSection={(sectionId) => {
              const section = botSections.find((item) => item.id === sectionId);
              const spaceId = bootstrapMe?.spaceId;
              if (section && spaceId) setRenameSectionTarget({ section, spaceId });
              setBotMenu(null);
            }}
            onEdit={() => {
              setModelFocusRequest(0);
              navigate(contextBot ? `/app/${contextBot.id}` : `/app/g/${contextGroup!.id}`);
              setPanel(contextBot ? "settings" : "group-settings");
              setBotMenu(null);
            }}
            onModelEffort={
              contextBot
                ? () => {
                    botMenuAnchor.current = null;
                    navigate(`/app/${contextBot.id}`);
                    openBotModelSettings();
                    setBotMenu(null);
                  }
                : undefined
            }
            onDuplicate={() => {
              setBotMenu(null);
              let path = "";
              const request = contextBot
                ? rpc.bots.duplicate({ botId: contextBot.id }).then(({ id }) => {
                    path = `/app/${id}`;
                  })
                : rpc.groups.duplicate({ groupId: contextGroup!.id }).then(({ id }) => {
                    path = `/app/g/${id}`;
                  });
              changeChatList(request, async () => {
                // A copy that is not in the list yet would open another chat.
                await refreshBots();
                navigate(path);
              });
            }}
            onClear={() => {
              setClearTarget(
                contextBot
                  ? { kind: "bot", chat: contextBot }
                  : { kind: "group", chat: contextGroup! },
              );
              setBotMenu(null);
            }}
            onArchive={() => {
              setBotMenu(null);
              const request = contextBot
                ? rpc.bots.archive({ botId: contextBot.id })
                : rpc.groups.archive({ groupId: contextGroup!.id });
              changeChatList(request, () => refreshBots(true));
            }}
            onDelete={() => {
              if (contextBot) setDeleteTarget(contextBot);
              else setDeleteGroupTarget(contextGroup!);
              setBotMenu(null);
            }}
          />
        ) : null}

        {spaceMenu ? (
          <DropdownMenu
            open
            onOpenChange={(open) => {
              if (!open) closeSpaceMenu();
            }}
          >
            {/* Invisible anchor at the pointer position, mirroring the bot menu. */}
            <DropdownMenuTrigger
              render={
                <button
                  type="button"
                  tabIndex={-1}
                  aria-hidden
                  className="fixed size-0 p-0 opacity-0"
                  style={{ left: spaceMenu.position.x, top: spaceMenu.position.y }}
                />
              }
            />
            <DropdownMenuContent
              aria-label={t`Actions for space`}
              align="start"
              sideOffset={0}
              className="w-[220px]"
            >
              <DropdownMenuItem
                variant="destructive"
                onPointerEnter={preloadDialogs}
                onFocus={preloadDialogs}
                onPointerDown={preloadDialogs}
                onClick={() => {
                  const target = spaces.find((space) => space.id === spaceMenu.id);
                  if (target) setDeleteSpaceTarget(target);
                  setSpaceMenu(null);
                }}
              >
                <Trash2 />
                {t`Delete space`}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}

        {deleteTarget ? (
          <Suspense fallback={null}>
            <DeleteBotDialog
              bot={deleteTarget}
              onCancel={() => setDeleteTarget(null)}
              onConfirm={async (deleteMemories) => {
                // Another tab may have switched the space: there, "not found" would say nothing.
                await deletedOrGone(
                  rpc.bots.remove(
                    { botId: deleteTarget.id, deleteMemories },
                    { context: { spaceId: deleteTarget.spaceId } },
                  ),
                );
                setDeleteTarget(null);
                setPanel(null);
                await refreshBots(true);
              }}
            />
          </Suspense>
        ) : null}

        {deleteGroupTarget ? (
          <Suspense fallback={null}>
            <DeleteItemDialog
              item={deleteGroupTarget}
              noun="group"
              onCancel={() => setDeleteGroupTarget(null)}
              onConfirm={async () => {
                await deletedOrGone(
                  rpc.groups.remove(
                    { groupId: deleteGroupTarget.id },
                    { context: { spaceId: deleteGroupTarget.spaceId } },
                  ),
                );
                const remainingGroups = groups.filter((group) => group.id !== deleteGroupTarget.id);
                setGroups(remainingGroups);
                setDeleteGroupTarget(null);
                setPanel(null);
                if (activeGroup?.id === deleteGroupTarget.id)
                  navigate(firstThreadRoute(bots, remainingGroups), { replace: true });
                await refreshBots(true).catch(() => undefined);
              }}
            />
          </Suspense>
        ) : null}

        {deleteSpaceTarget ? (
          <Suspense fallback={null}>
            <DeleteItemDialog
              item={deleteSpaceTarget}
              noun="space"
              description={
                <Trans>Only empty spaces can be deleted. Delete its bots and groups first.</Trans>
              }
              onCancel={() => setDeleteSpaceTarget(null)}
              onConfirm={async () => {
                const targetId = deleteSpaceTarget.id;
                const result = await rpc.spaces.remove({ spaceId: targetId });
                setDeleteSpaceTarget(null);
                setPanel(null);
                const effectiveSpaceId = selectedSpaceId() ?? bootstrapMe?.spaceId;
                if (effectiveSpaceId === targetId) {
                  // The auth boundary changed, so reload like a space switch.
                  if (selectSpace(result.activeSpaceId)) {
                    window.location.assign("/app/bots");
                    return;
                  }
                }
                await refreshBots(true);
              }}
            />
          </Suspense>
        ) : null}

        {newSectionTarget ? (
          <Suspense fallback={null}>
            <NewBotSectionDialog
              bot={newSectionTarget.chat}
              onCancel={() => setNewSectionTarget(null)}
              onConfirm={async (name) => {
                await rpc.botSections.create(
                  newSectionTarget.kind === "bot"
                    ? { botId: newSectionTarget.chat.id, name }
                    : { groupId: newSectionTarget.chat.id, name },
                );
                setNewSectionTarget(null);
                await refreshBots();
              }}
            />
          </Suspense>
        ) : null}

        {renameSectionTarget ? (
          <Suspense fallback={null}>
            <RenameBotSectionDialog
              section={renameSectionTarget.section}
              onCancel={() => setRenameSectionTarget(null)}
              onConfirm={async (name) => {
                await rpc.botSections.update(
                  {
                    sectionId: renameSectionTarget.section.id,
                    name,
                  },
                  { context: { spaceId: renameSectionTarget.spaceId } },
                );
                setRenameSectionTarget(null);
                await refreshBots();
              }}
            />
          </Suspense>
        ) : null}

        {sectionMenu ? (
          <DropdownMenu
            open
            onOpenChange={(open) => {
              if (!open) closeSectionMenu();
            }}
          >
            <DropdownMenuTrigger
              render={
                <button
                  type="button"
                  tabIndex={-1}
                  aria-hidden
                  className="fixed size-0 p-0 opacity-0"
                  style={{ left: sectionMenu.position.x, top: sectionMenu.position.y }}
                />
              }
            />
            <DropdownMenuContent
              aria-label={t`Actions for ${sectionMenu.section.name}`}
              align="start"
              sideOffset={0}
              className="w-[220px]"
            >
              <DropdownMenuItem
                onPointerEnter={preloadDialogs}
                onFocus={preloadDialogs}
                onPointerDown={preloadDialogs}
                onClick={() => {
                  setRenameSectionTarget({
                    section: sectionMenu.section,
                    spaceId: sectionMenu.spaceId,
                  });
                  setSectionMenu(null);
                }}
              >
                <Pencil />
                {t`Rename section`}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}

        {commandPaletteUsed ? (
          <Suspense fallback={null}>
            <CommandPalette
              open={commandPaletteOpen}
              onOpenChange={setCommandPaletteState}
              bots={bots}
              onOpenTerminal={terminalSurface.open}
              workspaceTabs={
                active
                  ? availableWorkspaceViews({ computer, context: workspaceContext }).map(
                      (view) => ({
                        id: view.id,
                        label: view.label(t),
                      }),
                    )
                  : []
              }
              onOpenWorkspaceTab={openWorkspace}
              onSelectBot={(id) => {
                setMobileSidebarOpen(false);
                navigate(`/app/${id}`);
              }}
              actions={(
                [
                  ["newBot", t`New bot`],
                  ["focusMessage", t`Message`],
                  ["find", t`Search`],
                  [
                    "toggleSidebar",
                    (narrowLayout() ? mobileSidebarOpen : !botsSidebarCollapsed)
                      ? t`Hide bots`
                      : t`Show bots`,
                  ],
                  ["back", t`Back`],
                  ["forward", t`Forward`],
                  ["settings", t`Settings`],
                ] as const
              ).flatMap(([id, label]) => {
                const run = shortcutHandlers[id];
                return run ? [{ id, label, onSelect: run }] : [];
              })}
            />
          </Suspense>
        ) : null}

        {newSpaceOpen ? (
          <Suspense fallback={null}>
            <NewSpaceDialog
              onCancel={() => setNewSpaceOpen(false)}
              onConfirm={async (name) => {
                const space = await rpc.spaces.create({ name });
                if (!mayChangeSpace() || !selectSpace(space.id)) {
                  setNewSpaceOpen(false);
                  await refreshBots();
                  return;
                }
                leaveWithoutAsking();
                window.location.assign("/onboarding");
              }}
            />
          </Suspense>
        ) : null}

        {pickerInfoTopic ? (
          <Suspense fallback={null}>
            <PickerInfoDialog topic={pickerInfoTopic} onClose={() => setPickerInfoTopic(null)} />
          </Suspense>
        ) : null}

        {clearTarget ? (
          <Suspense fallback={null}>
            <ClearConversationDialog
              bot={clearTarget.chat}
              onCancel={() => setClearTarget(null)}
              onConfirm={async () => {
                await rpc.threads.clear(
                  clearTarget.kind === "bot"
                    ? { botId: clearTarget.chat.id }
                    : { groupId: clearTarget.chat.id },
                );
                if (
                  (clearTarget.kind === "bot" && active?.id === clearTarget.chat.id) ||
                  (clearTarget.kind === "group" && activeGroup?.id === clearTarget.chat.id)
                ) {
                  invalidateHistory();
                  updateSnapshot((current) =>
                    current ? { ...current, messages: [], olderCursor: null, run: null } : current,
                  );
                }
                setClearTarget(null);
                await refreshBots();
              }}
            />
          </Suspense>
        ) : null}

        {deleteRoutineTarget ? (
          <Suspense fallback={null}>
            <DeleteItemDialog
              item={deleteRoutineTarget}
              noun="routine"
              onCancel={() => setDeleteRoutineTarget(null)}
              onConfirm={async () => {
                const target = deleteRoutineTarget;
                const spaceId = bots.find((bot) => bot.id === target.botId)?.spaceId;
                await deletedOrGone(
                  rpc.routines.remove({ routineId: target.id }, { context: { spaceId } }),
                );
                setDeleteRoutineTarget(null);
                setEditingRoutine((current) => (current?.id === target.id ? null : current));
                if (activeBotId.current !== target.botId) return;
                await refreshThread(target.botId);
                if (activeBotId.current === target.botId) {
                  setWorkspaceTab("routines");
                  setPanel("computer");
                }
              }}
            />
          </Suspense>
        ) : null}

        {messagingSettingsOpen ? (
          <MessagingSettingsOverlay onClose={() => setMessagingSettingsOpen(false)} />
        ) : null}
      </Suspense>

      <Suspense fallback={null}>
        {settingsOpen ? (
          <SettingsOverlay
            name={userName}
            email={session.data?.user.email}
            usage={usage}
            initialSection={settingsSection}
            initialIntegration={integrationFocus}
            initialProvider={settingsProvider}
            onOpenBotRuntime={
              active
                ? () => {
                    setSettingsOpen(false);
                    setRuntimeFocusRequest((value) => value + 1);
                    setPanel("settings");
                  }
                : undefined
            }
            avatarStyle={bootstrapMe?.avatarStyle ?? "robot"}
            isDeploymentOwner={bootstrapMe?.isDeploymentOwner === true}
            sandboxProvider={bootstrapMe?.sandboxProvider}
            messagingEnabled={messagingSurfaceEnabled}
            onOpenMessaging={() => {
              setSettingsOpen(false);
              setMessagingSettingsOpen(true);
            }}
            onAvatarStyleChange={async (avatarStyle) => {
              const nextMe = await rpc.preferences.update({ avatarStyle });
              setBootstrapMe(nextMe);
            }}
            memoryConfig={memoryProviderConfig}
            onMemoryConfigChange={(config) => {
              memoryProviderConfigRevision.current += 1;
              setMemoryProviderConfig(config);
            }}
            onVoiceStatusMaybeChanged={async () => {
              try {
                setVoiceStatus(
                  await Promise.race([rpc.voice.status(), voiceStatusRefreshTimeout()]),
                );
              } catch {
                // Prefer reopening Voice settings over CallView with stale readiness.
                setVoiceStatus(null);
              }
            }}
            onClose={() => {
              setSettingsOpen(false);
              setSettingsSection("general");
            }}
          />
        ) : null}
        {peerConversation && active ? (
          <PeerMessagesOverlay
            botId={active.id}
            botName={active.name}
            botColor={active.color}
            peerBotId={peerConversation.peerBotId}
            peerBotName={peerConversation.peerBotName}
            peerBotColor={
              resolveTranscriptBot(peerConversation.peerBotId)?.color ?? FALLBACK_BOT_COLOR
            }
            onClose={() => setPeerConversation(null)}
            onOpenPeerThread={() => {
              setPeerConversation(null);
              openBot(peerConversation.peerBotId);
            }}
          />
        ) : null}
        {callOpen && active ? (
          <CallView
            botId={active.id}
            botName={active.name}
            transcribe={Boolean(voiceStatus?.transcribe)}
            snapshot={activeSnapshot}
            onSend={async (text) => {
              composerDrafts.setFailedSend(composerDraftKey(userId, active.id), null);
              if (!(await sendMessage(text))) throw new Error(t`Could not send that`);
            }}
            onFollowUp={followUpMessage}
            onAnswer={answerMessage}
            onClose={() => setCallBotId(null)}
          />
        ) : null}
      </Suspense>

      {booting ? (
        <div className="absolute inset-0 z-50 flex flex-col items-center justify-center gap-[22px] bg-background/95">
          <div className="text-[19px] font-medium text-foreground" role="status">
            {computer?.imagePulling
              ? computerPullLabel(computer.imagePullPercent)
              : t`Booting up ${computerBot?.name ?? active?.name}’s computer`}
          </div>
          <div className="h-[5px] w-[min(420px,70%)] overflow-hidden rounded-full bg-accent">
            <div
              className="h-full rounded-full bg-primary"
              style={{
                width: `${computer?.imagePulling && computer.imagePullPercent !== null && computer.imagePullPercent !== undefined ? computer.imagePullPercent : 66}%`,
              }}
            />
          </div>
        </div>
      ) : computerOpen && computerBot ? (
        <div className="fixed inset-0 z-50 bg-background">
          <div
            data-testid="computer-viewport"
            className="fixed inset-x-0 top-0 flex flex-col bg-background"
            style={{
              height: computerViewport ? `${computerViewport.height}px` : "100dvh",
              top: computerViewport ? `${computerViewport.offsetTop}px` : undefined,
            }}
          >
            <div
              data-testid="computer-chrome"
              className="flex items-center justify-between gap-4 border-b border-sidebar-border px-[18px] py-3.5"
            >
              <div className="flex min-w-0 flex-1 items-center gap-3">
                <BotAvatar
                  color={computerBot.color}
                  identity={computerBot.id}
                  label={computerBot.name}
                  size={28}
                  status={computerBot.status}
                />
                {recordingSkill ? (
                  <TeachRecordingChrome
                    recording={recordingSkill}
                    busy={teachBusy}
                    onStop={stopTeaching}
                    variant="overlay"
                  />
                ) : (
                  <span className="truncate text-[15.5px] font-medium text-foreground" dir="auto">
                    {computerLabel(computer?.mode, computerBot.name)}
                  </span>
                )}
                {!recordingSkill && hasControl ? (
                  computer?.takeoverRequested ? (
                    <span className="rounded-full bg-warning/15 px-[11px] py-1 text-[13px] text-warning">
                      <Trans>Needs you</Trans>
                    </span>
                  ) : (
                    <span className="rounded-full bg-success/15 px-[11px] py-1 text-[13px] text-success">
                      <Trans>You have control</Trans>
                    </span>
                  )
                ) : null}
              </div>
              <div className="flex items-center gap-3">
                {composerRunning ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-label={t`Stop`}
                    data-testid="computer-overlay-stop"
                    onClick={() => void stopRun()}
                    disabled={sending}
                  >
                    <Trans>Stop</Trans>
                  </Button>
                ) : null}
                {recordingSkill ? (
                  <TeachStopButton ref={teachStopRef} busy={teachBusy} onStop={stopTeaching} />
                ) : hasControl ? (
                  <ComputerReleaseActions
                    takeoverRequested={Boolean(computer?.takeoverRequested)}
                    onRelease={releaseComputer}
                  />
                ) : (
                  <TakeControlButton
                    computer={computer}
                    runs={currentRuns}
                    botId={computerBot.id}
                    taking={takingControl}
                    onTakeControl={() => {
                      if (computerBotIdRef.current) void takeControl(computerBotIdRef.current);
                    }}
                  />
                )}
                {computerBot && !recordingSkill ? (
                  <TeachComputerOverlayControl
                    key={computerBot.id}
                    botId={computerBot.id}
                    computer={computer}
                    busy={teachBusy}
                    onRefresh={refreshActiveTeaching}
                  />
                ) : null}
                {computerBot && !recordingSkill ? (
                  <ComputerMaintenanceActions
                    botId={computerBot.id}
                    computer={computer}
                    onChanged={async () => {
                      await refreshComputerFor(computerBot.id);
                    }}
                  />
                ) : null}
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="text-muted-foreground"
                  aria-label={t`Close computer`}
                  onClick={() => setComputerOpen(false)}
                >
                  <X size={16} strokeWidth={1.8} />
                </Button>
              </div>
            </div>
            {sendError ? (
              <div
                role="alert"
                className="border-b border-destructive/40 bg-destructive/10 px-[18px] py-2 text-[13px] text-destructive"
              >
                {sendError}
              </div>
            ) : null}
            {computerScreenError ? (
              <div className="border-b border-border bg-background py-6">{computerScreenError}</div>
            ) : null}
            {terminalSurface.tabs}
            <div className="relative min-h-0 flex-1 bg-background">
              {terminalSurface.content ??
                (computer?.runsOnHost === true ? (
                  <DesktopKindEmptyState className="grid h-full place-items-center px-8 text-center text-sm text-muted-foreground" />
                ) : computer?.capabilities?.graphical === false ? (
                  <p className="p-4 text-muted-foreground">{t`Not available on this computer`}</p>
                ) : computer?.state === "running" && embeddedScreenUrl ? (
                  <>
                    <iframe
                      title={t`Bot screen`}
                      // Keys typed inside the screen would not be recorded.
                      tabIndex={recordingSkill ? -1 : undefined}
                      src={embeddedScreenUrl}
                      sandbox={screenIframeSandbox(embeddedScreenUrl)}
                      className="h-full w-full border-0 bg-black"
                      allow="clipboard-read; clipboard-write; fullscreen"
                      style={{
                        pointerEvents: recordingSkill || !hasControl ? "none" : "auto",
                      }}
                    />
                    {computerBot ? (
                      <TeachCaptureOverlay
                        botId={computerBot.id}
                        skill={recordingSkill}
                        enabled={Boolean(recordingSkill)}
                        screenWidth={computer?.screenWidth}
                        screenHeight={computer?.screenHeight}
                        inputQueueRef={teachInputQueue}
                        label={t`Bot screen`}
                        onLeave={() => teachStopRef.current?.focus()}
                      />
                    ) : null}
                  </>
                ) : (
                  <div className="grid h-full place-items-center text-sm text-muted-foreground">
                    {computer?.state === "suspended"
                      ? t`Computer is asleep`
                      : computer?.imagePulling
                        ? computerPullLabel(computer.imagePullPercent)
                        : computerLabel(computer?.mode, computerBot.name)}
                  </div>
                ))}
            </div>
          </div>
        </div>
      ) : null}
      {/* Same layer as the computer window above, so it has to come after it to stay visible. */}
      <ComputerUpdateProgress
        onCompleted={() => {
          if (active) void refreshThread(active.id);
        }}
      />
    </div>
  );

  return (
    <ServerOwnerContext value={bootstrapMe?.isDeploymentOwner !== false}>
      <AvatarStyleProvider value={bootstrapMe?.avatarStyle ?? "robot"}>
        <div className="flex h-full min-h-0 flex-col bg-background text-foreground">
          <header className="app-drag relative z-20 flex h-12 shrink-0 items-center gap-3 border-b border-border px-3">
            <WindowChrome navigation />
            <Button
              variant="ghost"
              size="icon"
              className="app-no-drag"
              aria-label={t`Search`}
              aria-keyshortcuts={shortcutAria("find")}
              onClick={() => setCommandPaletteState(true)}
            >
              <Search size={17} />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="app-no-drag ms-auto shrink-0"
              aria-label={t`Settings`}
              aria-keyshortcuts={shortcutAria("settings")}
              onClick={() => openSettings("general")}
            >
              <Settings size={17} />
            </Button>
          </header>
          {shell}
        </div>
      </AvatarStyleProvider>
    </ServerOwnerContext>
  );
}

const Transcript = memo(function Transcript({
  scrollRef,
  sends,
  artifactTarget,
  messages,
  olderCursor,
  loadingOlder,
  olderFailed,
  answerableAskIds,
  running,
  workingBots,
  restarting,
  room,
  onLoadOlder,
  onOpenBot,
  onAnswer,
  onReply,
  onQuote,
  onReact,
  onJumpToMessage,
  onOpenPeerMessages,
  onOpenMemberModelSettings,
  memberName,
  peerBot,
  onRefresh,
  onBotChanged,
  onAddRoutine,
  voiceReady,
  speakingMessageId,
  onSpeak,
  onOpenComputer,
  onOpenMcp,
}: {
  scrollRef: RefObject<HTMLDivElement | null>;
  sends: number;
  artifactTarget: ArtifactTarget;
  messages: ThreadMessage[];
  olderCursor: number | null;
  loadingOlder: boolean;
  olderFailed: boolean;
  answerableAskIds: ReadonlySet<string>;
  running: boolean;
  workingBots: (GroupAvatarMember & WorkingIndicatorBot)[];
  restarting: boolean;
  room: boolean;
  onLoadOlder: () => void | Promise<void>;
  onOpenBot: (botId: string) => void;
  onAnswer: (message: ThreadMessage, text: string) => Promise<void>;
  onReply: (message: ThreadMessage) => void;
  onQuote: (message: ThreadMessage, quote: string) => void;
  onReact: (
    message: ThreadMessage,
    reaction: MessageReaction,
    edit?: FeedbackEdit,
  ) => Promise<void>;
  onJumpToMessage: (messageId: string) => void;
  onOpenPeerMessages: (peer: { peerBotId: string; peerBotName: string }) => void;
  onOpenMemberModelSettings?: (botId: string) => void;
  memberName?: (botId: string | undefined) => string | undefined;
  peerBot: (botId: string) => { color: string; status?: string } | undefined;
  onRefresh: () => Promise<void>;
  onBotChanged: () => Promise<void>;
  onAddRoutine: (name: string, prompt: string) => void;
  voiceReady: boolean;
  speakingMessageId: string | null;
  onSpeak: (message: ThreadMessage) => void;
  onOpenComputer: (botId?: string) => void;
  onOpenMcp?: (serverId: string) => void;
}) {
  const { t } = useLingui();
  const [atEnd, setAtEnd] = useState(true);
  const following = useRef(true);
  const press = useRef<ReturnType<typeof transcriptPress> | null>(null);
  const autoScrolling = useRef(false);
  const lastScrollTop = useRef<number | null>(null);
  const lastSize = useRef<string | null>(null);
  const autoScrollTimer = useRef<number | undefined>(undefined);
  const jumpButtonRef = useRef<HTMLButtonElement>(null);
  const messageById = useMemo(
    () => new Map(messages.map((message) => [message.id, message])),
    [messages],
  );
  const reactionView = useMemo(() => projectMessageReactions(messages), [messages]);
  // The activity on screen belongs to the run that asks for the screen, not to the one behind it.
  const indicatorBots = workingBots.every((bot) => bot.waitsForScreen)
    ? workingBots
    : workingBotsWithoutVisibleActivity(workingBots, messages);
  const workingLabel = workingIndicatorLabel(indicatorBots, { room });
  const [quoteDraft, setQuoteDraft] = useState<{
    message: ThreadMessage;
    text: string;
    range: Range;
  } | null>(null);
  const selectingWithMouse = useRef(false);

  const evaluateSelection = useCallback(() => {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      setQuoteDraft(null);
      return;
    }
    const range = selection.getRangeAt(0);
    const contentOf = (node: Node) =>
      (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>(
        "[data-quote-message-id]",
      ) ?? null;
    const draft = quoteDraftForSelection(
      {
        startContent: contentOf(range.startContainer),
        endContent: contentOf(range.endContainer),
        text: selection.toString(),
      },
      messageById,
    );
    setQuoteDraft(draft ? { ...draft, range } : null);
  }, [messageById]);

  // Keyboard and assistive-tech selections never reach a mouseup, so the pill
  // lifecycle listens on selectionchange; the mouse flag keeps it hidden while
  // a drag is still in flight.
  useEffect(() => {
    const onMouseDown = (event: MouseEvent) => {
      selectingWithMouse.current = true;
      if ((event.target as Element | null)?.closest?.("[data-quote-selection]")) return;
      setQuoteDraft(null);
    };
    const onMouseUp = () => {
      selectingWithMouse.current = false;
      evaluateSelection();
    };
    const onSelectionChange = () => {
      if (!selectingWithMouse.current) evaluateSelection();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setQuoteDraft(null);
    };
    document.addEventListener("mousedown", onMouseDown, true);
    document.addEventListener("mouseup", onMouseUp, true);
    document.addEventListener("selectionchange", onSelectionChange);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onMouseDown, true);
      document.removeEventListener("mouseup", onMouseUp, true);
      document.removeEventListener("selectionchange", onSelectionChange);
      document.removeEventListener("keydown", onKey);
    };
  }, [evaluateSelection]);
  const snapToEnd = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    following.current = true;
    autoScrolling.current = false;
    setAtEnd(true);
    element.scrollTo({ top: element.scrollHeight, behavior: "auto" });
  }, [scrollRef]);

  const jumpToLatest = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    following.current = true;
    autoScrolling.current = !reducedMotion;
    setAtEnd(true);
    element.scrollTo({
      top: element.scrollHeight,
      behavior: reducedMotion ? "auto" : "smooth",
    });
    window.clearTimeout(autoScrollTimer.current);
    // Fallback only: onScroll clears autoScrolling once near-end is reached.
    autoScrollTimer.current = window.setTimeout(
      () => {
        autoScrolling.current = false;
      },
      reducedMotion ? 0 : 2_000,
    );
  }, [scrollRef]);

  useTranscriptFollowSnap({
    messages,
    running,
    quoteOpen: quoteDraft !== null,
    following,
    snapToEnd,
    scrollRef,
    size: lastSize,
    sends,
    press,
  });

  useLayoutEffect(() => {
    const button = jumpButtonRef.current;
    if (atEnd && button && document.activeElement === button) {
      button.blur();
    }
  }, [atEnd]);

  const loadOlder = useCallback(() => {
    // The press on the button has already paused following.
    const wasFollowing = following.current || press.current?.following === true;
    // Prepend must not race the messages-driven snap-to-end follow path, nor may the end of this
    // press start it again.
    press.current = null;
    following.current = false;
    autoScrolling.current = false;
    const pending = onLoadOlder();
    if (!pending) return;
    return Promise.resolve(pending).catch(() => {
      const element = scrollRef.current;
      if (wasFollowing && element && transcriptIsNearEnd(element)) {
        following.current = true;
        setAtEnd(true);
      }
    });
  }, [onLoadOlder, scrollRef]);

  useEffect(
    () => () => {
      window.clearTimeout(autoScrollTimer.current);
    },
    [],
  );

  return (
    <div className="relative flex min-h-0 flex-1">
      <div
        ref={scrollRef}
        data-testid="transcript"
        data-chat-transcript
        onPointerDown={(event) => {
          press.current = transcriptPress(event.currentTarget, following.current);
          lastScrollTop.current = event.currentTarget.scrollTop;
          autoScrolling.current = false;
          following.current = false;
        }}
        onPointerUp={() => {
          const released = press.current;
          if (released) released.released = true;
          // After the click, so that whatever it opened is already there.
          window.requestAnimationFrame(() => {
            const element = scrollRef.current;
            if (!element || !released || released !== press.current) return;
            const selectedText = window.getSelection()?.isCollapsed === false;
            if (!transcriptFollowsAfterPress(released, element, selectedText)) return;
            following.current = true;
            // The answer that arrived during the press is still below the edge.
            if (released.grewMeanwhile) snapToEnd();
          });
        }}
        onTouchStart={(event) => {
          lastScrollTop.current = event.currentTarget.scrollTop;
          autoScrolling.current = false;
          following.current = false;
        }}
        onWheel={(event) => {
          if (event.deltaY < 0) {
            // Moving up during a press is the reader's own wish, so its end follows nothing.
            press.current = null;
            lastScrollTop.current = event.currentTarget.scrollTop;
            autoScrolling.current = false;
            following.current = false;
          }
        }}
        onScroll={(event) => {
          const scrolledDown = transcriptMovedDown(
            lastScrollTop.current,
            event.currentTarget.scrollTop,
          );
          lastScrollTop.current = event.currentTarget.scrollTop;
          const size = transcriptSize(event.currentTarget);
          const resized = lastSize.current !== null && lastSize.current !== size;
          lastSize.current = size;
          const nearEnd = transcriptIsNearEnd(event.currentTarget);
          setAtEnd(nearEnd);
          if (nearEnd) {
            if (scrolledDown) following.current = true;
            if (autoScrolling.current) {
              autoScrolling.current = false;
              window.clearTimeout(autoScrollTimer.current);
            }
          } else if (!autoScrolling.current && !scrolledDown && !resized) {
            // Only a reader who moves up leaves the end. A panel that opens or a smaller window
            // moves the text too, and the follow hook goes back to the end after that.
            press.current = null;
            following.current = false;
          }
        }}
        className="@container/transcript rk-scroll flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-4 py-5 md:px-7 md:py-6"
      >
        {olderCursor != null ? (
          <button
            type="button"
            disabled={loadingOlder}
            onClick={() => void loadOlder()}
            className="self-center rounded-lg px-3 py-1.5 text-[13px] text-muted-foreground hover:bg-accent hover:text-foreground/75 disabled:opacity-50"
          >
            {loadingOlder ? t`Loading…` : t`Load earlier messages`}
          </button>
        ) : null}
        {/* Below the button: the browser keeps the text in place, so a line above it is not seen. */}
        {olderFailed ? (
          <p role="alert" className="self-center text-[13px] text-destructive">
            <Trans>Could not load earlier messages</Trans>
          </p>
        ) : null}
        {reactionView.visibleMessages.map((message) => {
          // Tool-only and reasoning-only messages still show their compact work record.
          if (
            !message.blocks.some((block) => !isToolActivityBlock(block)) &&
            workRecordEntries(message.blocks).length === 0
          )
            return null;
          const peerReceipt = isPeerReceiptBlocks(message.blocks);
          const coordination = coordinationBlock(message.blocks);
          const inboundEvent = messageInboundEvent(message);
          const messageReactions = reactionView.reactions.get(message.id);
          return (
            <div
              key={message.id}
              data-message-id={message.id}
              data-message-bot-id={message.botId}
              className={cn(
                peerReceipt || coordination || inboundEvent
                  ? "relative py-0.5"
                  : "group/message relative hover:z-20",
              )}
            >
              {!peerReceipt && !inboundEvent && !message.id.startsWith("progress:") ? (
                <time
                  dateTime={message.createdAt}
                  data-testid="message-hover-time"
                  className={cn(
                    "pointer-events-none absolute top-1 z-10 text-xs tabular-nums text-muted-foreground opacity-0 transition-opacity group-hover/message:opacity-100 group-focus-within/message:opacity-100 group-has-[[aria-expanded=true]]/message:opacity-100",
                    message.role === "user" ? "start-0" : "end-0",
                  )}
                >
                  {new Date(message.createdAt).toLocaleTimeString(i18n.locale || "en", {
                    hour: "numeric",
                    minute: "2-digit",
                  })}
                </time>
              ) : null}
              {coordination ? (
                <CoordinationLine
                  block={coordination}
                  onOpenMemberSettings={onOpenMemberModelSettings}
                />
              ) : inboundEvent ? (
                <EventLine event={inboundEvent} createdAt={message.createdAt} />
              ) : (
                <div
                  className={
                    peerReceipt
                      ? undefined
                      : `relative flex ${message.role === "user" ? "justify-end" : "justify-start"}`
                  }
                >
                  <div
                    data-testid={peerReceipt ? undefined : "message-bubble-frame"}
                    className={
                      peerReceipt
                        ? undefined
                        : `relative w-fit min-w-0 ${
                            message.role === "user"
                              ? "max-w-[min(70%,calc(100%_-_6rem))]"
                              : "max-w-[min(74%,calc(100%_-_6rem))]"
                          }`
                    }
                  >
                    {peerReceipt ? null : (
                      <MessageHoverActions
                        message={message}
                        side={message.role === "user" ? "start" : "end"}
                        onReply={onReply}
                        onReact={onReact}
                      />
                    )}
                    <MessageView
                      artifactTarget={artifactTarget}
                      message={message}
                      canAnswer={
                        answerableAskIds.has(message.id) ||
                        message.blocks.some(
                          (block) =>
                            block.kind === "ask" && block.peerHold && block.status === "pending",
                        )
                      }
                      onOpenBot={onOpenBot}
                      onOpenPeerMessages={onOpenPeerMessages}
                      onAnswer={onAnswer}
                      speakerName={
                        peerReceipt
                          ? undefined
                          : message.role === "bot"
                            ? memberName?.(message.botId)
                            : undefined
                      }
                      memberName={memberName}
                      peerBot={peerBot}
                      replyPreview={
                        message.replyToMessageId
                          ? messageById.get(message.replyToMessageId)
                          : undefined
                      }
                      replyToMessageId={message.replyToMessageId}
                      onJumpToMessage={onJumpToMessage}
                      onRefresh={onRefresh}
                      onBotChanged={onBotChanged}
                      onAddRoutine={onAddRoutine}
                      voiceReady={voiceReady}
                      speaking={speakingMessageId === message.id}
                      onSpeak={() => onSpeak(message)}
                      onOpenComputer={onOpenComputer}
                      onOpenMcp={onOpenMcp}
                    />
                  </div>
                </div>
              )}
              {message.role === "bot" &&
              message.runId &&
              message ===
                reactionView.visibleMessages.findLast(
                  (entry) => entry.role === "bot" && entry.runId === message.runId,
                ) ? (
                <Suspense fallback={null}>
                  <RunEvidence runId={message.runId} live={message.id.startsWith("progress:")} />
                </Suspense>
              ) : null}
              {!peerReceipt && messageReactions ? (
                <div
                  data-testid="message-reactions"
                  className={cn(
                    "mt-1 flex flex-wrap gap-1",
                    message.role === "user" && "justify-end",
                  )}
                >
                  {[...messageReactions].map(([emoji, count]) => (
                    <span
                      key={emoji}
                      className="rounded-full border border-border bg-muted px-2 py-0.5 text-xs"
                    >
                      {emoji}
                      {count > 1 ? ` ${count}` : ""}
                    </span>
                  ))}
                </div>
              ) : null}
            </div>
          );
        })}
        {restarting ? (
          <p role="status" className="py-3 text-sm text-muted-foreground">
            <Trans>Updating — your bots will continue after the update</Trans>
          </p>
        ) : running && indicatorBots.length > 0 ? (
          <ActiveBotGlyph
            bots={indicatorBots}
            label={workingLabel}
            waiting={waitingIndicatorLabel(indicatorBots, { room })}
          />
        ) : null}
      </div>
      {quoteDraft ? (
        <QuoteSelectionButton
          range={quoteDraft.range}
          onQuote={() => {
            onQuote(quoteDraft.message, quoteDraft.text);
            window.getSelection()?.removeAllRanges();
            setQuoteDraft(null);
          }}
        />
      ) : null}
      <button
        ref={jumpButtonRef}
        type="button"
        aria-label={t`Jump to latest`}
        aria-hidden={atEnd}
        tabIndex={atEnd ? -1 : 0}
        onClick={jumpToLatest}
        className={`absolute bottom-4 left-1/2 z-20 grid h-9 w-9 -translate-x-1/2 place-items-center rounded-full border border-border bg-muted/95 text-foreground/75 shadow-md backdrop-blur transition-[opacity,transform,background-color] duration-[240ms] ease-[cubic-bezier(0.2,0.7,0.2,1)] hover:bg-border motion-reduce:transition-none ${
          atEnd ? "pointer-events-none translate-y-2 opacity-0" : "translate-y-0 opacity-100"
        }`}
      >
        <ArrowDown size={17} strokeWidth={1.8} />
      </button>
    </div>
  );
});

/**
 * Floating Quote action anchored to the selection's bounding rect. Measures
 * itself after mount so it can flip below the selection when there is no room
 * above and stay clamped inside the viewport; re-anchors on scroll/resize.
 */
const QuoteSelectionButton = memo(function QuoteSelectionButton({
  range,
  onQuote,
}: {
  range: Range;
  onQuote: () => void;
}) {
  const { t } = useLingui();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [placement, setPlacement] = useState<{
    top: number;
    left: number;
    above: boolean;
  } | null>(null);

  useLayoutEffect(() => {
    const update = () => {
      if (range.collapsed || !document.contains(range.commonAncestorContainer)) {
        setPlacement(null);
        return;
      }
      const rect = range.getBoundingClientRect();
      const width = buttonRef.current?.offsetWidth ?? 0;
      const height = buttonRef.current?.offsetHeight ?? 0;
      const above = rect.top >= height + 8;
      setPlacement({
        top: above ? rect.top - 8 : rect.bottom + 8,
        left: Math.min(
          Math.max(rect.left + rect.width / 2, width / 2 + 8),
          window.innerWidth - width / 2 - 8,
        ),
        above,
      });
    };
    update();
    window.addEventListener("resize", update);
    // Scroll doesn't bubble — listen on the capture phase to catch any scroller.
    window.addEventListener("scroll", update, { capture: true, passive: true });
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [range]);

  return createPortal(
    <button
      ref={buttonRef}
      type="button"
      data-quote-selection
      data-testid="quote-selection"
      onMouseDown={(event) => {
        // Keep the highlight alive until the click commits the quote.
        event.preventDefault();
        event.stopPropagation();
      }}
      onClick={onQuote}
      style={placement ? { top: placement.top, left: placement.left } : { visibility: "hidden" }}
      className={cn(
        "fixed z-50 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-border bg-background px-3 py-1.5 text-[13px] font-medium text-foreground shadow-md hover:bg-accent",
        placement?.above === false ? "translate-y-0" : "-translate-y-full",
      )}
    >
      <TextQuote size={13} strokeWidth={2} />
      {t`Quote`}
    </button>,
    document.body,
  );
});

export const Composer = memo(function Composer({
  comparisonBotId,
  activeName,
  groupRecipients,
  running,
  disabled,
  pendingAttachments,
  attachmentNotice,
  sendError,
  runError,
  providerErrorKind,
  runtimeProblem,
  modelCatalog,
  onConnectPin,
  refusalBotName,
  onEnableExperimental,
  onOpenBotDestinations,
  onOpenBotComputer,
  onOpenSpaceModels,
  runErrorId,
  onRunErrorPresented,
  onDismissError,
  onChangeModel,
  sending,
  fileInputRef,
  onAttachmentPick,
  onRemoveAttachment,
  onSend,
  draftKey,
  onStop,
  onVoice,
  replyTarget,
  replyQuote,
  replyTargetName,
  onClearReply,
  mentionTargets,
  skills = [],
  routines = [],
  runsOnHost = false,
  onComposerError,
  onManage,
  onRoutine,
  onSlashOpen,
  onMentionOpen,
  onSlashAction,
  botAvailable = true,
}: {
  comparisonBotId?: string;
  activeName?: string;
  groupRecipients?: GroupRecipientContext;
  running: boolean;
  disabled?: boolean;
  pendingAttachments: PendingAttachment[];
  attachmentNotice: string | null;
  sendError: string | null;
  runError: string | null;
  providerErrorKind?: ProviderErrorKind;
  runtimeProblem?: RuntimeProblem;
  modelCatalog?: ModelCatalogEntry[];
  onConnectPin?: () => void;
  /** The bot whose run the refusal named, for sentences that name the bot. */
  refusalBotName?: string;
  onEnableExperimental?: () => void;
  onOpenBotDestinations?: () => void;
  onOpenBotComputer?: () => void;
  onOpenSpaceModels?: () => void;
  runErrorId: string | null;
  onRunErrorPresented: (runId: string) => void;
  onDismissError: () => void;
  onChangeModel?: () => void;
  sending: boolean;
  fileInputRef: RefObject<HTMLInputElement | null>;
  onAttachmentPick: (files: FileList | readonly File[] | null) => void | Promise<void>;
  onRemoveAttachment: (attachment: PendingAttachment) => void;
  /** Resolves to false when the message was not sent. */
  onSend: (text: string, mentions?: ComposerMention[]) => Promise<boolean>;
  /** Where the unsent message of this chat is kept while another chat is open. */
  draftKey: string;
  onStop: () => Promise<void>;
  onVoice?: () => void;
  replyTarget?: ThreadMessage | null;
  replyQuote?: string | null;
  replyTargetName?: string;
  onClearReply?: () => void;
  mentionTargets?: ComposerMention[];
  skills?: ComposerSkill[];
  routines?: Routine[];
  runsOnHost?: boolean;
  onComposerError: (message: string) => void;
  onManage: (connectionId?: string) => void;
  onRoutine: (id: string) => void | Promise<void> | Promise<boolean>;
  onSlashOpen?: () => void;
  onMentionOpen?: () => void;
  botAvailable?: boolean;
  onSlashAction: (
    action: ComposerActionId,
    argument?: string,
  ) => void | boolean | Promise<void> | Promise<boolean>;
}) {
  const { t } = useLingui();
  const [kept] = useState(() => composerDrafts.read(draftKey));
  const [draft, setDraft] = useState(kept.text);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  // The entry itself and not its place, because the list is loaded again while it is open.
  const [markedMention, setMarkedMention] = useState<string | null>(null);
  const mentionPointer = useRef<{ x: number; y: number } | null>(null);
  const [selectedSkill, setSelectedSkill] = useState<ComposerSkill | null>(kept.skill);
  const [selectedMentions, setSelectedMentions] = useState<ComposerMention[]>(kept.mentions);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const runErrorRef = useRef<HTMLDivElement>(null);
  const presentedRunErrorIdRef = useRef<string | null>(null);
  const mentionListboxId = useId();
  const dragDepth = useRef(0);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const [comparing, setComparing] = useState(false);
  const [compareLoaded, setCompareLoaded] = useState(false);
  const canSend =
    draft.trim().length > 0 ||
    selectedSkill !== null ||
    selectedMentions.length > 0 ||
    pendingAttachments.length > 0;
  const comparePrompt = comparisonBotId
    ? serializeComposerPrompt(draft, selectedSkill, selectedMentions)
    : "";

  useEffect(() => {
    if (!runError || !runErrorId) return;
    const currentRunErrorId = runErrorId;
    let frame = 0;
    function recordIfPresented() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const element = runErrorRef.current;
        if (!element || document.visibilityState !== "visible") return;
        const rect = element.getBoundingClientRect();
        const topElement = document.elementFromPoint(
          rect.left + rect.width / 2,
          rect.top + rect.height / 2,
        );
        if (topElement && (topElement === element || element.contains(topElement))) {
          if (presentedRunErrorIdRef.current === currentRunErrorId) return;
          presentedRunErrorIdRef.current = currentRunErrorId;
          onRunErrorPresented(currentRunErrorId);
        }
      });
    }
    recordIfPresented();
    const observer = new MutationObserver(recordIfPresented);
    observer.observe(document.body, { childList: true, subtree: true });
    document.addEventListener("transitionend", recordIfPresented);
    document.addEventListener("visibilitychange", recordIfPresented);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      document.removeEventListener("transitionend", recordIfPresented);
      document.removeEventListener("visibilitychange", recordIfPresented);
    };
  }, [onRunErrorPresented, runError, runErrorId]);

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;

    function syncHeight() {
      const textarea = textareaRef.current;
      if (!textarea) return;
      textarea.style.height = "0px";
      textarea.style.height = `${textarea.scrollHeight}px`;
    }

    syncHeight();
    let lastWidth = el.getBoundingClientRect().width;
    const observer = new ResizeObserver(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      const width = textarea.getBoundingClientRect().width;
      if (width === lastWidth) return;
      lastWidth = width;
      syncHeight();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [draft]);

  function updateDraft(value: string) {
    setDraft(value);
    const mentionMatch = /(?:^|\s)@([\w-]*)$/.exec(value);
    setMentionQuery(mentionMatch ? (mentionMatch[1] ?? "") : null);
    if (mentionMatch && mentionQuery === null) onMentionOpen?.();
    commands.update(value);
    if (value.startsWith("/") && !commands.isOpen) onSlashOpen?.();
  }

  function focusComposer() {
    textareaRef.current?.focus();
  }

  function insertMention(mention: ComposerMention) {
    setDraft((current) => current.replace(/@([\w-]*)$/, ""));
    setMentionQuery(null);
    setMarkedMention(null);
    setSelectedMentions((current) =>
      current.some((selected) => mentionChipKey(selected) === mentionChipKey(mention))
        ? current
        : [...current, mention],
    );
    focusComposer();
  }

  function insertSkill(skill: ComposerSkill) {
    setSelectedSkill(skill);
    if (draft.startsWith("/")) setDraft("");
    commands.close();
    focusComposer();
  }
  const commands = useComposerCommands({
    botAvailable,
    skills,
    routines,
    draft,
    setDraft,
    onSkill: insertSkill,
    onAction: onSlashAction,
    onRoutine,
    focus: focusComposer,
  });
  const desktop = desktopBridge();
  const folderAvailable = canAddComposerFolder(Boolean(desktop?.host), runsOnHost);
  async function addFolder(dropped?: File) {
    try {
      if (!runsOnHost) throw new Error("Folders require this computer.");
      const folder = await pickComposerFolder(desktop?.host, dropped);
      if (folder) insertMention(folder);
    } catch (error) {
      onComposerError(composerFolderError(error, t`Could not add folder. Try again.`));
    }
  }

  function removeLastChip() {
    if (selectedMentions.length > 0) {
      setSelectedMentions((current) => current.slice(0, -1));
      return;
    }
    if (selectedSkill) setSelectedSkill(null);
  }

  const mentionOptions = useMemo(() => {
    if (mentionQuery === null || !mentionTargets?.length) return [];
    const query = mentionQuery.trim().toLowerCase();
    return mentionTargets
      .filter((target) => !query || target.name.toLowerCase().startsWith(query))
      .slice(0, 10);
  }, [mentionQuery, mentionTargets]);

  useEffect(() => {
    setMarkedMention(null);
    mentionPointer.current = null;
    // The mark is on the first entry again, so the list must show it.
    const list = document.getElementById(mentionListboxId);
    if (list) list.scrollTop = 0;
  }, [mentionQuery, mentionListboxId]);

  const activeMentionIndex = Math.max(
    0,
    mentionOptions.findIndex((mention) => mentionChipKey(mention) === markedMention),
  );
  const mentionPickerOpen = mentionOptions.length > 0;
  const activeMentionOptionId = mentionPickerOpen
    ? `${mentionListboxId}-option-${activeMentionIndex}`
    : undefined;

  useEffect(() => {
    composerDrafts.save(draftKey, {
      text: draft,
      skill: selectedSkill,
      mentions: selectedMentions,
    });
  }, [draft, selectedSkill, selectedMentions, draftKey]);
  useEffect(
    () =>
      composerDrafts.follow(draftKey, (changed) => {
        setDraft(changed.text);
        setSelectedSkill(changed.skill);
        setSelectedMentions(changed.mentions);
      }),
    [draftKey],
  );

  async function send() {
    if (!canSend || sending || disabled) return;
    if (commands.submitCommand()) return;
    const text = serializeComposerPrompt(draft, selectedSkill, selectedMentions);
    const mentions = selectedMentions;
    const putBack = composerDrafts.take(draftKey, { text: draft, skill: selectedSkill, mentions });
    setMentionQuery(null);
    setMarkedMention(null);
    commands.close();
    // The person may have opened another chat since; the message returns to its own.
    if ((await onSend(text, mentions)) === false) putBack();
  }

  function handleDragEnter(event: DragEvent<HTMLFieldSetElement>) {
    const dataTransfer = event.dataTransfer;
    if (!isFileDrag(dataTransfer)) return;
    event.preventDefault();
    if (disabled) {
      dragDepth.current = 0;
      setDraggingFiles(false);
      return;
    }
    dragDepth.current += 1;
    setDraggingFiles(true);
  }

  function handleDragOver(event: DragEvent<HTMLFieldSetElement>) {
    const dataTransfer = event.dataTransfer;
    if (!isFileDrag(dataTransfer)) return;
    event.preventDefault();
    dataTransfer.dropEffect = disabled ? "none" : "copy";
    if (disabled) {
      dragDepth.current = 0;
      setDraggingFiles(false);
      return;
    }
    setDraggingFiles(true);
  }

  function handleDragLeave(event: DragEvent<HTMLFieldSetElement>) {
    if (!isFileDrag(event.dataTransfer)) return;
    if (disabled) {
      dragDepth.current = 0;
      setDraggingFiles(false);
      return;
    }
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDraggingFiles(false);
  }

  function handleDrop(event: DragEvent<HTMLFieldSetElement>) {
    const dataTransfer = event.dataTransfer;
    if (!isFileDrag(dataTransfer)) return;
    event.preventDefault();
    dragDepth.current = 0;
    setDraggingFiles(false);
    if (disabled) return;
    const dropped = splitComposerDrop(dataTransfer);
    void onAttachmentPick(dropped.files);
    if (folderAvailable) for (const folder of dropped.folders) void addFolder(folder);
  }

  function handlePaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const clipboardData = event.clipboardData;
    // Only intercept real FileList pastes; leave text-only / empty-files native.
    if (disabled || !clipboardData || !isFilePaste(clipboardData)) return;
    event.preventDefault();
    void onAttachmentPick(clipboardData.files);
    const text = clipboardData.getData("text/plain");
    if (!text) return;
    const textarea = event.currentTarget;
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    updateDraft(`${draft.slice(0, start)}${text}${draft.slice(end)}`);
    const caret = start + text.length;
    window.requestAnimationFrame(() => {
      textareaRef.current?.setSelectionRange(caret, caret);
    });
  }

  const showComposerPlaceholder =
    draft.length === 0 && selectedSkill === null && selectedMentions.length === 0;
  const replyName = replyTarget ? (replyTargetName ?? previewMessageText(replyTarget)) : "";

  return (
    <fieldset
      aria-label={t`Message composer`}
      data-dragging={draggingFiles ? "files" : undefined}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className="composer-drop-target relative z-30 m-0 min-w-0 border-0 px-3 pb-4 pt-3 md:px-6 md:pb-6"
    >
      <SystemDictation textarea={textareaRef} setDraft={setDraft} />
      {sendError || runError ? (
        <div
          ref={runErrorRef}
          role="alert"
          data-testid="composer-error"
          className="mb-3 flex items-center gap-2 rounded-[14px] border border-destructive/40 bg-destructive/10 px-4 py-2 text-[13px] text-destructive"
        >
          <ProviderErrorMessage
            text={sendError ?? runError ?? ""}
            providerErrorKind={providerErrorKind}
            runtimeProblem={runtimeProblem}
            catalog={modelCatalog}
            botName={refusalBotName}
            onRetry={
              // A message that could not be sent, for example, left no run to continue.
              sendError
                ? undefined
                : () => {
                    // Prepare a continuation, never silently replay a possibly completed action.
                    setDraft(
                      (current) =>
                        current ||
                        t`Continue the interrupted run from its saved results. Check any uncertain action before repeating it.`,
                    );
                    onDismissError();
                    focusComposer();
                  }
            }
            onConnect={onConnectPin}
            onChangeModel={onChangeModel}
            onEnableExperimental={onEnableExperimental}
            onOpenBotDestinations={onOpenBotDestinations}
            onOpenBotComputer={onOpenBotComputer}
            onOpenSpaceModels={onOpenSpaceModels}
          />
          <button
            type="button"
            aria-label={t`Dismiss error`}
            data-testid="composer-error-dismiss"
            onClick={() => {
              onDismissError();
              window.requestAnimationFrame(() => textareaRef.current?.focus());
            }}
            className="shrink-0 text-destructive hover:text-foreground"
          >
            <X size={13} strokeWidth={2} />
          </button>
        </div>
      ) : null}
      {replyTarget ? (
        <div
          data-testid="reply-chip"
          className="mb-2 flex items-center gap-2 rounded-full border border-border bg-muted px-3 py-1.5 text-[13px] text-foreground/75"
        >
          <span className="min-w-0 flex-1 truncate text-muted-foreground">
            {replyQuote
              ? t`Replying to ${replyName}: “${replyQuote}”`
              : t`Replying to ${replyName}`}
          </span>
          <button
            type="button"
            aria-label={t`Cancel reply`}
            onClick={onClearReply}
            className="shrink-0 text-muted-foreground hover:text-foreground"
          >
            <X size={13} strokeWidth={2} />
          </button>
        </div>
      ) : null}
      {attachmentNotice ? (
        <div
          role="status"
          className="mb-3 rounded-[14px] border border-warning/40 bg-warning/10 px-4 py-2 text-[13px] text-warning"
        >
          {attachmentNotice}
        </div>
      ) : null}
      {pendingAttachments.length ? (
        <div className="mb-3 flex flex-wrap gap-2">
          {pendingAttachments.map((attachment) => (
            <div
              key={attachment.id}
              className="flex items-center gap-2 rounded-full border border-border bg-muted px-3 py-1.5 text-[13px] text-foreground/75"
            >
              {attachment.previewUrl ? (
                <img
                  src={attachment.previewUrl}
                  alt={attachment.file.name}
                  className="h-8 w-8 rounded object-cover"
                />
              ) : (
                <Paperclip size={14} strokeWidth={1.8} />
              )}
              <span className="max-w-[180px] truncate" dir="auto">
                {attachment.file.name}
              </span>
              <button
                type="button"
                aria-label={t`Remove ${attachment.file.name}`}
                onClick={() => onRemoveAttachment(attachment)}
                className="text-muted-foreground hover:text-foreground"
              >
                <X size={13} strokeWidth={2} />
              </button>
            </div>
          ))}
        </div>
      ) : null}
      {mentionPickerOpen ? (
        <div
          id={mentionListboxId}
          role="listbox"
          aria-label={t`Mentions`}
          data-testid="mention-picker"
          className="mb-2 max-h-[min(18rem,max(4rem,calc(100dvh-17rem)))] overflow-y-auto overscroll-contain rounded-[14px] border border-border bg-muted"
        >
          {mentionOptions.map((mention, index) => {
            const optionId = `${mentionListboxId}-option-${index}`;
            const highlighted = index === activeMentionIndex;
            return (
              <button
                id={optionId}
                key={mentionChipKey(mention)}
                type="button"
                role="option"
                aria-selected={highlighted}
                aria-label={t`@${mention.name}`}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => insertMention(mention)}
                // Only a pointer that actually moves may take the keyboard highlight: a
                // layout shift can open the picker under a parked cursor, and mouseenter
                // would otherwise steal the highlight and complete the wrong mention. Safari
                // also reports a move when the list scrolls under a resting pointer.
                onMouseMove={(event) => {
                  const last = mentionPointer.current;
                  mentionPointer.current = { x: event.screenX, y: event.screenY };
                  if (last && (last.x !== event.screenX || last.y !== event.screenY)) {
                    setMarkedMention(mentionChipKey(mention));
                  }
                }}
                className={`flex w-full items-start gap-3 px-4 py-2.5 text-start hover:bg-accent ${
                  highlighted ? "bg-accent" : ""
                }`}
              >
                <MentionOptionIcon mention={mention} />
                <span className="min-w-0">
                  <span dir="auto" className="block text-[14px] text-foreground">
                    @{mention.name}
                  </span>
                  {mention.subtitle ? (
                    <span dir="auto" className="block truncate text-[12.5px] text-muted-foreground">
                      {mention.subtitle}
                    </span>
                  ) : null}
                </span>
              </button>
            );
          })}
        </div>
      ) : null}
      {commands.loaded ? (
        <Suspense fallback={null}>
          <SlashPicker
            open={commands.isOpen}
            onAria={commands.syncAria}
            rows={commands.rows}
            activeId={commands.activeId}
            onActive={commands.setActive}
            onSelect={commands.select}
          />
        </Suspense>
      ) : null}
      {comparisonBotId && compareLoaded ? (
        <Suspense fallback={null}>
          <CompareStart
            botId={comparisonBotId}
            text={comparePrompt}
            files={pendingAttachments.map((item) => item.file)}
            open={comparing}
            onOpenChange={setComparing}
            onCreated={() => {
              setDraft("");
              setSelectedSkill(null);
              setSelectedMentions([]);
              for (const item of pendingAttachments) onRemoveAttachment(item);
            }}
          />
        </Suspense>
      ) : null}
      {selectedSkill || selectedMentions.length ? (
        <div data-testid="composer-chips" className="relative h-8">
          <div className="absolute bottom-1 start-12 flex max-w-[calc(100%-3rem)] gap-1.5 overflow-x-auto whitespace-nowrap">
            {selectedSkill ? (
              <span
                data-testid="skill-chip"
                className="inline-flex max-w-full items-center gap-1.5 rounded-full bg-accent px-2.5 py-1 text-[13px] text-foreground"
              >
                <Box size={13} strokeWidth={1.7} className="shrink-0 text-muted-foreground" />
                <span dir="auto" className="truncate">
                  {selectedSkill.name}
                </span>
                <button
                  type="button"
                  aria-label={t`Remove skill ${selectedSkill.name}`}
                  onClick={() => setSelectedSkill(null)}
                  className="text-muted-foreground hover:text-foreground"
                >
                  <X size={12} strokeWidth={2} />
                </button>
              </span>
            ) : null}
            {selectedMentions.map((mention) => (
              <span
                key={mentionChipKey(mention)}
                data-testid="mention-chip"
                data-mention-kind={mention.kind}
                className="inline-flex max-w-full items-center gap-1.5 rounded-full bg-accent px-2.5 py-1 text-[13px] text-foreground"
              >
                <MentionChipIcon mention={mention} />
                <span dir="auto" className="truncate">
                  {mention.name}
                </span>
                <button
                  type="button"
                  aria-label={t`Remove mention ${mention.name}`}
                  onClick={() =>
                    setSelectedMentions((current) =>
                      current.filter(
                        (selected) => mentionChipKey(selected) !== mentionChipKey(mention),
                      ),
                    )
                  }
                  className="text-muted-foreground hover:text-foreground"
                >
                  <X size={12} strokeWidth={2} />
                </button>
              </span>
            ))}
          </div>
        </div>
      ) : null}
      {groupRecipients ? (
        <Suspense fallback={null}>
          <GroupRecipients
            group={groupRecipients}
            canSend={canSend}
            draft={draft}
            skill={selectedSkill}
            mentions={selectedMentions}
            replyBotId={replyTarget?.botId}
          />
        </Suspense>
      ) : null}
      <div
        data-testid="composer-bar"
        className="flex items-center gap-3.5 rounded-full border border-border bg-background py-[9px] pe-2.5 ps-3 transition-colors focus-within:border-ring"
      >
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept={ATTACHMENT_ACCEPT}
          className="hidden"
          onChange={(event) => void onAttachmentPick(event.target.files)}
        />
        <ComposerTools
          disabled={disabled}
          fileInputRef={fileInputRef}
          composerRef={textareaRef}
          skills={skills}
          canAddFolder={folderAvailable}
          onFolder={() => void addFolder()}
          onSlash={() => commands.open()}
          onSkill={insertSkill}
          onMention={insertMention}
          onManage={onManage}
          onError={onComposerError}
          onOpen={onSlashOpen}
          onCompare={
            comparePrompt.trim() && !sending
              ? () => {
                  setCompareLoaded(true);
                  setComparing(true);
                }
              : undefined
          }
        />
        <div className="relative flex min-w-0 flex-1 items-end gap-1.5">
          <textarea
            ref={textareaRef}
            value={draft}
            onChange={(event) => updateDraft(event.target.value)}
            onPaste={handlePaste}
            onKeyDown={(event) => {
              if (commands.keyDown(event)) return;
              if (
                event.key === "Backspace" &&
                draft.length === 0 &&
                (selectedSkill !== null || selectedMentions.length > 0)
              ) {
                event.preventDefault();
                removeLastChip();
                return;
              }
              const action = resolveMentionPickerKey({
                key: event.key,
                shiftKey: event.shiftKey,
                isComposing: event.nativeEvent.isComposing || event.keyCode === 229,
                optionCount: mentionOptions.length,
                highlightedIndex: activeMentionIndex,
              });
              if (action.type === "complete") {
                const mention = mentionOptions[action.index];
                if (!mention) return;
                event.preventDefault();
                insertMention(mention);
                return;
              }
              if (action.type === "move") {
                event.preventDefault();
                const mention = mentionOptions[action.index];
                if (mention) setMarkedMention(mentionChipKey(mention));
                document
                  .getElementById(`${mentionListboxId}-option-${action.index}`)
                  ?.scrollIntoView({ block: "nearest" });
                return;
              }
              if (action.type === "dismiss") {
                event.preventDefault();
                setMentionQuery(null);
                setMarkedMention(null);
                return;
              }
              if (action.type === "send") {
                event.preventDefault();
                void send();
              }
            }}
            disabled={disabled}
            placeholder={
              showComposerPlaceholder
                ? activeName
                  ? t`Message ${activeName}`
                  : t`Message…`
                : undefined
            }
            aria-label={activeName ? t`Message ${activeName}` : t`Message`}
            aria-keyshortcuts={shortcutAria("focusMessage")}
            role="combobox"
            aria-autocomplete="list"
            aria-haspopup="listbox"
            aria-expanded={mentionPickerOpen || commands.isOpen}
            aria-controls={
              mentionPickerOpen
                ? mentionListboxId
                : commands.isOpen
                  ? commands.aria.listId
                  : undefined
            }
            aria-activedescendant={
              activeMentionOptionId ?? (commands.isOpen ? commands.aria.optionId : undefined)
            }
            name="chat-message"
            autoComplete="off"
            dir="auto"
            rows={1}
            className="max-h-32 min-h-[24px] min-w-[8rem] flex-1 resize-none overflow-y-auto bg-transparent py-0.5 text-[15.5px] leading-6 text-foreground outline-none placeholder:text-muted-foreground disabled:opacity-40"
          />
        </div>
        {onVoice ? (
          <Button
            variant="outline"
            size="icon"
            aria-label={t`Voice`}
            title={t`Voice`}
            disabled={disabled}
            onClick={onVoice}
            className="size-8 shrink-0 rounded-full text-foreground/75"
          >
            <Mic size={16} strokeWidth={1.8} />
          </Button>
        ) : null}
        {running ? (
          <div className="flex items-center gap-1.5 shrink-0">
            <Button
              size="icon"
              aria-label={t`Send`}
              disabled={sending || !canSend || disabled}
              onClick={() => void send()}
              className="size-8 rounded-full bg-white text-black hover:bg-white/90 shadow-sm transition-transform active:scale-95"
            >
              <ArrowUp size={16} strokeWidth={2.2} />
            </Button>
            <Button
              variant="outline"
              size="icon"
              aria-label={t`Stop`}
              disabled={sending}
              onClick={() => void onStop()}
              className="size-8 rounded-full border border-border bg-muted text-foreground/80 shadow-sm transition-colors hover:bg-accent hover:text-foreground"
            >
              <Square size={11} strokeWidth={0} fill="currentColor" />
            </Button>
          </div>
        ) : (
          <Button
            size="icon"
            aria-label={t`Send`}
            disabled={sending || !canSend || disabled}
            onClick={() => void send()}
            className="size-8 shrink-0 rounded-full bg-white text-black hover:bg-white/90 shadow-sm transition-transform active:scale-95 disabled:bg-white/10 disabled:text-muted-foreground/30 disabled:shadow-none"
          >
            <ArrowUp size={16} strokeWidth={2.2} />
          </Button>
        )}
      </div>
    </fieldset>
  );
});

function MentionOptionIcon({ mention }: { mention: ComposerMention }) {
  if (mention.kind === "routine") {
    return <Clock size={16} strokeWidth={1.7} className="mt-0.5 shrink-0 text-muted-foreground" />;
  }
  if (mention.kind === "connector" || mention.kind === "mcp" || mention.kind === "folder") {
    return <Puzzle size={16} strokeWidth={1.7} className="mt-0.5 shrink-0 text-muted-foreground" />;
  }
  if (mention.kind === "group") {
    return (
      <span className="mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-full bg-accent text-[9px] text-foreground/75">
        G
      </span>
    );
  }
  if (mention.kind === "everyone") {
    return (
      <span className="mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-full bg-accent text-[9px] text-foreground/75">
        @
      </span>
    );
  }
  return (
    <BotAvatar
      color={mention.color ?? FALLBACK_BOT_COLOR}
      identity={mention.id}
      label={mention.name}
      size={16}
    />
  );
}

function MentionChipIcon({ mention }: { mention: ComposerMention }) {
  if (mention.kind === "routine") {
    return <Clock size={13} strokeWidth={1.7} className="shrink-0 text-muted-foreground" />;
  }
  if (mention.kind === "connector" || mention.kind === "mcp" || mention.kind === "folder") {
    return <Puzzle size={13} strokeWidth={1.7} className="shrink-0 text-muted-foreground" />;
  }
  if (mention.kind === "group" || mention.kind === "everyone") {
    return (
      <span className="grid h-4 w-4 shrink-0 place-items-center rounded-full bg-accent text-[9px] text-foreground/75">
        {mention.kind === "group" ? "G" : "@"}
      </span>
    );
  }
  return (
    <BotAvatar
      color={mention.color ?? FALLBACK_BOT_COLOR}
      identity={mention.id}
      label={mention.name}
      size={16}
    />
  );
}

function previewMessageText(message: ThreadMessage): string {
  const text = message.blocks
    .map((block) => (block.kind === "text" || block.kind === "channel_message" ? block.text : ""))
    .filter(Boolean)
    .join(" ")
    .trim();
  if (text) return text;
  if (message.blocks.some((block) => block.kind === "image" || block.kind === "file")) {
    return t`Attachment`;
  }
  return t`Message`;
}

function formatRosterTime(isoDate?: string | null): string {
  if (!isoDate) return "";
  try {
    const d = new Date(isoDate);
    if (Number.isNaN(d.getTime())) return "";
    const locale = i18n.locale || "en";
    const now = new Date();
    const isToday =
      d.getDate() === now.getDate() &&
      d.getMonth() === now.getMonth() &&
      d.getFullYear() === now.getFullYear();
    if (isToday) {
      return d.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
    }
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    const isYesterday =
      d.getDate() === yesterday.getDate() &&
      d.getMonth() === yesterday.getMonth() &&
      d.getFullYear() === yesterday.getFullYear();
    if (isYesterday) return t`Yesterday`;
    const diffDays = Math.floor((now.getTime() - d.getTime()) / (1000 * 60 * 60 * 24));
    if (diffDays < 7) {
      return d.toLocaleDateString(locale, { weekday: "short" });
    }
    return d.toLocaleDateString(locale, { month: "short", day: "numeric" });
  } catch {
    return "";
  }
}

function MessageHoverActions({
  message,
  side,
  onReply,
  onReact,
}: {
  message: ThreadMessage;
  side: "start" | "end";
  onReply: (message: ThreadMessage) => void;
  onReact: (
    message: ThreadMessage,
    reaction: MessageReaction,
    edit?: FeedbackEdit,
  ) => Promise<void>;
}) {
  const { t } = useLingui();
  const [moreOpen, setMoreOpen] = useState(false);
  const [reactionsOpen, setReactionsOpen] = useState(false);
  const feedback = useRef<HTMLDivElement>(null);
  const [feedbackShown, setFeedbackShown] = useState(false);

  // Streaming progress bubbles keep hover free for selection / stop clicks.
  if (message.id.startsWith("progress:")) return null;

  function copyMessage() {
    const text = copyableMessageText(message);
    if (!text) return;
    void copyText(text).catch(() => undefined);
  }

  const iconButtonClass =
    "grid h-7 w-7 place-items-center text-muted-foreground transition-colors hover:text-foreground";

  return (
    <MessageHoverMetadata pinned={moreOpen || reactionsOpen} side={side}>
      <div data-testid="message-hover-actions" className="flex items-center gap-0.5">
        {message.role === "bot" && message.runId && canReactToThreadMessage(message) ? (
          // A narrow chat has no room for them beside the bubble. Then "React" offers both.
          <div ref={feedback} className="hidden gap-0.5 @2xl/transcript:flex">
            <Suspense fallback={null}>
              <MessageFeedback onFeedback={(reaction, edit) => onReact(message, reaction, edit)} />
            </Suspense>
          </div>
        ) : null}
        {canReactToThreadMessage(message) ? (
          <Popover
            open={reactionsOpen}
            onOpenChange={(open) => {
              if (open) setFeedbackShown(Boolean(feedback.current?.offsetWidth));
              setReactionsOpen(open);
            }}
          >
            <PopoverTrigger
              aria-label={t`React`}
              className={cn(
                iconButtonClass,
                "h-11 w-11 [@media(hover:hover)_and_(pointer:fine)]:h-7 [@media(hover:hover)_and_(pointer:fine)]:w-7",
              )}
            >
              <Smile size={15} strokeWidth={1.7} />
            </PopoverTrigger>
            <PopoverContent
              align={side === "end" ? "start" : "end"}
              className="w-auto flex-row gap-0 rounded-2xl p-1.5"
              aria-label={t`Reactions`}
            >
              {MESSAGE_REACTIONS.filter(
                (emoji) => !(feedbackShown && (emoji === "👍" || emoji === "👎")),
              ).map((emoji) => (
                <button
                  key={emoji}
                  type="button"
                  aria-label={emoji}
                  className="grid h-11 w-11 place-items-center rounded-xl text-2xl hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
                  onClick={() => {
                    setReactionsOpen(false);
                    void onReact(message, emoji);
                  }}
                >
                  {emoji}
                </button>
              ))}
            </PopoverContent>
          </Popover>
        ) : null}
        <button
          type="button"
          aria-label={t`Reply`}
          onClick={() => onReply(message)}
          className={`${iconButtonClass} hidden [@media(hover:hover)_and_(pointer:fine)]:grid`}
        >
          <Reply size={15} strokeWidth={1.7} />
        </button>
        <DropdownMenu open={moreOpen} onOpenChange={setMoreOpen}>
          <DropdownMenuTrigger
            aria-label={t`More`}
            className={cn(
              iconButtonClass,
              "h-11 w-11 [@media(hover:hover)_and_(pointer:fine)]:h-7 [@media(hover:hover)_and_(pointer:fine)]:w-7",
            )}
          >
            <MoreHorizontal size={15} strokeWidth={1.7} />
          </DropdownMenuTrigger>
          <DropdownMenuContent align={side === "end" ? "start" : "end"}>
            <DropdownMenuItem
              className="[@media(hover:hover)_and_(pointer:fine)]:hidden"
              onClick={() => onReply(message)}
            >
              <Reply size={15} />
              <Trans>Reply</Trans>
            </DropdownMenuItem>
            <DropdownMenuItem onClick={copyMessage}>
              <Copy size={14} strokeWidth={1.7} />
              <Trans>Copy</Trans>
            </DropdownMenuItem>
            {moreOpen && message.role === "bot" && message.runId ? (
              <Suspense fallback={null}>
                <RunEvidence runId={message.runId} action="download" />
              </Suspense>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </MessageHoverMetadata>
  );
}

function firstThreadRoute(
  bots: readonly Pick<Bot, "id">[],
  groups: readonly Pick<Group, "id">[],
): string {
  if (bots[0]) return `/app/${bots[0].id}`;
  if (groups[0]) return `/app/g/${groups[0].id}`;
  return "/app/bots";
}

function applyThreadEvent(
  event: ProductEvent,
  commitSnapshot: (next: ThreadSnapshot | null) => void,
  commitComputer: (next: ComputerStatus | null) => void,
  snapshotRef: MutableRefObject<ThreadSnapshot | null>,
  computerRef: MutableRefObject<ComputerStatus | null>,
) {
  if (isThreadSnapshotEvent(event)) {
    const next = reduceThreadSnapshot(snapshotRef.current, event);
    commitSnapshot(next);
  }
  if (isComputerStatusEvent(event)) {
    const next = reduceComputerStatus(computerRef.current, event);
    commitComputer(next);
  }
}

function ComputerReleaseActions({
  takeoverRequested,
  onRelease,
}: {
  takeoverRequested: boolean;
  onRelease: (reason?: ComputerReleaseReason) => Promise<void>;
}) {
  if (!takeoverRequested) {
    return (
      <Button type="button" variant="outline" size="sm" onClick={() => void onRelease()}>
        <Trans>Release</Trans>
      </Button>
    );
  }
  return (
    <div className="flex items-center gap-2">
      <Button type="button" variant="outline" size="sm" onClick={() => void onRelease("skipped")}>
        <Trans>Skip</Trans>
      </Button>
      <Button type="button" size="sm" onClick={() => void onRelease("done")}>
        <Trans>I’m done</Trans>
      </Button>
    </div>
  );
}

const MessageView = memo(function MessageView({
  artifactTarget,
  canAnswer,
  message,
  onAnswer,
  onOpenBot,
  onOpenPeerMessages,
  speakerName,
  memberName,
  peerBot,
  replyPreview,
  replyToMessageId,
  onJumpToMessage,
  onRefresh,
  onBotChanged,
  onAddRoutine,
  voiceReady,
  speaking,
  onSpeak,
  onOpenComputer,
  onOpenMcp,
}: {
  artifactTarget: ArtifactTarget;
  canAnswer: boolean;
  message: ThreadMessage;
  onAnswer: (message: ThreadMessage, text: string) => Promise<void>;
  onOpenBot: (botId: string) => void;
  onOpenPeerMessages: (peer: { peerBotId: string; peerBotName: string }) => void;
  speakerName?: string;
  memberName?: (botId: string | undefined) => string | undefined;
  peerBot: (botId: string) => { color: string; status?: string } | undefined;
  replyPreview?: ThreadMessage;
  replyToMessageId?: string;
  onJumpToMessage?: (messageId: string) => void;
  onRefresh: () => Promise<void>;
  onBotChanged: () => Promise<void>;
  onAddRoutine: (name: string, prompt: string) => void;
  voiceReady: boolean;
  speaking: boolean;
  onSpeak: () => void;
  onOpenComputer: (botId?: string) => void;
  onOpenMcp?: (serverId: string) => void;
}) {
  const { t } = useLingui();
  const isNarration =
    message.role === "bot" &&
    message.blocks.length > 0 &&
    message.blocks.every(
      (block) => block.kind === "text" || block.kind === "progress" || block.kind === "steps",
    );
  const isLive = message.id.startsWith("progress:");
  const quoteMessageId = message.id.includes(":") ? undefined : message.id;
  const visibleNarrationBlocks = narrationBubbleBlocks(message.blocks);
  const parentJumpId = replyPreview?.id ?? replyToMessageId;
  const speakerBot = message.botId ? peerBot?.(message.botId) : undefined;
  const messageContext = (
    <>
      {speakerName ? (
        <div
          className="mb-1.5 flex items-center gap-2 text-[13px] font-semibold tracking-tight text-foreground"
          dir="auto"
        >
          <BotAvatar
            color={speakerBot?.color ?? FALLBACK_BOT_COLOR}
            identity={message.botId}
            label={speakerName}
            size={22}
          />
          <span>{speakerName}</span>
        </div>
      ) : null}
      {parentJumpId ? (
        <button
          type="button"
          data-testid="reply-parent-preview"
          aria-label={t`Jump to replied message`}
          onClick={() => onJumpToMessage?.(parentJumpId)}
          className="mb-2 block max-w-[74%] truncate rounded-[14px] border border-border bg-background px-3 py-2 text-start text-[12.5px] text-muted-foreground hover:border-border hover:text-foreground/75"
          dir="auto"
        >
          {message.replyQuote
            ? `“${message.replyQuote}”`
            : replyPreview
              ? previewMessageText(replyPreview)
              : t`Earlier message`}
        </button>
      ) : null}
    </>
  );
  if (isNarration) {
    return (
      <>
        {messageContext}
        <CompactWorkRecord blocks={message.blocks} live={isLive} />
        {visibleNarrationBlocks.length > 0 ? (
          <div className="flex w-fit max-w-full justify-start">
            <div
              data-testid="message-bot-bubble"
              className="max-w-full space-y-2.5 rounded-[20px] bg-muted px-[18px] py-3 text-[15.5px] leading-[1.5] text-foreground/90"
              dir="auto"
            >
              <NarrationBlocks blocks={visibleNarrationBlocks} quoteMessageId={quoteMessageId} />
              {!isLive && voiceReady && message.blocks.some((block) => block.kind === "text") ? (
                <button
                  type="button"
                  aria-label={speaking ? t`Stop speaking` : t`Speak this reply`}
                  onClick={onSpeak}
                  className="text-[12px] text-muted-foreground hover:text-foreground"
                >
                  {speaking ? <Trans>Stop</Trans> : <Trans>Speak</Trans>}
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
      </>
    );
  }
  return (
    <>
      {messageContext}
      <CompactWorkRecord blocks={message.blocks} live={isLive} />
      {message.blocks.map((block, i) => {
        if (
          block.kind === "command" ||
          isToolActivityBlock(block) ||
          isReasoningSummaryBlock(block) ||
          isInterimNarrationAt(message.blocks, i)
        ) {
          return null;
        }
        if (block.kind === "progress") {
          return (
            <div key={i} className="flex w-fit max-w-full justify-start">
              <div
                data-testid="message-bot-bubble"
                className="max-w-full rounded-[20px] bg-muted px-[18px] py-3 text-[15.5px] leading-[1.5] text-foreground/90"
                dir="auto"
              >
                <ChatMarkdown {...replyMarkdownProps(block)}>{block.text}</ChatMarkdown>
              </div>
            </div>
          );
        }
        if (block.kind === "chief_receipt") {
          if (block.chiefDispatch)
            return <ChiefDispatchLine key={i} dispatch={block.chiefDispatch} detail={block.text} />;
          return (
            <div
              key={i}
              data-testid="message-bot-bubble"
              className="rounded-[20px] bg-muted px-[18px] py-3 text-[15.5px] leading-[1.5] text-foreground/90"
              dir="auto"
            >
              <ChiefReceiptText receiptKey={block.key} memberName={block.memberName} />
            </div>
          );
        }
        if (block.kind === "chief_result")
          return (
            <Suspense key={i} fallback={null}>
              <ChiefResultBubble block={block} />
            </Suspense>
          );
        if (block.kind === "handoff") {
          if (block.chiefDispatch)
            return <ChiefDispatchLine key={i} dispatch={block.chiefDispatch} detail={block.text} />;
          const from = memberName?.(block.fromBotId) ?? t`bot`;
          const to = memberName?.(block.toBotId) ?? t`bot`;
          return (
            <div
              key={i}
              className="flex items-center justify-center gap-2 py-1 text-[13.5px] text-muted-foreground"
            >
              <span>
                ↪ {to} ← {from}
              </span>
              <span>{block.text}</span>
            </div>
          );
        }
        if (block.kind === "bot_message_sent" || block.kind === "bot_message_received") {
          if (block.kind === "bot_message_sent" && block.chiefDispatch)
            return <ChiefDispatchLine key={i} dispatch={block.chiefDispatch} detail={block.text} />;
          return (
            <PeerMessageReceipt
              key={i}
              block={block}
              color={
                peerBot(block.kind === "bot_message_sent" ? block.toBotId : block.fromBotId)
                  ?.color ?? FALLBACK_BOT_COLOR
              }
              onOpen={onOpenPeerMessages}
            />
          );
        }
        if (block.kind === "channel_message") {
          return (
            <div
              key={i}
              className="flex items-center justify-center gap-2 py-1 text-[13.5px] text-muted-foreground"
            >
              <span>
                {messageProviderLabel(block.provider, block.transport)} · {block.fromLabel}:{" "}
                {block.text}
              </span>
            </div>
          );
        }
        if (block.kind === "meta") {
          return (
            <div
              key={i}
              className="flex items-center justify-center gap-2 py-1 text-[13.5px] text-muted-foreground"
            >
              <span className="text-warning">◷</span>
              <span>{block.text}</span>
            </div>
          );
        }
        if (block.kind === "subagent") {
          const running = block.status === "running";
          const failed = block.status === "failed";
          return (
            <div
              key={i}
              className="w-[min(420px,90%)] rounded-[18px] border border-border bg-muted px-[18px] py-4"
            >
              <div className="flex items-center justify-between gap-3">
                <span className="text-[15px] font-medium text-foreground" dir="auto">
                  {block.name}
                </span>
                <span
                  className={`rounded-full px-[11px] py-1 text-[13px] ${
                    failed
                      ? "bg-destructive/15 text-destructive"
                      : running
                        ? "bg-warning/15 text-warning"
                        : "bg-success/15 text-success"
                  }`}
                  style={{
                    animation: running ? "rkPulse 1.2s ease-in-out infinite" : undefined,
                  }}
                >
                  {running ? <Trans>subagent</Trans> : block.status}
                </span>
              </div>
              <div className="mt-2 text-[13.5px] text-muted-foreground">{block.task}</div>
              {block.progress || block.result ? (
                <div className="mt-2.5 text-[14.5px] leading-[1.5] text-foreground/75">
                  <ChatMarkdown streaming={running}>
                    {block.result || block.progress || ""}
                  </ChatMarkdown>
                </div>
              ) : null}
            </div>
          );
        }

        if (block.kind === "child_bot") {
          const removed = block.status === "deleted" || block.status === "archived";
          return (
            <button
              key={i}
              type="button"
              disabled={removed}
              onClick={() => onOpenBot(block.botId)}
              className="w-[min(340px,90%)] rounded-[18px] border border-border bg-muted px-[18px] py-4 text-start disabled:opacity-60"
            >
              <div className="flex items-center justify-between">
                <span className="text-[15px] font-medium text-foreground" dir="auto">
                  {block.name}
                </span>
                <span
                  className={`rounded-full px-[11px] py-1 text-[13px] ${
                    removed ? "bg-destructive/15 text-destructive" : "bg-success/15 text-success"
                  }`}
                >
                  {block.status === "archived" ? (
                    <Trans>archived</Trans>
                  ) : block.status === "deleted" ? (
                    <Trans>deleted</Trans>
                  ) : (
                    <Trans>bot</Trans>
                  )}
                </span>
              </div>
              <div className="mt-2 text-[14.5px] leading-[1.5] text-foreground/75" dir="auto">
                {removed
                  ? block.status === "archived"
                    ? t`Archived. Chat, memory, and files kept.`
                    : t`Removed with chat, computer, and memory.`
                  : block.title || t`Opened its thread.`}
              </div>
            </button>
          );
        }
        if (block.kind === "choice") {
          const botId = "botId" in artifactTarget ? artifactTarget.botId : message.botId;
          if (!botId) return null;
          return <ChoiceCard key={i} botId={botId} block={block} onBotChanged={onBotChanged} />;
        }
        if (block.kind === "app_connect" && block.connectorId === "trusted-catalog")
          return <ConnectorSuggestion key={i} name={block.name} />;
        if (block.kind === "app_connect") {
          const botId = "botId" in artifactTarget ? artifactTarget.botId : message.botId;
          if (!botId) return null;
          return (
            <div key={i} className="flex justify-start py-1">
              <AppConnectCard botId={botId} block={block} />
            </div>
          );
        }
        if (block.kind === "chart") {
          return (
            <div key={i} className="flex justify-start">
              <ChartBlockView name={block.name} spec={block.spec} data={block.data} />
            </div>
          );
        }
        if (block.kind === "mcp_approval") {
          return (
            <div key={i} className="flex justify-start">
              <McpApprovalCard
                botId={"botId" in artifactTarget ? artifactTarget.botId : message.botId}
                name={block.name}
                serverId={block.serverId}
                transport={block.transport}
                endpoint={block.endpoint}
                command={block.command}
                needsOAuth={block.needsOAuth}
                onOpenMcp={onOpenMcp}
              />
            </div>
          );
        }
        if (block.kind === "image") {
          return (
            <div
              key={i}
              className={`flex ${message.role === "user" ? "justify-end" : "justify-start"}`}
            >
              <ArtifactImage
                target={artifactTarget}
                artifactId={block.artifactId}
                name={block.name}
              />
            </div>
          );
        }
        if (block.kind === "file") {
          return (
            <div
              key={i}
              className={`flex ${message.role === "user" ? "justify-end" : "justify-start"}`}
            >
              <ArtifactFileCard
                target={artifactTarget}
                artifactId={block.artifactId}
                name={block.name}
                mimeType={block.mimeType}
                size={block.size}
              />
            </div>
          );
        }
        if (block.kind === "text" && message.role === "user") {
          return (
            <div key={i} className="flex w-fit max-w-full justify-end">
              <div
                data-testid="message-user-bubble"
                data-quote-message-id={quoteMessageId}
                className="max-w-full whitespace-pre-wrap wrap-anywhere rounded-[20px] bg-chat-user px-[18px] py-3 text-[15.5px] leading-[1.45] text-chat-user-foreground"
                dir="auto"
              >
                {block.text}
              </div>
            </div>
          );
        }
        if (block.kind === "text") {
          const botName = block.notice?.botName ?? "";
          const text =
            block.notice?.id === "group-model-locality-denied"
              ? t`This group's model is blocked by the bot or space settings. Change the destination policy or choose another group model.`
              : block.notice?.id === "group-model-credential-missing"
                ? t`${botName} couldn't use the model set for this group. Reconnect it or change the group model.`
                : block.notice?.id === "group-model-usage-limit"
                  ? t`${botName} hit the group model's usage limit. Try again after it resets, or change the group model.`
                  : block.notice?.id === "group-model-sign-in-expired"
                    ? t`${botName}'s sign-in for the group model expired. Reconnect it or change the group model.`
                    : block.notice?.id === "group-model-unavailable"
                      ? t`${botName} couldn't use the model set for this group. Change the group model or check this bot's settings.`
                      : translatedGoalText(block.text);
          return (
            <div key={i} className="flex w-fit max-w-full justify-start">
              <div
                data-testid="message-bot-bubble"
                className="max-w-full rounded-[20px] bg-muted px-[18px] py-3 text-[15.5px] leading-[1.5] text-foreground/90"
                dir="auto"
              >
                <div data-quote-message-id={quoteMessageId}>
                  <ChatMarkdown>{text}</ChatMarkdown>
                </div>
                {voiceReady ? (
                  <button
                    type="button"
                    aria-label={speaking ? t`Stop speaking` : t`Speak this reply`}
                    onClick={onSpeak}
                    className="mt-2 text-[12px] text-muted-foreground hover:text-foreground"
                  >
                    {speaking ? <Trans>Stop</Trans> : <Trans>Speak</Trans>}
                  </button>
                ) : null}
              </div>
            </div>
          );
        }
        if (block.kind === "card") {
          return (
            <div key={i} className="flex justify-start">
              <div className="flex flex-col gap-2 rounded-[20px] bg-muted px-5 py-4">
                {block.lines.map((line, index) => (
                  <div key={index} className="flex items-baseline gap-2.5 text-[15px]">
                    <span className="text-success">✓</span>
                    {/* The folders and connections picked for a message have no label. */}
                    {line.k ? (
                      <>
                        <span className="font-semibold">{line.k}</span>
                        <span className="text-muted-foreground">→</span>
                      </>
                    ) : null}
                    <span className="min-w-0 break-words">{line.v}</span>
                  </div>
                ))}
              </div>
            </div>
          );
        }
        if (block.kind === "ask") {
          return (
            <AskCard
              key={i}
              block={block}
              canAnswer={canAnswer}
              onAnswer={(text) => onAnswer(message, text)}
            />
          );
        }
        if (block.kind === "cloud_agent") return <CloudAgentCard key={i} block={block} />;
        if (block.kind === "skill_draft") {
          return (
            <div key={i} className="flex justify-start">
              <SkillDraftCard block={block} onRefresh={onRefresh} onAddRoutine={onAddRoutine} />
            </div>
          );
        }
        if (block.kind === "computer") {
          // The stored state is the request itself. Whether it is still open is the run's to say.
          const needsYou = block.state === "Needs you";
          const closed = needsYou && !canAnswer;
          return (
            <div
              key={i}
              data-testid="computer-card"
              className="w-[340px] rounded-[18px] border border-border bg-muted px-[18px] py-4"
            >
              <div className="flex items-center justify-between">
                <span className="text-[15px] font-medium text-foreground">
                  <Trans>Computer</Trans>
                </span>
                {closed ? null : (
                  <span
                    className={
                      needsYou
                        ? "rounded-full bg-warning/15 px-[11px] py-1 text-[13px] text-warning"
                        : "rounded-full bg-success/15 px-[11px] py-1 text-[13px] text-success"
                    }
                  >
                    {needsYou ? t`Needs you` : block.state}
                  </span>
                )}
              </div>
              <div className="mt-2.5 text-[14.5px] leading-[1.5] text-foreground/75">
                <ChatMarkdown>{block.text}</ChatMarkdown>
              </div>
              {closed ? null : (
                <Button
                  type="button"
                  size="sm"
                  className="mt-2.5"
                  data-testid="computer-card-open"
                  onClick={() => onOpenComputer(message.botId)}
                >
                  <Trans>Open</Trans>
                </Button>
              )}
            </div>
          );
        }
        return null;
      })}
    </>
  );
});

function DesktopKindEmptyState({ className }: { className?: string }) {
  return (
    <div className={className}>
      <Trans>
        This bot works directly on the computer where Ardur runs, so it has no screen of its own to
        show. Its work is under Files.
      </Trans>
    </div>
  );
}

function computerPlaceholder(
  state: ComputerStatus["state"] | undefined,
  booting: boolean,
  label: string,
  imagePullPercent?: number | null,
) {
  if (imagePullPercent !== undefined) return computerPullLabel(imagePullPercent);
  if (state === "booting" || booting) return t`Booting live desktop…`;
  if (state === "running") return label;
  if (state === "suspended") return t`Computer is asleep. Open it to wake.`;
  if (state === "error") return t`Computer failed to boot`;
  return null;
}
function computerPullLabel(percent: number | null | undefined) {
  return percent === null || percent === undefined
    ? t`Preparing the bot computer…`
    : t`Preparing the bot computer… ${percent}%`;
}

function computerLabel(mode: ComputerStatus["mode"] | undefined, botName: string) {
  return mode === "dedicated" ? t`${botName}’s computer` : t`Team Computer`;
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const base64 = result.includes(",") ? (result.split(",")[1] ?? "") : result;
      resolve(base64);
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read file"));
    reader.readAsDataURL(file);
  });
}
