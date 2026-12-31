import type { MemoryImportPreview, SpaceMemoryConfig } from "@ardurbot/contracts";
import { memoryProviderHost } from "@ardurbot/contracts";
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Input,
  NativeSelect,
  NativeSelectOption,
} from "@ardurbot/ui-web";
import { Trans, useLingui } from "@lingui/react/macro";
import { XIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { actionMessage } from "../lib/orpc-action-message";
import { rpc } from "../lib/rpc";
import { useServerOwner } from "../lib/server-owner";
import { GitMemorySettings, GitMemoryStatus } from "./GitMemorySettings";
import { SpaceMemorySection } from "./KnowledgeSection";
import { MemoryDeliveryProgress } from "./MemoryDeliveryProgress";
import type { MemoryProviderConnectionDraft } from "./memory-providers/registry";
import {
  defaultMemoryProviderSettings,
  MEMORY_PROVIDER_SETTINGS,
  memoryProviderSettings,
} from "./memory-providers/registry";

type Location = "postgres" | "obsidian" | "git" | "service";
function configuredLocation(config: SpaceMemoryConfig | null | undefined): Location {
  return config?.provider && config.provider !== "builtin"
    ? "service"
    : config?.documentStore === "git"
      ? "git"
      : config?.documentStore === "obsidian"
        ? "obsidian"
        : "postgres";
}
export function MemorySettingsOverlay({
  onClose,
  config,
  onConfigChange,
  embedded = false,
  onBusyChange,
}: {
  onClose: () => void;
  config: SpaceMemoryConfig | null | undefined;
  onConfigChange: (config: SpaceMemoryConfig | null) => void;
  embedded?: boolean;
  onBusyChange?: (busy: boolean) => void;
}) {
  const { t } = useLingui();
  const owner = useServerOwner();
  const locationId = useId();
  const scopeId = useId();
  const [location, setLocation] = useState<Location>(() => configuredLocation(config));
  const [provider, setProvider] = useState(
    config?.provider && config.provider !== "builtin"
      ? config.provider
      : defaultMemoryProviderSettings().id,
  );
  const [scope, setScope] = useState<"isolated" | "shared">(
    config?.defaultMemoryScope ?? "isolated",
  );
  const [folder, setFolder] = useState(config?.documentSettings.folder ?? "");
  const [localDesktop, setLocalDesktop] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<MemoryImportPreview | null>(null);
  const [pendingConnection, setPendingConnection] = useState<MemoryProviderConnectionDraft | null>(
    null,
  );
  const [refresh, setRefresh] = useState(0);
  const registration = memoryProviderSettings(provider);
  useEffect(() => {
    let active = true;
    void window.ardurbotDesktop?.memoryFolders
      ?.available()
      .then((available) => {
        if (active) setLocalDesktop(available);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);
  // Follow the saved location only while the user has not picked a different one:
  // a config (re)load must not throw away an in-progress choice or remount the
  // location form underneath it.
  const previousConfigured = useRef(configuredLocation(config));
  const previousConfiguredFolder = useRef(config?.documentSettings.folder ?? "");
  useEffect(() => {
    const configured = configuredLocation(config);
    setLocation((current) => (current === previousConfigured.current ? configured : current));
    previousConfigured.current = configured;
    // Same protection for the folder: keep what the person is typing when a
    // late config (re)load arrives.
    const configuredFolder = config?.documentSettings.folder ?? "";
    setFolder((current) =>
      current === previousConfiguredFolder.current ? configuredFolder : current,
    );
    previousConfiguredFolder.current = configuredFolder;
    setScope(config?.defaultMemoryScope ?? "isolated");
    setPreview(null);
  }, [config]);
  useEffect(() => {
    onBusyChange?.(busy);
    return () => onBusyChange?.(false);
  }, [busy, onBusyChange]);
  async function chooseFolder() {
    setBusy(true);
    setError(null);
    try {
      const me = await rpc.me();
      const selected = await window.ardurbotDesktop?.memoryFolders?.select(me.spaceId);
      if (selected) {
        setFolder(selected.path);
        setPreview(null);
      }
    } catch {
      setError(t`Could not attach the folder. Retry.`);
    } finally {
      setBusy(false);
    }
  }
  async function migrate(write: boolean) {
    setBusy(true);
    setError(null);
    try {
      const result = await rpc.memory.location({
        location: location === "obsidian" ? "obsidian" : "postgres",
        ...(location === "obsidian" ? { folder } : {}),
        expectedGeneration: config?.generation ?? 0,
        ...(write && preview ? { expectedHash: preview.hash } : {}),
      });
      if (result.config) {
        onConfigChange(result.config);
        setRefresh((value) => value + 1);
        setPreview(null);
      } else setPreview(result);
    } catch (error) {
      setError(
        actionMessage(
          error,
          t`Could not change memory location. Check the folder and preview again.`,
        ),
      );
      setPreview(null);
    } finally {
      setBusy(false);
    }
  }
  async function connect(draft: MemoryProviderConnectionDraft) {
    if (!registration) return false;
    setBusy(true);
    setError(null);
    try {
      await rpc.memory.testProvider({ provider: registration.id, ...draft });
      const result = await rpc.memory.location({
        location: "postgres",
        expectedGeneration: config?.generation ?? 0,
      });
      setPreview(result);
      setPendingConnection(draft);
      return true;
    } catch (error) {
      setError(
        actionMessage(
          error,
          t`Could not connect the memory service. Check the connection and retry.`,
        ),
      );
      return false;
    } finally {
      setBusy(false);
    }
  }
  async function confirmConnection() {
    if (!pendingConnection || !preview || !registration) return;
    setBusy(true);
    setError(null);
    try {
      const next = await rpc.memory.connectProvider({
        provider: registration.id,
        ...pendingConnection,
        defaultMemoryScope: scope,
        expectedGeneration: config?.generation ?? 0,
        expectedHash: preview.hash,
      });
      onConfigChange(next);
      setPendingConnection(null);
      setPreview(null);
      setRefresh((value) => value + 1);
    } catch (error) {
      setError(
        actionMessage(error, t`Could not connect the memory service. Preview again and retry.`),
      );
      setPreview(null);
      setPendingConnection(null);
    } finally {
      setBusy(false);
    }
  }
  async function changeScope(value: "isolated" | "shared") {
    const previous = scope;
    setScope(value);
    if (!config) return;
    setBusy(true);
    setError(null);
    try {
      onConfigChange(await rpc.memory.setDefaultScope({ defaultMemoryScope: value }));
    } catch {
      setScope(previous);
      setError(t`Could not change the default scope. Retry.`);
    } finally {
      setBusy(false);
    }
  }
  const activeLocation = configuredLocation(config);
  const changed =
    location !== activeLocation ||
    (location === "obsidian" && folder !== (config?.documentSettings.folder ?? ""));
  const locationLine =
    activeLocation === "git"
      ? t`Syncs to ${config?.documentSettings.host ?? ""}`
      : activeLocation === "service"
        ? t`Sends memory text to ${memoryProviderHost(config!.settings) ?? config!.provider}`
        : localDesktop
          ? t`On this device`
          : t`On your server`;
  const body = (
    <>
      {!embedded ? (
        <div className="flex items-center justify-between px-6 pt-6">
          <div>
            <DialogTitle>
              <Trans>Memory</Trans>
            </DialogTitle>
            <DialogDescription className="sr-only">
              <Trans>Memory location and documents</Trans>
            </DialogDescription>
          </div>
          <DialogClose
            aria-label={t`Close memory settings`}
            disabled={busy}
            render={<Button variant="ghost" size="icon-sm" />}
          >
            <XIcon />
          </DialogClose>
        </div>
      ) : null}
      <div className="rk-scroll min-h-0 flex-1 overflow-y-auto px-6 py-5 sm:px-8">
        <label htmlFor={locationId} className="text-sm">
          <Trans>Memory location</Trans>
        </label>
        <NativeSelect
          id={locationId}
          className="mt-2 w-full"
          value={location}
          disabled={busy || config === undefined}
          onChange={(event) => {
            setLocation(event.target.value as Location);
            setError(null);
            setPreview(null);
            setPendingConnection(null);
          }}
        >
          <NativeSelectOption value="postgres">
            <Trans>Built-in</Trans>
          </NativeSelectOption>
          {/* A folder on the server: only its owner can choose one. */}
          {owner || location === "obsidian" ? (
            <NativeSelectOption value="obsidian">
              <Trans>Obsidian vault</Trans>
            </NativeSelectOption>
          ) : null}
          <NativeSelectOption value="git">
            <Trans>Git repository</Trans>
          </NativeSelectOption>
          <NativeSelectOption value="service">
            <Trans>Another service</Trans>
          </NativeSelectOption>
        </NativeSelect>
        <p className="mt-2 text-sm text-muted-foreground">{locationLine}</p>
        {activeLocation === "service" ? (
          <MemoryDeliveryProgress key={`delivery-${config?.generation}`} />
        ) : null}
        {activeLocation === "git" ? (
          <GitMemoryStatus key={`git-status-${config?.generation}`} />
        ) : null}
        <details className="mt-2 text-xs text-muted-foreground">
          <summary>
            <Trans>Details</Trans>
          </summary>
          <p>
            {activeLocation === "service"
              ? t`Documents stay in the local journal.`
              : t`No embedding service is configured.`}
          </p>
          {activeLocation === "service" ? (
            <p>
              <Trans>
                The service may use its own embedding providers. Check its settings before saving
                private documents.
              </Trans>
            </p>
          ) : null}
          {/* Only a service has shared and private memory. The other places do not use this. */}
          {location === "service" ? (
            <>
              <label htmlFor={scopeId}>
                <Trans>Default scope</Trans>
                <NativeSelect
                  id={scopeId}
                  value={scope}
                  disabled={busy}
                  onChange={(event) =>
                    void changeScope(event.target.value as "isolated" | "shared")
                  }
                >
                  <NativeSelectOption value="isolated">
                    <Trans>Private to each bot</Trans>
                  </NativeSelectOption>
                  <NativeSelectOption value="shared">
                    <Trans>Shared with team</Trans>
                  </NativeSelectOption>
                </NativeSelect>
              </label>
              <p>
                <Trans>Existing documents keep their scope.</Trans>
              </p>
            </>
          ) : null}
          {activeLocation === "service" ? (
            <p>
              <Trans>Credentials are stored encrypted on your server.</Trans>
            </p>
          ) : null}
          {location === "obsidian" ? (
            <p>
              <Trans>Obsidian Sync may copy this folder to your other devices</Trans>
            </p>
          ) : null}
        </details>
        {location === "git" ? (
          <GitMemorySettings
            key={`git-settings-${config?.generation}`}
            config={config}
            onConfigChange={(next) => {
              onConfigChange(next);
              setRefresh((value) => value + 1);
            }}
            onBusyChange={setBusy}
          />
        ) : null}
        {location === "obsidian" ? (
          <div className="mt-4 space-y-2">
            {localDesktop ? (
              <Button variant="outline" disabled={busy} onClick={() => void chooseFolder()}>
                <Trans>Choose folder</Trans>
              </Button>
            ) : (
              <>
                <Input
                  aria-label={t`Memory folder on your server`}
                  value={folder}
                  disabled={busy}
                  onChange={(event) => {
                    setFolder(event.target.value);
                    setError(null);
                    setPreview(null);
                  }}
                />
                <p className="text-xs text-muted-foreground">
                  <Trans>This path is on your server, which may be a different machine.</Trans>
                </p>
              </>
            )}
            {localDesktop && folder ? (
              <p className="break-all text-xs text-muted-foreground">{folder}</p>
            ) : null}
            <p className="text-xs text-muted-foreground">
              <Trans>
                Your documents and those shared with the team go to this folder. Each bot's own
                memory stays in Ardur.
              </Trans>
            </p>
          </div>
        ) : null}
        {changed && location !== "service" && location !== "git" ? (
          <div className="mt-3 space-y-2">
            <Button
              variant="outline"
              disabled={busy || (location === "obsidian" && !folder)}
              onClick={() => void migrate(false)}
            >
              <Trans>Preview migration</Trans>
            </Button>
            {preview ? (
              <>
                <p className="text-sm">
                  <Trans>
                    {preview.documents} documents, {preview.revisions} revisions
                  </Trans>
                </p>
                {preview.conflicts.map((conflict) => (
                  <p key={conflict.id} className="text-sm text-destructive">
                    <Trans>Conflict: {conflict.path}</Trans>
                  </p>
                ))}
                <Button
                  disabled={busy || preview.conflicts.length > 0}
                  onClick={() => void migrate(true)}
                >
                  <Trans>Use this location</Trans>
                </Button>
              </>
            ) : null}
          </div>
        ) : null}
        {location === "service" ? (
          <div className="mt-4 space-y-3">
            <NativeSelect
              aria-label={t`Memory service`}
              value={provider}
              disabled={busy}
              onChange={(event) => {
                setProvider(event.target.value);
                setError(null);
                setPendingConnection(null);
                setPreview(null);
              }}
            >
              {MEMORY_PROVIDER_SETTINGS.map((entry) => (
                <NativeSelectOption key={entry.id} value={entry.id}>
                  {entry.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            {registration && !pendingConnection ? (
              <registration.SettingsForm key={registration.id} busy={busy} onConnect={connect} />
            ) : null}
            {pendingConnection && preview ? (
              <div className="space-y-2">
                <p className="text-sm">{t`Sends memory text to ${memoryProviderHost(pendingConnection.settings) ?? registration?.name}`}</p>
                <p>
                  <Trans>
                    {preview.documents} documents, {preview.revisions} revisions
                  </Trans>
                </p>
                <Button
                  disabled={busy || preview.conflicts.length > 0}
                  onClick={() => void confirmConnection()}
                >
                  <Trans>Use this location</Trans>
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}
        {error ? (
          <p role="alert" className="mt-3 text-sm text-destructive">
            {error}
          </p>
        ) : null}
        <SpaceMemorySection key={`space-${refresh}`} />
      </div>
    </>
  );
  if (embedded)
    return (
      <div data-testid="memory-settings" className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {body}
      </div>
    );
  return (
    <Dialog
      open
      onOpenChange={(open, details) => {
        if (!open) {
          if (busy) details.cancel();
          else onClose();
        }
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="flex max-h-[min(760px,calc(100%-2rem))] w-[560px] flex-col gap-0 overflow-hidden p-0"
      >
        {body}
      </DialogContent>
    </Dialog>
  );
}
