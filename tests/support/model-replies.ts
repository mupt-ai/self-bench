import { spyOn } from "bun:test";

export interface ModelRequest {
  url: string;
  authorization: string | null;
  body: { model: string; messages: { role: string; content: string }[]; [field: string]: unknown };
}

/** A provider's streamed Chat Completions answer. */
export function completion(content: string): Response {
  const chunks = [
    { choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
  ].map(
    (chunk) =>
      `data: ${JSON.stringify({ id: "gen-1", object: "chat.completion.chunk", created: 0, model: "m", ...chunk })}\n\n`,
  );
  return new Response(`${chunks.join("")}data: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

/** Answers every model provider with `reply` until restored, keeping what each was sent. */
export function modelReplies(reply: (request: ModelRequest) => Response | Promise<Response>) {
  const requests: ModelRequest[] = [];
  const spy = spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
    const request = new Request(input, init);
    const sent = {
      url: request.url,
      authorization: request.headers.get("authorization"),
      body: (await request.json()) as ModelRequest["body"],
    };
    requests.push(sent);
    return reply(sent);
  }) as typeof fetch);
  return { requests, restore: () => spy.mockRestore() };
}
