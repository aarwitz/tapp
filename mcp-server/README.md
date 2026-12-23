# `mcp-server/` — Tapp Core Node.js Engine

> **Naming note:** This folder is named `mcp-server/` for historical reasons, and changing it would churn hundreds of imports and package paths for zero user value. It is **not** MCP-only.

Everything in `src/` is Tapp's shared Node.js engine:
- **Hosted web app (`app.runtapp.com`):** `src/browser-product.js` + `src/customer-visit.js` run directly in Node and call the Anthropic Messages API directly — **no MCP protocol** is used.
- **CLI / local runner (`npx @aarwitz/tapp`):** `bin/tapp.js` imports these modules directly for Web, iOS Simulator, Android, macOS, Flow replay, and `tapp ci` — **no MCP required**.
- **Optional MCP server (`tapp mcp`):** `src/index.js` is only one optional delivery adapter for IDE agents (Cursor, Claude Code, VS Code).
