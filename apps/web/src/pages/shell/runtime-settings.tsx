import type { ModelOAuthBegin, RuntimeAvailability, RuntimeKind } from "@ardurbot/contracts";
import { nativeRuntimeProviders } from "@ardurbot/contracts";
import { modelPinOptionKey, parseModelPinOptionKey, refusedByServer } from "@ardurbot/core";
import { Button, NativeSelect, NativeSelectOption, Switch } from "@ardurbot/ui-web";
import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useId, useRef, useState } from "react";
import { rpc } from "../../lib/rpc";
import { useServerOwner } from "../../lib/server-owner";
import { RuntimeCapabilityChecks } from "../settings/RuntimeCapabilityChecks";

/** Give up on a started install when no installing or ready status shows up in time. */
const HERMES_INSTALL_TIMEOUT_MS = 90_000;

export function RuntimeSettings({
  kind,
  botId,
  onKind,
  modelKey,
  onModel,
  effort,
  onEffort,
  experimental,
  onExperimental,
  experimentalReadOnly = false,
  setupOnly = false,
  allowConnect = true,
}: {
  experimental: boolean;
  onExperimental: (enabled: boolean) => void;
  experimentalReadOnly?: boolean;
  setupOnly?: boolean;
  allowConnect?: boolean;
  kind: RuntimeKind;
  botId?: string;
  onKind: (kind: RuntimeKind) => void;
  modelKey: string;
  onModel: (value: string) => void;
  effort: string;
  onEffort: (value: string) => void;
}) {
  const { t } = useLingui();
  const owner = useServerOwner();
  const id = useId();
  const [availability, setAvailability] = useState<RuntimeAvailability | null>(null);
  const [login, setLogin] = useState<ModelOAuthBegin | null>(null);
  const [connecting, setConnecting] = useState(false);
  const connectionRevision = useRef(0);
  const connectionLock = useRef(false);
  useEffect(() => {
    setLogin(null);
    setConnecting(false);
    connectionLock.current = false;
    return () => {
      connectionRevision.current += 1;
    };
  }, [kind, botId, allowConnect]);
  const [error, setError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [experimentalAdjusted, setExperimentalAdjusted] = useState(false);
  const [pendingInstall, setPendingInstall] = useState(false);
  const [installFailed, setInstallFailed] = useState(false);
  const installLock = useRef(false);
  const installStartedAt = useRef(0);
  useEffect(() => {
    setAvailability(null);
    setError(null);
    if (kind === "pi") return;
    let active = true;
    void rpc.runtimes
      .availability({ runtimeKind: kind, botId, refresh: refresh > 0 })
      .then((value) => {
        if (active) setAvailability(value);
      })
      .catch(() => {
        if (active) setError(t`Runtime availability could not be checked.`);
      });
    return () => {
      active = false;
    };
  }, [kind, botId, refresh]);
  useEffect(() => {
    setPendingInstall(false);
    setInstallFailed(false);
    installStartedAt.current = 0;
  }, [kind, botId]);
  const hermesState = kind === "hermes" ? availability?.install?.state : undefined;
  const showProgress =
    kind === "hermes" &&
    (hermesState === "installing" ||
      (pendingInstall && hermesState !== "failed" && hermesState !== "ready"));
  const hermesPhase =
    hermesState === "installing" ? (availability?.install?.phase ?? "downloading") : "downloading";
  const showInstallFailure =
    kind === "hermes" && !showProgress && (hermesState === "failed" || installFailed);
  const showInstallButton =
    kind === "hermes" && hermesState === "absent" && !showProgress && !showInstallFailure;
  const showHermesReady = kind === "hermes" && hermesState === "ready";
  const installErrorId = `${id}-hermes-install`;
  useEffect(() => {
    if (!showProgress) return;
    let active = true;
    const timer = setInterval(() => {
      void rpc.runtimes
        .availability({ runtimeKind: "hermes", botId })
        .then((value) => {
          if (!active) return;
          setAvailability(value);
          const state = value.install?.state;
          if (state === "failed") {
            installStartedAt.current = 0;
            setPendingInstall(false);
            setInstallFailed(true);
          } else if (state === "ready" || state === "installing" || value.available) {
            installStartedAt.current = 0;
            setPendingInstall(false);
            setInstallFailed(false);
          } else if (
            installStartedAt.current > 0 &&
            Date.now() - installStartedAt.current >= HERMES_INSTALL_TIMEOUT_MS
          ) {
            installStartedAt.current = 0;
            setPendingInstall(false);
            setInstallFailed(true);
          }
        })
        .catch(() => undefined);
    }, 1_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [showProgress, botId]);
  async function startHermesInstall() {
    if (installLock.current) return;
    installLock.current = true;
    installStartedAt.current = Date.now();
    setInstallFailed(false);
    setPendingInstall(true);
    let rejected = false;
    try {
      await rpc.runtimes.installHermes({});
    } catch {
      rejected = true;
    }
    try {
      const value = await rpc.runtimes.availability({ runtimeKind: "hermes", botId });
      setAvailability(value);
      const state = value.install?.state;
      if (state === "installing" || state === "ready" || value.available) {
        setPendingInstall(false);
        setInstallFailed(false);
        return;
      }
      if (state === "failed" || rejected) {
        setPendingInstall(false);
        setInstallFailed(true);
        return;
      }
      if (!rejected) return;
      setPendingInstall(false);
      setInstallFailed(true);
    } catch {
      setPendingInstall(false);
      setInstallFailed(true);
    } finally {
      installLock.current = false;
    }
  }
  useEffect(() => {
    if (!login) return;
    let active = true;
    let checking = false;
    const timer = setInterval(() => {
      // On a connection that hangs, waiting checks would pile up and hold back other requests.
      if (checking) return;
      checking = true;
      void rpc.runtimes
        .connectStatus({ loginId: login.loginId }, { signal: AbortSignal.timeout(10_000) })
        .then((result) => {
          if (!active) return;
          if (result.status === "ready") {
            setLogin(null);
            setRefresh((value) => value + 1);
          }
          if (result.status === "error") {
            setError(result.error);
            setLogin(null);
          }
        })
        .catch((error: unknown) => {
          // A lost check must not end the sign-in: ending it here also cancels it on the server.
          if (!active || !refusedByServer(error)) return;
          setError(t`Sign-in expired. Connect Codex again.`);
          setLogin(null);
        })
        .finally(() => {
          checking = false;
        });
    }, 1_000);
    return () => {
      clearInterval(timer);
      void rpc.runtimes.cancelConnect({ loginId: login.loginId }).catch(() => undefined);
      active = false;
    };
  }, [login]);
  const selected = parseModelPinOptionKey(modelKey);
  const model = availability?.models.find((entry) => entry.id === selected?.modelId);
  const names: Record<RuntimeKind, string> = {
    pi: t`Ardur (built-in)`,
    "claude-code": t`Claude Code (your claude sign-in)`,
    "codex-app-server": t`Codex (your ChatGPT sign-in)`,
    antigravity: t`Antigravity`,
    hermes: t`Hermes`,
  };
  // The others run on the server's own computer, which only its owner can use.
  const choices = (Object.keys(names) as RuntimeKind[]).filter(
    (value) => owner || value === "pi" || value === kind,
  );
  return (
    <div className="mt-5 space-y-2">
      {!setupOnly && choices.length > 1 ? (
        <>
          <label htmlFor={`${id}-runtime`} className="block text-[13.5px] text-muted-foreground">
            <Trans>Runs on</Trans>
          </label>
          <NativeSelect
            id={`${id}-runtime`}
            value={kind}
            onChange={(event) => {
              const next = event.target.value as RuntimeKind;
              onKind(next);
              const enable = !experimentalReadOnly && next !== "pi" && !experimental;
              if (enable) onExperimental(true);
              setExperimentalAdjusted(enable);
              if (!["pi", "hermes"].includes(kind) || !["pi", "hermes"].includes(next)) {
                onModel("");
                onEffort("");
              }
              setError(null);
              setLogin(null);
            }}
          >
            {choices.map((value) => (
              <NativeSelectOption key={value} value={value}>
                {names[value]}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </>
      ) : null}
      {kind !== "pi" ? (
        <>
          {!setupOnly && !experimentalReadOnly ? (
            <label htmlFor={`${id}-experimental`} className="flex items-center gap-2">
              <Switch
                id={`${id}-experimental`}
                checked={experimental}
                onCheckedChange={onExperimental}
                aria-label={t`Experimental`}
              />
              <Trans>Experimental</Trans>
            </label>
          ) : null}
          {experimentalAdjusted && experimental ? (
            <p role="status" className="text-sm text-muted-foreground">
              <Trans>Experimental turned on for this runtime</Trans>
            </p>
          ) : null}
          {availability && kind !== "hermes" ? (
            <p role="status" className="text-sm text-muted-foreground">
              {[
                kind === "antigravity" && availability.version
                  ? t`Antigravity is installed (version ${availability.version})`
                  : availability.version,
                kind === "antigravity" &&
                availability.available &&
                availability.signInStatus === "unknown"
                  ? t`Sign-in unknown until the first run`
                  : null,
                availability.signedIn === true
                  ? t`Signed in`
                  : availability.available
                    ? t`Available`
                    : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
          ) : null}
          {availability?.reason && !showProgress && !showInstallFailure && !showHermesReady ? (
            <p role="status" className="text-sm text-muted-foreground">
              {kind === "antigravity" &&
              availability.reason.startsWith("Antigravity is not installed")
                ? t`Antigravity is not installed on this computer. Install it and sign in there, then check again.`
                : kind === "hermes" &&
                    availability.reason ===
                      "The Hermes install on this computer failed its safety check."
                  ? t`The Hermes install on this computer failed its safety check.`
                  : kind === "hermes" &&
                      availability.reason === "Hermes isn't available on Windows yet."
                    ? t`Hermes isn't available on Windows yet.`
                    : kind === "hermes" && availability.reason.includes("not installed")
                      ? t`Hermes is not installed on this computer.`
                      : kind === "antigravity" && availability.signInStatus === "signed-out"
                        ? t`Sign in to Antigravity on this computer, then check again.`
                        : availability.reason ===
                            "Bots on this server cannot work on your computer."
                          ? t`Bots on this server cannot work on your computer.`
                          : availability.reason}
            </p>
          ) : null}
          {showProgress ? (
            <p role="status" aria-live="polite" className="text-sm text-muted-foreground">
              {hermesPhase === "checking"
                ? t`Checking the download`
                : hermesPhase === "python"
                  ? t`Setting up Python`
                  : hermesPhase === "packages"
                    ? t`Installing packages`
                    : hermesPhase === "finishing"
                      ? t`Finishing`
                      : t`Downloading`}
            </p>
          ) : null}
          {showHermesReady ? (
            <p role="status" className="text-sm text-muted-foreground">
              {t`Ready. The bot can use Hermes.`}
            </p>
          ) : null}
          {showInstallFailure ? (
            <p id={installErrorId} role="alert" className="text-sm text-destructive">
              {t`Couldn't install Hermes. Try again.`}
            </p>
          ) : null}
          {showInstallButton ? (
            <p className="text-sm text-muted-foreground">
              {t`Downloads Hermes 0.21.0 from GitHub and about 200 MB of Python packages.`}
            </p>
          ) : null}
          {showInstallButton || showInstallFailure ? (
            <Button
              type="button"
              aria-invalid={showInstallFailure || undefined}
              aria-errormessage={showInstallFailure ? installErrorId : undefined}
              aria-describedby={showInstallFailure ? installErrorId : undefined}
              onClick={() => void startHermesInstall()}
            >
              {showInstallFailure ? <Trans>Try again</Trans> : <Trans>Install Hermes</Trans>}
            </Button>
          ) : null}
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setRefresh((value) => value + 1);
              window.dispatchEvent(new Event("fleet:changed"));
            }}
          >
            <Trans>Check again</Trans>
          </Button>
          {allowConnect &&
          !login &&
          kind === "codex-app-server" &&
          availability?.signedIn === false ? (
            <Button
              variant="outline"
              size="sm"
              disabled={connecting}
              onClick={() => {
                if (connectionLock.current) return;
                connectionLock.current = true;
                setConnecting(true);
                const revision = connectionRevision.current;
                void rpc.runtimes
                  .connectCodex()
                  .then((value) => {
                    if (revision !== connectionRevision.current) {
                      void rpc.runtimes
                        .cancelConnect({ loginId: value.loginId })
                        .catch(() => undefined);
                    } else setLogin(value);
                  })
                  .catch(() => {
                    if (revision === connectionRevision.current)
                      setError(t`Codex app-server unavailable`);
                  })
                  .finally(() => {
                    if (revision !== connectionRevision.current) return;
                    connectionLock.current = false;
                    setConnecting(false);
                  });
              }}
            >
              <Trans>Connect</Trans>
            </Button>
          ) : null}
          {login ? (
            <div role="status" className="rounded-lg border p-3">
              <a
                href={login.verificationUri}
                target="_blank"
                rel="noopener noreferrer"
                className="underline"
              >
                <Trans>Continue with ChatGPT</Trans>
              </a>
              <Button variant="ghost" size="sm" onClick={() => setLogin(null)}>
                <Trans>Cancel</Trans>
              </Button>
            </div>
          ) : null}
          {setupOnly ? (
            <ul className="text-sm text-muted-foreground">
              {availability?.models.map((entry) => (
                <li key={entry.id}>{entry.label}</li>
              ))}
            </ul>
          ) : kind !== "hermes" ? (
            <>
              <label htmlFor={`${id}-model`} className="block text-sm">
                <Trans>Model</Trans>
              </label>
              <NativeSelect
                id={`${id}-model`}
                value={selected?.modelId ?? ""}
                onChange={(event) => {
                  const next = availability?.models.find(
                    (entry) => entry.id === event.target.value,
                  );
                  onModel(
                    next
                      ? modelPinOptionKey(
                          nativeRuntimeProviders[kind as keyof typeof nativeRuntimeProviders],
                          next.id,
                          `native:${kind}`,
                        )
                      : "",
                  );
                  onEffort(kind === "antigravity" ? (next?.efforts[0] ?? "") : "");
                }}
              >
                <NativeSelectOption value="">{t`Choose a model`}</NativeSelectOption>
                {selected?.modelId && !model ? (
                  <NativeSelectOption value={selected.modelId}>
                    {selected.modelId} — {t`not available`}
                  </NativeSelectOption>
                ) : null}
                {availability?.models.map((entry) => (
                  <NativeSelectOption key={entry.id} value={entry.id}>
                    {entry.label}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              {kind !== "antigravity" ? (
                <>
                  <label htmlFor={`${id}-effort`} className="block text-sm">
                    <Trans>Thinking</Trans>
                  </label>
                  <NativeSelect
                    id={`${id}-effort`}
                    value={effort}
                    onChange={(event) => onEffort(event.target.value)}
                  >
                    <NativeSelectOption value="">{t`Choose effort`}</NativeSelectOption>
                    {effort && !model?.efforts.includes(effort) ? (
                      <NativeSelectOption value={effort}>
                        {effort} — {t`not available`}
                      </NativeSelectOption>
                    ) : null}
                    {model?.efforts.map((value) => (
                      <NativeSelectOption key={value} value={value}>
                        {value}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </>
              ) : null}
              <p className="text-sm text-muted-foreground">
                {kind === "antigravity"
                  ? t`Antigravity runs on a connected host computer.`
                  : kind === "claude-code"
                    ? t`Claude Code runs on host computers for now — change the bot's computer or its runtime.`
                    : t`Codex runs on host computers for now — change the bot's computer or its runtime.`}
              </p>
            </>
          ) : null}
          <RuntimeCapabilityChecks key={kind} kind={kind} />
        </>
      ) : null}
    </div>
  );
}
