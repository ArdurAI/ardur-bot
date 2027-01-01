import { useFocusEffect } from "expo-router";
import { useCallback, useRef, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { rpc } from "../lib/api";
import { mobileTokens } from "../lib/appearance";
import { loadDeviceVoiceEnabled, saveDeviceVoiceEnabled } from "../lib/device-voice";
import { useI18n } from "../lib/i18n";
import { native, useThemedStyles } from "../lib/native";
import { errorMessage } from "../lib/rpc-error";
import { speakText } from "../lib/voice";

type VoiceCatalogEntry = {
  id: string;
  name: string;
  description: string;
  transcribe: boolean;
};
type VoiceCredential = {
  id: string;
  provider: string;
  voiceId: string;
};
type VoiceStatus = {
  configured: boolean;
  ready: boolean;
  provider: string | null;
  voiceId: string;
};
type VoiceInfo = { id: string; label: string; description?: string };

export default function VoiceSettings() {
  const styles = useThemedStyles(createVoiceStyles);
  const { t } = useI18n();
  const [catalog, setCatalog] = useState<VoiceCatalogEntry[]>([]);
  const [credentials, setCredentials] = useState<VoiceCredential[]>([]);
  const [status, setStatus] = useState<VoiceStatus | null>(null);
  const [voices, setVoices] = useState<VoiceInfo[]>([]);
  const [provider, setProvider] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [voiceId, setVoiceId] = useState("");
  const [deviceVoice, setDeviceVoice] = useState(false);
  const [deviceVoiceReady, setDeviceVoiceReady] = useState(false);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [unread, setUnread] = useState(false);
  const [pending, setPending] = useState<
    "connect" | "disconnect" | "voice" | "test" | "device-voice" | null
  >(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const deviceVoiceRevision = useRef(0);
  const deviceVoiceSaveInFlight = useRef(false);
  const loadRevision = useRef(0);

  const load = useCallback(async (nextProvider?: string) => {
    const revision = ++loadRevision.current;
    if (nextProvider) setLoading(false);
    const [nextCatalog, nextCredentials, nextStatus] = await Promise.all([
      rpc<VoiceCatalogEntry[]>("voice/catalog"),
      rpc<VoiceCredential[]>("voice/credentials"),
      rpc<VoiceStatus>("voice/status"),
    ]);
    if (revision !== loadRevision.current) return;
    const selected = nextProvider || nextStatus.provider || nextCatalog[0]?.id || "";
    setCatalog(nextCatalog);
    setCredentials(nextCredentials);
    setStatus(nextStatus);
    setProvider(selected);
    const cred = nextCredentials.find((entry) => entry.provider === selected);
    setVoiceId(cred?.voiceId ?? "");
    setVoices([]);
    if (cred) {
      const list = await rpc<VoiceInfo[]>("voice/voices", { provider: selected });
      if (revision !== loadRevision.current) return;
      setVoices(list);
    }
    setUnread(false);
  }, []);

  /** Reads the settings after a saved change. A failed read is not a failed change. */
  async function readAgain(nextProvider?: string) {
    const request = load(nextProvider);
    const revision = loadRevision.current;
    try {
      await request;
    } catch (err) {
      if (revision === loadRevision.current)
        setError(errorMessage(err, t("Could not load voice settings")));
    }
  }

  useFocusEffect(
    useCallback(() => {
      setLoading(true);
      setUnread(false);
      setError(null);
      const revision = ++deviceVoiceRevision.current;
      void loadDeviceVoiceEnabled()
        .then((value) => {
          if (deviceVoiceSaveInFlight.current) return;
          if (deviceVoiceRevision.current !== revision) return;
          setDeviceVoice(value);
          setDeviceVoiceReady(true);
        })
        .catch((err: unknown) => {
          if (deviceVoiceSaveInFlight.current) return;
          if (deviceVoiceRevision.current !== revision) return;
          setDeviceVoiceReady(true);
          setError(errorMessage(err, t("Could not load voice settings")));
        });
      const request = load();
      const current = loadRevision.current;
      void request
        .catch((err: unknown) => {
          if (current !== loadRevision.current) return;
          setUnread(true);
          setError(errorMessage(err, t("Could not load voice settings")));
        })
        .finally(() => {
          if (current === loadRevision.current) setLoading(false);
        });
      return () => {
        deviceVoiceRevision.current++;
        loadRevision.current++;
      };
    }, [attempt, load, t]),
  );

  async function toggleDeviceVoice() {
    if (pending !== null || !deviceVoiceReady) return;
    const next = !deviceVoice;
    deviceVoiceSaveInFlight.current = true;
    deviceVoiceRevision.current++;
    setDeviceVoice(next);
    setPending("device-voice");
    setError(null);
    try {
      await saveDeviceVoiceEnabled(next);
    } catch {
      setDeviceVoice(!next);
      setError(t("Could not save that preference"));
    } finally {
      deviceVoiceSaveInFlight.current = false;
      deviceVoiceRevision.current++;
      setPending(null);
    }
  }

  const selected = catalog.find((entry) => entry.id === provider);
  const credential = credentials.find((entry) => entry.provider === provider);

  async function connect() {
    if (!selected || apiKey.trim().length < 8) return;
    setPending("connect");
    setError(null);
    try {
      await rpc("voice/connect", {
        provider: selected.id,
        apiKey: apiKey.trim(),
        voiceId: voiceId || undefined,
      });
      setApiKey("");
      await readAgain(selected.id);
      setNotice(t("Connected {name}.", { name: selected.name }));
    } catch (err) {
      setError(errorMessage(err, t("Could not connect")));
    } finally {
      setPending(null);
    }
  }

  async function disconnect() {
    if (!credential) return;
    setPending("disconnect");
    setError(null);
    setNotice(null);
    try {
      await rpc("voice/disconnect", { provider: credential.provider });
      setApiKey("");
      await readAgain(credential.provider);
    } catch (err) {
      setError(errorMessage(err, t("Could not disconnect")));
    } finally {
      setPending(null);
    }
  }

  async function chooseVoice(nextVoiceId: string) {
    const previous = voiceId;
    setVoiceId(nextVoiceId);
    setPending("voice");
    setError(null);
    try {
      await rpc("voice/setVoice", { voiceId: nextVoiceId, provider: selected?.id });
      await readAgain(selected?.id);
    } catch (err) {
      setVoiceId(previous);
      setError(errorMessage(err, t("Could not save that voice")));
    } finally {
      setPending(null);
    }
  }

  async function testVoice() {
    setPending("test");
    setError(null);
    try {
      const ready = await speakText(t("Hi, this is how I'll sound when I read replies out loud."));
      if (!ready) {
        throw new Error(t("Connect a voice provider first."));
      }
    } catch (err) {
      setError(errorMessage(err, t("Could not play a sample")));
    } finally {
      setPending(null);
    }
  }

  return (
    <SafeAreaView edges={["bottom"]} style={styles.screen}>
      <ScrollView contentContainerStyle={styles.content}>
        {loading ? <ActivityIndicator color={native.secondaryLabel} /> : null}
        {error ? <Text style={styles.error}>{error}</Text> : null}
        {error && unread ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => setAttempt((count) => count + 1)}
            style={styles.retry}
          >
            <Text style={styles.retryLabel}>{t("Retry")}</Text>
          </Pressable>
        ) : null}
        {notice ? <Text style={styles.notice}>{notice}</Text> : null}
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ selected: deviceVoice }}
          disabled={pending !== null || !deviceVoiceReady}
          onPress={() => void toggleDeviceVoice()}
          style={[
            styles.card,
            deviceVoice && styles.cardActive,
            (pending !== null || !deviceVoiceReady) && styles.disabled,
          ]}
        >
          <Text style={styles.cardTitle}>{t("This device")}</Text>
          <Text style={styles.cardMeta}>
            {deviceVoice
              ? t("On · Free, works offline")
              : t("Your phone's built-in voice. Free, no account needed")}
          </Text>
        </Pressable>
        {catalog.map((entry) => {
          const connected = credentials.some((cred) => cred.provider === entry.id);
          return (
            <Pressable
              key={entry.id}
              accessibilityRole="button"
              accessibilityState={{ selected: provider === entry.id }}
              disabled={pending !== null}
              onPress={() => {
                setUnread(false);
                setError(null);
                if (provider !== entry.id) {
                  setVoices([]);
                  setVoiceId("");
                  setApiKey("");
                }
                setProvider(entry.id);
                setPending("voice");
                void load(entry.id)
                  .catch((err: unknown) =>
                    setError(errorMessage(err, t("Could not load voice settings"))),
                  )
                  .finally(() => setPending(null));
              }}
              style={[
                styles.card,
                provider === entry.id && styles.cardActive,
                pending !== null && styles.disabled,
              ]}
            >
              <Text style={styles.cardTitle}>{entry.name}</Text>
              <Text style={styles.cardMeta}>
                {connected
                  ? t("Connected")
                  : entry.transcribe
                    ? t("Speak + transcribe")
                    : t("Speak only")}
              </Text>
            </Pressable>
          );
        })}
        {selected ? (
          <>
            <TextInput
              accessibilityLabel={t("API key")}
              autoCapitalize="none"
              autoComplete="off"
              autoCorrect={false}
              importantForAutofill="no"
              value={apiKey}
              onChangeText={setApiKey}
              placeholder={credential ? t("Paste a replacement key") : t("Paste your API key")}
              placeholderTextColor={native.tertiaryLabel}
              secureTextEntry
              style={styles.input}
              textContentType="none"
            />
            <Pressable
              accessibilityRole="button"
              disabled={pending !== null || apiKey.trim().length < 8}
              onPress={() => void connect()}
              style={[
                styles.button,
                (pending !== null || apiKey.trim().length < 8) && styles.disabled,
              ]}
            >
              <Text style={styles.buttonLabel}>{credential ? t("Replace key") : t("Connect")}</Text>
            </Pressable>
            {credential ? (
              <Pressable
                accessibilityRole="button"
                disabled={pending !== null}
                onPress={() => void disconnect()}
                style={[styles.secondary, pending !== null && styles.disabled]}
              >
                <Text style={styles.secondaryLabel}>
                  {pending === "disconnect" ? t("Disconnecting…") : t("Disconnect")}
                </Text>
              </Pressable>
            ) : null}
            {voices.length ? (
              <View style={styles.voices}>
                {voices.map((voice) => (
                  <Pressable
                    key={voice.id}
                    accessibilityRole="button"
                    accessibilityState={{ selected: voiceId === voice.id }}
                    disabled={pending !== null}
                    onPress={() => void chooseVoice(voice.id)}
                    style={[styles.voiceRow, pending !== null && styles.disabled]}
                  >
                    <Text style={styles.voiceLabel}>{voice.label}</Text>
                    {voiceId === voice.id ? <Text style={styles.check}>✓</Text> : null}
                  </Pressable>
                ))}
              </View>
            ) : null}
          </>
        ) : null}
        {deviceVoice || (status?.ready && status.provider === provider) ? (
          <Pressable
            accessibilityRole="button"
            disabled={pending !== null}
            onPress={() => void testVoice()}
            style={styles.secondary}
          >
            <Text style={styles.secondaryLabel}>{t("Hear a sample")}</Text>
          </Pressable>
        ) : null}
      </ScrollView>
    </SafeAreaView>
  );
}

function createVoiceStyles() {
  const tokens = mobileTokens();
  return StyleSheet.create({
    retry: { alignSelf: "flex-start", minHeight: 44, justifyContent: "center" },
    retryLabel: { color: native.label, fontSize: 15, fontWeight: "600" },
    screen: { flex: 1, backgroundColor: native.page },
    content: { padding: 20, gap: 10 },
    error: { color: tokens.destructive, marginBottom: 8 },
    notice: { color: tokens.success, marginBottom: 8 },
    card: {
      borderRadius: 14,
      borderWidth: 1,
      borderColor: tokens.border,
      padding: 14,
      backgroundColor: tokens.card,
    },
    cardActive: { borderColor: tokens.ring, backgroundColor: tokens.muted },
    cardTitle: { color: native.label, fontSize: 16 },
    cardMeta: { color: native.tertiaryLabel, marginTop: 4, fontSize: 12 },
    input: {
      marginTop: 8,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: tokens.border,
      color: native.label,
      paddingHorizontal: 14,
      paddingVertical: 12,
    },
    button: {
      marginTop: 8,
      backgroundColor: tokens.primary,
      borderRadius: 12,
      paddingVertical: 12,
      alignItems: "center",
    },
    disabled: { opacity: 0.4 },
    buttonLabel: { color: tokens.primaryForeground, fontWeight: "600" },
    voices: { marginTop: 12, borderRadius: 12, borderWidth: 1, borderColor: tokens.border },
    voiceRow: {
      flexDirection: "row",
      justifyContent: "space-between",
      paddingHorizontal: 14,
      paddingVertical: 12,
      borderBottomWidth: 1,
      borderBottomColor: tokens.border,
    },
    voiceLabel: { color: native.label },
    check: { color: tokens.success },
    secondary: { marginTop: 16, alignItems: "center" },
    secondaryLabel: { color: native.secondaryLabel, fontSize: 15 },
  });
}
