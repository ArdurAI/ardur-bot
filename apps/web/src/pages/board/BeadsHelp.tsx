import type { BoardProblem } from "@ardurbot/contracts/board";
import { BEADS_VERSION } from "@ardurbot/contracts/board";
import { Trans } from "@lingui/react/macro";

/** What to do when Beads is missing, or is a version that the Board does not work with. */
export function BeadsHelp({ problem }: { problem: BoardProblem }) {
  if (problem.code === "unsupported_version")
    return (
      <p>
        <Trans>
          The Board needs Beads {BEADS_VERSION}. Keep your version if other projects use it: their
          boards may not open with {BEADS_VERSION}.
        </Trans>
      </p>
    );
  if (problem.code !== "not_installed") return null;
  return (
    <>
      <a
        href={`https://github.com/gastownhall/beads/releases/tag/v${BEADS_VERSION}`}
        target="_blank"
        rel="noreferrer"
        className="underline"
      >
        <Trans>Install Beads</Trans>
      </a>
      <pre className="rounded-lg bg-muted p-2">{`npm install -g @beads/bd@${BEADS_VERSION}`}</pre>
    </>
  );
}
