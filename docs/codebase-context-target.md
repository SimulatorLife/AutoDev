# Codebase Context Target State

## Goal

Reduce repeated repository exploration and **time-to-first-edit** by giving agents persistent, queryable codebase context instead of rebuilding the same understanding on every task.

The target state is:

> **Persistent repository understanding + targeted investigation, not exhaustive rediscovery on every task.**

Prefer indexed/deterministic tooling for mechanical discovery and graph traversal. The agent should reason over that context rather than reconstructing repository structure through dozens of searches, file reads, and navigation calls.

## Tool Responsibilities

Choose the narrowest authorized capability for the information needed. The implementations below are AutoDev's configured defaults, not mandatory dependencies of general skills. If one is unavailable or unindexed, use authorized alternatives; report missing required evidence.

### code-graph — structural repository understanding

Use the `code-graph` MCP server for:

- transitive callers and callees, with call sites (`find_callers`, `find_callees`, `depth` up to 10)
- module dependencies and importers, transitively (`file_dependencies`, `direction: "imports" | "importers"`): the blast radius of a file
- the symbol handles those queries take (`find_symbols`, a name lookup, not concept search)
- the graph's own state (`graph_status`)

Prefer it over repeated step-by-step LSP or file traversal when the question is relational or architectural. For one exact hop with compiler semantics, LSP references stay authoritative; for an unknown concept, use CCC.

**Engine.** The graph is built by [`@lzehrung/codegraph-core`](https://www.npmjs.com/package/@lzehrung/codegraph-core) 3.7.0 (MIT), an exact pin in `runtime/package.json`. It is a Node library, not a server: AutoDev calls its programmatic API (`createAgentSession`, `findCallersWithSession`, `findCalleesWithSession`, `workspaceSymbolsWithSession`, `tool_getDependencies`, `tool_getReverseDependencies`). Parsing is native Tree-sitter through `@lzehrung/codegraph-native` 2.7.0, which ships prebuilt N-API binaries as integrity-pinned optional dependencies for darwin x64/arm64, linux gnu/musl x64/arm64 and win32 x64/arm64; no install script runs and nothing is downloaded at install time. Storage is the built-in `node:sqlite` plus a disk cache. The library sends no telemetry; its only network code is an opt-in GitHub PR provider AutoDev never enables, and the only process it spawns is local `git`. Release 3.7.0 imports `smol-toml` without declaring it; `pnpm-workspace.yaml` declares it through `packageExtensions` (no patch, no fork) until upstream fixes the manifest.

**Ownership.** The dependency owns parsing, extraction, the graph and its queries. AutoDev owns everything around them:

| Concern                    | Owner                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Workspace admission        | `CodeGraphService` refuses the home directory, its ancestors and the filesystem root; the gateway admits the workspace per role grant as for every workspace-dependent server                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Path confinement           | `file_dependencies` resolves `file` inside the admitted root and refuses anything outside it; workspace-control nominates the path; symlinks that leave the root are excluded by the library                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Configuration              | `useConfig: false`: a repository's own `codegraph.config.json` can neither widen discovery nor break loading                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Cache location             | `<AutoDev state>/code-graph/<sha256(physical workspace path)>`, mode 0700, never inside a repository; the Seatbelt profile allows writes there and nowhere else, with no network                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Concurrency                | one exclusive directory lease per workspace cache per process; a second AutoDev process is told to query through the shared gateway instead of racing the writer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Lifecycle and bounds       | one engine child process per gateway (`--max-old-space-size=4096`, no gateway credentials in its environment), so builds never block the gateway's event loop and memory exhaustion or a native crash stops only the engine; it stops after ten minutes without a call or a build, which returns all its memory (the parser's native memory outlives a worker thread); at most two workspaces loaded, least recently used evicted (its disk cache stays warm)                                                                                                                                                                                           |
| Deadlines and cancellation | a call waits 30 s, then answers with indexing progress while the build continues; MCP cancellation ends the wait                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Recovery                   | a stopped engine fails its waiting calls with the cause and the next call restarts it from the disk caches; an unreadable cache is deleted and rebuilt once; a failed build is retried after 30 s, not on every call                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Readiness                  | a loaded, published snapshot, never the existence of a cache; `graph_status` reports `not_built`, `indexing`, `ready`, `refreshing` or `failed`, with file count, parser coverage, build time, progress, pending changed files and the last failure; the read-only Control API operation `get-workspace-code-graph-status` projects these fields (plus distinct `no_checkout` and `unavailable` states, omitting the absolute workspace root) from the installed shared gateway onto the Console workspace detail page. The page streams this panel behind its own Suspense boundary so a pending graph read does not delay the other workspace content |
| Freshness                  | every query checks the working tree (`freshness.policy: "check"`); a change starts an incremental refresh and the answer comes from the previous snapshot labelled `stale` with the changed files, until the refresh publishes                                                                                                                                                                                                                                                                                                                                                                                                                          |
| MCP exposure               | the gateway and install preflight serve `code-graph` in-process through `connectCodeGraphInMemoryBackend`, like `commands`; standalone clients launch `runtime/src/mcp/code-graph-main.ts` from the installed source tree through `run-autodev-mcp.sh`. Every tool is read-only (`readOnlyHint`, no open world)                                                                                                                                                                                                                                                                                                                                         |

Indexing is never an agent action: there is no index, delete or job tool, and the first query or `graph_status` call starts the build.

**Measured (2026-12-16, macOS arm64, Node 26.13.1, a `git archive` of this repository, about 1,760 files):** cold build 18–21 s, about 1.1 GB RSS (1.5 GB peak); warm reload from the disk cache 1.0–1.5 s at about 400 MB; cache about 183 MB. After a create, rename, edit or delete, the next query answered `stale` from the previous snapshot immediately, and the refreshed answer was correct within 4–43 s (a warm refresh measured 2.4 s). For a five-caller ground truth it named all four named callers; the fifth, a top-level statement in a test file, has no enclosing symbol to attribute.

**Language coverage:** the pinned native backend reports C, C++, C#, CSS, Go, HTML, Java, JavaScript, Kotlin, Less, PHP, Python, Ruby, Rust, SCSS, SQL, Swift, Terraform, TypeScript, TSX and Zig (`getNativeTreeSitterSupportedLanguageIds()`, 3.7.0). GML is unsupported by every candidate evaluated, including the previous CodeGraphContext; LSP and text search remain the tools for GML. `install-check` reports whether the native backend loads on the host (`dependencies.ts check-code-graph`).

**Selection evidence (2026-12-16).** Candidates were run against the same checkout and known-caller ground truth:

| Candidate                                                       | Result                                                                                              | Decision                                                                                                                                                                                                                                                                                                                                         |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@lzehrung/codegraph-core` 3.7.0                                | Programmatic API; incremental, persistent, out-of-repo cache; native prebuilt parsers; no telemetry | **Selected**                                                                                                                                                                                                                                                                                                                                     |
| `@colbymchenry/codegraph` 1.6.7                                 | Accurate (also attributed the test caller); 36 s cold, 1.6 GB; fast incremental sync                | Rejected: its database always lives inside the repository (`<root>/.codegraph`), and it ships a 295 MB per-platform bundle with its own Node runtime                                                                                                                                                                                             |
| `@ataraxy-labs/sem` 0.30.1                                      | Fast (3.2 s cold) and accurate                                                                      | Rejected: a Rust CLI/MCP binary with no Node API, so it needs a subprocess; its postinstall downloads the binary (checksums from the same release); telemetry and cloud features need opt-out switches; it follows arbitrary caller-supplied repository paths and reads a parent repository from a nested workspace; no win-arm64 or musl builds |
| `@sdsrs/code-graph`, `ts-graph-mcp`, `codegraph-mcp`, MindGraph | Not benchmarked                                                                                     | Rejected on inspection: a binary MCP server, TypeScript-only with a heavy model dependency, not published to npm, or unrelated                                                                                                                                                                                                                   |
| CodeGraphContext 0.6.13 (previous)                              | pipx/Python with FalkorDB, patched in place                                                         | Removed                                                                                                                                                                                                                                                                                                                                          |

sem was audited before rejection: no AutoDev code, configuration, hook, test or install path used it. The sem-style summaries in some auto-commit messages come from tooling outside this repository, so there was no commit-description requirement to replace; the user-level sem install is the user's and is not touched by AutoDev.

**Out of scope until a proven need:** call paths between two given symbols, affected-test selection and a whole-repository dependency graph export. The library offers these; AutoDev exposes only the queries above, and adds others only when a measured task needs them.

### Filesystem MCP — deterministic path discovery

Use Filesystem for exact filenames, glob-based path enumeration, directory discovery, and unindexed files or assets. Its `search_files` matches paths, not file contents; `directory_tree` and `list_directory` inspect directory structure. CCC path filters restrict ranked indexed chunks and do not enumerate the filesystem. Keep both capabilities available.

The global RuleSync agent baseline owns routine discovery and exclusion guidance. Use the existing native `excludePatterns` argument on recursive discovery calls; preserve explicit inspection of excluded locations when authorized and relevant. Do not add a search wrapper, fork, or gateway middleware for this instruction-level optimization. Revisit native server-wide defaults if upstream supports them.

### CocoIndex Code (CCC) — semantic discovery

Use **CCC when the relevant code is not yet known by name/location**.

Examples:

- “Where is neutralization/overtaking behavior implemented?”
- “What controls cars bunching under braking?”
- “Where does intervention-phase dimming happen?”

Use semantic search to identify likely anchors, then inspect the relevant source or use available structural or language-aware analysis as needed rather than repeatedly searching.

**Provisioning and alternatives (2026-12-18).** CCC is retained as an isolated Python process boundary, provisioned reproducibly: the installer's pinned uv syncs the Runtime-owned, hash-locked project `runtime/src/shared/cocoindex-code/` into `$AUTODEV_HOME/tools/cocoindex-code/<uv.lock digest>/` on a uv-managed CPython, with no host Python, pipx or Homebrew (see [local setup](local-setup.md)). An embeddable Node replacement was benchmarked on this repository and not adopted; the measurements are in the [external executables record](autodev-console-target-state.md#dependency-ownership-and-maintainability).

### LSP MCP — precise language semantics

Use **LSP as the authority for compiler/language-server semantics**, including:

- exact definitions and references
- inferred types, hover information, and signatures
- implementations and precise type hierarchy
- diagnostics
- code actions, rename, and refactoring

LSP is a **precision tool**, not the default mechanism for manually exploring the whole repository.

**Demand-driven language support (target).** Language-server capabilities follow the languages and explicit configuration of each authorized managed workspace, not the implementation languages of AutoDev itself. Provide TypeScript/JavaScript (including TSX/JSX) and Python language-server support out of the box through AutoDev-owned, pinned pnpm dependencies and default language mappings, even when AutoDev contains no Python source. These default capabilities must require no separate operator installation or configuration; qualify Pyright for the Python default. Activate server processes lazily only for relevant workspaces or explicit operator requests. Other languages are opt-in: users must be able to install and register additional maintained LSP servers through documented, validated configuration (language/file mappings, executable and arguments, workspace-root discovery and initialization options), without modifying AutoDev source or rebuilding it. Reuse the same authorization, confinement, lifecycle and diagnostics for built-in and user-configured servers; do not execute arbitrary repository-supplied server commands without operator approval. Do not make optional servers or their runtimes mandatory host prerequisites. Use bounded language detection and lazy activation on relevant requests, reuse the existing LSP lifecycle owner, isolate workspace configuration and interpreter selection, and expose actionable missing/provisioning/unsupported status. Do not silently download tools outside the approved provisioning boundary. Stop idle servers according to the shared lifecycle policy. Prefer pinned pnpm-managed servers where qualified. Python project tooling may require a workspace-owned interpreter, but installing and operating AutoDev for non-Python workspaces must not require Python or pipx solely for LSP. Qualify clean non-Python installation, first Python use, mixed-language and concurrent workspaces, offline/unavailable provisioning and recovery across supported platforms.

**Current state (2026-12-16).** TypeScript and Python are served by pinned Runtime dependencies (`typescript-language-server`, and `pyright` 1.1.414 through `pyright-langserver --stdio`); neither needs Python or pipx, and pylsp is no longer provisioned. The launcher starts `lsp-mcp-server` in the Runtime directory `runtime/src/mcp/lsp-mcp/`, whose `lsp-mcp.json` selects Pyright; because the server reads its working directory's configuration first, a repository's `.lsp-mcp.json` cannot choose spawned commands. The same consequence shadows the upstream user-level `~/.config/lsp-mcp/config.json`; operator language servers are instead declared in `consumer.json` (`lsp.servers`), validated by the consumer schema (no relative commands, no replacing `typescript`/`python`, unique ids) and composed by the launcher into a private temporary configuration directory removed on exit (2026-12-18; verified live with the real `lsp-mcp-server`, unconfined and inside the read-only Seatbelt profile). Pyright qualification evidence is in the [external executables record](autodev-console-target-state.md#dependency-ownership-and-maintainability).

### Repomix — optional repository briefing

Use **Repomix only as a complementary high-level briefing layer**, not as AutoDev's code graph, default code-search tool, or a duplicate of code-graph.

A Repomix briefing is useful when a task needs high-level project context that is not already obvious from repository instructions or existing docs. Keep it focused on:

- `AGENTS.md` and other repository instructions
- skills/rules and development guidance
- architecture/design docs, TODOs, and project state
- manifests and important configuration
- high-level directory structure

Prefer full content for important docs/config, but omit source-code bodies or include only source directory structure where code-graph already represents implementation relationships. Do **not** use Repomix for symbol, caller, dependency, or implementation-location questions, and do not query Repomix and code-graph for the same fact.

Repomix is currently **not installed, registered as an AutoDev MCP server, or run automatically for tasks**. If a repository owner supplies a briefing, treat it as orientation rather than authoritative evidence about current source; confirm task-relevant implementation details through targeted source inspection and other available appropriate capabilities.

A bounded Repomix integration may be evaluated later if measurements show repeated rediscovery of high-level repository rules/docs. Any integration should remain optional, have explicit generation/freshness ownership, exclude implementation source already covered by code-graph, and avoid assuming unverified performance/compression benefits.

Conceptually:

```text
Repomix  → "What is this project, and what rules should I follow?"
CCC      → "Where is this concept implemented?"
code-graph → "How is the implementation connected?"
LSP      → "What exactly does the language/compiler know here?"
```

## Expected Task Flow

Select by information intent rather than imposing a fixed dependency order:

| Need                                                 | Suitable capability                                                                      |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Exact filenames, globs, directories, unindexed paths | Deterministic filesystem discovery                                                       |
| Unknown implementation or behavior                   | Semantic search; targeted text/source discovery if unavailable                           |
| Callers, imports, dependencies, blast radius         | Structural analysis; language-aware queries or targeted source inspection if unavailable |
| Exact definitions, references, types, diagnostics    | Language-aware analysis; targeted source and build/compiler evidence as appropriate      |
| Literal strings, configuration, documentation        | Text search and direct reads                                                             |
| Confirm implementation details                       | Targeted source inspection                                                               |

Skip discovery steps whose answers are already known. Verify index coverage and freshness when relying on indexed results. Use the available appropriate validation capability after changes. Do not query multiple tools for the same fact merely to increase confidence.

## Suspected Tool Overlap — Cross-Validate Before Restricting

Inspect the **actual installed/current versions and exposed MCP schemas** before disabling or hiding anything. The ownership below is the target hypothesis and must be verified against the real tools.

| Capability                         | Preferred owner | Overlap                                                       |
| ---------------------------------- | --------------- | ------------------------------------------------------------- |
| Natural-language/concept discovery | **CCC**         | LSP workspace/symbol search                                   |
| Known-symbol lookup                | **LSP**         | code-graph `find_symbols` (returns handles for graph queries) |
| Exact definitions                  | **LSP**         | source search                                                 |
| Exact references                   | **LSP**         | code-graph callers/importers are related but not equivalent   |
| Callers/callees                    | **code-graph**  | LSP call hierarchy                                            |
| Transitive callers/callees         | **code-graph**  | repeated LSP call-hierarchy traversal                         |
| Module/dependency graph            | **code-graph**  | LSP imports/related-files                                     |
| Importers (blast radius)           | **code-graph**  | LSP reference/import tooling                                  |
| Exact type/signature/hover         | **LSP**         | none                                                          |
| Implementations/type semantics     | **LSP**         | none                                                          |
| Diagnostics/refactoring            | **LSP**         | none                                                          |
| Semantic similarity search         | **CCC**         | none                                                          |

Important distinctions:

- **References are not callers.** Keep LSP references authoritative.
- **Semantic similarity is not structural dependency.** CCC and code-graph are complementary.
- **Graph relationships are not compiler semantics.** code-graph does not replace LSP where exact language resolution matters.

## Reduce Agent Choice

Do not expose multiple interchangeable tools just because they exist.

Prefer:

> **One authoritative default per information class; alternatives are fallbacks, not competing defaults.**

After cross-validation, likely candidates to hide or demote from normal agents include:

- LSP call-hierarchy traversal when code-graph can answer the architectural question transitively
- LSP file-import/dependency exploration when code-graph already owns repository dependency analysis
- low-level LSP workspace-symbol tools when a higher-level bundled symbol tool provides the needed information

Do not permanently remove useful recovery/precision capabilities. Keep them available to expanded/debug/validator roles when justified. A restriction that depends on a complementary provider must not leave the role unable to answer required questions when that provider is absent. Verify authorized alternatives before changing exposure.

### Current state: LSP on normal implementation roles

Checked against `lsp-mcp-server` 1.1.20's exposed schemas, the normal implementation roles (`default`, `worker`) scope `lsp` with `enabled_tools` in their role TOMLs:

| Status                            | Tools                                                                                                                                                                                                                                                                                                                                                    | Reason                                                                                                                                                                                     |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Kept                              | `lsp_find_symbol`, `lsp_smart_search`, `lsp_goto_definition`, `lsp_goto_type_definition`, `lsp_find_references`, `lsp_find_implementations`, `lsp_type_hierarchy`, `lsp_hover`, `lsp_signature_help`, `lsp_document_symbols`, `lsp_diagnostics`, `lsp_index_files`, `lsp_workspace_diagnostics`, `lsp_rename`, `lsp_code_actions`, `lsp_format_document` | Exact symbol/type/reference/diagnostic/refactor semantics                                                                                                                                  |
| Hidden: covered by a bundled tool | `lsp_workspace_symbols`                                                                                                                                                                                                                                                                                                                                  | `lsp_find_symbol` does the same fuzzy name search and adds definition, hover, and references; its schema also advertises it as a codebase-exploration entry point, which competes with CCC |
| Hidden: owned by code-graph       | `lsp_call_hierarchy`, `lsp_file_imports`, `lsp_related_files`                                                                                                                                                                                                                                                                                            | Callers/callees and import/dependency neighbourhoods                                                                                                                                       |
| Hidden: redundant                 | `lsp_file_exports`, `lsp_document_highlights`                                                                                                                                                                                                                                                                                                            | Covered by `lsp_document_symbols` and `lsp_find_references`                                                                                                                                |
| Hidden: no agent value            | `lsp_completions`, `lsp_inlay_hints`, `lsp_folding_ranges`, `lsp_selection_range`, `lsp_server_status`, `lsp_start_server`, `lsp_stop_server`                                                                                                                                                                                                            | Editor affordances; servers auto-start                                                                                                                                                     |

`lsp_find_symbol` and `lsp_smart_search` can still return `incoming_calls`/`outgoing_calls`, which keeps a precise one-hop fallback. `explorer`, `validator`, `smart`, and `orchestrator` keep the full LSP surface. `tests/config/config-rendering.test.ts` freezes the split, and `tests/copilot-mcp-scope.test.ts` checks that Copilot turns receive the same allowlist.

## Suggested Agent Profiles

### Normal implementation agent

Expose the smallest useful surface:

- CCC semantic search
- code-graph relationship/dependency queries
- LSP exact symbol/type/reference/diagnostic/refactor tools

### Discovery / architecture agent

Bias toward:

- CCC search
- deeper code-graph traversal
- limited LSP precision/navigation

### Validator / deep-debug agent

May receive broader access, including overlapping tools, when independent verification or ambiguity resolution justifies cross-checking.

## Longer-Term Interface

Prefer selecting among a few information intents using the existing exposed tool interfaces; the following is a conceptual mapping, not a proposed custom tool wrapper:

```text
repo.paths       → Filesystem
code.search      → CCC
code.graph       → code-graph
code.precise     → LSP
code.validate    → LSP
repo.brief       → Repomix/docs/config
```

The agent should choose among these information intents without adding custom wrappers or a mandatory cross-tool workflow.

## Repository and Tool Exclusions

Agents should work against arbitrary repositories with **zero manual setup in normal use**. Manage universal exclusions globally once wherever possible.

- **code-graph:** keeps its index in AutoDev state, outside every repository, so it needs no repository exclusion. It honours `.gitignore` through the library's own discovery.
- **Repomix:** ignore Repomix outputs, repo-local CCC/LSP/agent caches, and generated/vendor/build/test artifacts not already covered by defaults.
- **Global Git excludes:** keep universal local/tool-generated artifacts from appearing as untracked repository changes.
- **Idempotent repo bootstrap:** run automatically on session start to verify global configuration, detect genuinely repo-specific generated/cache paths, and apply only missing non-versioned local exclusions when required.

Prefer global/tool-owned configuration or non-versioned mechanisms such as `.git/info/exclude`. Avoid modifying tracked project files by default; preserve and merge existing configuration instead of overwriting it.

## Investigation Behavior and Metrics

Investigate **proportionally to uncertainty and risk**. Once the responsible subsystem, relevant dependency surface, and regression surface are sufficiently established, begin implementation. Continue exploring only when a concrete unanswered question blocks the change.

Track at minimum:

- tool calls before first meaningful edit
- tokens before first edit
- unique files read before first edit
- repeated reads/searches
- discovery call counts by information capability, retaining concrete tool attribution
- total tool calls
- rework caused by insufficient investigation

Use these measurements to validate whether reduced tool exposure and clearer ownership actually improve performance. Generic capability classification is a target for future diagnostics schema work, not a claim that the existing JSON fields have changed.

**Historical/current report contract (verify coverage for the active provider):** the shared diagnostics engine reports these per thread in the `investigation` JSON field, up to the thread's first file change. It covers tool calls, tokens, unique files read, repeated reads and searches, and CCC/code-graph/LSP call counts (the `context` field's `ccc`, `graph` and `lsp`), and its `tools` line gives total tool calls. It reads them from Codex's structured `item_completed` records. Rework caused by insufficient investigation cannot be measured mechanically from rollouts and stays a review judgement. The AutoDev MCP's `compare_session_investigations` operation aggregates these metrics directly from two session IDs, showing before/after totals and means, metric-specific observed/missing counts, unavailable-thread counts, and after-minus-before deltas. It accepts before/after session IDs, fetches both reports through the authenticated Control API and validates their shared report schema. It is descriptive only and does not establish causation; missing observations are not treated as zero.

## Required Validation Before Tool-Surface Changes

Before changing agent tool exposure:

1. inspect the installed/current versions of **`@lzehrung/codegraph-core`, CCC, and `lsp-mcp-server`**;
2. enumerate their actual exposed tools and schemas;
3. cross-validate the overlap assumptions above;
4. distinguish exact duplicates from superficially similar tools with materially different semantics;
5. propose the smallest normal-agent tool surface;
6. identify tools to hide, demote to fallback, or restrict to specialist roles;
7. preserve escape hatches where the preferred tool cannot answer correctly.

The objective is **not fewer tools for its own sake**. The objective is fewer redundant decisions, fewer duplicate queries, less repeated repository discovery, and faster movement from task → understanding → implementation.
