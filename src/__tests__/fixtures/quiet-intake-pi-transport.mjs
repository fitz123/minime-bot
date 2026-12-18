// Run the pinned Pi session and provider adapters with synthetic HTTP responses.
import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { zstdDecompressSync } from "node:zlib";

let calls = 0;
globalThis.fetch = async (url, init) => {
  const endpoint = new URL(url);
  if (endpoint.origin === "https://api.anthropic.com" && endpoint.pathname === "/v1/messages") {
    const { model, thread } = JSON.parse(init.body);
    const beta = new Headers(init.headers).get("anthropic-beta") ?? "";
    appendFileSync("anthropic-digest-requests.jsonl", JSON.stringify({
      model, thread: thread?.type ?? null, threadsBeta: beta.includes("message-threads-"),
    }) + "\n");
    return Response.json({
      type: "error",
      error: {
        type: "invalid_request_error",
        message: "Synthetic request rejection",
        ...(thread ? { details: { error_code: "thread_unsupported_request" } } : {}),
      },
    }, { status: 400 });
  }
  assert.equal(++calls, 1);
  assert.equal(String(url), "https://chatgpt.com/backend-api/codex/responses");
  const headers = new Headers(init.headers);
  assert.equal(headers.get("chatgpt-account-id"), "fixture-account");
  const body = headers.get("content-encoding") === "zstd" ? zstdDecompressSync(init.body).toString() : init.body;
  const request = JSON.parse(body);
  assert.equal(request.model, "gpt-5.5");
  assert.deepEqual(request.tools ?? [], []);
  assert.equal(request.store, false);
  assert.doesNotMatch(body, /ISOLATION_MARKER_(?:CONTEXT|APPEND_SYSTEM)/);
  assert.match(body, /untrusted evidence/);
  let answer = { facts: [{ kind: "confirmed", text: "Calibration is complete.", sources: ["fixture"] }] };
  if (body.includes("Select travel evidence")) {
    assert.doesNotMatch(body, /North Coast Travel|K4H2VJ|Rowan Practice|2468101357|418\.20|6074|receipt-fixture|W7M3TP|Проверка Перелёта/u);
    assert.match(body, /All times are local to the respective airports\./);
    assert.match(body, /Время указано местное для каждого аэропорта\./u);
    assert.match(body, /Departs: New York \(JFK\), Thu, Dec 10, 2026 at 9:00 AM/);
    assert.match(body, /Вылет: Сиэтл \(SEA\), 15 декабря 2026 в 17:00/u);
    answer = { sources: [
      { source: 1, state: "resolved", passenger: null, segments: [
        { departure: "Departs: New York (JFK), Thu, Dec 10, 2026 at 9:00 AM", arrival: "Arrives: Los Angeles (LAX), 10 December 2026 at 12:00 PM" },
        { departure: "Departure: Los Angeles (LAX), 10 December 2026 at 3:15 PM", arrival: "Arrival: Seattle (SEA), 10 December 2026 at 6:00 PM" },
      ] },
      { source: 2, state: "resolved", passenger: null, segments: [
        { departure: "Вылет: Сиэтл (SEA), 15 декабря 2026 в 17:00", arrival: "Прилёт: Нью-Йорк (JFK), 16 декабря 2026 в 01:30" },
      ] },
    ] };
  } else {
    assert.match(body, /Calibration succeeded/);
  }
  const item = {
    id: "fixture-message", type: "message", role: "assistant", status: "completed",
    content: [{ type: "output_text", text: JSON.stringify(answer), annotations: [] }],
  };
  const events = [
    { type: "response.created", response: { id: "fixture-response" } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: { id: "fixture-response", status: "completed", output: [item], usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 } },
    },
  ];
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
};
