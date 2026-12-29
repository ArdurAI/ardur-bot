/** Shown as a plain "@". The Slack library turns "@word" into a mention, also when nobody has that name. */
const PLAIN_AT = "@\u2060";

const BROADCASTS = new Set(["channel", "here", "everyone", "group"]);

/**
 * Slack notifies a whole channel or group for these codes. A bot may only be repeating what
 * somebody wrote, so they are posted as plain words. A mention of one person stays.
 */
export function withoutSlackBroadcasts(body: string): string {
  return (
    body
      .replace(
        /<!subteam\^[^>|]*(?:\|@?([^>]*))?>/gi,
        (_code, name?: string) => `${PLAIN_AT}${name || "group"}`,
      )
      // Compared by its letters only, so a space or an invisible character does not hide the word.
      .replace(/<[!@]([^<>|]*)(?:\|[^<>]*)?>/g, (code, name: string) => {
        const word = name.replace(/[^a-z]/gi, "").toLowerCase();
        return BROADCASTS.has(word) ? PLAIN_AT + word : code;
      })
      .replace(/(?<![<\w])@(channel|here|everyone)\b/gi, `${PLAIN_AT}$1`)
  );
}
