import type {
  AccountProfileInput,
  AccountSession,
  LocalDevice,
  AccountSettings as Settings,
} from "@ardurbot/contracts";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  Button,
  Switch,
} from "@ardurbot/ui-web";
import { copyText } from "@ardurbot/ui-web/lib/copy-text";
import { useLingui } from "@lingui/react/macro";
import { ORPCError } from "@orpc/client";
import { useEffect, useState } from "react";
import { SettingsAlert, SettingsGroup, SettingsRow } from "../../components/SettingsRow";
import { authClient } from "../../lib/auth";
import { rpc } from "../../lib/rpc";
import type { SettingsPageProps } from "../settings-types";
import { AccountMore } from "./AccountMore";
import { AccountProfile } from "./AccountProfile";
import { AccountSignIn } from "./AccountSignIn";
import { ActiveSessionsTable, LocalDevicesTable } from "./AccountTables";

export function AccountSettings({
  onProfileSaved,
  onAvatarStyleChange,
  onBusyChange,
  email,
  messagingEnabled,
  onOpenMessaging,
  isDeploymentOwner,
}: Partial<SettingsPageProps> & {
  onProfileSaved?: (profile: AccountProfileInput) => void;
} = {}) {
  const { t } = useLingui();
  const [account, setAccount] = useState<Settings | null>(null);
  const [devices, setDevices] = useState<LocalDevice[]>([]);
  const [sessions, setSessions] = useState<AccountSession[]>([]);
  const [currentRegistrationId, setRegistrationId] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [profileBusy, setProfileBusy] = useState(false);
  const [passwordBusy, setPasswordBusy] = useState(false);
  const [error, setError] = useState("");
  const [sessionError, setSessionError] = useState<"sign-in" | "load" | null>(null);
  const [devicesError, setDevicesError] = useState(false);
  const [confirmLogout, setConfirmLogout] = useState(false);
  const [copied, setCopied] = useState(false);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    onBusyChange?.(busy || profileBusy || passwordBusy);
    return () => onBusyChange?.(false);
  }, [busy, profileBusy, passwordBusy, onBusyChange]);

  useEffect(() => {
    if (busy) return;
    let active = true;
    const timer = setInterval(() => {
      if (document.visibilityState === "hidden") return;
      void rpc.account
        .localDevices()
        .then((rows) => {
          if (active) {
            setDevices(rows);
            setDevicesError(false);
          }
        })
        .catch(() => {
          if (active) setDevicesError(true);
        });
    }, 5000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [busy]);

  useEffect(() => {
    let active = true;
    void rpc.account
      .get()
      .then((result) => {
        if (active) {
          setAccount(result);
          setError("");
        }
      })
      .catch(() => {
        if (active) setError(t`Could not load account settings. Try again.`);
      });
    void rpc.account
      .sessions()
      .then((result) => {
        if (active) {
          setSessions(result);
          setSessionError(null);
        }
      })
      .catch((error: unknown) => {
        if (active)
          setSessionError(
            error instanceof ORPCError &&
              (error.code === "FORBIDDEN" || error.code === "UNAUTHORIZED")
              ? "sign-in"
              : "load",
          );
      });
    void rpc.account
      .localDevices()
      .then((result) => {
        if (active) {
          setDevices(result);
          setDevicesError(false);
        }
      })
      .catch(() => {
        if (active) setDevicesError(true);
      });
    void window.ardurbotDesktop?.host
      ?.state()
      .then((state) => {
        if (active) setRegistrationId(state.configured ? state.registrationId : undefined);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [reload, t]);

  async function perform(action: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await action();
    } catch {
      setError(t`Could not update account settings. Try again.`);
    } finally {
      setBusy(false);
    }
  }
  // Copying saves nothing, so the settings window can still be closed meanwhile.
  async function copySpaceId(spaceId: string) {
    setError("");
    try {
      await copyText(spaceId);
      setCopied(true);
    } catch {
      setError(t`Could not update account settings. Try again.`);
    }
  }
  async function revoke(session: AccountSession) {
    await rpc.account.revokeSession({ id: session.id });
    if (session.current) {
      await authClient.signOut();
      window.location.assign("/sign-in");
      return;
    }
    setSessions((rows) => rows.filter((row) => row.id !== session.id));
  }
  async function disconnect(device: LocalDevice) {
    await rpc.account.disconnectDevice({ id: device.id, kind: device.kind });
    setDevices((rows) => rows.filter((row) => row.kind !== device.kind || row.id !== device.id));
    if (
      device.kind === "host" &&
      currentRegistrationId &&
      device.registrationId === currentRegistrationId
    )
      await window.ardurbotDesktop?.host?.clear();
    setAccount(await rpc.account.get());
  }
  return (
    <div className="space-y-8" data-testid="account-settings" aria-busy={busy}>
      {error ? (
        <SettingsAlert>
          {error}{" "}
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() => setReload((value) => value + 1)}
          >{t`Retry`}</Button>
        </SettingsAlert>
      ) : null}

      {account ? (
        <AccountProfile
          key={account.spaceId}
          account={account}
          onBusyChange={setProfileBusy}
          onSaved={async (profile) => {
            await onAvatarStyleChange?.(profile.avatarStyle);
            authClient.$store.notify("$sessionSignal");
            onProfileSaved?.(profile);
          }}
        />
      ) : !error ? (
        <p
          role="status"
          className="text-sm text-muted-foreground"
        >{t`Loading account settings…`}</p>
      ) : null}

      <SettingsGroup label={t`Sign-in and security`}>
        <AccountSignIn
          email={email}
          onBusyChange={setPasswordBusy}
          onChanged={() => setReload((value) => value + 1)}
        />
        {account ? (
          <>
            <SettingsRow label={t`Log out of all devices`}>
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => setConfirmLogout(true)}
              >{t`Log out`}</Button>
            </SettingsRow>
            <SettingsRow
              label={t`Space ID`}
              content={<code className="block break-all pt-2 text-sm">{account.spaceId}</code>}
            >
              <Button
                variant="ghost"
                aria-label={t`Copy Space ID`}
                onClick={() => void copySpaceId(account.spaceId)}
              >
                {copied ? t`Copied` : t`Copy`}
              </Button>
            </SettingsRow>
          </>
        ) : null}
      </SettingsGroup>

      <SettingsGroup label={t`Devices and sessions`}>
        {account ? (
          <SettingsRow
            label={t`Require trusted devices`}
            description={t`Verify each new device before it can connect to your computer remotely`}
            content={
              !account.desktopAvailable ? (
                <p className="mt-2 text-sm text-muted-foreground">{t`Connect a desktop app to approve new devices.`}</p>
              ) : null
            }
          >
            <Switch
              id="account-trusted-devices"
              aria-label={t`Require trusted devices`}
              checked={account.requireTrustedDevices}
              disabled={
                busy ||
                !account.canManageDevices ||
                (!account.desktopAvailable && !account.requireTrustedDevices)
              }
              onCheckedChange={(required) =>
                void perform(async () => {
                  const result = await rpc.account.setTrustedDevices({ required });
                  setAccount({ ...account, requireTrustedDevices: result.required });
                })
              }
            />
          </SettingsRow>
        ) : null}
        <SettingsRow
          label={t`Local devices`}
          description={t`Computers that can run tasks with access to local files, computer use, browser use, and local MCPs`}
          content={
            devicesError ? (
              <p role="alert" className="text-sm text-destructive">
                {t`Could not load devices.`}{" "}
                <Button
                  variant="ghost"
                  onClick={() => setReload((value) => value + 1)}
                >{t`Retry`}</Button>
              </p>
            ) : (
              <LocalDevicesTable
                devices={devices}
                currentRegistrationId={currentRegistrationId}
                canManage={account?.canManageDevices ?? false}
                busy={busy}
                onApprove={(id) =>
                  void perform(async () => {
                    await rpc.account.approveDevice({ id });
                    setDevices(await rpc.account.localDevices());
                  })
                }
                onDisconnect={(device) => void perform(() => disconnect(device))}
              />
            )
          }
        >
          {null}
        </SettingsRow>
        <SettingsRow
          label={t`Active sessions`}
          content={
            sessionError === "load" ? (
              <p role="alert" className="text-sm text-destructive">
                {t`Could not load sessions.`}{" "}
                <Button
                  variant="ghost"
                  onClick={() => setReload((value) => value + 1)}
                >{t`Retry`}</Button>
              </p>
            ) : sessionError ? (
              <p role="alert" className="text-sm text-destructive">
                {t`Sign in again to manage sessions.`}{" "}
                <Button
                  variant="ghost"
                  onClick={() =>
                    void perform(async () => {
                      const { error } = await authClient.signOut();
                      if (error) throw error;
                      window.location.assign("/sign-in");
                    })
                  }
                >{t`Sign in`}</Button>
              </p>
            ) : (
              <ActiveSessionsTable
                sessions={sessions}
                busy={busy}
                onRevoke={(session) => void perform(() => revoke(session))}
              />
            )
          }
        >
          {null}
        </SettingsRow>
      </SettingsGroup>

      <AccountMore
        messagingEnabled={messagingEnabled}
        onOpenMessaging={onOpenMessaging}
        isDeploymentOwner={isDeploymentOwner}
      />
      <AlertDialog
        open={confirmLogout}
        onOpenChange={(open) => {
          if (!busy) setConfirmLogout(open);
        }}
      >
        <AlertDialogContent>
          <AlertDialogTitle>{t`Log out of all devices`}</AlertDialogTitle>
          <AlertDialogDescription>{t`This signs out every other session and keeps this one signed in.`}</AlertDialogDescription>
          <div className="flex justify-end gap-2">
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() => setConfirmLogout(false)}
            >{t`Cancel`}</Button>
            <Button
              disabled={busy}
              onClick={() =>
                void perform(async () => {
                  await rpc.account.revokeOtherSessions();
                  setSessions((rows) => rows.filter((row) => row.current));
                  setConfirmLogout(false);
                })
              }
            >{t`Log out`}</Button>
          </div>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
export default AccountSettings;
