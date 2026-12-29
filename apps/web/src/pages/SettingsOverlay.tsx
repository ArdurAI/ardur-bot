import { Button, Dialog, DialogClose, DialogContent, DialogTitle, Input } from "@ardurbot/ui-web";
import { useLingui } from "@lingui/react/macro";
import { XIcon } from "lucide-react";
import { Suspense, useEffect, useId, useRef, useState } from "react";
import { LoadingState } from "../components/ai/primitives";
import { FeatureDocsLink } from "../components/FeatureDocsLink";
import {
  matchesSetting,
  SettingsSearchProvider,
  useSettingsSearch,
} from "../components/SettingsRow";
import { desktopBridge } from "../lib/desktop";
import { rpc } from "../lib/rpc";
import { SETTINGS_GROUPS, settingsGroupLabels, settingsSections } from "./settings-sections";
import type { SettingsPageProps, SettingsSection } from "./settings-types";

export type { SettingsSection } from "./settings-types";

type Props = Omit<SettingsPageProps, "navigate" | "onBusyChange"> & {
  initialSection?: SettingsSection;
  onVoiceStatusMaybeChanged?: () => void | Promise<void>;
};

export function SettingsOverlay({
  initialSection = "general",
  onVoiceStatusMaybeChanged,
  ...props
}: Props) {
  const { t, i18n } = useLingui();
  const panelRef = useRef<HTMLDivElement>(null);
  const navGroupId = useId();
  const [section, setSection] = useState<SettingsSection>(initialSection);
  const [initialItem, setInitialItem] = useState<string | undefined>(props.initialIntegration);
  const [mcpFocusRequest, setMcpFocusRequest] = useState(
    props.initialIntegration && initialSection === "mcp" ? 1 : 0,
  );
  const linkedFocusApplied = useRef(false);
  const [busy, setBusy] = useState(false);
  const [targetLabel, setTargetLabel] = useState<string | null>(null);
  const [serverUpdates, setServerUpdates] = useState(false);
  useEffect(() => {
    let active = true;
    setServerUpdates(false);
    if (props.isDeploymentOwner) {
      void rpc.updater
        .status()
        .then((status) => {
          if (active) setServerUpdates(status.installKind === "sidecar");
        })
        .catch(() => undefined);
    }
    return () => {
      active = false;
    };
  }, [props.isDeploymentOwner]);
  const search = useSettingsSearch();
  const context = {
    desktop: !!desktopBridge(),
    isDeploymentOwner: props.isDeploymentOwner === true,
    desktopUpdates: !!desktopBridge()?.update,
    serverUpdates,
  };
  const available = settingsSections.filter((item) => item.available(context));
  const active = available.find((item) => item.id === section) ?? available[0]!;
  const title = i18n._(active.label);
  const docsFeatureId = active.docsFeatureId;
  const visible = available.filter(
    (item) =>
      matchesSetting(i18n._(item.label), search.query) ||
      item.searchLabels?.some((label) => matchesSetting(i18n._(label), search.query)) ||
      (item.id === active.id && search.rowMatch),
  );
  const Page = active.component;
  // Usage can be opened from the settings list, not only from the entries that preload it.
  const [loadedUsage, setLoadedUsage] = useState<Props["usage"]>();
  const [usageLoadFailed, setUsageLoadFailed] = useState(false);
  const usageOpen = active.id === "usage";
  useEffect(() => {
    if (!usageOpen) return;
    let current = true;
    setUsageLoadFailed(false);
    void rpc.usage
      .summary()
      .then((value) => {
        if (current) setLoadedUsage(value);
      })
      // Without this the section shows the same empty card as "no usage yet".
      .catch(() => {
        if (current) setUsageLoadFailed(true);
      });
    return () => {
      current = false;
    };
  }, [usageOpen]);
  useEffect(() => setSection(initialSection), [initialSection]);
  const linkedItem = props.initialIntegration;
  useEffect(() => {
    setInitialItem(linkedItem);
    if (linkedItem) setSection(initialSection);
    if (linkedFocusApplied.current && linkedItem && initialSection === "mcp") {
      setMcpFocusRequest((current) => current + 1);
    }
    linkedFocusApplied.current = true;
  }, [linkedItem, initialSection]);
  function navigate(next: SettingsSection, item?: string) {
    if (busy) return;
    const registration = available.find((item) => item.id === next);
    const match =
      search.query.trim() &&
      registration?.searchLabels?.find((label) => matchesSetting(i18n._(label), search.query));
    setTargetLabel(match ? i18n._(match) : null);
    search.setQuery("");
    if (item && next === "mcp") setMcpFocusRequest((current) => current + 1);
    setInitialItem(item);
    setSection(next);
  }
  function close() {
    if (busy) return;
    props.onClose();
    void Promise.resolve(onVoiceStatusMaybeChanged?.()).catch(() => undefined);
  }
  const closeLabel =
    active.id === "models"
      ? t`Close model settings`
      : active.id === "memory"
        ? t`Close memory settings`
        : active.id === "voice"
          ? t`Close voice settings`
          : t`Close user settings`;
  const fullPane = ["memory", "capabilities", "voice"].includes(active.id);
  return (
    <Dialog
      open
      onOpenChange={(open, details) => {
        if (open) return;
        if (busy) details.cancel();
        else close();
      }}
    >
      <DialogContent
        ref={panelRef}
        data-testid="user-settings"
        data-settings-section={active.id}
        showCloseButton={false}
        initialFocus={() => panelRef.current}
        className="flex h-[min(760px,calc(100%-2rem))] max-h-[calc(100%-2rem)] w-[min(1080px,calc(100%-2rem))] flex-col gap-0 overflow-hidden rounded-2xl p-0 sm:max-w-[1080px]"
      >
        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          <nav
            data-testid="settings-nav"
            aria-label={t`Settings`}
            className="flex max-h-[35vh] shrink-0 flex-col gap-3 overflow-y-auto border-b border-border bg-background p-3 md:max-h-none md:w-56 md:border-b-0 md:border-e"
          >
            <Input
              type="search"
              aria-label={t`Search settings`}
              placeholder={t`Search settings`}
              value={search.query}
              onChange={(event) => search.setQuery(event.target.value)}
            />
            {SETTINGS_GROUPS.map((group) => {
              const items = visible.filter((item) => item.group === group);
              if (!items.length) return null;
              // `useId` output has no whitespace; group labels like "Desktop app" do,
              // and aria-labelledby is a whitespace-separated id list.
              const headingId = `${navGroupId}-${group.replace(/\s+/g, "-")}`;
              return (
                // biome-ignore lint/a11y/useSemanticElements: A fieldset legend would duplicate the nav group label read by aria-labelledby.
                <div key={group} role="group" className="min-w-0" aria-labelledby={headingId}>
                  <div
                    id={headingId}
                    className="px-2 font-mono text-[11px] uppercase tracking-[0.1em] text-muted-foreground pb-1"
                  >
                    {i18n._(settingsGroupLabels[group])}
                  </div>
                  {items.map((item) => {
                    const Icon = item.icon;
                    return (
                      <Button
                        key={item.id}
                        variant="ghost"
                        data-testid={`settings-nav-${item.id}`}
                        aria-current={active.id === item.id ? "page" : undefined}
                        disabled={busy}
                        onClick={() => navigate(item.id)}
                        className={`w-full justify-start gap-2 text-sm ${active.id === item.id ? "relative border border-border bg-card font-semibold text-foreground shadow-xs before:absolute before:inset-y-1.5 before:start-0 before:w-0.5 before:rounded-full before:bg-foreground" : "text-muted-foreground hover:bg-accent/50 hover:text-foreground"}`}
                      >
                        <Icon className="size-4" strokeWidth={1.75} />
                        {i18n._(item.label)}
                      </Button>
                    );
                  })}
                </div>
              );
            })}
            {!visible.length ? (
              <p className="px-2 text-sm text-muted-foreground">{t`No settings found.`}</p>
            ) : null}
          </nav>
          <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
            <div className="flex items-center justify-between gap-4 px-6 pt-6">
              <div className="flex min-w-0 items-center gap-3">
                <DialogTitle className="font-serif text-4xl font-normal tracking-tight">
                  {title}
                </DialogTitle>
                {docsFeatureId ? (
                  <FeatureDocsLink featureId={docsFeatureId} title={title} iconOnly />
                ) : null}
              </div>
              <DialogClose
                aria-label={closeLabel}
                disabled={busy}
                render={<Button variant="ghost" size="icon-sm" />}
              >
                <XIcon />
              </DialogClose>
            </div>
            {/* `relative` keeps hidden labels inside the scroll area, or the window itself can scroll. */}
            <div
              className={`relative min-h-0 flex-1 ${active.id === "models" ? "@container rk-scroll overflow-y-auto" : fullPane ? "flex flex-col overflow-hidden" : "rk-scroll overflow-y-auto px-6 pb-6 pt-2"}`}
            >
              <SettingsSearchProvider
                targetLabel={targetLabel}
                query={search.query}
                sectionLabel={title}
                register={search.register}
              >
                {usageOpen && usageLoadFailed && !(loadedUsage ?? props.usage) ? (
                  <p role="alert" className="px-6 pt-4 text-sm text-destructive">
                    {t`Could not load`}
                  </p>
                ) : null}
                <Suspense fallback={<LoadingState label={t`Loading…`} />}>
                  <Page
                    key={active.id}
                    {...props}
                    usage={loadedUsage ?? props.usage}
                    initialIntegration={initialItem}
                    mcpFocusRequest={mcpFocusRequest}
                    onClose={close}
                    onBusyChange={setBusy}
                    navigate={navigate}
                  />
                </Suspense>
              </SettingsSearchProvider>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
