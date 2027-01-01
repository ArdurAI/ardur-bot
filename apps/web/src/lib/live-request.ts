/** The server sends a sign of life every five seconds. */
const SILENT_MS = 20_000;

/**
 * A request for a connection that stays open. After sleep or a change of network it can be dead
 * without the browser noticing. It ends after twenty silent seconds, so the page connects again.
 */
export async function liveRequest(request: Request, init: RequestInit): Promise<Response> {
  const silence = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const heard = () => {
    clearTimeout(timer);
    timer = setTimeout(
      () => silence.abort(new TypeError("The connection went silent.")),
      SILENT_MS,
    );
  };
  heard();
  try {
    const response = await fetch(request, {
      ...init,
      signal: AbortSignal.any([request.signal, silence.signal]),
    });
    if (!response.body) {
      clearTimeout(timer);
      return response;
    }
    heard();
    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
        transform(chunk, controller) {
          heard();
          controller.enqueue(chunk);
        },
        flush: () => clearTimeout(timer),
      }),
    );
    return new Response(body, response);
  } catch (error) {
    clearTimeout(timer);
    throw error;
  }
}
