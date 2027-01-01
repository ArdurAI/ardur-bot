import type { BoardProblem } from "@ardurbot/contracts/board";
import { BEADS_VERSION } from "@ardurbot/contracts/board";
import { Trans } from "@lingui/react/macro";

/** What to do when Beads is missing, or is a version that the Board does not work with. */
export function BeadsHelp({ problem }: { problem: BoardProblem }) {
  const missing = problem.code === "not_installed";
  if (!missing && problem.code !== "unsupported_version") return null;
  return (
    <>
      {missing ? null : (
        <p>
          <Trans>
            The Board needs Beads {BEADS_VERSION}. Replace your version only if no other project
            uses it: their boards may not open with {BEADS_VERSION}.
          </Trans>
        </p>
      )}
      <a
        href={`https://github.com/gastownhall/beads/releases/tag/v${BEADS_VERSION}`}
        target="_blank"
        rel="noreferrer"
        className="block w-fit underline"
      >
        <Trans>Install Beads</Trans>
      </a>
      {missing ? (
        <pre className="rounded-lg bg-muted p-2">{`npm install -g @beads/bd@${BEADS_VERSION}`}</pre>
      ) : null}
    </>
  );
}
