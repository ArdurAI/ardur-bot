let shared = false;

/**
 * For the host service only. The app ends it together with its process group, so the tools it
 * starts have to stay in that group.
 */
export function keepToolsInThisGroup(): void {
  shared = true;
}

/** Whether a tool leads a process group of its own, so that stopping it ends what it started. */
export function toolLeadsGroup(): boolean {
  return process.platform !== "win32" && !shared;
}
