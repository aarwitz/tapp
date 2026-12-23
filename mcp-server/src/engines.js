// The agent is the person's own, on their own plan; tapp is its hands (ADR-0012).
//
// tapp signs nobody in to Claude or ChatGPT and holds no token for either. Anthropic's consumer
// terms (2026-02-19) forbid using a Claude Free/Pro/Max OAuth token in any product but Claude
// Code and claude.ai — the Agent SDK included — so the only honest way to put a person's Claude
// plan behind the Studio chat is the one Gideon uses: find the `claude` they already signed in
// to, and drive it. Codex is found and driven the same way (`codex exec --json`, signed in with
// ChatGPT); Gemini is found. This module knows which of those are on this machine, whether each
// is signed in with a plan (or an API key, which bills per use), and how to run one with tapp's
// tools attached and nothing else — no shell for Claude Code, a read-only sandbox for Codex, no
// file edits for either.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { spawn, spawnSync } from "node:child_process";

export const ENGINES = Object.freeze([
  { id: "claude", label: "Claude Code", binary: "claude", plan: "Claude", drives: true,
    install: "Install Claude Code from claude.com/code, then run `claude` in a terminal and sign in with your Claude account." },
  { id: "codex", label: "Codex", binary: "codex", plan: "ChatGPT", drives: true,
    install: "Install Codex (npm i -g @openai/codex), then run `codex login` and sign in with your ChatGPT account." },
  { id: "gemini", label: "Gemini CLI", binary: "gemini", plan: "Google", drives: false,
    install: "Install Gemini CLI (npm i -g @google/gemini-cli), then run `gemini` and sign in with Google." },
]);

// What the Studio chat lets the agent do: tapp's own tools, and reading the project. Never a
// shell, never an edit — the agent drives the application under test, not this machine.
export const AGENT_ALLOWED_TOOLS = "mcp__tapp,Read,Glob,Grep";
export const AGENT_DISALLOWED_TOOLS = "Bash,Edit,Write,MultiEdit,NotebookEdit,WebFetch,WebSearch,Agent";

/**
 * A GUI-launched process often has a lean PATH, and these CLIs install into a handful of
 * well-known places; look there too, so "not installed" is only said when it is true.
 */
export function findBinary(name, { env = process.env, home = os.homedir(), platform = process.platform } = {}) {
  // What tapp installed for the person (machine-setup.js) comes first: it is the copy tapp put
  // there on purpose, and on a machine with no PATH to speak of it is the only one.
  const tappHome = String(env.TAPP_HOME || "").trim() || path.join(home, ".tapp");
  const dirs = [path.join(tappHome, "tools", "node_modules", ".bin"),
    ...String(env.PATH || "").split(path.delimiter),
    path.join(home, ".local", "bin"), path.join(home, ".npm-global", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
  // Windows puts an `.exe`, `.cmd` or `.ps1` beside a name that is bare everywhere else.
  const names = platform === "win32" ? [`${name}.cmd`, `${name}.exe`, `${name}.bat`, name] : [name];
  for (const dir of dirs) {
    if (!dir) continue;
    for (const candidate of names) {
      const file = path.join(dir, candidate);
      try { if (fs.statSync(file).isFile()) return file; } catch { /* not here */ }
    }
  }
  return "";
}

export function execStatus(binary, args, { env = process.env, timeoutMs = 15_000 } = {}) {
  const run = spawnSync(binary, args, { encoding: "utf8", timeout: timeoutMs, env });
  return { code: run.status, out: String(run.stdout || ""), err: String(run.stderr || "") };
}

const base = (engine, binary) => ({ id: engine.id, label: engine.label, plan: engine.plan, binary, drives: engine.drives, account: null, billing: null });
const missing = (engine) => ({ ...base(engine, ""), state: "missing", usable: false, detail: "Not installed on this machine.", fix: engine.install });

/** Claude Code: `claude auth status` says how it is signed in. A plan is what makes this free to use. */
export function claudeStatus({ env = process.env, home = os.homedir(), exec = execStatus } = {}) {
  const engine = ENGINES[0];
  const binary = findBinary(engine.binary, { env, home });
  if (!binary) return missing(engine);
  let info = null;
  try { info = JSON.parse(exec(binary, ["auth", "status"], { env }).out); } catch { /* not JSON: an old build, or not signed in */ }
  if (!info || info.loggedIn !== true) {
    return { ...base(engine, binary), state: "warning", usable: false, detail: "Not signed in.", fix: "Run `claude` in a terminal and sign in with your Claude account." };
  }
  const account = { email: String(info.email || ""), plan: String(info.subscriptionType || "") };
  if (info.authMethod === "claude.ai") {
    const plan = account.plan ? `Claude ${account.plan[0].toUpperCase()}${account.plan.slice(1)}` : "Claude";
    return { ...base(engine, binary), state: "ok", usable: true, billing: "plan", account, detail: `${plan} plan${account.email ? ` · ${account.email}` : ""}`, fix: "" };
  }
  return { ...base(engine, binary), state: "warning", usable: true, billing: "api-key", account, detail: "Signed in with an API key, which bills per use.", fix: "Sign in with your Claude account instead: run `claude`, then /login." };
}

// The ChatGPT account Codex is signed in with, from its saved sign-in: the id token's payload
// carries the address. Read for display only; nothing here is verified or sent anywhere.
function codexEmail(home) {
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(home, ".codex", "auth.json"), "utf8"));
    const token = String(saved?.tokens?.id_token || "");
    const payload = token.split(".")[1];
    if (!payload) return "";
    const claims = JSON.parse(Buffer.from(payload.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
    return String(claims.email || "");
  } catch { return ""; }
}

/** Codex: `codex login status` says "Logged in using ChatGPT", or an API key, or nothing. */
export function codexStatus({ env = process.env, home = os.homedir(), exec = execStatus } = {}) {
  const engine = ENGINES[1];
  const binary = findBinary(engine.binary, { env, home });
  if (!binary) return missing(engine);
  const { out, err } = exec(binary, ["login", "status"], { env });
  const text = `${out}\n${err}`;
  if (/logged in using chatgpt/i.test(text)) {
    const email = codexEmail(home);
    return { ...base(engine, binary), state: "ok", usable: true, billing: "plan", account: { email, plan: "ChatGPT" }, detail: `ChatGPT plan${email ? ` · ${email}` : ""}`, fix: "" };
  }
  if (/api key/i.test(text)) return { ...base(engine, binary), state: "warning", usable: true, billing: "api-key", detail: "Signed in with an API key, which bills per use.", fix: "Sign in with your ChatGPT account instead: run `codex logout`, then `codex login`." };
  return { ...base(engine, binary), state: "warning", usable: false, detail: "Not signed in.", fix: "Run `codex login` in a terminal; you get a link and a code to finish on any device." };
}

/** Gemini CLI keeps its Google sign-in in a credentials file; present means signed in. */
export function geminiStatus({ env = process.env, home = os.homedir() } = {}) {
  const engine = ENGINES[2];
  const binary = findBinary(engine.binary, { env, home });
  if (!binary) return missing(engine);
  if (fs.existsSync(path.join(home, ".gemini", "oauth_creds.json"))) return { ...base(engine, binary), state: "ok", usable: true, billing: "plan", account: { email: "", plan: "Google" }, detail: "Google account", fix: "" };
  return { ...base(engine, binary), state: "warning", usable: false, detail: "Not signed in.", fix: "Run `gemini` in a terminal and sign in with Google." };
}

/** Every engine tapp knows, as found on this machine. */
export function detectEngines(options = {}) {
  return [claudeStatus(options), codexStatus(options), geminiStatus(options)];
}

/** The MCP server the agent gets: this very package, on this machine, sharing TAPP_HOME. */
export function tappMcpServer({ packageRoot, env = process.env, node = process.execPath }) {
  const serverEnv = {};
  if (env.TAPP_HOME) serverEnv.TAPP_HOME = env.TAPP_HOME;
  return { command: node, args: [path.join(packageRoot, "bin", "tapp.js"), "mcp"], env: serverEnv };
}

/** The same server as Claude Code's `--mcp-config` JSON. */
export function tappMcpConfig(options) {
  const server = tappMcpServer(options);
  return JSON.stringify({ mcpServers: { tapp: { command: server.command, args: server.args, ...(Object.keys(server.env).length ? { env: server.env } : {}) } } });
}

// A TOML basic string, for Codex's `-c key=value` overrides (the value is parsed as TOML).
const toml = (value) => `"${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/**
 * How Codex is run for one chat turn: `codex exec --json`, its events as JSON lines, tapp's MCP
 * server attached by configuration override (nothing is written to ~/.codex), the sandbox
 * read-only and approvals off, so a command that would change this machine is refused rather
 * than asked about. A thread continues with `codex exec resume <id>`, which takes the same
 * overrides but no working directory — the thread remembers its own.
 */
export function codexArguments({ prompt, resume = "", mcpServer, cwd = "", model = "", hands = false }) {
  // With hands (ADR-0012 §3a): write inside the project and run commands there; a command that
  // would reach outside asks, and in a run with nobody to ask that is a refusal, not a prompt.
  const overrides = hands
    ? ["-c", 'sandbox_mode="workspace-write"', "-c", 'approval_policy="on-request"']
    : ["-c", 'sandbox_mode="read-only"', "-c", 'approval_policy="never"'];
  if (mcpServer) {
    overrides.push("-c", `mcp_servers.tapp.command=${toml(mcpServer.command)}`, "-c", `mcp_servers.tapp.args=[${mcpServer.args.map(toml).join(",")}]`);
    const env = Object.entries(mcpServer.env || {});
    if (env.length) overrides.push("-c", `mcp_servers.tapp.env={${env.map(([k, v]) => `${k}=${toml(v)}`).join(",")}}`);
  }
  if (model) overrides.push("-m", model);
  // `--` ends the options: the first turn's prompt opens with the brief, whose first line is
  // `---`, and a bare prompt may start with a dash too — either reads as a flag otherwise
  // (found live on 2026-11-28: "Usage: codex exec [OPTIONS] [PROMPT]", exit 2).
  if (resume) return ["exec", "resume", "--json", "--skip-git-repo-check", ...overrides, "--", resume, String(prompt)];
  return ["exec", "--json", "--skip-git-repo-check", ...(cwd ? ["-C", cwd] : []), ...overrides, "--", String(prompt)];
}

/**
 * How Claude Code is run for one chat turn. Non-interactive, streaming its events as JSON lines,
 * with tapp's tools and the project to read — and the tools that would touch this machine ruled
 * out by name, not only left unlisted. A thread continues with `--resume`.
 */
export function claudeArguments({ prompt, resume = "", mcpConfig, systemPromptFile = "", model = "", hands = false }) {
  // With hands (ADR-0012 §3a) the agent keeps Claude Code's own tools — shell, edits — under
  // Claude Code's `auto` permission mode, where its own judgement decides and nothing waits on a
  // prompt nobody can answer. tapp's tools stay pre-approved either way.
  const args = hands
    ? ["-p", String(prompt), "--output-format", "stream-json", "--verbose", "--permission-mode", "auto", "--allowedTools", AGENT_ALLOWED_TOOLS]
    : ["-p", String(prompt), "--output-format", "stream-json", "--verbose", "--permission-mode", "default",
      "--allowedTools", AGENT_ALLOWED_TOOLS, "--disallowedTools", AGENT_DISALLOWED_TOOLS];
  if (mcpConfig) args.push("--mcp-config", mcpConfig);
  if (systemPromptFile) args.push("--append-system-prompt-file", systemPromptFile);
  if (model) args.push("--model", model);
  if (resume) args.push("--resume", resume);
  return args;
}

const TOOL_PREFIX = /^mcp__tapp__/;
const textOf = (content) => Array.isArray(content) ? content.map((b) => (typeof b === "string" ? b : b?.text || "")).join(" ") : String(content ?? "");
function summarizeInput(input) {
  if (!input || typeof input !== "object") return "";
  for (const key of ["goal", "url", "target", "action", "name", "id", "text", "query", "capture", "platform", "projectDir"]) {
    if (typeof input[key] === "string" && input[key].trim()) return `${key}: ${input[key].trim().slice(0, 80)}`;
  }
  return "";
}

/**
 * One Claude Code event → the chat lines a person should see. Thinking and partial deltas are
 * not shown; tool calls are named in tapp's own words; a tool error is a warning; the final
 * answer is the result. Returns an array, since one assistant message can carry several blocks.
 */
export function agentLines(event) {
  if (!event || typeof event !== "object") return [];
  if (event.type === "system" && event.subtype === "init") return [{ phase: "agent", text: "Claude Code is on it." }];
  if (event.type === "assistant") {
    const blocks = event.message?.content;
    if (!Array.isArray(blocks)) return [];
    const lines = [];
    for (const block of blocks) {
      if (block?.type === "text" && String(block.text || "").trim()) lines.push({ phase: "agent", text: String(block.text).trim().slice(0, 1200) });
      if (block?.type === "tool_use") {
        const name = String(block.name || "tool").replace(TOOL_PREFIX, "");
        // With hands (§3a) the agent runs commands and edits files; the chat shows which, the way
        // a terminal would, so "it ran something" is never the whole story.
        if (name === "Bash" && block.input?.command) { lines.push({ phase: "agent-tool", text: `$ ${String(block.input.command).slice(0, 200)}` }); continue; }
        if (["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(name) && block.input?.file_path) { lines.push({ phase: "agent-tool", text: `${name === "Write" ? "wrote" : "edited"} ${String(block.input.file_path).slice(0, 200)}` }); continue; }
        const summary = summarizeInput(block.input);
        lines.push({ phase: "agent-tool", text: `${name}${summary ? ` — ${summary}` : ""}` });
      }
    }
    return lines;
  }
  if (event.type === "user") {
    const blocks = event.message?.content;
    if (!Array.isArray(blocks)) return [];
    const lines = [];
    for (const b of blocks) {
      if (b?.type !== "tool_result") continue;
      if (b.is_error) lines.push({ phase: "agent-warning", text: `Tool error: ${textOf(b.content).trim().slice(0, 300)}` });
      // What tapp's tools showed the agent — a screenshot of the owner's site — is what the owner
      // should see too. The picture travels to the Studio, which keeps it as a file.
      for (const part of Array.isArray(b.content) ? b.content : []) {
        if (part?.type === "image" && part.source?.type === "base64" && part.source.data) lines.push({ phase: "agent-shot", text: "", image: { mediaType: String(part.source.media_type || "image/png"), data: String(part.source.data) } });
      }
    }
    return lines;
  }
  if (event.type === "result") {
    const text = String(event.result || "").trim().slice(0, 1200);
    if (event.is_error) return [{ phase: "agent-warning", text: text || "Claude Code stopped with an error." }];
    return text ? [{ phase: "agent-done", text }] : [];
  }
  return [];
}

const CODEX_TOOL_PREFIX = /^(mcp__)?tapp__/;

/**
 * One Codex event (`codex exec --json`) → the chat lines a person should see, in the same
 * phases Claude Code's take. Shapes from a real run on 2026-11-28: `thread.started`,
 * `turn.started`, `item.completed` with an item of type `agent_message`, `reasoning`,
 * `command_execution`, `mcp_tool_call` or `error`, then `turn.completed` with usage; a turn
 * that could not finish is `turn.failed`, and `error` is an event of its own.
 */
export function codexLines(event) {
  if (!event || typeof event !== "object") return [];
  if (event.type === "thread.started") return [{ phase: "agent", text: "Codex is on it." }];
  if (event.type === "turn.failed") return [{ phase: "agent-warning", text: `Codex could not finish: ${String(event.error?.message || "unknown error").slice(0, 300)}` }];
  if (event.type === "error") return [{ phase: "agent-warning", text: String(event.message || "Codex reported an error.").slice(0, 300) }];
  if (event.type !== "item.completed" && event.type !== "item.started") return [];
  const item = event.item;
  if (!item || typeof item !== "object") return [];
  if (item.type === "agent_message" && event.type === "item.completed") {
    const text = String(item.text || "").trim();
    return text ? [{ phase: "agent", text: text.slice(0, 1200) }] : [];
  }
  if (item.type === "mcp_tool_call") {
    if (event.type === "item.completed") {
      const failed = item.status === "failed" || item.error;
      return failed ? [{ phase: "agent-warning", text: `Tool error: ${String(item.error?.message || item.error || item.result?.error || "the tool failed").slice(0, 300)}` }] : [];
    }
    const name = String(item.tool || item.name || "tool").replace(CODEX_TOOL_PREFIX, "");
    const summary = summarizeInput(item.arguments || item.input);
    return [{ phase: "agent-tool", text: `${name}${summary ? ` — ${summary}` : ""}` }];
  }
  if (item.type === "command_execution" && event.type === "item.started") return [{ phase: "agent-tool", text: `$ ${String(item.command || "").slice(0, 200)}` }];
  if (item.type === "error") {
    // Codex repeats its configuration complaints as error items; they are its owner's business.
    const text = String(item.message || "").trim();
    return text && !/unrecognized configuration/i.test(text) ? [{ phase: "agent-warning", text: text.slice(0, 300) }] : [];
  }
  return [];
}

// Spawn a CLI that prints JSON lines; every parsed line reaches `onLine`, the rest is kept as
// the reason when the run ends without saying why.
function spawnJsonLines({ binary, args, cwd, env, label, onLine }) {
  const child = spawn(binary, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  const tails = { stderr: "", stdout: "" };
  child.stderr.on("data", (chunk) => { tails.stderr = (tails.stderr + chunk).slice(-2000); });
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    if (!line.trim()) return;
    let event;
    try { event = JSON.parse(line); } catch { tails.stdout = (tails.stdout + line).slice(-2000); return; }
    onLine(event);
  });
  const ended = new Promise((resolve, reject) => {
    child.on("error", (error) => reject(new Error(`Could not start ${label}: ${error.message}`)));
    // The stream can still be draining when the process closes; let it finish.
    child.on("close", (code, signal) => setImmediate(() => resolve({ code, signal })));
  });
  const reason = () => (tails.stderr || tails.stdout).trim().split("\n").filter(Boolean).slice(-3).join(" · ");
  return { child, ended, reason, stop: () => { try { child.kill("SIGINT"); } catch { /* already gone */ } } };
}

/**
 * Run Claude Code for one turn. Resolves with the result event's facts once the process ends;
 * rejects when it ends with no result. `stop()` ends the turn the way Ctrl-C would.
 */
export function runClaude({ binary, args, cwd, env = process.env, onEvent = () => {} }) {
  let result = null;
  const run = spawnJsonLines({ binary, args, cwd, env, label: "Claude Code", onLine: (event) => {
    if (event?.type === "result") result = event;
    try { onEvent(event); } catch { /* a listener's problem is not the run's */ }
  } });
  const done = run.ended.then(({ code, signal }) => {
    if (result) return { sessionId: String(result.session_id || ""), text: String(result.result || ""), turns: Number(result.num_turns) || 0, costUsd: Number(result.total_cost_usd) || 0, isError: result.is_error === true, stopped: signal === "SIGINT" };
    const reason = run.reason();
    throw new Error(signal ? `Claude Code was stopped (${signal})` : `Claude Code ended (exit ${code}) without a result${reason ? `: ${reason}` : ""}`);
  });
  return { child: run.child, done, stop: run.stop };
}

/**
 * Run Codex for one turn, the same contract as `runClaude`: the thread id is the session, the
 * last agent message is the text, and a turn that never reached `turn.completed` is an error
 * with the reason Codex gave. Codex reports token usage, not a price, so the cost is 0.
 */
export function runCodex({ binary, args, cwd, env = process.env, onEvent = () => {} }) {
  let threadId = "";
  let text = "";
  let completed = false;
  let failure = "";
  const run = spawnJsonLines({ binary, args, cwd, env, label: "Codex", onLine: (event) => {
    if (event?.type === "thread.started") threadId = String(event.thread_id || "");
    else if (event?.type === "item.completed" && event.item?.type === "agent_message") text = String(event.item.text || "");
    else if (event?.type === "turn.completed") completed = true;
    else if (event?.type === "turn.failed") failure = String(event.error?.message || "the turn failed");
    else if (event?.type === "error") failure = String(event.message || "Codex reported an error");
    try { onEvent(event); } catch { /* a listener's problem is not the run's */ }
  } });
  const done = run.ended.then(({ code, signal }) => {
    if (completed) return { sessionId: threadId, text, turns: 1, costUsd: 0, isError: false, stopped: signal === "SIGINT" };
    if (threadId && failure) return { sessionId: threadId, text: failure, turns: 1, costUsd: 0, isError: true, stopped: signal === "SIGINT" };
    const reason = failure || run.reason();
    throw new Error(signal ? `Codex was stopped (${signal})` : `Codex ended (exit ${code}) without finishing the turn${reason ? `: ${reason}` : ""}`);
  });
  return { child: run.child, done, stop: run.stop };
}

/**
 * "Sign in with Claude": Claude Code's own sign-in (`claude auth login --claudeai`), run on the
 * person's machine and held by the Studio, because nothing an agent starts outlives its turn. tapp
 * never sees the account's token: Claude Code keeps it, as it does when someone signs in from a
 * terminal (ADR-0012). Resolves to { child, url } once Claude Code prints its sign-in link, or null
 * if it never does — the child is then stopped. A sign-in nobody finishes is stopped by the caller.
 */
export async function startClaudeSignIn({ binary, env = process.env, spawnImpl = spawn, timeoutMs = 20_000 } = {}) {
  const child = spawnImpl(binary, ["auth", "login", "--claudeai"], { env, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
  let text = "";
  const url = await new Promise((resolve) => {
    const onData = (chunk) => {
      text += chunk;
      const found = text.match(/https:\/\/claude\.(?:ai|com)\/oauth\/authorize\S*/);
      if (found) resolve(found[0]);
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("close", () => resolve(null));
    child.on("error", () => resolve(null));
    setTimeout(() => resolve(null), timeoutMs);
  });
  if (!url) { try { child.kill("SIGTERM"); } catch { /* gone */ } return null; }
  return { child, url };
}
