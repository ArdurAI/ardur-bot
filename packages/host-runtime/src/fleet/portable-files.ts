export const skippedBrowserProfileDirectories = new Set([
  "Cache",
  "Code Cache",
  "GPUCache",
  "GrShaderCache",
  "ShaderCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "Crashpad",
  "GPUPersistentCache",
  // Chromium downloads these again when it needs them. Single files can pass the size limit.
  "component_crx_cache",
  "extensions_crx_cache",
  "WasmTtsEngine",
  "OnDeviceHeadSuggestModel",
  "OptGuideOnDeviceModel",
  "optimization_guide_model_store",
  "screen_ai",
  "WidevineCdm",
]);
export const skippedBrowserProfileFiles = new Set([
  "BrowserMetrics",
  "DevToolsActivePort",
  "SingletonCookie",
  "SingletonLock",
  "SingletonSocket",
  ".parentlock",
  "lock",
]);

/** Excludes transient browser state that is unsafe or wasteful to restore. */
export function shouldSkipPortableWorkspaceFile(relative: string) {
  if (!relative.startsWith(".browser-profiles/")) return false;
  const segments = relative.split("/");
  const name = segments.at(-1) ?? "";
  return (
    segments.some((segment) => skippedBrowserProfileDirectories.has(segment)) ||
    skippedBrowserProfileFiles.has(name)
  );
}

/** The same rule for a folder, so that a walk does not have to enter it. */
export function shouldSkipPortableWorkspaceFolder(relative: string) {
  return shouldSkipPortableWorkspaceFile(`${relative}/placeholder`);
}
