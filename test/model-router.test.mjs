import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "turbo-route-"));
process.env.HOME = dir;
process.env.USERPROFILE = dir;
process.env.CLAUDE_TURBO_STATE_DIR = dir;
const { chooseModel, isHardJob, SMART_MAX_CHARS } = await import("../lib/model-router.mjs");
const { runLocalOffload } = await import("../lib/local-llm.mjs");
const cfg = { model: "fast", smartModel: "smart" };
const pick = (o) => chooseModel({ cfg, task: "summarize_files", inputChars: 20_000, ...o }).model;

test("hard questions are told apart from easy ones", () => {
  for (const q of ["Why does this return nil?", "Find the bug", "Review this for race conditions", "Write a Python function that merges lists", "Is this correct?"]) assert.ok(isHardJob(q), q);
  for (const q of ["", "Summarize this file", "List every FAIL line", "What are the exports?", "Name the functions", "How many lines say PASS?", "Write a summary of the file"]) assert.ok(!isHardJob(q), q);
});

test("model choice", () => {
  assert.equal(pick({ instruction: "Summarize" }), "fast");
  assert.equal(pick({ instruction: "Find the bug" }), "smart");
  assert.equal(pick({ task: "draft", instruction: "tests please" }), "smart");
  assert.equal(pick({ instruction: "Find the bug", inputChars: SMART_MAX_CHARS + 1 }), "fast");
  assert.equal(pick({ instruction: "Find the bug", explicitModel: "other" }), "other");
  assert.equal(pick({ instruction: "Summarize", inputChars: 900, loadedModels: ["smart:latest"] }), "smart");
  assert.equal(pick({ instruction: "Summarize", inputChars: 900, loadedModels: ["fast"] }), "fast");
  assert.equal(pick({ instruction: "Summarize", loadedModels: ["smart:latest"] }), "fast");
  assert.equal(pick({ instruction: "Find the bug", cfg: { model: "fast" } }), "fast");
  assert.equal(pick({ instruction: "Find the bug", cfg: { ...cfg, autoRoute: false } }), "fast");
});

test("end to end: routing, fallback and no double try", async () => {
  const asked = [];
  let smartReply = { status: 200, content: "smart says" };
  const srv = http.createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c)).on("end", () => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/api/ps") return res.end(JSON.stringify({ models: [{ name: "fast" }] }));
      if (req.url !== "/api/chat") return res.end(JSON.stringify({ capabilities: [] }));
      const { model } = JSON.parse(b);
      asked.push(model);
      if (model === "smart" && smartReply.status !== 200) {
        res.statusCode = smartReply.status;
        return res.end(JSON.stringify({ error: "model not found" }));
      }
      res.end(JSON.stringify({ model, done: true, message: { content: model === "smart" ? smartReply.content : "fast says" } }));
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const run = (o) => {
    asked.length = 0;
    return runLocalOffload({ task: "ask", context: "x = 1", ...o, cfgOverride: { enabled: true, provider: "ollama", endpoint: `http://127.0.0.1:${srv.address().port}`, numCtx: 16384, ...cfg } });
  };
  try {
    assert.match((await run({ prompt: "Find the bug" })).text, /auto: harder job.*\n(.*\n)*smart says/);
    assert.deepEqual(asked, ["smart"]);
    assert.match((await run({ prompt: "Name the variable" })).text, /fast says/);
    assert.deepEqual(asked, ["fast"]);
    smartReply = { status: 200, content: "" };
    assert.match((await run({ prompt: "Find the bug" })).text, /smart failed, fast model answered.*\n(.*\n)*fast says/);
    assert.deepEqual(asked, ["smart", "fast"]);
    smartReply = { status: 404 };
    assert.ok((await run({ prompt: "Find the bug" })).ok);
    assert.equal((await run({ prompt: "Find the bug", model: "smart" })).ok, false);
    assert.deepEqual(asked, ["smart"]);
  } finally {
    srv.close();
  }
});
