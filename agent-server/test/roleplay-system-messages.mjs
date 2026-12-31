// v2.8.2: helper Roleplay requests follow strict chat-template role rules.
import http from "node:http";
import assert from "node:assert/strict";
import { RunEngine } from "../runs.js";

let requests = [];
let mode = "ok";
const failures = { http: "System message must be at the beginning.", stream: "Conversation roles must alternate user/assistant/user/assistant/..." };
const server = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const b = JSON.parse(raw);
    requests.push(b);
    const fail = (mode === "always") || ((mode === "http" || mode === "stream") && requests.length === 1);
    if (fail && mode !== "stream") {
      res.writeHead(500, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: failures.http } }));
    }
    if (!b.stream) {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ choices: [{ message: { content: "ok" } }] }));
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const ev = fail ? { error: { message: failures.stream } } : { choices: [{ delta: { content: "Lucy smiles." } }] };
    res.end("data: " + JSON.stringify(ev) + "\n\ndata: [DONE]\n\n");
  });
});
server.listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));

const engine = Object.create(RunEngine.prototype);
engine.cfg = { lmstudioUrl: "http://127.0.0.1:" + server.address().port };
engine.log = { warn() {} };
engine._announceCall = async () => {};
engine._flushDelta = () => {};
engine._delta = () => {};
engine._trackDelta = () => {};
engine._journal = () => {};
engine._emit = () => {};

const input = [
  { role: "system", content: "Base" },
  { role: "system", content: "Second" },
  { role: "user", content: "Hello" },
  { role: "system", content: "Middle" },
];
let passed = 0;
const reset = (m) => { mode = m; requests = []; };
const stream = (model) => engine._streamRoleplayOnce({ id: "r", kind: "roleplay", model, partial: {} }, input, {}, { enabled: false });
const check = (name) => { passed++; console.log("PASS " + name); };
try {
  reset("ok");
  let out = await stream("helper-normal");
  assert.equal(out.err, null);
  assert.equal(out.content, "Lucy smiles.");
  assert.deepEqual(requests[0].messages, [
    { role: "system", content: "Base\n\nSecond" },
    { role: "user", content: "Hello\n\n[OOC note: Middle]" },
  ]);
  assert.equal("_rpTemplate" in requests[0], false);
  check("helper stream normalizes messages");

  for (const kind of ["http", "stream"]) {
    reset(kind);
    const model = "helper-" + kind;
    out = await stream(model);
    assert.equal(out.err, null);
    assert.equal(out.content, "Lucy smiles.");
    assert.equal(requests.length, 2);
    assert.equal(requests[1].messages[0].content, "Base\n\nSecond\n\nMiddle");
    mode = "ok";
    await stream(model);
    assert.equal(requests.length, 3);
    assert.equal(requests[2].messages[0].content, "Base\n\nSecond\n\nMiddle");
    check("helper stream retries and remembers strict mode (" + kind + ")");
  }

  reset("always");
  out = await stream("helper-always");
  assert.ok(out.err);
  assert.equal(requests.length, 2);
  check("helper does not retry a template error more than once");

  reset("http");
  const side = await engine._lmSimpleCall({ id: "s", kind: "roleplay", model: "helper-side" }, input);
  assert.equal(side, "ok");
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0].messages.map((m) => m.role), ["system", "user"]);
  assert.equal(requests[1].messages[0].content, "Base\n\nSecond\n\nMiddle");
  check("helper side calls normalize and retry");

  reset("ok");
  await engine._stream({ id: "c", kind: "chat", model: "chat" }, { model: "chat", messages: input, stream: true }, () => {});
  assert.deepEqual(requests[0].messages, input);
  check("other chat streams are unchanged");
  console.log(passed + " passed");
} finally {
  server.close();
  server.closeAllConnections?.();
}
