/**
 * Copies text, also where the browser withholds its clipboard API: on a server
 * opened over plain http, or when the permission is refused. Rejects when
 * nothing was copied, so the caller can say so.
 */
export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch {
    // Fall through to the older command, which needs no permission.
  }
  const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const field = document.createElement("textarea");
  field.value = text;
  field.readOnly = true;
  field.setAttribute("aria-hidden", "true");
  field.style.cssText = "position:fixed;top:0;left:0;opacity:0;pointer-events:none";
  // An open dialog takes focus back from anything outside it, so copy from inside.
  const dialog = focused?.closest('[role="dialog"],[role="alertdialog"]');
  (dialog ?? document.body).append(field);
  let copied = false;
  try {
    field.focus({ preventScroll: true });
    field.select();
    copied = document.execCommand("copy");
  } finally {
    field.remove();
    focused?.focus({ preventScroll: true });
  }
  if (!copied) throw new Error("The text could not be copied.");
}
