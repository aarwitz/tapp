import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { findBinary, claudeStatus, codexStatus, geminiStatus, detectEngines, claudeArguments, tappMcpConfig, tappMcpServer, agentLines, runClaude, codexArguments, codexLines, runCodex, AGENT_ALLOWED_TOOLS, AGENT_DISALLOWED_TOOLS, startClaudeSignIn } from "../mcp-server/src/engines.js";

// A machine with a `claude` on it, as a stub: `auth status` answers like the real one (captured
// 2026-11-22 from Claude Code 2.1.270 on a Max plan), and a prompt run prints the event stream.
function machine({ claude = true, codex = false, auth = { loggedIn: true, authMethod: "claude.ai", email: "o@example.test", subscriptionType: "max" }, codexText = "Logged in using ChatGPT", run = "", codexRun = "" } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-engines-home-"));
  const bin = path.join(home, "bin");
  fs.mkdirSync(bin);
  if (claude) {
    fs.writeFileSync(path.join(bin, "claude"), `#!${process.execPath}\nconst a = process.argv.slice(2);\nif (a[0] === "auth") { console.log(${JSON.stringify(JSON.stringify(auth))}); process.exit(0); }\n${run}\n`, { mode: 0o755 });
  }
  // The Codex stub answers `login status` with a sentence; with `codexRun`, a prompt run prints events.
  if (codex) fs.writeFileSync(path.join(bin, "codex"), codexRun
    ? `#!${process.execPath}\nconst a = process.argv.slice(2);\nif (a[0] === "login") { console.log(${JSON.stringify(codexText)}); process.exit(0); }\n${codexRun}\n`
    : `#!/bin/sh\necho "${codexText}"\n`, { mode: 0o755 });
  return { home, bin, env: { PATH: bin } };
}

test("a binary is found on PATH or in the places these CLIs install, and nowhere else", () => {
  const { bin, env, home } = machine();
  assert.equal(findBinary("claude", { env, home }), path.join(bin, "claude"));
  assert.equal(findBinary("codex", { env, home }), "");
  // A GUI-launched Studio has a lean PATH; ~/.local/bin is where `codex` lands.
  fs.mkdirSync(path.join(home, ".local", "bin"), { recursive: true });
  fs.writeFileSync(path.join(home, ".local", "bin", "codex"), "#!/bin/sh\n", { mode: 0o755 });
  assert.equal(findBinary("codex", { env: { PATH: "" }, home }), path.join(home, ".local", "bin", "codex"));
});

test("Claude Code is reported by how it is signed in: a plan, an API key, or not at all", () => {
  const plan = claudeStatus(machine());
  assert.equal(plan.state, "ok");
  assert.equal(plan.usable, true);
  assert.equal(plan.billing, "plan");
  assert.equal(plan.detail, "Claude Max plan · o@example.test");
  assert.equal(plan.drives, true);

  const key = claudeStatus(machine({ auth: { loggedIn: true, authMethod: "apiKey", email: "" } }));
  assert.equal(key.state, "warning");
  assert.equal(key.usable, true, "an API key works; it just bills per use");
  assert.equal(key.billing, "api-key");
  assert.match(key.fix, /Sign in with your Claude account/);

  const out = claudeStatus(machine({ auth: { loggedIn: false } }));
  assert.equal(out.state, "warning");
  assert.equal(out.usable, false);
  assert.match(out.fix, /sign in with your Claude account/);

  const none = claudeStatus(machine({ claude: false }));
  assert.equal(none.state, "missing");
  assert.equal(none.usable, false);
  assert.match(none.fix, /claude\.com\/code/);
});

test("Codex is read the same way and drives the chat; Gemini is read and does not yet", () => {
  const chat = codexStatus(machine({ codex: true }));
  assert.equal(chat.state, "ok");
  assert.equal(chat.billing, "plan");
  assert.equal(chat.drives, true);
  const key = codexStatus(machine({ codex: true, codexText: "Logged in using an API key" }));
  assert.equal(key.billing, "api-key");
  const out = codexStatus(machine({ codex: true, codexText: "Not logged in" }));
  assert.equal(out.usable, false);
  assert.match(out.fix, /codex login/);
  assert.equal(geminiStatus(machine()).state, "missing");
  assert.deepEqual(detectEngines(machine()).map((e) => e.id), ["claude", "codex", "gemini"]);
});

test("the agent gets tapp's tools and the project to read — never a shell, never an edit", () => {
  const args = claudeArguments({ prompt: "Check the sign-in", mcpConfig: '{"mcpServers":{}}', systemPromptFile: "/tmp/system.md" });
  assert.deepEqual(args.slice(0, 2), ["-p", "Check the sign-in"]);
  assert.equal(args[args.indexOf("--output-format") + 1], "stream-json");
  assert.equal(args[args.indexOf("--allowedTools") + 1], AGENT_ALLOWED_TOOLS);
  assert.equal(args[args.indexOf("--disallowedTools") + 1], AGENT_DISALLOWED_TOOLS);
  assert.match(AGENT_ALLOWED_TOOLS, /^mcp__tapp\b/);
  assert.doesNotMatch(AGENT_ALLOWED_TOOLS, /Bash|Edit|Write/);
  assert.match(AGENT_DISALLOWED_TOOLS, /\bBash\b/);
  assert.equal(args.includes("--resume"), false, "a new thread has nothing to resume");
  assert.equal(claudeArguments({ prompt: "x", resume: "sess-9" }).at(-1), "sess-9");
  const config = JSON.parse(tappMcpConfig({ packageRoot: "/pkg", env: { TAPP_HOME: "/home/x/.tapp" }, node: "/usr/bin/node" }));
  assert.deepEqual(config.mcpServers.tapp, { command: "/usr/bin/node", args: ["/pkg/bin/tapp.js", "mcp"], env: { TAPP_HOME: "/home/x/.tapp" } });
  assert.equal(JSON.parse(tappMcpConfig({ packageRoot: "/pkg", env: {} })).mcpServers.tapp.env, undefined);
});

test("Claude Code's events become the lines a person should see", () => {
  // Shapes captured from a real `claude -p … --output-format stream-json --verbose` run.
  const init = { type: "system", subtype: "init", session_id: "c6f1", model: "claude-x", permissionMode: "default" };
  const rate = { type: "rate_limit_event", session_id: "c6f1" };
  const said = { type: "assistant", session_id: "c6f1", message: { content: [{ type: "text", text: "  Looking at the sign-in page.  " }, { type: "tool_use", name: "mcp__tapp__tapp_look", input: { url: "http://localhost:3000/login" } }] } };
  const failed = { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: [{ type: "text", text: "No booted simulator" }] }] } };
  const fine = { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t2", content: "ok" }] } };
  const done = { type: "result", subtype: "success", session_id: "c6f1", result: "The sign-in works.", num_turns: 3, total_cost_usd: 0.1, is_error: false };
  assert.deepEqual(agentLines(init), [{ phase: "agent", text: "Claude Code is on it." }]);
  assert.deepEqual(agentLines(rate), []);
  assert.deepEqual(agentLines(said), [{ phase: "agent", text: "Looking at the sign-in page." }, { phase: "agent-tool", text: "tapp_look — url: http://localhost:3000/login" }]);
  assert.deepEqual(agentLines(failed), [{ phase: "agent-warning", text: "Tool error: No booted simulator" }]);
  // With hands, a command and an edit are shown as what they were.
  const ran = { type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "npm install", description: "Install deps" } }, { type: "tool_use", name: "Write", input: { file_path: "/proj/hands.txt", content: "hi" } }, { type: "tool_use", name: "Edit", input: { file_path: "/proj/a.js", old_string: "x", new_string: "y" } }] } };
  assert.deepEqual(agentLines(ran), [{ phase: "agent-tool", text: "$ npm install" }, { phase: "agent-tool", text: "wrote /proj/hands.txt" }, { phase: "agent-tool", text: "edited /proj/a.js" }]);
  assert.deepEqual(agentLines(fine), [], "a tool that answered is not news; what it found arrives in the agent's words");
  assert.deepEqual(agentLines(done), [{ phase: "agent-done", text: "The sign-in works." }]);
  assert.deepEqual(agentLines({ ...done, is_error: true, result: "" }), [{ phase: "agent-warning", text: "Claude Code stopped with an error." }]);
  assert.deepEqual(agentLines(null), []);
});

test("a turn resolves with the result's facts, fails with the reason, and stops the way Ctrl-C would", async () => {
  const ok = machine({ run: `console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "s1" }));\nconsole.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "hi" }] } }));\nconsole.log(JSON.stringify({ type: "result", subtype: "success", session_id: "s1", result: "done", num_turns: 2, total_cost_usd: 0.02, is_error: false }));` });
  const events = [];
  const good = await runClaude({ binary: path.join(ok.bin, "claude"), args: ["-p", "x"], cwd: ok.home, onEvent: (e) => events.push(e.type) }).done;
  assert.deepEqual(good, { sessionId: "s1", text: "done", turns: 2, costUsd: 0.02, isError: false, stopped: false });
  assert.deepEqual(events, ["system", "assistant", "result"]);

  const bad = machine({ run: `console.error("Not logged in · Please run /login");\nprocess.exit(2);` });
  await assert.rejects(runClaude({ binary: path.join(bad.bin, "claude"), args: ["-p", "x"], cwd: bad.home }).done, /ended \(exit 2\) without a result: Not logged in · Please run \/login/);

  const slow = machine({ run: `console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "s2" }));\nprocess.on("SIGINT", () => process.exit(130));\nsetTimeout(() => {}, 20000);` });
  const run = runClaude({ binary: path.join(slow.bin, "claude"), args: ["-p", "x"], cwd: slow.home });
  await new Promise((resolve) => setTimeout(resolve, 300));
  run.stop();
  await assert.rejects(run.done, /without a result|stopped/);
});

test("Codex is run non-interactively with tapp's server attached by override, read-only, approvals off; a thread resumes by id", () => {
  const server = tappMcpServer({ packageRoot: "/pkg dir", env: { TAPP_HOME: "/Users/o/.tapp" }, node: "/usr/local/bin/node" });
  assert.deepEqual(server, { command: "/usr/local/bin/node", args: ["/pkg dir/bin/tapp.js", "mcp"], env: { TAPP_HOME: "/Users/o/.tapp" } });
  const fresh = codexArguments({ prompt: 'Check the "sign-in"', mcpServer: server, cwd: "/proj" });
  assert.deepEqual(fresh.slice(0, 5), ["exec", "--json", "--skip-git-repo-check", "-C", "/proj"]);
  assert.ok(fresh.includes('sandbox_mode="read-only"'), "a command that would change this machine is refused");
  assert.ok(fresh.includes('approval_policy="never"'), "and never asked about, since nobody is at a terminal");
  assert.ok(fresh.includes('mcp_servers.tapp.command="/usr/local/bin/node"'));
  assert.ok(fresh.includes('mcp_servers.tapp.args=["/pkg dir/bin/tapp.js","mcp"]'), "paths are TOML strings, spaces and all");
  assert.ok(fresh.includes('mcp_servers.tapp.env={TAPP_HOME="/Users/o/.tapp"}'), "the server shares TAPP_HOME");
  assert.deepEqual(fresh.slice(-2), ["--", 'Check the "sign-in"'], "the prompt is the last argument, untouched, after the end of options — it may start with a dash");
  const again = codexArguments({ prompt: "And checkout?", resume: "thread-9", mcpServer: server });
  assert.deepEqual(again.slice(0, 4), ["exec", "resume", "--json", "--skip-git-repo-check"]);
  assert.equal(again.includes("-C"), false, "a resumed thread keeps its own working directory");
  assert.deepEqual(again.slice(-3), ["--", "thread-9", "And checkout?"]);
  assert.ok(again.includes('mcp_servers.tapp.command="/usr/local/bin/node"'), "the overrides ride along on resume too");
});

test("Codex's events become the same lines a person sees from Claude Code", () => {
  // Shapes from a real `codex exec --json` run on 2026-11-28, plus the tool-call items.
  assert.deepEqual(codexLines({ type: "thread.started", thread_id: "01a2" }), [{ phase: "agent", text: "Codex is on it." }]);
  assert.deepEqual(codexLines({ type: "turn.started" }), []);
  assert.deepEqual(codexLines({ type: "item.completed", item: { id: "i2", type: "agent_message", text: "  Looking at the sign-in page.  " } }), [{ phase: "agent", text: "Looking at the sign-in page." }]);
  assert.deepEqual(codexLines({ type: "item.started", item: { id: "i3", type: "mcp_tool_call", server: "tapp", tool: "tapp__tapp_look", arguments: { url: "http://localhost:3000/login" } } }), [{ phase: "agent-tool", text: "tapp_look — url: http://localhost:3000/login" }]);
  assert.deepEqual(codexLines({ type: "item.completed", item: { id: "i3", type: "mcp_tool_call", tool: "tapp_look", status: "completed" } }), [], "a tool that answered is not news");
  assert.deepEqual(codexLines({ type: "item.completed", item: { id: "i4", type: "mcp_tool_call", tool: "tapp_look", status: "failed", error: { message: "No booted simulator" } } }), [{ phase: "agent-warning", text: "Tool error: No booted simulator" }]);
  assert.deepEqual(codexLines({ type: "item.started", item: { id: "i5", type: "command_execution", command: "ls src" } }), [{ phase: "agent-tool", text: "$ ls src" }]);
  assert.deepEqual(codexLines({ type: "item.completed", item: { id: "i0", type: "error", message: "Codex is ignoring 2 unrecognized configuration settings." } }), [], "its owner's config complaints are not the person's business");
  assert.deepEqual(codexLines({ type: "item.completed", item: { id: "i6", type: "error", message: "Rate limited" } }), [{ phase: "agent-warning", text: "Rate limited" }]);
  assert.deepEqual(codexLines({ type: "item.completed", item: { id: "i7", type: "reasoning", text: "thinking…" } }), [], "thinking is not shown");
  assert.deepEqual(codexLines({ type: "turn.completed", usage: { input_tokens: 10 } }), []);
  assert.deepEqual(codexLines({ type: "turn.failed", error: { message: "context too long" } }), [{ phase: "agent-warning", text: "Codex could not finish: context too long" }]);
  assert.deepEqual(codexLines({ type: "error", message: "stream disconnected" }), [{ phase: "agent-warning", text: "stream disconnected" }]);
  assert.deepEqual(codexLines(null), []);
});

test("a Codex turn resolves on turn.completed with the thread id and the last message, and fails with Codex's reason", async () => {
  const ok = machine({ codex: true, codexRun: `console.log(JSON.stringify({ type: "thread.started", thread_id: "t1" }));\nconsole.log(JSON.stringify({ type: "turn.started" }));\nconsole.log(JSON.stringify({ type: "item.completed", item: { id: "a", type: "agent_message", text: "first" } }));\nconsole.log(JSON.stringify({ type: "item.completed", item: { id: "b", type: "agent_message", text: "done" } }));\nconsole.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 5, output_tokens: 2 } }));` });
  const events = [];
  const good = await runCodex({ binary: path.join(ok.bin, "codex"), args: ["exec", "x"], cwd: ok.home, onEvent: (e) => events.push(e.type) }).done;
  assert.deepEqual(good, { sessionId: "t1", text: "done", turns: 1, costUsd: 0, isError: false, stopped: false });
  assert.deepEqual(events, ["thread.started", "turn.started", "item.completed", "item.completed", "turn.completed"]);

  const failed = machine({ codex: true, codexRun: `console.log(JSON.stringify({ type: "thread.started", thread_id: "t2" }));\nconsole.log(JSON.stringify({ type: "turn.failed", error: { message: "usage limit reached" } }));` });
  const bad = await runCodex({ binary: path.join(failed.bin, "codex"), args: ["exec", "x"], cwd: failed.home }).done;
  assert.equal(bad.isError, true);
  assert.equal(bad.text, "usage limit reached");

  const out = machine({ codex: true, codexRun: `console.error("Not logged in. Run codex login.");\nprocess.exit(1);` });
  await assert.rejects(runCodex({ binary: path.join(out.bin, "codex"), args: ["exec", "x"], cwd: out.home }).done, /Codex ended \(exit 1\) without finishing the turn: Not logged in\. Run codex login\./);
});

test("with hands, the agent keeps its own tools under Claude Code's auto mode and Codex writes inside the project (ADR-0012 §3a)", () => {
  const claude = claudeArguments({ prompt: "Set this machine up", hands: true, mcpConfig: "{}" });
  assert.deepEqual(claude.slice(0, 2), ["-p", "Set this machine up"]);
  assert.equal(claude[claude.indexOf("--permission-mode") + 1], "auto", "Claude Code's own judgement decides; nothing waits on a prompt");
  assert.equal(claude.includes("--disallowedTools"), false, "the shell and edits are back");
  assert.equal(claude[claude.indexOf("--allowedTools") + 1], AGENT_ALLOWED_TOOLS, "tapp's tools stay pre-approved");
  const noHands = claudeArguments({ prompt: "x", hands: false });
  assert.equal(noHands[noHands.indexOf("--permission-mode") + 1], "default");
  assert.ok(noHands.includes("--disallowedTools"), "off is today's behaviour, by name");

  const codex = codexArguments({ prompt: "x", hands: true, cwd: "/proj" });
  assert.ok(codex.includes('sandbox_mode="workspace-write"'), "it may write inside the project");
  assert.ok(codex.includes('approval_policy="on-request"'), "outside it, a request nobody answers is a refusal");
  assert.equal(codex.includes('sandbox_mode="read-only"'), false);
  const codexResumed = codexArguments({ prompt: "y", resume: "t1", hands: true });
  assert.ok(codexResumed.includes('sandbox_mode="workspace-write"'), "and the same on a resumed thread");
});

// What a tapp tool showed the agent is what the owner sees (a real run, 2026-12-08): a picture in a
// tool result becomes its own line, carrying the image for the Studio to keep as a file.
test("agentLines: a screenshot in a tool result becomes an agent-shot line", () => {
  const event = { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: [
    { type: "text", text: "📸 Captured" },
    { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AAAA" } },
  ] }] } };
  assert.deepEqual(agentLines(event), [{ phase: "agent-shot", text: "", image: { mediaType: "image/jpeg", data: "AAAA" } }]);
  const failedWithPicture = { type: "user", message: { content: [{ type: "tool_result", is_error: true, content: [{ type: "text", text: "boom" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "BBBB" } }] }] } };
  assert.deepEqual(agentLines(failedWithPicture).map((line) => line.phase), ["agent-warning", "agent-shot"]);
});

// "Sign in with Claude" runs Claude Code's own sign-in and hands back its link; a sign-in that never
// offers one is stopped, not left waiting forever.
test("startClaudeSignIn: returns Claude Code's sign-in link, or stops a sign-in that offers none", async () => {
  const { EventEmitter } = await import("node:events");
  const fake = (lines, { close = false } = {}) => (binary, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    child.killed = false; child.kill = () => { child.killed = true; };
    child.args = args;
    setImmediate(() => { for (const line of lines) child.stdout.emit("data", line); if (close) child.emit("close", 1); });
    fake.last = child;
    return child;
  };
  const offered = await startClaudeSignIn({ binary: "claude", spawnImpl: fake(["Opening browser to sign in…\nIf the browser didn't open, visit:\n", "https://claude.ai/oauth/authorize?z-abc123\nPaste code here if prompted > "]) });
  assert.equal(offered.url, "https://claude.ai/oauth/authorize?z-abc123");
  assert.deepEqual(fake.last.args, ["auth", "login", "--claudeai"]);
  const silent = await startClaudeSignIn({ binary: "claude", spawnImpl: fake(["something else\n"], { close: true }) });
  assert.equal(silent, null);
  const stuck = await startClaudeSignIn({ binary: "claude", timeoutMs: 50, spawnImpl: fake(["still thinking\n"]) });
  assert.equal(stuck, null);
  assert.equal(fake.last.killed, true);
});
