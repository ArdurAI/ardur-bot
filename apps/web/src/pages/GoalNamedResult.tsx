import type { GoalRevisionView } from "@ardurbot/contracts";
import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { rpc } from "../lib/rpc";
import { GroupGoalStrip } from "./GroupPanel";

interface NamedResultProps {
  groupId: string;
  goalId: string;
  revisionId: string;
  fallback?: ReactNode;
}

/**
 * The result a board comment names. Loaded with that link, not the initial shell.
 * A stale or unknown link falls back to the group's live goal strip so the normal
 * goal view is never hidden by a result link that no longer resolves.
 */
export function GoalNamedResult(props: NamedResultProps) {
  // Another link starts anew, so a late answer for the previous result goes nowhere.
  const key = [props.groupId, props.goalId, props.revisionId].join(":");
  return <NamedResult key={key} {...props} />;
}

function NamedResult({ groupId, goalId, revisionId, fallback = null }: NamedResultProps) {
  const [view, setView] = useState<GoalRevisionView | null | undefined>(undefined);
  const asked = useRef(0);
  const answered = useRef(0);
  async function read() {
    const request = ++asked.current;
    const value = await rpc.goals.revision({ groupId, goalId, revisionId });
    // A slow earlier answer must not replace a newer one.
    if (request <= answered.current) return;
    answered.current = request;
    setView(value);
  }
  /** Reads the result after a change. What was asked for before the change is old by now. */
  function readAgain() {
    answered.current = asked.current;
    return read();
  }
  useEffect(() => {
    let live = true;
    const refresh = () =>
      void read().catch(() => {
        // A result that is already on the page stays when one read fails.
        if (live) setView((current) => current ?? null);
      });
    refresh();
    const timer = window.setInterval(refresh, 15_000);
    return () => {
      live = false;
      answered.current = asked.current;
      window.clearInterval(timer);
    };
  }, [groupId, goalId, revisionId]);
  if (view === undefined) return null;
  if (!view?.goal.currentRevision || !view.current) return fallback;
  const shown = view;
  return (
    <GroupGoalStrip
      goal={shown.goal}
      openReview
      recordedResult={!shown.current || shown.goal.status !== "completed"}
      onRefresh={readAgain}
      onStop={async () => {
        const { status } = await rpc.goals.stop({ goalId: shown.goal.id });
        // The goal is stopped, so a failed read is not a failed stop.
        setView((current) => current && { ...current, goal: { ...current.goal, status } });
        await readAgain().catch(() => undefined);
      }}
    />
  );
}
