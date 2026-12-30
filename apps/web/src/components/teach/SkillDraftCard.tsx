import type { SkillPlaybook } from "@ardurbot/contracts";
import { Button, Input, Label, Textarea } from "@ardurbot/ui-web";
import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useId, useState } from "react";
import { actionMessage } from "../../lib/orpc-action-message";
import { rpc } from "../../lib/rpc";

type SkillDraftBlock = {
  kind: "skill_draft";
  skillId: string;
  activeRevision?: number;
  name: string;
  goal: string;
  playbook: SkillPlaybook;
  status: "draft" | "saved";
};

function fieldLabel(id: string, title: React.ReactNode) {
  return (
    <Label htmlFor={id} className="mt-3 mb-1 text-[13px] font-normal text-muted-foreground">
      {title}
    </Label>
  );
}

export function SkillDraftCard({
  block,
  onRefresh,
  onAddRoutine,
}: {
  block: SkillDraftBlock;
  onRefresh: () => Promise<void>;
  onAddRoutine: (name: string, prompt: string) => void;
}) {
  const { t } = useLingui();
  // A chat can hold several drafts, so the fields of each need their own ids.
  const id = useId();
  const [name, setName] = useState(block.name);
  const [playbook, setPlaybook] = useState(block.playbook);
  const [saved, setSaved] = useState(block.status === "saved");
  const [revision, setRevision] = useState(block.activeRevision ?? 1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function editName(next: string) {
    setName(next);
    setSaved(false);
  }

  function editPlaybook(change: Partial<SkillPlaybook>) {
    setPlaybook((current) => ({ ...current, ...change }));
    setSaved(false);
  }

  useEffect(() => {
    setRevision(block.activeRevision ?? 1);
    setName(block.name);
    setPlaybook(block.playbook);
    setSaved(block.status === "saved");
  }, [block.skillId, block.status]);

  async function saveDraft() {
    setBusy(true);
    setError(null);
    try {
      const updated = await rpc.skills.updateDraft({
        skillId: block.skillId,
        name,
        playbook,
        expectedRevision: revision,
      });
      setRevision(updated.activeRevision ?? revision);
      await rpc.skills.save({ skillId: block.skillId, name });
      setSaved(true);
      await onRefresh().catch(() => undefined);
    } catch (saveError) {
      setError(actionMessage(saveError, t`Could not save this skill. Try again.`));
    } finally {
      setBusy(false);
    }
  }

  async function testDraft() {
    setBusy(true);
    setError(null);
    try {
      const updated = await rpc.skills.updateDraft({
        skillId: block.skillId,
        name,
        playbook,
        expectedRevision: revision,
      });
      setRevision(updated.activeRevision ?? revision);
      await rpc.skills.testRun({ skillId: block.skillId });
      await onRefresh().catch(() => undefined);
    } catch (testError) {
      setError(actionMessage(testError, t`Could not start the test. Try again.`));
    } finally {
      setBusy(false);
    }
  }

  const skillName = name || block.name || block.goal.slice(0, 80);

  return (
    <div
      data-testid="skill-draft-card"
      className="w-[min(520px,92%)] rounded-2xl border border-border bg-card px-5 py-4"
    >
      <div className="text-[15px] font-medium text-foreground">
        <Trans>Draft skill</Trans>
      </div>
      <div className="mt-1 text-[13.5px] text-muted-foreground">{block.goal}</div>
      {/* Saving refreshes the card, which would replace text typed in the meantime. */}
      <fieldset disabled={busy} className="contents">
        {fieldLabel(`${id}-name`, <Trans>Name</Trans>)}
        <Input id={`${id}-name`} value={name} onChange={(event) => editName(event.target.value)} />
        {fieldLabel(`${id}-when`, <Trans>When to use</Trans>)}
        <Textarea
          id={`${id}-when`}
          value={playbook.whenToUse}
          onChange={(event) => editPlaybook({ whenToUse: event.target.value })}
          rows={2}
        />
        {fieldLabel(`${id}-inputs`, <Trans>Inputs</Trans>)}
        <Textarea
          id={`${id}-inputs`}
          value={playbook.inputs.join("\n")}
          onChange={(event) => editPlaybook({ inputs: event.target.value.split("\n") })}
          rows={2}
        />
        {fieldLabel(`${id}-steps`, <Trans>Steps</Trans>)}
        <Textarea
          id={`${id}-steps`}
          value={playbook.steps.join("\n")}
          onChange={(event) => editPlaybook({ steps: event.target.value.split("\n") })}
          rows={5}
        />
        {fieldLabel(`${id}-check`, <Trans>How to check</Trans>)}
        <Textarea
          id={`${id}-check`}
          value={playbook.howToCheck}
          onChange={(event) => editPlaybook({ howToCheck: event.target.value })}
          rows={2}
        />
        {fieldLabel(`${id}-return`, <Trans>What to return</Trans>)}
        <Textarea
          id={`${id}-return`}
          value={playbook.whatToReturn}
          onChange={(event) => editPlaybook({ whatToReturn: event.target.value })}
          rows={2}
        />
        {fieldLabel(`${id}-approval`, <Trans>Approval boundaries</Trans>)}
        <Textarea
          id={`${id}-approval`}
          value={playbook.approvalBoundaries}
          onChange={(event) => editPlaybook({ approvalBoundaries: event.target.value })}
          rows={2}
        />
        {fieldLabel(`${id}-failure`, <Trans>Failure handling</Trans>)}
        <Textarea
          id={`${id}-failure`}
          value={playbook.failureHandling}
          onChange={(event) => editPlaybook({ failureHandling: event.target.value })}
          rows={2}
        />
      </fieldset>
      {error ? (
        <div role="alert" className="mt-3 text-[13px] text-destructive">
          {error}
        </div>
      ) : null}
      <div className="mt-4 flex flex-wrap gap-2">
        <Button disabled={busy} onClick={() => void saveDraft()}>
          {saved ? <Trans>Saved</Trans> : busy ? <Trans>Saving…</Trans> : <Trans>Save</Trans>}
        </Button>
        <Button variant="outline" disabled={busy} onClick={() => void testDraft()}>
          <Trans>Test</Trans>
        </Button>
        <Button
          variant="outline"
          disabled={busy}
          onClick={() => onAddRoutine(skillName, `Run ${skillName}.`)}
        >
          <Trans>Add to routine</Trans>
        </Button>
      </div>
    </div>
  );
}
