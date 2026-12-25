/**
 * Read an endpoint response with a hard size cap. `res.json()` /
 * `res.text()` buffer the whole body: a broken or hostile
 * OpenAI-compatible endpoint could stream hundreds of MB inside the
 * timeout window and OOM the local server. Past the cap we stop
 * reading and cancel the stream; callers treat truncated JSON as
 * unparseable, which is the honest outcome.
 */
export const MAX_ENDPOINT_BODY_BYTES = 2_000_000;

export async function readCappedText(
  res: Response,
  maxBytes: number = MAX_ENDPOINT_BODY_BYTES,
): Promise<{ text: string; truncated: boolean }> {
  if (!res.body) {
    const text = await res.text();
    return { text: text.slice(0, maxBytes), truncated: text.length > maxBytes };
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return { text, truncated: true };
    }
    text += decoder.decode(value, { stream: true });
  }
  text += decoder.decode();
  return { text, truncated: false };
}

export async function readCappedJson(
  res: Response,
  maxBytes: number = MAX_ENDPOINT_BODY_BYTES,
): Promise<unknown> {
  const { text, truncated } = await readCappedText(res, maxBytes);
  if (truncated) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}
