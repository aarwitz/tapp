---
name: tapp
description: Use Tapp to see, drive, explore, and verify real application surfaces on iOS simulators, real iPhones, Android emulators/devices, the web, or macOS desktop apps. Use when a user asks an agent to test an app or UI change, find bugs, inspect or screenshot a screen, exercise a journey, create a replayable flow, gather release evidence, run the deterministic Tapp gate, or check a live website, production, or a site they do not own without touching it (read-only audit). Also use when the user mentions Tapp, @aarwitz/tapp, tapp_* tools, .tapp artifacts, or asks whether agent-authored UI actually works.
---

# Tapp

Use Tapp as the app's hands and eyes. Work on the real UI surface and show evidence; do not claim a
screen or journey works from source inspection alone.

## Choose the smallest operation

| Intent | Operation |
|---|---|
| See or screenshot one screen | `look` / `tapp_look` |
| Inspect controls on the current screen | `look --tree` / `tapp_look {tree:true}` |
| See what a finished run saw | `look <capture>` / `tapp_look {capture}` — add `at` for one screen's frame, `frames:true` to scan |
| Reach a named screen/control | `explore --goal` / `tapp_explore {goal}` (source + observed UI Map fast path) |
| Drive a specific journey | `tapp_session` start → act → end |
| Find bugs autonomously (owned app/environment; it clicks) | `explore` / `tapp_explore` |
| Check production or a site you do not own (never clicks) | `explore --read-only` / `tapp_explore {readOnly:true}` |
| Read what a web page SAYS (JavaScript-rendered pages included) | `tapp look <url> --text` — `--tree` lists what you can ACT ON and carries no prose |
| Drive a page step by step, keeping its state | `tapp session start <url>` → `tap`/`type --into`/`wait`/`tree` → `end` (`tapp_session` over MCP) |
| Use a Mac app | `look /Applications/X.app --tree` / `tapp_look {appPath, tree:true}` for control names, then `run` / `tapp_run` a `platform: macos` Flow of `tap:` steps; `explore X.app` finds bugs |
| Preserve a journey | `tapp_session {action:"save_flow"}`; replay it with `run` / `tapp_run` |
| Decide whether a merge passes policy | `ci`; exploration never decides this |

Prefer connected `tapp_*` MCP tools: they keep sessions alive and return screenshots inline. Otherwise
run Tapp from the app repository. The core workflow needs no MCP, account, API key or global install.

**Use the version the project pins.** Where `.tapp/version` exists it is this project's engine, may
be enforced, and a result from any other engine is not evidence about it — substitute it everywhere:
`npx -y @aarwitz/tapp@$(cat .tapp/version)`. `@latest` below applies only when nothing is pinned.

## Start source-connected

When the user asks for a general first test of a repository:

1. If `.tapp/application-model.json` exists, run `npx -y @aarwitz/tapp@latest explore`.
2. Otherwise run `npx -y @aarwitz/tapp@latest init . --explore` or call `tapp_init` with
   `{operation:"explore", projectDir:"."}`.
3. If Tapp returns `target-selection-required`, present its actual choices and ask the user to pick.
   Never guess among multiple targets. Re-run with the selected platform/target exactly as Tapp
   instructs.
4. If a prerequisite is missing, call `tapp_doctor` when MCP is connected or run
   `npx -y @aarwitz/tapp@latest doctor`, apply only the stated remediation that is in scope, and
   retry once.

For a focused request in an already-grounded repository, use the requested target directly rather
than starting another broad exploration. If `.tapp/ui-map.json` does not exist yet, ground it once
with `init . --explore`; source alone can locate a surface but cannot authorize unobserved taps.
Targets may be a repository path, Xcode container, `.app`, iOS bundle id, APK plus Android app id,
or owned HTTP(S) URL. Never explore a third-party web property: exploration clicks and types.

## Navigate like a source-connected expert

When the user names a screen, control, or UI condition, do not discover the app one screenshot at a
time. Start from the repository source, then use Tapp's observed navigation evidence:

1. In a source repository, run `npx -y @aarwitz/tapp@latest explore --goal "<exact request>" [target]`;
   it selects the reviewed model target and prepares web, iOS, or Android from source. In an active MCP
   session call `tapp_explore {goal}`; for managed web, `tapp_session {action:"start"}` can also take
   `projectDir` and `focus` without retyping the URL.
2. Tapp searches owned source, reconciles the likely surface with `.tapp/ui-map.json`, and executes
   the shortest runtime-observed route in one call. Read its final tree before visual assertions.
3. If Tapp returns source evidence but no replayable route, inspect the cited file/line and relevant
   router/navigation source. Do not wander blindly or invent a path; ground the map or drive only a
   route supported by that source evidence.

A fresh repository needs one grounding exploration before `--goal` can replay a route. Source can
locate an unobserved surface, but it never authorizes unobserved taps.

Source establishes intent and location; the real UI establishes behavior. A URL-only target has no
source advantage and correctly falls back to runtime observation.

## Observe honestly

Exploration returns findings, coverage, evidence, and `inconclusive`; it does not return a score or
ship verdict. Report:

- target and platform;
- screens/actions and whether coverage was conclusive;
- deterministic versus advisory finding counts;
- each important finding and its evidence/report path;
- what Tapp explicitly did not check.

Evidence is the capture the command just returned. `~/.tapp/captures/` is shared by every project on
the machine; `tapp_report` shows only this project's and labels each with its provenance. Never
cite or reuse another project's capture, and never borrow one as a fixture — make a fresh one.

If `inconclusive: true`, explain the blocker. A login wall or missing test data is not a pass. Ask for credentials or
launch configuration instead of rerunning blindly. Any human check you cannot pass (🛡️ `botProtection`, a slider, a hold
button) refuses robots, not people: say it could not be tested, never broken. Word role checks as what each account sees. Do not infer content accuracy, privacy, brand
or business guarantees from a generic crawl; those need a reviewed Flow, Scenario, contract, verifier, or human review.

When a screenshot path is printed, open it with the client's image-reading tool before describing the screen. For web, use `--watch` when the human wants to follow Tapp's controlled browser. For iOS,
point the human to the report's exploration recording when available.

## A real iPhone
For someone's own iPhone, call `tapp_doctor` (CLI `doctor`): its iPhone steps are each checked on this machine and the first unchecked one says exactly what to do — tell them that one step in its words, wait, check again; never recite steps from memory or call one done the doctor has not checked. Only the person signs in to Xcode (a free Apple ID works), trusts this computer, turns on Developer Mode and trusts their developer certificate; tapp signs and starts its own runner (`doctor --fix`, or the first run). Several signing teams: ask which is theirs, then `doctor --ios-team TEAMID`. Run with `--device phone` (MCP `device:"phone"`). On a phone tapp declines permission prompts and answers `refused` for controls that could spend money, message someone or change their account — say so and leave that step to them. No video on a phone; screenshots are kept.

## Drive safely

After the focused fast path, prefer batched `steps` or `script` (local web: async Playwright body with `page`, `context`, `log`, and `tapp` helpers including `tapp.locate()`, `tapp.tap()`, `tapp.type()`, `tapp.saveFlow(name, steps)`) over one-tap-per-turn driving. Pass `id` directly to `type` (no separate `tap` needed); pass `actor` to hold concurrent multi-role web sessions (`admin`, `customer`). Read returned `elements[]` (or deltas on same-screen acts) before tapping, check `hittable`, wait for async content, and end the session when finished. On the web, look under the page with `source`, `network`, `request`, and `evaluate`; then prove each suspicion in the page before reporting it.

Do not edit the app merely because testing found a defect unless the user also asked for a fix. State what the evidence proves and what remains untested.

## File feedback on tapp itself — don't just work around it

A rough edge in Tapp (not the app under test) deserves its own report, filed the moment you
notice — not after you've already found a workaround and moved on. Draft with `tapp_feedback` or
`npx -y @aarwitz/tapp@latest feedback "title"` (draft only; `submit:true` needs the user's OK, it's
public) whenever: documented/expected behavior doesn't match reality; the underlying platform
tooling (simulator/emulator/browser) crashes or hangs, not the app under test; you had to invent a
workaround to finish a straightforward task; a result reported `ok`/`inconclusive` but clearly
shouldn't have; or you're unsure whether something is a real app finding or a Tapp bug. One report
per issue; when unsure, file — a closed non-issue costs nothing, an unreported bug stays a bug.

Older verbs and tool names (`audit`, `focus`, `open`, `tree`, `tapp_session_start`, …) still work for one minor version and print their new form.
Read [references/commands.md](references/commands.md) only for exact CLI/MCP syntax, Flow replay, credentials, or platform prerequisites.
