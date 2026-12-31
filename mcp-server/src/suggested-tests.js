// What is worth checking on this site from now on, and is it a test that works?
//
// A visit is a person's one pass through a place; what they happened to press is not a test. After
// they leave, the model that watched is asked what the owner would really want to know had broken,
// and writes that as steps in the ordinary Flow vocabulary. Each idea is tried once, for real,
// before the owner ever sees it, and comes back for correction if it fails. Nothing here is saved
// or scheduled: that takes the owner's yes (browser-product.js, /api/tests).
import { validateFlowSteps } from "./flow-runtime.js";

const ACTIONS = new Set(["login", "open_url", "tap", "type", "select", "press", "wait_for", "assert_exists", "assert_absent", "assert_text"]);
const CHECKS = new Set(["assert_exists", "assert_text"]);

export const SUGGEST_TEST_TOOL = {
  name: "suggest_test",
  description: "Only when you are asked for tests, after the visit: propose one thing worth checking on this site from now on.",
  input_schema: {
    type: "object",
    properties: {
      name: { type: "string", description: "What it makes sure of, as the owner would say it, under 60 characters: 'People can reach the tax team'" },
      why: { type: "string", description: "One sentence: what it would cost them if this broke and nobody noticed" },
      steps: {
        type: "array",
        description: "Each item has exactly one key: {\"open_url\": \"/path\"}, {\"tap\": \"Label\"}, {\"tap\": {\"target\": \"Accept\", \"optional\": \"true\"}}, {\"type\": {\"field\": \"Search\", \"value\": \"tax\"}}, {\"select\": {\"field\": \"Size\", \"value\": \"M\"}}, {\"press\": \"Enter\"}, {\"wait_for\": \"text\"}, {\"assert_exists\": \"text\"}, {\"assert_absent\": \"text\"}, {\"assert_text\": {\"of\": \"text\", \"contains\": \"text\"}}, {\"login\": true} to sign in with the owner's test account",
        items: { type: "object" },
      },
      needs: { type: "string", description: "Leave empty if it can run as it is, which is most of the time; notes and advice do not belong here. Otherwise what the owner would have to give or allow, in plain words: a test account, the shop's test card, a yes to sending one marked test message." },
      needs_kind: { type: "string", enum: ["test_account", "permission_to_send", "test_payment", "other"], description: "Only with needs" },
    },
    required: ["name", "why", "steps"],
  },
};

const brief = ({ url, site, recordedSteps, viewport, device }) => [
  "The visit is over, and you are no longer that person. You are now helping the owner decide what should be checked on this site every day from now on.",
  site ? `The site: ${site}` : "",
  `What was pressed on the way (${device || "a computer"}, ${viewport}): ${JSON.stringify(recordedSteps.slice(0, 30))}`,
  "Think about what the people behind this site depend on. If something here quietly broke tonight, what would they be upset to learn a week later? Suggest that with suggest_test, one call for each. It may be one thing, a few, or nothing at all: if nothing here is worth a daily check, say so in a sentence and stop. Do not turn the visit into a test just because it happened.",
  "A test is replayed exactly, with nobody thinking, so it has to stay true on an ordinary day when nothing is wrong:\n- start from the page the test is about and use the words you actually saw on controls, exactly;\n- end by checking for something that is only there if it worked;\n- never rest on what changes by itself: dates, prices, stock, counts, news, rotating banners, search results in a particular order;\n- mark a cookie or promo pop-up step optional.",
  `Steps that send, pay or book are refused on a live site. Stop just before them, and check that the way there is open. If a test is only worth having when it goes all the way, write it anyway and say in "needs" what the owner would have to provide. ${new URL(url).host} is the only site it may open.`,
].filter(Boolean).join("\n\n");

/** Turn the model's proposal into a Flow, or say what is wrong with it in words it can act on. */
export function flowFromSuggestion(input, { url, device = "", viewport = "" }) {
  const name = String(input?.name || "").replace(/\s+/g, " ").trim().slice(0, 80);
  if (!name) return { error: "It needs a name." };
  const steps = [];
  for (const raw of (Array.isArray(input.steps) ? input.steps : []).slice(0, 25)) {
    const entries = raw && typeof raw === "object" ? Object.entries(raw) : [];
    if (entries.length !== 1) return { error: `Each step has exactly one key; got ${JSON.stringify(raw)}.` };
    const [action, value] = entries[0];
    if (!ACTIONS.has(action)) return { error: `'${action}' is not a step. Use one of: ${[...ACTIONS].join(", ")}.` };
    if (action === "open_url") {
      let to;
      try { to = new URL(String(value), url); } catch { return { error: `${value} is not an address.` }; }
      const bare = (host) => host.replace(/^www\./, "");
      if (!/^https?:$/.test(to.protocol) || bare(to.host) !== bare(new URL(url).host)) return { error: `A test stays on this site; ${to.href} is somewhere else.` };
      steps.push({ open_url: to.href });
    } else if (action === "login") steps.push({ login: { email: "$TEST_EMAIL", password: "$TEST_PASSWORD" } });
    else steps.push({ [action]: value });
  }
  if (!steps.some((step) => CHECKS.has(Object.keys(step)[0]))) return { error: "It never checks anything. End with something that is only there if it worked." };
  // The first step is usually "open the page the test is about"; that is simply where it starts.
  const start = steps[0].open_url && steps.length > 1 ? steps.shift().open_url : url;
  const flow = { name, platform: "web", url: start, ...(device ? { device } : {}), ...(viewport ? { viewport } : {}), ...(steps.some((step) => step.login) ? { actor: "default" } : {}), steps };
  const problems = validateFlowSteps(flow, "web");
  return problems.length ? { error: problems.slice(0, 3).join("; ") } : { flow };
}

const failedDetail = (result) => {
  for (const line of result?.lines || []) {
    const match = String(line).match(/^OCQA_FLOW_STEP:(\{.*\})$/);
    if (!match) continue;
    try { const step = JSON.parse(match[1]); if (step.status !== "pass" && step.status !== "skip") return `step ${step.index} (${step.action} ${step.target || ""}): ${step.detail || step.status}`; } catch { /* torn line */ }
  }
  return "it did not finish";
};

/**
 * @param ask  sends `messages` as they stand and returns the model's reply
 * @returns [{ name, why, needs, flow, tried }]; `tried` is true once it ran here and passed.
 */
export async function suggestTests({ url, messages, recordedSteps, site = "", device = "", viewport = "", ask, onProgress = () => {}, runFlow = null }) {
  const run = runFlow || (await import("./web-flow.js")).runWebFlow;
  onProgress({ phase: "tests", text: "Thinking about what is worth checking from now on" });
  const request = { type: "text", text: brief({ url, site, recordedSteps, viewport, device }) };
  const last = messages.at(-1);
  if (last?.role === "user" && Array.isArray(last.content)) last.content.push(request);
  else messages.push({ role: "user", content: [request] });

  const kept = new Map();
  for (let round = 0; round < 3; round += 1) {
    const reply = await ask();
    const blocks = Array.isArray(reply?.content) ? reply.content : [];
    messages.push({ role: "assistant", content: blocks });
    const calls = blocks.filter((block) => block.type === "tool_use");
    if (!calls.length) {
      const said = blocks.filter((block) => block.type === "text").map((block) => block.text).join(" ").replace(/\s+/g, " ").trim();
      if (said && !kept.size) onProgress({ phase: "tests", text: said.slice(0, 600) });
      break;
    }
    const results = [];
    let corrections = false;
    for (const call of calls) {
      const answer = (content) => results.push({ type: "tool_result", tool_use_id: call.id, content });
      if (call.name !== "suggest_test") { answer("The visit is over."); continue; }
      const { flow, error } = flowFromSuggestion(call.input, { url, device, viewport });
      if (error) { corrections = true; answer(`Not usable yet: ${error} Suggest it again, corrected, or leave it.`); continue; }
      const suggestion = { name: flow.name, why: String(call.input.why || "").replace(/\s+/g, " ").trim().slice(0, 300), needs: String(call.input.needs || "").replace(/\s+/g, " ").trim().slice(0, 300), flow };
      if (flow.actor && !suggestion.needs) suggestion.needs = "A test account it can sign in with.";
      if (suggestion.needs) suggestion.needsKind = flow.actor ? "test_account" : ["permission_to_send", "test_payment"].includes(call.input.needs_kind) ? call.input.needs_kind : "other";
      if (suggestion.needs) { kept.set(flow.name, { ...suggestion, tried: false }); answer("Noted. The owner will be asked for that."); continue; }
      onProgress({ phase: "tests", text: `Trying it out: ${flow.name}` });
      let result = null;
      let trouble = "";
      try { result = await run({ flow, guard: true }); } catch (runError) { trouble = String(runError?.message || runError).slice(0, 300); }
      if (result?.passed) { kept.set(flow.name, { ...suggestion, tried: true }); answer("Tried it: it works."); }
      else { corrections = true; answer(`Tried it and it failed at ${trouble || failedDetail(result)}. If the test is wrong, suggest it again under the same name with that fixed. If it cannot be made reliable, leave it.`); }
    }
    if (!corrections) break;
    messages.push({ role: "user", content: results });
  }
  return [...kept.values()];
}
