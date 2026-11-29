// Run the pinned Pi session and Codex request/response adapter, replacing only
// the remote transport. Every other fetch is rejected before network access.
import assert from "node:assert/strict";
import { zstdDecompressSync } from "node:zlib";

let calls = 0;
globalThis.fetch = async (url, init) => {
  assert.equal(++calls, 1);
  assert.equal(String(url), "https://chatgpt.com/backend-api/codex/responses");
  const headers = new Headers(init.headers);
  assert.equal(headers.get("chatgpt-account-id"), "fixture-account");
  const body = headers.get("content-encoding") === "zstd" ? zstdDecompressSync(init.body).toString() : init.body;
  const request = JSON.parse(body);
  assert.equal(request.model, "gpt-5.5");
  assert.deepEqual(request.tools ?? [], []);
  assert.doesNotMatch(body, /ISOLATION_MARKER_(?:CONTEXT|APPEND_SYSTEM)/);
  assert.match(body, /Calibration succeeded/);
  assert.match(body, /untrusted evidence/);
  const item = {
    id: "fixture-message", type: "message", role: "assistant", status: "completed",
    content: [{ type: "output_text", text: '{"facts":[{"kind":"confirmed","text":"Calibration is complete.","sources":["fixture"]}]}', annotations: [] }],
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
