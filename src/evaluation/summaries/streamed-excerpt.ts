/** Equivalent to excerpt(text.trim(), limit), without retaining the middle of the text. */
export async function streamedExcerpt(
  chunks: AsyncIterable<string>,
  limit: number,
): Promise<string> {
  const first = Math.floor(limit * 0.4);
  const last = limit - first;
  let head = "";
  let tail = "";
  let trimmedTail = "";
  let length = 0;
  let trimmedLength = 0;
  for await (let chunk of chunks) {
    if (!length) chunk = chunk.trimStart();
    head += chunk.slice(0, limit - head.length);
    const nonTrailing = chunk.trimEnd();
    if (nonTrailing) {
      trimmedTail = (tail + nonTrailing.slice(-last)).slice(-last);
      trimmedLength = length + nonTrailing.length;
    }
    tail = (tail + chunk.slice(-last)).slice(-last);
    length += chunk.length;
  }
  return trimmedLength <= limit
    ? head.slice(0, trimmedLength)
    : `${head.slice(0, first)}\n[… ${trimmedLength - limit} characters omitted …]\n${trimmedTail}`;
}
