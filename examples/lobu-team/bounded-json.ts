const MAX_BYTES = 2 * 1024 * 1024;

/** Read a JSON body of at most 2 MiB; `label` names the source in errors. */
export async function readBoundedJson(
  response: Response,
  label: string
): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error(`${label} returned no response body`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > MAX_BYTES) throw new Error(`${label} response exceeds 2 MiB`);
      chunks.push(next.value);
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Keep the original read failure.
    }
    reader.releaseLock();
  }
  if (size === 0) throw new Error(`${label} returned an empty response`);
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new Error(`${label} returned invalid JSON`);
  }
}
