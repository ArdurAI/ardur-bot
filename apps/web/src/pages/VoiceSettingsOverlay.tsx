import type {
  VoiceCatalogEntry,
  VoiceCredential,
  VoiceInfo,
  VoiceStatus,
} from "@ardurbot/contracts";
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
  Field,
  FieldLabel,
  Input,
  NativeSelect,
  NativeSelectOption,
} from "@ardurbot/ui-web";
import { selectableRowClasses } from "@ardurbot/ui-web/lib/state-classes";
import { Trans, useLingui } from "@lingui/react/macro";
import { CheckIcon, XIcon } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import { errorMessage } from "../lib/orpc-action-message";
import { rpc } from "../lib/rpc";

export function VoiceSettingsOverlay({
  onClose,
  embedded = false,
  onBusyChange,
}: {
  onClose: () => void;
  /** Render panel body only for the shared Settings shell. */
  embedded?: boolean;
  onBusyChange?: (busy: boolean) => void;
}) {
  const { t } = useLingui();
  const apiKeyId = useId();
  const voiceSelectId = useId();
  const [catalog, setCatalog] = useState<VoiceCatalogEntry[]>([]);
  const [credentials, setCredentials] = useState<VoiceCredential[]>([]);
  const [status, setStatus] = useState<VoiceStatus | null>(null);
  const [voices, setVoices] = useState<VoiceInfo[]>([]);
  const [provider, setProvider] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [voiceId, setVoiceId] = useState("");
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [unread, setUnread] = useState(false);
  const [pending, setPending] = useState<"connect" | "disconnect" | "voice" | "test" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const busy = pending !== null;

  useEffect(() => {
    return () => onBusyChange?.(false);
  }, [onBusyChange]);

  function markPending(next: "connect" | "disconnect" | "voice" | "test" | null) {
    setPending(next);
    onBusyChange?.(next !== null);
  }

  async function refresh(nextProvider?: string, signal?: AbortSignal) {
    const [nextCatalog, nextCredentials, nextStatus] = await Promise.all([
      rpc.voice.catalog(undefined, { signal }),
      rpc.voice.credentials(undefined, { signal }),
      rpc.voice.status(undefined, { signal }),
    ]);
    if (signal?.aborted) return;
    const selected = nextProvider || provider || nextStatus.provider || nextCatalog[0]?.id || "";
    setCatalog(nextCatalog);
    setCredentials(nextCredentials);
    setStatus(nextStatus);
    setProvider(selected);
    const cred = nextCredentials.find((entry) => entry.provider === selected);
    const activeVoice = cred?.voiceId ?? "";
    setVoiceId(activeVoice);
    if (cred) {
      const listed = await rpc.voice.voices({ provider: selected }, { signal });
      if (signal?.aborted) return;
      setVoices(listed);
      if (!activeVoice && listed[0]) setVoiceId(listed[0].id);
    } else {
      setVoices([]);
    }
    setUnread(false);
  }

  /** Reads the settings after a saved change. A failed read is not a failed change. */
  async function readAgain(nextProvider?: string) {
    try {
      await refresh(nextProvider);
    } catch (err) {
      setError(errorMessage(err, t`Could not load voice settings`));
    }
  }

  useEffect(() => {
    const abort = new AbortController();
    setLoading(true);
    setUnread(false);
    setError(null);
    void refresh(undefined, abort.signal)
      .catch((err: unknown) => {
        if (!abort.signal.aborted) {
          setUnread(true);
          setError(errorMessage(err, t`Could not load voice settings`));
        }
      })
      .finally(() => {
        if (!abort.signal.aborted) setLoading(false);
      });
    return () => abort.abort();
  }, [attempt]);

  const selected = catalog.find((entry) => entry.id === provider) ?? catalog[0];
  const credential = credentials.find((entry) => entry.provider === provider);
  const voiceOptions = useMemo(
    () => (voices.length ? voices : voiceId ? [{ id: voiceId, label: voiceId }] : []),
    [voices, voiceId],
  );

  async function connectKey() {
    if (!selected || !apiKey.trim()) return;
    setError(null);
    setNotice(null);
    markPending("connect");
    try {
      await rpc.voice.connect({
        provider: selected.id,
        apiKey: apiKey.trim(),
        voiceId: voiceId || undefined,
      });
      setApiKey("");
      await readAgain(selected.id);
      setNotice(t`Connected ${selected.name}.`);
    } catch (err) {
      setError(errorMessage(err, t`Could not connect this voice provider`));
    } finally {
      markPending(null);
    }
  }

  async function disconnectProvider() {
    if (!credential) return;
    setError(null);
    setNotice(null);
    markPending("disconnect");
    try {
      await rpc.voice.disconnect({ provider: credential.provider });
      setApiKey("");
      await readAgain(credential.provider);
    } catch (err) {
      setError(errorMessage(err, t`Could not disconnect this voice provider`));
    } finally {
      markPending(null);
    }
  }

  async function chooseVoice(nextVoiceId: string) {
    const previous = voiceId;
    setVoiceId(nextVoiceId);
    if (!credential) return;
    markPending("voice");
    setError(null);
    try {
      await rpc.voice.setVoice({ voiceId: nextVoiceId, provider: selected?.id });
      await readAgain(selected?.id);
    } catch (err) {
      setVoiceId(previous);
      setError(errorMessage(err, t`Could not save that voice`));
    } finally {
      markPending(null);
    }
  }

  async function testVoice() {
    setError(null);
    setNotice(null);
    markPending("test");
    try {
      const { speaker } = await import("../lib/tts.js");
      await speaker.speak(t`Hi, this is how I'll sound when I read replies out loud.`);
      if (speaker.state.error) {
        setError(speaker.state.error);
        return;
      }
      setNotice(t`If you heard that, voice is ready.`);
    } catch (err) {
      setError(errorMessage(err, t`Could not play a test clip`));
    } finally {
      markPending(null);
    }
  }

  const body = (
    <>
      {!embedded ? (
        <div className="flex items-start justify-between px-6 pt-6 sm:px-8 sm:pt-7">
          <div>
            <DialogTitle className="text-2xl font-medium text-foreground">
              <Trans>Voice</Trans>
            </DialogTitle>
          </div>
          <DialogClose
            aria-label={t`Close voice settings`}
            disabled={busy}
            render={<Button variant="ghost" size="icon-sm" />}
          >
            <XIcon />
          </DialogClose>
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-hidden px-6 py-6 sm:px-8 md:flex-row">
        <div className="flex min-h-0 shrink-0 flex-col md:w-[280px]">
          <div className="mb-3 text-[13.5px] text-muted-foreground">
            <Trans>Providers</Trans>
          </div>
          <div className="rk-scroll overflow-y-auto rounded-xl border border-border">
            {catalog.map((entry) => {
              const connected = credentials.some((cred) => cred.provider === entry.id);
              return (
                <button
                  key={entry.id}
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setProvider(entry.id);
                    setApiKey("");
                    // Should reading fail, the voices of the other provider must not stay.
                    setVoices([]);
                    setVoiceId("");
                    setUnread(false);
                    setError(null);
                    setNotice(null);
                    markPending("voice");
                    void refresh(entry.id)
                      .catch((err: unknown) =>
                        setError(errorMessage(err, t`Could not load voice settings`)),
                      )
                      .finally(() => markPending(null));
                  }}
                  className={selectableRowClasses(
                    entry.id === provider,
                    "flex w-full items-center gap-3 border-b border-border px-3.5 py-3 text-start last:border-0 disabled:pointer-events-none disabled:opacity-50",
                  )}
                  aria-current={entry.id === provider ? "true" : undefined}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[15px] text-foreground">{entry.name}</span>
                    <span className="mt-0.5 block text-[12px] text-muted-foreground font-normal">
                      {entry.transcribe ? (
                        <Trans>Speak + transcribe</Trans>
                      ) : (
                        <Trans>Speak only</Trans>
                      )}
                    </span>
                  </span>
                  {connected ? (
                    <span className="text-[12px] text-success">
                      <Trans>Connected</Trans>
                    </span>
                  ) : null}
                  {entry.id === provider ? (
                    <CheckIcon className="size-4 shrink-0 text-foreground" />
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>

        <div className="rk-scroll min-h-0 min-w-0 flex-1 overflow-y-auto">
          {loading ? (
            <p className="text-sm text-muted-foreground">
              <Trans>Loading voice providers…</Trans>
            </p>
          ) : null}
          {error ? (
            <p role="alert" className="mb-4 text-sm text-destructive">
              {error}
            </p>
          ) : null}
          {error && unread ? (
            <Button
              size="sm"
              variant="outline"
              className="mb-4"
              onClick={() => setAttempt((count) => count + 1)}
            >
              <Trans>Retry</Trans>
            </Button>
          ) : null}
          {notice ? <p className="mb-4 text-sm text-success">{notice}</p> : null}
          {selected ? (
            <>
              <Field className="mt-5">
                <FieldLabel htmlFor={apiKeyId}>
                  <Trans>API key</Trans>
                </FieldLabel>
                <Input
                  id={apiKeyId}
                  type="password"
                  autoComplete="new-password"
                  value={apiKey}
                  onChange={(event) => setApiKey(event.target.value)}
                  placeholder={credential ? t`Paste a replacement key` : t`Paste your API key`}
                />
              </Field>
              <Button
                type="button"
                className="mt-3"
                disabled={busy || apiKey.trim().length < 8}
                onClick={() => void connectKey()}
              >
                {pending === "connect" ? (
                  <Trans>Connecting…</Trans>
                ) : credential ? (
                  <Trans>Replace key</Trans>
                ) : (
                  <Trans>Connect</Trans>
                )}
              </Button>
              {credential ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="mt-3"
                  disabled={busy}
                  onClick={() => void disconnectProvider()}
                >
                  {pending === "disconnect" ? (
                    <Trans>Disconnecting…</Trans>
                  ) : (
                    <Trans>Disconnect</Trans>
                  )}
                </Button>
              ) : null}

              {credential ? (
                <>
                  <Field className="mt-6">
                    <FieldLabel htmlFor={voiceSelectId}>
                      <Trans>Voice</Trans>
                    </FieldLabel>
                    <NativeSelect
                      id={voiceSelectId}
                      className="w-full"
                      value={voiceId}
                      disabled={busy}
                      onChange={(event) => void chooseVoice(event.target.value)}
                    >
                      {voiceOptions.map((voice) => (
                        <NativeSelectOption key={voice.id} value={voice.id}>
                          {voice.label}
                          {voice.description ? ` · ${voice.description}` : ""}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </Field>
                  {/* A list does not report the choice of the voice that it already shows. */}
                  {voiceId && !(credential.isDefault && credential.voiceId) ? (
                    <Button
                      type="button"
                      className="me-2 mt-4 rounded-full"
                      disabled={busy}
                      onClick={() => void chooseVoice(voiceId)}
                    >
                      <Trans>Use this voice</Trans>
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    variant="secondary"
                    className="mt-4 rounded-full"
                    disabled={busy || !credential.isDefault || !status?.ready}
                    onClick={() => void testVoice()}
                  >
                    {pending === "test" ? <Trans>Playing…</Trans> : <Trans>Hear a sample</Trans>}
                  </Button>
                </>
              ) : null}
            </>
          ) : null}
        </div>
      </div>
    </>
  );

  if (embedded) {
    return (
      <div data-testid="voice-settings" className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {body}
      </div>
    );
  }

  return (
    <Dialog
      open
      onOpenChange={(open, details) => {
        if (open) return;
        if (busy) {
          details.cancel();
          return;
        }
        onClose();
      }}
    >
      <DialogContent
        data-testid="voice-settings"
        aria-describedby={undefined}
        showCloseButton={false}
        className="flex h-[min(680px,calc(100%-2rem))] w-[920px] flex-col gap-0 overflow-hidden rounded-2xl p-0 sm:h-[min(680px,calc(100%-5rem))] sm:max-w-[calc(100%-5rem)]"
      >
        {body}
      </DialogContent>
    </Dialog>
  );
}
