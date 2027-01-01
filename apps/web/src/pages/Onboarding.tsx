import type { IntegrationSetupState, ThinkingLevel } from "@ardurbot/contracts";
import {
  DEFAULT_CONNECTION_CONTEXT_WINDOW,
  DEFAULT_MODEL_MAX_TOKENS,
  MAX_MODEL_CONTEXT_WINDOW,
  MAX_MODEL_MAX_TOKENS,
  MODEL_ID_MAX_LENGTH,
  OPENAI_COMPATIBLE_PROVIDER_ID,
  openAiCompatibleConnectReady,
  openAiCompatibleProbeSuccessMessage,
  parseModelContextWindow,
  parseModelMaxImagesPerPrompt,
  parseModelMaxTokens,
} from "@ardurbot/contracts";
import type { ModelConnectionChoice, SetupStep } from "@ardurbot/core";
import {
  createModelProbe,
  initialModelProbeState,
  recommendedDefaultModelId,
  setupStep,
} from "@ardurbot/core";
import {
  Button,
  Input,
  ModelThinkingOptions,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@ardurbot/ui-web";
import { Trans, useLingui } from "@lingui/react/macro";
import { Suspense, useEffect, useId, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { FeatureDocsLink } from "../components/FeatureDocsLink";
import { IntegrationSetup } from "../components/integrations/IntegrationSetup";
import { OllamaSettings } from "../components/OllamaSettings";
import type { ModelCatalogEntry, ModelCredential } from "../lib/model-auth";
import { modelContextLabel } from "../lib/model-context-label";
import { modelSelectionErrorMessage } from "../lib/model-selection-error";
import { errorMessage } from "../lib/orpc-action-message";
import { lazy } from "../lib/preload-recovery";
import { rpc } from "../lib/rpc";
import { thinkingLevelOptions } from "../lib/thinking-level-options";
import { useFirstBotSetup } from "../lib/use-first-bot-setup";
import { useModelOAuthSignIn } from "../lib/use-model-oauth-signin";

const CatalogModelPicker = lazy(() => import("../components/CatalogModelPicker"));

const CUSTOM_MODEL_OPTION = "__ardurbot_custom_model__";
function nextStepAfterModel(needsIntegrationSetup: boolean): "integrations" | "bot" {
  return needsIntegrationSetup ? "integrations" : "bot";
}

export function OnboardingPage() {
  const { t } = useLingui();
  const navigate = useNavigate();
  const ensureFirstBot = useFirstBotSetup();
  const fieldId = useId();
  const [step, setStep] = useState<SetupStep>("loading");
  const [integrationSetup, setIntegrationSetup] = useState<IntegrationSetupState | null>(null);
  const needsIntegrationSetup = integrationSetup?.needsSetup ?? false;
  const [integrationServers, setIntegrationServers] = useState<string[]>([]);
  const [catalog, setCatalog] = useState<ModelCatalogEntry[]>([]);
  const [credentials, setCredentials] = useState<ModelCredential[]>([]);
  const [credentialId, setCredentialId] = useState<string | undefined>();
  const [provider, setProvider] = useState("openrouter");
  const [pickedEntry, setPickedEntry] = useState<ModelCatalogEntry | null>(null);
  const [modelId, setModelId] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [reasoning, setReasoning] = useState(false);
  const [manualModelId, setManualModelId] = useState(false);
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevel | null>(null);
  const [maxTokens, setMaxTokens] = useState(String(DEFAULT_MODEL_MAX_TOKENS));
  const [contextWindow, setContextWindow] = useState(String(DEFAULT_CONNECTION_CONTEXT_WINDOW));
  const [contextWindowEdited, setContextWindowEdited] = useState(false);
  const [supportsImages, setSupportsImages] = useState(false);
  const [maxImagesPerPrompt, setMaxImagesPerPrompt] = useState("");
  const [{ models: probeModels, probing }, setProbe] = useState(initialModelProbeState);
  const [modelProbe] = useState(() => createModelProbe(setProbe));
  const resetOpenAiCompatibleProbe = modelProbe.reset;
  const createStartedRef = useRef(false);
  const accountConfirmedRef = useRef(false);
  const mountedRef = useRef(false);
  const readInFlightRef = useRef(false);
  const [readAttempt, setReadAttempt] = useState(0);
  const [savingModel, setSavingModel] = useState(false);
  const savingModelRef = useRef(false);
  const selectionRevisionRef = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const {
    oauth,
    pasteCode,
    setPasteCode,
    oauthPending,
    cancelOAuthAttempt,
    startSubscriptionSignIn,
    submitOAuthCode,
  } = useModelOAuthSignIn({
    onClearError: () => setError(null),
    onError: setError,
    onFinished: () => {
      setStep(nextStepAfterModel(needsIntegrationSetup));
    },
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      modelProbe.invalidate();
    };
  }, [modelProbe]);

  useEffect(() => {
    let active = true;
    readInFlightRef.current = true;
    accountConfirmedRef.current = false;
    setStep("loading");
    void Promise.allSettled([
      rpc.me(),
      Promise.all([rpc.models.list(), rpc.models.credentials()]),
      rpc.integrationSetup.get().catch(() => null),
    ]).then(([account, catalogRead, integrationRead]) => {
      if (!active) return;
      readInFlightRef.current = false;
      const integrations = integrationRead.status === "fulfilled" ? integrationRead.value : null;
      const nextStep = setupStep(
        account.status === "fulfilled"
          ? { status: "loaded", value: account.value }
          : { status: "failed" },
        catalogRead.status === "fulfilled"
          ? { status: "loaded", value: catalogRead.value[0] }
          : { status: "failed" },
        integrations?.needsSetup,
      );
      setStep(nextStep);
      if (account.status !== "fulfilled" || catalogRead.status !== "fulfilled") return;
      accountConfirmedRef.current = true;
      const me = account.value;
      const [models, connections] = catalogRead.value;
      setCredentials(connections);
      setIntegrationSetup(integrations);
      setCatalog(models);
      const defaultProvider = me.defaultProvider ?? models[0]?.provider ?? "";
      const recommendedId = recommendedDefaultModelId(
        defaultProvider,
        models.filter((entry) => entry.provider === defaultProvider).map((entry) => entry.id),
      );
      const preferred =
        models.find(
          (entry) => entry.provider === me.defaultProvider && entry.id === me.defaultModel,
        ) ??
        models.find((entry) => entry.provider === defaultProvider && entry.id === recommendedId);
      if (preferred) {
        setProvider(preferred.provider);
        setModelId(preferred.provider === OPENAI_COMPATIBLE_PROVIDER_ID ? "" : preferred.id);
      }
    });
    return () => {
      active = false;
    };
  }, [readAttempt]);

  function retrySetup() {
    if (readInFlightRef.current || !mountedRef.current) return;
    // Lock before React renders so repeated clicks cannot schedule another read.
    readInFlightRef.current = true;
    setReadAttempt((attempt) => attempt + 1);
  }

  const modelsForProvider = useMemo(
    () => catalog.filter((entry) => entry.provider === provider),
    [catalog, provider],
  );

  const selected =
    (pickedEntry?.provider === provider ? pickedEntry : undefined) ??
    modelsForProvider.find((entry) => entry.id === modelId) ??
    modelsForProvider.find(
      (entry) =>
        entry.id ===
        recommendedDefaultModelId(
          provider,
          modelsForProvider.map((entry) => entry.id),
        ),
    );
  const isOpenAiCompatible = provider === OPENAI_COMPATIBLE_PROVIDER_ID;
  const subscriptionSignIn = selected?.signIn !== undefined;
  const acceptsKey = selected?.auth !== "oauth";
  const signInLabel = selected?.oauthLabel ?? t`Sign in`;
  const openAiCompatibleReady = openAiCompatibleConnectReady({
    baseUrl,
    modelId,
  });
  const credential = credentials.find((entry) => entry.id === credentialId);
  const connectionReady = Boolean(
    credential?.hasKey && !credential.connectionIssue && !selected?.placeholder,
  );
  const canSaveModel = Boolean(
    selected &&
      modelId.trim() &&
      !oauthPending &&
      (connectionReady ||
        (isOpenAiCompatible ? openAiCompatibleReady : acceptsKey && apiKey.trim().length >= 8)),
  );
  const otherModelLabel = t`Other model…`;
  const probeModelItems = useMemo(
    () => [
      ...probeModels.map((id) => ({ value: id, label: id })),
      { value: CUSTOM_MODEL_OPTION, label: otherModelLabel },
    ],
    [otherModelLabel, probeModels],
  );

  function updateBaseUrl(nextBaseUrl: string) {
    setBaseUrl(nextBaseUrl);
    // Keep Other model… mode across URL edits; only provider change clears it.
    resetOpenAiCompatibleProbe();
    setError(null);
    setNotice(null);
  }

  function updateApiKey(nextApiKey: string) {
    setApiKey(nextApiKey);
    resetOpenAiCompatibleProbe();
  }

  function selectProvider(nextProvider: string) {
    cancelOAuthAttempt();
    setProvider(nextProvider);
    setCredentialId(undefined);
    setApiKey("");
    setModelId(
      nextProvider === OPENAI_COMPATIBLE_PROVIDER_ID
        ? ""
        : (recommendedDefaultModelId(
            nextProvider,
            catalog.filter((item) => item.provider === nextProvider).map((item) => item.id),
          ) ?? ""),
    );
    setBaseUrl("");
    setReasoning(false);
    setThinkingLevel(null);
    setManualModelId(false);
    setSupportsImages(false);
    setMaxTokens(String(DEFAULT_MODEL_MAX_TOKENS));
    setContextWindow(String(DEFAULT_CONNECTION_CONTEXT_WINDOW));
    setContextWindowEdited(false);
    setMaxImagesPerPrompt("");
    resetOpenAiCompatibleProbe();
    setError(null);
    setNotice(null);
  }

  function chooseModel(choice: ModelConnectionChoice | null) {
    selectionRevisionRef.current += 1;
    selectProvider(choice?.entry.provider ?? "");
    setPickedEntry(choice?.entry ?? null);
    if (!choice) return;
    setModelId(choice.entry.placeholder ? "" : choice.entry.id);
    setCredentialId(choice.credential?.id);
    setBaseUrl(choice.credential?.baseUrl ?? "");
  }

  async function probeServerModels() {
    if (!baseUrl.trim()) return;
    setError(null);
    setNotice(null);
    await modelProbe.probe({
      baseUrl,
      apiKey,
      request: rpc.models.probeOpenAiCompatible,
      onSuccess: (models) => {
        setModelId((current) => {
          const trimmed = current.trim();
          const next = trimmed || models[0] || "";
          // Stay in manual entry across re-probes so a typed id that matches a
          // discovered model cannot yank the freeform field back to the Select.
          setManualModelId(
            (wasManual) => wasManual || (Boolean(trimmed) && !models.includes(trimmed)),
          );
          return next;
        });
        setNotice(openAiCompatibleProbeSuccessMessage(models.length));
      },
      onError: (err) => setError(errorMessage(err, t`Could not reach this model server`)),
    });
  }

  async function saveModel() {
    if (!canSaveModel || savingModelRef.current) return;
    savingModelRef.current = true;
    setSavingModel(true);
    const selectionRevision = selectionRevisionRef.current;
    setError(null);
    try {
      if (connectionReady) {
        await rpc.models.setDefault({ provider, modelId, credentialId });
      } else if (isOpenAiCompatible) {
        const parsedMaxImagesPerPrompt = parseModelMaxImagesPerPrompt(
          maxImagesPerPrompt,
          supportsImages,
        );
        if (supportsImages && maxImagesPerPrompt.trim() && parsedMaxImagesPerPrompt === undefined) {
          setError(t`Enter a whole number from 1 to 1000 for the image limit.`);
          return;
        }
        const maxImagesPerPromptInput =
          supportsImages && !maxImagesPerPrompt.trim() ? null : parsedMaxImagesPerPrompt;

        const parsedMaxTokens = parseModelMaxTokens(maxTokens);
        if (parsedMaxTokens === undefined) {
          setError(
            t`Enter a whole number from 1 to ${MAX_MODEL_MAX_TOKENS} for maximum output tokens.`,
          );
          return;
        }
        const parsedContextWindow = parseModelContextWindow(contextWindow);
        if (parsedContextWindow === undefined) {
          setError(
            t`Enter a whole number from 1 to ${MAX_MODEL_CONTEXT_WINDOW} for the context limit.`,
          );
          return;
        }
        if (contextWindowEdited && parsedMaxTokens > parsedContextWindow) {
          setError(t`Maximum output tokens cannot exceed the context limit.`);
          return;
        }
        await rpc.models.connect({
          provider,
          credentialId,
          baseUrl: baseUrl.trim(),
          modelId: modelId.trim(),
          reasoning,
          thinkingLevel: reasoning ? thinkingLevel : null,
          maxTokens: parsedMaxTokens,
          ...(contextWindowEdited ? { contextWindow: parsedContextWindow } : {}),
          supportsImages,
          maxImagesPerPrompt: maxImagesPerPromptInput,
          apiKey: apiKey.trim() || undefined,
          label: credential?.label ?? selected?.providerName ?? provider,
        });
      } else if (apiKey) {
        await rpc.models.connect({
          provider,
          credentialId,
          apiKey,
          modelId,
          label: credential?.label ?? selected?.providerName ?? provider,
        });
      }
      if (!mountedRef.current || selectionRevision !== selectionRevisionRef.current) return;
      setStep(nextStepAfterModel(needsIntegrationSetup));
    } catch (err) {
      if (!mountedRef.current) return;
      setError(modelSelectionErrorMessage(err, t`Could not save model`));
    } finally {
      savingModelRef.current = false;
      if (mountedRef.current) setSavingModel(false);
    }
  }

  function beginSelectedSubscriptionSignIn() {
    if (!selected?.id) return;
    void startSubscriptionSignIn({
      provider: selected.provider,
      modelId: selected.id,
      label: selected.providerName ?? selected.provider,
    });
  }

  async function createFirstBot() {
    if (createStartedRef.current || !accountConfirmedRef.current || !mountedRef.current) return;
    createStartedRef.current = true;
    setError(null);
    try {
      const bot = await ensureFirstBot();
      if (!mountedRef.current) return;
      for (const serverId of integrationServers) {
        await rpc.mcp.assignments.approve({ botId: bot.id, serverId });
        if (!mountedRef.current) return;
      }
      // Onboarding continues conversationally in the thread: greeting first,
      // then the focus choice (immediate for the first bot).
      const started = await rpc.onboarding
        .start({ botId: bot.id })
        .then(() => true)
        .catch(() => false);
      if (!mountedRef.current) return;
      if (started) {
        await rpc.onboarding.promptFocus({ botId: bot.id }).catch(() => undefined);
      }
      if (!mountedRef.current) return;
      navigate(`/app/${bot.id}`);
    } catch (err) {
      if (!mountedRef.current) return;
      createStartedRef.current = false;
      setError(errorMessage(err, t`Could not create your bot`));
    }
  }

  useEffect(() => {
    if (step !== "bot") return;
    void createFirstBot();
  }, [step]);

  return (
    <div className="min-h-full bg-background px-6 py-12">
      <div className="mx-auto w-full max-w-[560px]">
        <div className="mb-4 flex items-center justify-end gap-4">
          {step === "model" || step === "integrations" || step === "bot" ? (
            <FeatureDocsLink featureId="onboarding" title={t`Connect a model`} />
          ) : null}
          {step !== "bot" || error ? (
            // The Dashboard has the settings and the account menu, also without a bot.
            <Button variant="ghost" size="sm" onClick={() => navigate("/app?view=dashboard")}>
              <Trans>Later</Trans>
            </Button>
          ) : null}
        </div>
        {step === "loading" ? (
          <p className="text-muted-foreground">
            <Trans>Loading…</Trans>
          </p>
        ) : null}
        {step === "account-error" || step === "catalog-error" ? (
          <div role="alert">
            <p className="text-sm text-destructive">
              {step === "account-error" ? (
                <Trans>Could not load setup.</Trans>
              ) : (
                <Trans>Could not load models.</Trans>
              )}
            </p>
            <Button className="mt-4" onClick={retrySetup}>
              <Trans>Retry</Trans>
            </Button>
          </div>
        ) : null}
        {step === "model" ? (
          <div>
            <h1 className="text-[32px] font-medium text-foreground">
              <Trans>Connect a model</Trans>
            </h1>
            <div className="mt-8">
              <Suspense
                fallback={
                  <p>
                    <Trans>Loading…</Trans>
                  </p>
                }
              >
                <CatalogModelPicker
                  catalog={catalog}
                  credentials={credentials}
                  provider={provider}
                  modelId={modelId}
                  credentialId={credentialId}
                  onChange={chooseModel}
                  disabled={savingModel}
                />
              </Suspense>
            </div>
            {connectionReady && error ? (
              <p role="alert" className="mt-3 text-sm text-destructive">
                {error}
              </p>
            ) : null}
            {connectionReady ? (
              <Button className="mt-6" onClick={() => void saveModel()} disabled={oauthPending}>
                <Trans>Use this model</Trans>
              </Button>
            ) : provider === "ollama" ? (
              <div className="mt-6">
                <OllamaSettings
                  credentialId={credentialId}
                  modelId={modelId || undefined}
                  onChanged={async () => {
                    const [models, connections] = await Promise.all([
                      rpc.models.list(),
                      rpc.models.credentials(),
                    ]);
                    if (mountedRef.current) {
                      setCatalog(models);
                      setCredentials(connections);
                    }
                  }}
                  onReady={() => setStep(nextStepAfterModel(needsIntegrationSetup))}
                />
              </div>
            ) : selected ? (
              <>
                <div className="mt-6 block text-sm text-foreground">
                  {isOpenAiCompatible ? (
                    <>
                      <label htmlFor={`${fieldId}-base-url`} className="block font-medium">
                        <Trans>Server URL</Trans>
                        <Input
                          id={`${fieldId}-base-url`}
                          value={baseUrl}
                          onChange={(e) => updateBaseUrl(e.target.value)}
                          aria-label={t`OpenAI-compatible server URL`}
                          placeholder="http://127.0.0.1:8000/v1"
                          autoComplete="off"
                          className="mt-2"
                        />
                      </label>
                      <div className="mt-3">
                        <Button
                          variant="outline"
                          disabled={probing || !baseUrl.trim()}
                          onClick={() => void probeServerModels()}
                        >
                          {probing ? <Trans>Finding…</Trans> : <Trans>Find models</Trans>}
                        </Button>
                      </div>
                      <div className="mt-4 block">
                        <span className="font-medium">
                          <Trans>Model</Trans>
                        </span>
                        {probeModels.length && !manualModelId ? (
                          <Select
                            value={modelId}
                            onValueChange={(value) => {
                              if (typeof value !== "string") return;
                              const next = value;
                              if (next === CUSTOM_MODEL_OPTION) {
                                setManualModelId(true);
                                setModelId("");
                              } else {
                                setManualModelId(false);
                                setModelId(next);
                              }
                            }}
                            items={probeModelItems}
                          >
                            <SelectTrigger
                              aria-label={t`Models from server`}
                              className="mt-2 w-full"
                            >
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {probeModels.map((id) => (
                                <SelectItem key={id} value={id}>
                                  {id}
                                </SelectItem>
                              ))}
                              <SelectItem value={CUSTOM_MODEL_OPTION}>
                                <Trans>Other model…</Trans>
                              </SelectItem>
                            </SelectContent>
                          </Select>
                        ) : (
                          <Input
                            value={modelId}
                            maxLength={MODEL_ID_MAX_LENGTH}
                            onChange={(e) => {
                              setManualModelId(true);
                              setModelId(e.target.value);
                            }}
                            aria-label={t`Model id`}
                            placeholder="exact-model-id"
                            className="mt-2"
                          />
                        )}
                        {probeModels.length && manualModelId ? (
                          <Button
                            variant="link"
                            size="xs"
                            className="mt-2 px-0 text-muted-foreground"
                            onClick={() => {
                              setManualModelId(false);
                              setModelId(probeModels[0] ?? "");
                            }}
                          >
                            <Trans>Use a found model</Trans>
                          </Button>
                        ) : null}
                      </div>
                      <ModelThinkingOptions
                        reasoning={reasoning}
                        onReasoningChange={(value) => {
                          setReasoning(value);
                          if (!value) setThinkingLevel(null);
                        }}
                        advancedLabel={t`Advanced`}
                        thinkingLabel={t`Supports thinking`}
                        thinkingLevel={thinkingLevel}
                        onThinkingLevelChange={(value) =>
                          setThinkingLevel(value as ThinkingLevel | null)
                        }
                        thinkingLevelOptions={thinkingLevelOptions()}
                        thinkingLevelLabel={t`Reasoning effort`}
                        thinkingLevelDefaultLabel={t`Default`}
                        maxTokens={maxTokens}
                        onMaxTokensChange={setMaxTokens}
                        maxTokensLabel={t`Maximum output tokens`}
                        contextWindow={contextWindow}
                        onContextWindowChange={(value) => {
                          setContextWindow(value);
                          setContextWindowEdited(true);
                        }}
                        contextWindowLabel={modelContextLabel(
                          contextWindowEdited ? "metadata" : "default",
                        )}
                        supportsImages={supportsImages}
                        onSupportsImagesChange={setSupportsImages}
                        imagesLabel={t`Supports images`}
                        maxImagesPerPrompt={maxImagesPerPrompt}
                        onMaxImagesPerPromptChange={setMaxImagesPerPrompt}
                        maxImagesLabel={t`Maximum images per request`}
                      />
                    </>
                  ) : null}
                </div>
                {!isOpenAiCompatible && selected.billing ? (
                  <p className="mt-4 text-sm text-muted-foreground">{selected.billing}</p>
                ) : null}
                {subscriptionSignIn ? (
                  <div className="mt-4">
                    {oauth ? (
                      <div className="rounded-lg border border-border px-3.5 py-3">
                        {oauth.mode === "auth-url" ? (
                          <>
                            <p className="text-sm text-muted-foreground">
                              <Trans>
                                Finish signing in at{" "}
                                <a
                                  href={oauth.verificationUri}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="text-foreground underline"
                                >
                                  {new URL(oauth.verificationUri).hostname}
                                </a>
                                . The final page may not load; paste its URL or code here.
                              </Trans>
                            </p>
                            <div className="mt-3 flex items-center gap-2">
                              <Input
                                value={pasteCode}
                                onChange={(e) => setPasteCode(e.target.value)}
                                aria-label={t`Authorization code or callback URL`}
                                autoComplete="off"
                                spellCheck={false}
                                placeholder="http://localhost:53692/callback?code=…"
                              />
                              <Button
                                disabled={!pasteCode.trim()}
                                onClick={() => void submitOAuthCode()}
                              >
                                <Trans>Submit</Trans>
                              </Button>
                            </div>
                            <p className="mt-2 text-sm text-muted-foreground">
                              <Trans>Waiting for sign-in…</Trans>
                            </p>
                          </>
                        ) : (
                          <>
                            <p className="text-sm text-muted-foreground">
                              <Trans>
                                Enter this code at{" "}
                                <a
                                  href={oauth.verificationUri}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="text-foreground underline"
                                >
                                  {oauth.verificationUri.replace(/^https:\/\//, "")}
                                </a>
                              </Trans>
                            </p>
                            <p className="mt-2 font-mono text-[22px] tracking-[0.2em] text-foreground">
                              {oauth.userCode}
                            </p>
                            <p className="mt-2 text-sm text-muted-foreground">
                              <Trans>Waiting for sign-in…</Trans>
                            </p>
                          </>
                        )}
                      </div>
                    ) : (
                      <Button
                        disabled={oauthPending || savingModel}
                        onClick={() => beginSelectedSubscriptionSignIn()}
                      >
                        {oauthPending ? <Trans>Starting…</Trans> : signInLabel}
                      </Button>
                    )}
                  </div>
                ) : null}
                {acceptsKey ? (
                  isOpenAiCompatible ? (
                    <details className="mt-4 text-sm text-muted-foreground">
                      <summary className="w-fit cursor-pointer select-none">
                        <Trans>API key</Trans>
                      </summary>
                      <Input
                        aria-label={t`API key`}
                        value={apiKey}
                        onChange={(e) => updateApiKey(e.target.value)}
                        placeholder={t`Optional`}
                        type="password"
                        autoComplete="new-password"
                        className="mt-2"
                      />
                    </details>
                  ) : (
                    <label
                      htmlFor={`${fieldId}-api-key`}
                      className="mt-4 block text-sm font-medium text-foreground"
                    >
                      {subscriptionSignIn ? (
                        <Trans>Or paste an API key</Trans>
                      ) : (
                        <Trans>API key</Trans>
                      )}
                      <Input
                        id={`${fieldId}-api-key`}
                        value={apiKey}
                        onChange={(e) => updateApiKey(e.target.value)}
                        placeholder="sk-…"
                        type="password"
                        autoComplete="new-password"
                        className="mt-2"
                      />
                    </label>
                  )
                ) : null}
                {notice ? <p className="mt-3 text-sm text-success">{notice}</p> : null}
                {error ? (
                  <p role="alert" className="mt-3 text-sm text-destructive">
                    {error}
                  </p>
                ) : null}
                <div className="mt-6 flex gap-3">
                  <Button disabled={!canSaveModel || savingModel} onClick={() => void saveModel()}>
                    <Trans>Continue</Trans>
                  </Button>
                </div>
              </>
            ) : (
              <Button className="mt-6" disabled>
                <Trans>Continue</Trans>
              </Button>
            )}
          </div>
        ) : null}
        {step === "integrations" ? (
          <IntegrationSetup
            serverSetup
            initialState={integrationSetup}
            onDone={() => setStep("bot")}
            onServerConnected={(id) =>
              setIntegrationServers((current) => [...new Set([...current, id])])
            }
          />
        ) : null}
        {step === "bot" ? (
          <div>
            {error ? (
              <div>
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
                <Button className="mt-4" onClick={() => void createFirstBot()}>
                  <Trans>Try again</Trans>
                </Button>
              </div>
            ) : (
              <p className="text-muted-foreground">
                <Trans>Opening chat…</Trans>
              </p>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}
