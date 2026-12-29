/** Shown as a plain "@". The Slack library turns "@word" into a mention, also when nobody has that name. */
const PLAIN_AT = "@\u2060";

/**
 * Slack notifies a whole channel or group for these codes. A bot may only be repeating what
 * somebody wrote, so they are posted as plain words. A mention of one person stays.
 */
export function withoutSlackBroadcasts(body: string): string {
  return body
    .replace(/<!(channel|here|everyone)(?:\|[^>]*)?>/gi, `${PLAIN_AT}$1`)
    .replace(
      /<!subteam\^[^>|]*(?:\|@?([^>]*))?>/gi,
      (_code, name?: string) => `${PLAIN_AT}${name || "group"}`,
    )
    .replace(/(?<![<\w])@(channel|here|everyone)\b/gi, `${PLAIN_AT}$1`);
}
