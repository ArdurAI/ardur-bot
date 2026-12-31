let lost = false;
let draw: (() => void) | undefined;

/** Whether the last request did not reach the server, so a page need not find out itself. */
export const serverLost = () => lost;
export function noteServer(answered: boolean) {
  if (lost !== answered) return;
  lost = !answered;
  announce();
}

/** Also called by whoever waits for the server or stops waiting. */
export const announce = () => draw?.();
/** For the one line that says so on the page. */
export const watchServer = (next: () => void) => {
  draw = next;
  return () => {
    draw = undefined;
  };
};
