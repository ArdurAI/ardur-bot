/**
 * The host names the built web app answers to. The server's own web address counts, so that a
 * proxy in front of it works without naming the host a second time in `ARDURBOT_HOST`.
 */
export function ownHosts(host: string, webOrigin: string | undefined): string[] {
  if (!webOrigin || !URL.canParse(webOrigin)) return [host];
  return [...new Set([host, new URL(webOrigin).hostname])];
}

/** Other websites must not show the app inside their own page, where a click can be misled. */
export const PAGE_HEADERS = {
  "Content-Security-Policy": "frame-ancestors 'self'",
  "X-Content-Type-Options": "nosniff",
};
