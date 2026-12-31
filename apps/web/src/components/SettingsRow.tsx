import type { ReactNode } from "react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

export function matchesSetting(label: string, query: string) {
  return label
    .normalize("NFKC")
    .toLocaleLowerCase()
    .includes(query.trim().normalize("NFKC").toLocaleLowerCase());
}

const Context = createContext({
  query: "",
  sectionLabel: "",
  targetLabel: null as string | null,
  register:
    (_id: string, _label: string): (() => void) =>
    () =>
      undefined,
});

export function useSettingsSearch() {
  const [query, setQuery] = useState("");
  const [labels, setLabels] = useState<Record<string, string>>({});
  const register = useCallback((id: string, label: string) => {
    setLabels((value) => ({ ...value, [id]: label }));
    return () =>
      setLabels((value) => {
        const next = { ...value };
        delete next[id];
        return next;
      });
  }, []);
  return {
    query,
    setQuery,
    register,
    rowMatch: Object.values(labels).some((label) => matchesSetting(label, query)),
  };
}

export function SettingsSearchProvider({
  query,
  targetLabel = null,
  sectionLabel,
  register,
  children,
}: {
  query: string;
  targetLabel?: string | null;
  sectionLabel: string;
  register: (id: string, label: string) => () => void;
  children: ReactNode;
}) {
  const value = useMemo(
    () => ({ query, targetLabel, sectionLabel, register }),
    [query, targetLabel, sectionLabel, register],
  );
  return <Context value={value}>{children}</Context>;
}

/** Row labels are both the accessible group name and the open page's search index. */
export function SettingsRow({
  label,
  description,
  children,
  content,
}: {
  label: string;
  description?: string;
  children: ReactNode;
  content?: ReactNode;
}) {
  const id = useId();
  const { query, targetLabel, sectionLabel, register } = useContext(Context);
  const row = useRef<HTMLFieldSetElement>(null);
  useEffect(() => {
    if (targetLabel !== label) return;
    row.current?.scrollIntoView?.({ block: "center" });
    row.current
      ?.querySelector<HTMLElement>('input:not([aria-hidden="true"]), button, select, textarea')
      ?.focus();
  }, [label, targetLabel]);
  useEffect(() => register(id, label), [id, label, register]);
  const visible = matchesSetting(label, query) || matchesSetting(sectionLabel, query);
  return (
    <fieldset
      ref={row}
      aria-labelledby={id}
      hidden={!visible}
      data-settings-row={label}
      className="min-w-0 p-0 border-b border-border last:border-b-0"
    >
      {/* In a narrow window a wide control moves below its label instead of covering it. */}
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-4">
        <div className="min-w-0 flex-[1_1_9rem]">
          <div id={id} className="text-sm font-medium">
            {label}
          </div>
          {description ? <p className="mt-1 text-xs text-muted-foreground">{description}</p> : null}
        </div>
        <div className="flex max-w-full shrink-0 flex-wrap items-center gap-2">{children}</div>
      </div>
      {content ? <div className="pb-4">{content}</div> : null}
    </fieldset>
  );
}

export function SettingsGroup({
  label,
  children,
}: {
  label: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section data-settings-group className="mb-6 last:mb-0">
      <h3 className="px-2 pb-1 font-mono text-[11px] uppercase tracking-[0.1em] text-muted-foreground">
        {label}
      </h3>
      <div className="rounded-xl border border-border bg-card px-4">{children}</div>
    </section>
  );
}

/**
 * What went wrong with a change on a settings page. The pages are long, so it stays in view when
 * the change was made far away from it. The offsets cover the padding of the pane it is in, which is
 * the settings pane unless it is said.
 */
export function SettingsAlert({
  children,
  offsets = "-top-2 -bottom-6",
}: {
  children: ReactNode;
  offsets?: string;
}) {
  return (
    <div
      role="alert"
      className={`sticky ${offsets} z-10 bg-background py-3 text-sm text-destructive`}
    >
      {children}
    </div>
  );
}
