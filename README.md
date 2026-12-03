# learnharness-mcp

Local stdio MCP server for LearnHarness lessons compatible with Codex, T3 Code, and generic MCP clients (`--host codex|generic --access connection`).

## Architecture highlights

- **Stdio MCP server (`src/mcp/server.mjs`):** Serves lesson state, practice turns, and UI resources over Model Context Protocol on Node 24 without a separate build step.
- **Sandboxed coding runner (`src/coding.mjs`, `src/coding-worker.mjs`):** Executes learner submissions inside an isolated QuickJS WebAssembly runtime with CPU/capability isolation.
- **FSRS spaced-repetition scheduler (`src/flashcards.mjs`):** Manages decks, reviews, and due scheduling backed by durable local lesson state.
- **Optimistic concurrency:** State mutations validate `expectedRevision` tokens to prevent stale overwrites across clients and reconnects.
- **Isolated notation renderer (`src/notation.mjs`, `src/notation-worker.mjs`):** Renders SMILES, ABC music notation, and TikZ diagrams in a separate worker process.
- **Self-contained MCP App UIs (`t3/workbench-app.html`, `src/inline/`):** Serves prebuilt interactive HTML card bundles over `ui://learnharness/lesson-v6.html` (`58` passing tests across `10` core Node test files).

## Quick start

Run with Node 24.12+ and an existing `@modelcontextprotocol/sdk` `1.32.0` installation:

```sh
node src/mcp/server.mjs \
  --config <path-to-enrollment.json> \
  --sdk-root <path-to-mcp-sdk-1.32.0-dir> \
  --host codex \
  --access connection
```

### Example `enrollment.json`

Keep private enrollment configuration and lesson state/materials outside this repository:

```json
{
  "version": 1,
  "accessPolicy": "connection",
  "workspaceRoot": "<path-to-data-dir>",
  "lessons": [
    {
      "scopeId": "<scope-id>",
      "chatId": "<lesson-id>",
      "kind": "teach",
      "stateRoot": "state",
      "exportRoot": "exports",
      "materials": [
        {
          "id": "<material-id>",
          "label": "Lesson notes",
          "kind": "notes",
          "file": "materials/notes.md"
        }
      ]
    }
  ]
}
```

See [docs/STANDARD-MCP.md](docs/STANDARD-MCP.md) and [docs/T3-INTEGRATION.md](docs/T3-INTEGRATION.md) for protocol and client integration details.

### Zero-friction enrollment & drop-in materials (`connection` mode)

In `--access connection` mode, agents can enroll new lessons and ingest materials via `learning_command` without hand-editing `enrollment.json` (`--access native` keeps enrollment locked):

- **Enroll (+ initialize) a lesson:** `{"op": "enroll", "chatId": "my-lesson", "kind": "teach", "title": "...", "goal": "..."}` (supports optional `scopeId`, `enableKnowledge`, `enableJobs`).
- **Drop in notes, PDFs, links, or media:** `{"op": "material", "chatId": "my-lesson", "action": "add", "id": "src-1", "label": "...", "kind": "notes|pdf|link|media", "content|sourcePath|url": "...", "notes": "...", "expectedRevision": 0, "authorship": "host-agent"}` validates, saves inside `workspaceRoot/materials/<chatId>/`, updates `enrollment.json`, and attaches the source immediately (for `media`, `sourcePath` records path/size/mtime metadata rather than copying multi-GB video files).

## Interactive card UI bundles

`t3/workbench-app.html` (and legacy `t3/app.html`) are prebuilt self-contained MCP App HTML bundles served directly by the MCP server over `ui://learnharness/lesson-v6.html` when Codex or T3 Code renders interactive lesson cards. Rebuild them with `node build-t3.mjs <toolchain-dir>` if you modify the app frontend (`src/t3/app.mjs`).

## Local tests

Requires Node 24.12.x (`stripTypeScriptTypes`):

```sh
node --test test/backend.test.mjs test/coding.test.mjs test/flashcards.test.mjs test/graph-audit.test.mjs test/knowledge.test.mjs test/material-jobs.test.mjs test/package-repair.test.mjs test/presentation.test.mjs test/propositions.test.mjs test/visual-replacement.test.mjs
```

DOM/notation integration tests (`*.dom.test.mjs`, `notation.integration.test.mjs`) additionally require setting `LH_TEST_TOOLCHAIN` to a directory providing `jsdom` `29.1.1` and React `19.2.8` (see `package.json`).

## Data & license

Keep `enrollment.json`, `data/`, `exports/`, and `local-enrollment.json` outside the public tree.

Licensed under **AGPL-3.0-only** ([LICENSE](LICENSE)). Derives state contracts, question behavior, plan algorithms, and interaction logic from [LearnHarness](https://github.com/amosblomqvist/learnharness) (`v0.3.4`, commit `6cba9c8c5afe8a63f47ea4ebae6e91d8a205cebb`); see [NOTICE.md](NOTICE.md) and [t3/THIRD-PARTY-NOTICES.txt](t3/THIRD-PARTY-NOTICES.txt).
