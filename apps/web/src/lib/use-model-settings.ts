import type { Me, ModelCatalogEntry, ModelCredential } from "@ardurbot/contracts";
import { refusedByServer } from "@ardurbot/core";
import { useEffect, useState } from "react";
import { rpc } from "./rpc";

export type ModelSettings = {
  me: Pick<Me, "defaultProvider" | "defaultModel"> & Partial<Pick<Me, "needsModel">>;
  catalog: ModelCatalogEntry[];
  credentials: ModelCredential[];
};

const READ_AGAIN_MS = 5_000;

/** Shell owns this cache; changing the active bot does not reload account data. */
export function useModelSettings(spaceId?: string, settingsOpen = false, enabled = true) {
  const [cached, setCached] = useState<{ spaceId?: string; settings: ModelSettings } | null>(null);
  useEffect(() => {
    if (!enabled || settingsOpen) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = () => {
      void Promise.all([rpc.me(), rpc.models.list(), rpc.models.credentials()])
        .then(([me, catalog, credentials]) => {
          if (!cancelled) setCached({ spaceId, settings: { me, catalog, credentials } });
        })
        .catch((error) => {
          if (cancelled) return;
          setCached(null);
          // Without this data the chat cannot show its model, so a lost answer is asked for again.
          if (!refusedByServer(error)) readLater();
        });
    };
    const readLater = () => {
      timer = setTimeout(
        () => (document.visibilityState === "visible" ? read() : readLater()),
        READ_AGAIN_MS,
      );
    };
    read();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [spaceId, settingsOpen, enabled]);
  return cached?.spaceId === spaceId ? (cached?.settings ?? null) : null;
}
