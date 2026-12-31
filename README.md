# Tapp

**Tapp lets coding agents verify UI changes on real iOS, Android, and web surfaces, plus Mac apps.**
Your agent opens the app, taps through it like a person, and shows you what works and what breaks.

[![CI](https://github.com/aarwitz/tapp/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/aarwitz/tapp/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/%40aarwitz%2Ftapp?color=cb3837&label=npm)](https://www.npmjs.com/package/@aarwitz/tapp)
[![license](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)

[![Claude Code uses tapp to drive Apple Maps on an iPhone simulator, nasa.gov in a browser and Chess on a Mac; then the tapp Studio tests nasa.gov like a customer](https://raw.githubusercontent.com/aarwitz/tapp/main/docs/assets/tapp-demo.webp)](https://runtapp.com/)

## Start

**With your coding agent** (Claude Code, Codex, Cursor, Copilot):

```bash
npx -y skills add aarwitz/tapp --skill tapp
```

Then ask it: *"Use Tapp to test this app."* No account, API key or MCP server needed.

**Without one:** type a website into [runtapp.com](https://runtapp.com/), or open the same Studio on your
own machine to test a project:

```bash
npx -y @aarwitz/tapp@latest app
```

**From the command line:**

```bash
npx -y @aarwitz/tapp@latest init . --explore  # build and explore your app
npx -y @aarwitz/tapp@latest look              # screenshot one screen
npx -y @aarwitz/tapp@latest explore https://example.com --read-only
npx -y @aarwitz/tapp@latest run .tapp/flows/smoke.yml  # replay, no AI
```

## What it runs on

| | Needs |
|---|---|
| **Web** | Nothing extra; `doctor --fix` installs the browser |
| **iOS** | A Mac with Xcode; simulator or a real iPhone |
| **Android** | `adb` with an emulator or device |
| **Mac apps** | The Accessibility permission |

Node 20 or newer. `npx -y @aarwitz/tapp@latest doctor` checks your machine and says what is missing.

## Keep it working in CI

Save the journeys that matter and replay them on every pull request, with no AI involved. Exploring only
reports what it saw. Only the repository-connected gate decides `pass`, `fail`, or `inconclusive`.

```yaml
- uses: aarwitz/tapp@v0.35.20 # or pin the reviewed release commit SHA
  with:
    platform: web
    url: http://localhost:3000
```

## More

[Full reference](docs/REFERENCE.md) · [Agent playbook](AGENTS.md) ·
[VS Code extension](https://marketplace.visualstudio.com/items?itemName=lidi-solutions.tapp) ·
[Feedback](https://github.com/aarwitz/tapp/issues) ·
[Paid pilot for teams](https://github.com/aarwitz/tapp/issues/new?template=founding-pilot.yml)

The CLI runs on your machine and uploads nothing unless you turn it on. [MIT](./LICENSE).
