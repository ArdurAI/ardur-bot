import type { AdapterContext, ComputerRef, SandboxProvider } from "@ardurbot/adapter-kit";

type Wanted = "file" | "folder";

/**
 * Why a file tool could not use a path, in words a model can act on. Every kind of computer
 * fails in its own way (a status number, a system error with the owner's folders in it), so
 * this looks at the folder above and says what is really there. Null when nothing explains
 * the failure; the caller then keeps the original error.
 */
export async function fileToolProblem(
  sandbox: Pick<SandboxProvider, "listFiles">,
  computer: ComputerRef,
  /** The path as the computer knows it. */
  storedPath: string,
  /** The path as the bot wrote it. */
  shownPath: string,
  wanted: Wanted,
  context: AdapterContext,
): Promise<{ found: boolean; message: string } | null> {
  if (context.signal.aborted) return null;
  // A path that leads out of the bot's folder was refused; whether it exists is not said.
  if (storedPath.split(/[\\/]/u).includes("..")) return null;
  // A backslash separates folders on one computer and belongs to the name on another.
  if (storedPath.includes("\\")) return null;
  const path = storedPath.replace(/\/+$/u, "");
  const cut = path.lastIndexOf("/");
  const name = path.slice(cut + 1).normalize("NFC");
  // The computer's own folder has nothing above it to look at, and it is always a folder.
  if (!name || name === ".")
    return wanted === "file"
      ? { found: true, message: `${shownPath || "."} is a folder, not a file.` }
      : null;
  const parent = cut > 0 ? path.slice(0, cut) : cut === 0 ? "/" : "";
  // Some computers leave links out of their list and do not follow them.
  const missing = {
    found: false,
    message: `There is no ${wanted} at ${shownPath}. If it is a link, use the path it leads to.`,
  };
  let entries: Awaited<ReturnType<SandboxProvider["listFiles"]>>;
  try {
    entries = await sandbox.listFiles(computer, parent, context);
  } catch {
    // The folder above cannot be listed either: it may be the one that is missing.
    if (!parent || parent === "/") return null;
    return (await fileToolProblem(sandbox, computer, parent, shownPath, "folder", context))
      ? missing
      : null;
  }
  if (entries.some((item) => item.path.includes("\\"))) return null;
  const entry = entries.find(
    (item) => item.path.slice(item.path.lastIndexOf("/") + 1).normalize("NFC") === name,
  );
  if (!entry) return missing;
  const kind: Wanted = entry.kind === "dir" ? "folder" : "file";
  if (kind === wanted) return null;
  return { found: true, message: `${shownPath} is a ${kind}, not a ${wanted}.` };
}
