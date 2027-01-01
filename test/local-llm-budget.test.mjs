import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

// Keep metrics and caches out of the real ~/.claude-turbo
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "turbo-budget-"));
process.env.HOME = dir;
process.env.USERPROFILE = dir;
process.env.CLAUDE_TURBO_STATE_DIR = dir;
const { inputCharBudget, runLocalOffload } = await import("../lib/local-llm.mjs");

test("input budget follows the context size", () => {
  assert.equal(inputCharBudget(16384, 750), (16384 - 750 - 600) * 3);
  assert.equal(inputCharBudget(65536, 750), 180_000);
  assert.ok(inputCharBudget(65536, 750) / 3 + 750 < 65536);
});

test("oversized files are cut to fit and the cut is reported", async () => {
  let sent;
  const srv = http.createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c)).on("end", () => {
      if (req.url === "/api/chat") sent = JSON.parse(b);
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(req.url === "/api/chat" ? { model: "m", done: true, message: { content: "ok" } } : { capabilities: [] }));
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const big = path.join(dir, "big.js");
    const small = path.join(dir, "small.js");
    fs.writeFileSync(big, "let a = 1;\n".repeat(9000));
    fs.writeFileSync(small, "let b = 2;\n");
    const cfg = (numCtx) => ({ enabled: true, provider: "ollama", endpoint: `http://127.0.0.1:${srv.address().port}`, model: "m", numCtx });
    const cut = await runLocalOffload({ task: "summarize_files", files: [big, small], prompt: "x", cfgOverride: cfg(16384) });
    assert.ok(cut.ok, cut.text);
    assert.match(cut.text, /INCOMPLETE INPUT: .*big\.js read to line \d+ of 9001; .*small\.js not read/);
    assert.ok(sent.messages[1].content.length < 16384 * 3);
    assert.ok(sent.messages[1].content.endsWith("x"), "question goes last so the file prefix is reusable");
    const whole = await runLocalOffload({ task: "summarize_files", files: [big, small], prompt: "x", cfgOverride: cfg(65536) });
    assert.ok(whole.ok, whole.text);
    assert.doesNotMatch(whole.text, /INCOMPLETE/);
    assert.equal(sent.options.num_ctx, 65536);
  } finally {
    srv.close();
  }
});
