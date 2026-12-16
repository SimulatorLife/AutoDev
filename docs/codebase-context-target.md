# Codebase Context Target State

## Goal

Reduce repeated repository exploration and **time-to-first-edit** by giving agents persistent, queryable codebase context instead of rebuilding the same understanding on every task.

The target state is:

> **Persistent repository understanding + targeted investigation, not exhaustive rediscovery on every task.**

Prefer indexed/deterministic tooling for mechanical discovery and graph traversal. The agent should reason over that context rather than reconstructing repository structure through dozens of searches, file reads, and navigation calls.

## Tool Responsibilities

Choose the narrowest authorized capability for the information needed. The implementations below are AutoDev's configured defaults, not mandatory dependencies of general skills. If one is unavailable or unindexed, use authorized alternatives; report missing required evidence.

### CodeGraphContext (CGC) — structural repository understanding

Use an available, sufficiently current structural map (currently CGC) for:

- callers/callees and transitive call relationships
- call chains
- imports/module dependencies
- dependency neighborhoods and likely blast radius
- inheritance/override architecture
- repository-wide structural relationships

Prefer CGC graph traversal over repeated step-by-step LSP/file traversal when the question is architectural or relational.

**Graph lifecycle (current state):** CLI session start and the serving gateway own creating and refreshing the active checkout's graph (runtime/src/platform/code-graph-ensure.ts). A detached worker indexes a repository the graph does not list, and refreshes one whose checkout changed since its last successful run. Its freshness stamp comes from a bounded read-only inventory command integrated with the pinned upstream CGC discovery and parser registry. It includes discovered relative paths, raw content digests and graph-affecting configuration, independent of Git index or commit state; Git-ignored paths re-included by CGC count, while unsupported or excluded files do not. Managed discovery confines local ignore rules to the admitted root, excludes symlink files, fails on incomplete traversal, and does not create repository configuration. The managed integration patches the pinned 0.6.13 package in place and converges on the local ignore read it finds: the upstream read and the read an earlier managed integration already guarded both normalize to one managed read that never dereferences a missing path and refuses a local ignore file that is not a regular file, so re-running the installer over a package it already touched neither fails nor changes the result. An upstream anchor that moved fails closed and names the package file and the anchor. Stage/unstage/commit of identical bytes has no effect. The worker verifies that the checkout stamp still matches after indexing before publishing success. A lock and the freshness stamp keep this idempotent; state lives outside the repository. Agents do not index: role allowlists omit add_code_to_graph and check_job_status, and the root session gets the same four-tool CGC surface because the orchestrator role's per-server settings are composed into the root config. Repository membership alone is not readiness: the worker publishes a private successful-index record with verified file and linked-symbol counts and an exact discovered-versus-indexed file path comparison, or a failure marker. A completed upstream job reporting failed files cannot publish readiness. The gateway requires that record, asynchronously verifies the current checkout stamp in a bounded subprocess both before and after graph reads, and holds a shared directory lease throughout the observations and query; cancellation releases the lease. The worker takes an exclusive lease before indexing. The last successful record is retained for diagnostics but is never readiness evidence while an interrupted or failed attempt marker exists. Every gateway graph read verifies live repository statistics against the worker's recorded file coverage, including repository listing; registered but empty or count-mismatched graphs cannot masquerade as ready or as negative search results. CGC upstream can answer queries about an unindexed repository with successful, empty results. AutoDev binds the backend and indexing worker to a FalkorDB graph named by the physical workspace path's SHA-256 digest. The gateway rejects caller-selected foreign graphs/repositories and verifies graph membership before returning queries; an unindexed workspace produces an explicit unavailable error rather than a misleading empty search. Existing shared graphs are not deleted. The first CLI session start or authorized gateway CGC call schedules the new workspace index. The gateway schedules recovery only after missing, stale or failed readiness or an unsuccessful graph call, after releasing its read lease; successful current queries do not spawn a periodic refresh worker. Gateway tool discovery and calls rejected by authorization or graph-scope checks never schedule indexing; the worker receives the clean gateway environment and only the exact admitted repository root, never an ancestor of a nested grant. Scheduling is coalesced across roles and gateway generations by a private launch reservation under the exclusive directory lease, with a 30-second retry interval measured from launch or failed settlement; an empty, interrupted or unhealthy graph remains unavailable until indexing completes. Public errors distinguish pending/indexing, stale, interrupted and failed attempts, with age measured from attempt start, active or failed stage and last-success time without returning private worker logs. Inventory probes are bounded to 60 seconds and graph probes to 30 seconds per subprocess and the index/update command to 15 minutes. Each attempt issues at most one upstream index/update command. The pinned upstream 0.6.13 `update` command invokes reindexing. Its watcher startup reconciliation rewrites all discovered files, and the event path's existing-caller/inheritance-neighbor selection does not establish correct relinking of newly resolvable references. Do not substitute either as a verified incremental delta operation; avoid immediate rebuild loops on checkout drift. An independent mutation guard persists a matching normal-exit receipt even if the indexing coordinator dies; recovery can retry only after verifying that receipt. Signalled mutations or genuinely uncertain settlement and malformed attempt records remain fenced and require operator reconciliation; ordinary settled failures retain bounded retry. Managed execution forces FalkorDB, disables automatic watcher and SCIP diversion, and refuses backend fallback or project-local backend credentials. A correctness-preserving incremental refresh using maintained upstream capabilities, automated reconciliation of writers without trustworthy settlement receipts, inventory performance qualification, and live qualification of the asynchronous observation, cross-generation reservation and linked-symbol coverage remain requirements; aggregate counts alone do not prove exact-symbol accuracy.

**Readiness and recovery acceptance:** An initial pending index is a valid transient state, not a healthy searchable graph. Expose redacted per-workspace state, attempt age, last successful index/freshness, and actionable failure or retry status through the existing lifecycle/diagnostics authority. Coalesce concurrent refreshes and bound recovery of stale locks, interrupted workers and repeated indexing; do not let discovery or queries continuously reset the attempt. Qualify the installed gateway with an initially unindexed and a concurrently edited checkout, verified file/linked-symbol coverage, exact known-symbol and relationship queries, and isolation between workspaces. Repeated pending responses require investigation; do not assume the worker has failed or use a successful empty result as a substitute.

**Query discipline:** CGC find_code is identifier/keyword/content lookup, not natural-language semantic discovery: query a known symbol or a few distinctive terms. Use semantic search (currently CCC) for an unknown concept or behavior; use structural analysis for callers and dependencies only when the question requires it. An empty CGC result is not proof that the code does not exist; first confirm the repository path and use an exact known symbol when available. For `module_deps`, the observed FalkorDB implementation matches a literal import specifier and its `imports` entries are co-imported modules of importer files, not the target file's own direct imports. Use LSP or source inspection for exact target-file imports until a qualified structural query supports them.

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

### LSP MCP — precise language semantics

Use **LSP as the authority for compiler/language-server semantics**, including:

- exact definitions and references
- inferred types, hover information, and signatures
- implementations and precise type hierarchy
- diagnostics
- code actions, rename, and refactoring

LSP is a **precision tool**, not the default mechanism for manually exploring the whole repository.

### Repomix — optional repository briefing

Use **Repomix only as a complementary high-level briefing layer**, not as AutoDev's code graph, default code-search tool, or a duplicate of CGC.

A Repomix briefing is useful when a task needs high-level project context that is not already obvious from repository instructions or existing docs. Keep it focused on:

- `AGENTS.md` and other repository instructions
- skills/rules and development guidance
- architecture/design docs, TODOs, and project state
- manifests and important configuration
- high-level directory structure

Prefer full content for important docs/config, but omit source-code bodies or include only source directory structure where CGC already represents implementation relationships. Do **not** use Repomix for symbol, caller, dependency, or implementation-location questions, and do not query Repomix and CGC for the same fact.

Repomix is currently **not installed, registered as an AutoDev MCP server, or run automatically for tasks**. If a repository owner supplies a briefing, treat it as orientation rather than authoritative evidence about current source; confirm task-relevant implementation details through targeted source inspection and other available appropriate capabilities.

A bounded Repomix integration may be evaluated later if measurements show repeated rediscovery of high-level repository rules/docs. Any integration should remain optional, have explicit generation/freshness ownership, exclude implementation source already covered by CGC, and avoid assuming unverified performance/compression benefits.

Conceptually:

```text
Repomix  → "What is this project, and what rules should I follow?"
CCC      → "Where is this concept implemented?"
CGC      → "How is the implementation connected?"
LSP      → "What exactly does the language/compiler know here?"
```

## Expected Task Flow

Select by information intent rather than imposing a fixed dependency order:

| Need | Suitable capability |
| --- | --- |
| Exact filenames, globs, directories, unindexed paths | Deterministic filesystem discovery |
| Unknown implementation or behavior | Semantic search; targeted text/source discovery if unavailable |
| Callers, imports, dependencies, blast radius | Structural analysis; language-aware queries or targeted source inspection if unavailable |
| Exact definitions, references, types, diagnostics | Language-aware analysis; targeted source and build/compiler evidence as appropriate |
| Literal strings, configuration, documentation | Text search and direct reads |
| Confirm implementation details | Targeted source inspection |

Skip discovery steps whose answers are already known. Verify index coverage and freshness when relying on indexed results. Use the available appropriate validation capability after changes. Do not query multiple tools for the same fact merely to increase confidence.

## Suspected Tool Overlap — Cross-Validate Before Restricting

Inspect the **actual installed/current versions and exposed MCP schemas** before disabling or hiding anything. The ownership below is the target hypothesis and must be verified against the real tools.

| Capability                         | Preferred owner | Suspected overlap                                    |
| ---------------------------------- | --------------- | ---------------------------------------------------- |
| Natural-language/concept discovery | **CCC**         | CGC `find_code`, LSP workspace/symbol search         |
| Known-symbol lookup                | **LSP**         | CGC `find_code`                                      |
| Exact definitions                  | **LSP**         | CGC/source search                                    |
| Exact references                   | **LSP**         | CGC callers/importers are related but not equivalent |
| Callers/callees                    | **CGC**         | LSP call hierarchy                                   |
| Transitive callers/callees         | **CGC**         | repeated LSP call-hierarchy traversal                |
| A→B call chains                    | **CGC**         | manual/repeated LSP traversal                        |
| Module/dependency graph            | **CGC**         | LSP imports/related-files                            |
| Importers                          | **CGC**         | LSP reference/import tooling                         |
| Exact type/signature/hover         | **LSP**         | limited CGC metadata                                 |
| Implementations/type semantics     | **LSP**         | CGC inheritance graph                                |
| Broad inheritance architecture     | **CGC**         | LSP type hierarchy                                   |
| Diagnostics/refactoring            | **LSP**         | no meaningful equivalent                             |
| Semantic similarity search         | **CCC**         | no true equivalent                                   |

Important distinctions:

- **References are not callers.** Keep LSP references authoritative.
- **Semantic similarity is not structural dependency.** CCC and CGC are complementary.
- **Graph relationships are not compiler semantics.** CGC should not replace LSP where exact language resolution matters.

## Reduce Agent Choice

Do not expose multiple interchangeable tools just because they exist.

Prefer:

> **One authoritative default per information class; alternatives are fallbacks, not competing defaults.**

After cross-validation, likely candidates to hide or demote from normal agents include:

- CGC generic code search when CCC/LSP already cover discovery better
- LSP call-hierarchy traversal when CGC can answer the architectural question transitively
- LSP file-import/dependency exploration when CGC already owns repository dependency analysis
- low-level LSP workspace-symbol tools when a higher-level bundled symbol tool provides the needed information

Do not permanently remove useful recovery/precision capabilities. Keep them available to expanded/debug/validator roles when justified. A restriction that depends on a complementary provider must not leave the role unable to answer required questions when that provider is absent. Verify authorized alternatives before changing exposure.

### Current state: LSP on normal implementation roles

Checked against `lsp-mcp-server` 1.1.20's exposed schemas, the normal implementation roles (`default`, `worker`) scope `lsp` with `enabled_tools` in their role TOMLs:

| Status                            | Tools                                                                                                                                                                                                                                                                                                                                                    | Reason                                                                                                                                                                                     |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Kept                              | `lsp_find_symbol`, `lsp_smart_search`, `lsp_goto_definition`, `lsp_goto_type_definition`, `lsp_find_references`, `lsp_find_implementations`, `lsp_type_hierarchy`, `lsp_hover`, `lsp_signature_help`, `lsp_document_symbols`, `lsp_diagnostics`, `lsp_index_files`, `lsp_workspace_diagnostics`, `lsp_rename`, `lsp_code_actions`, `lsp_format_document` | Exact symbol/type/reference/diagnostic/refactor semantics                                                                                                                                  |
| Hidden: covered by a bundled tool | `lsp_workspace_symbols`                                                                                                                                                                                                                                                                                                                                  | `lsp_find_symbol` does the same fuzzy name search and adds definition, hover, and references; its schema also advertises it as a codebase-exploration entry point, which competes with CCC |
| Hidden: owned by CGC              | `lsp_call_hierarchy`, `lsp_file_imports`, `lsp_related_files`                                                                                                                                                                                                                                                                                            | Callers/callees and import/dependency neighbourhoods                                                                                                                                       |
| Hidden: redundant                 | `lsp_file_exports`, `lsp_document_highlights`                                                                                                                                                                                                                                                                                                            | Covered by `lsp_document_symbols` and `lsp_find_references`                                                                                                                                |
| Hidden: no agent value            | `lsp_completions`, `lsp_inlay_hints`, `lsp_folding_ranges`, `lsp_selection_range`, `lsp_server_status`, `lsp_start_server`, `lsp_stop_server`                                                                                                                                                                                                            | Editor affordances; servers auto-start                                                                                                                                                     |

`lsp_find_symbol` and `lsp_smart_search` can still return `incoming_calls`/`outgoing_calls`, which keeps a precise one-hop fallback. `explorer`, `validator`, `smart`, and `orchestrator` keep the full LSP surface. `tests/config/config-rendering.test.ts` freezes the split, and `tests/copilot-mcp-scope.test.ts` checks that Copilot turns receive the same allowlist.

## Suggested Agent Profiles

### Normal implementation agent

Expose the smallest useful surface:

- CCC semantic search
- CGC core relationship/dependency queries
- LSP exact symbol/type/reference/diagnostic/refactor tools

### Discovery / architecture agent

Bias toward:

- CCC search
- fuller CGC graph traversal
- limited LSP precision/navigation

### Validator / deep-debug agent

May receive broader access, including overlapping tools, when independent verification or ambiguity resolution justifies cross-checking.

## Longer-Term Interface

Prefer selecting among a few information intents using the existing exposed tool interfaces; the following is a conceptual mapping, not a proposed custom tool wrapper:

```text
repo.paths       → Filesystem
code.search      → CCC
code.graph       → CGC
code.precise     → LSP
code.validate    → LSP
repo.brief       → Repomix/docs/config
```

The agent should choose among these information intents without adding custom wrappers or a mandatory cross-tool workflow.

## Repository and Tool Exclusions

Agents should work against arbitrary repositories with **zero manual setup in normal use**. Manage universal exclusions globally once wherever possible.

- **CGC:** ignore Repomix outputs, CGC-generated reports/state, and generated/vendor/build/cache/tool artifacts such as `node_modules`, `dist`, `build`, `target`, `out`, `.codegraphcontext/`, `.cgc/`, repo-local CCC/LSP/agent caches, etc., where not already covered by tool defaults.
- **Repomix:** ignore CGC state/cache, Repomix outputs, CGC-generated reports, repo-local CCC/LSP/agent caches, and generated/vendor/build/test artifacts not already covered by defaults.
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

**Historical/current report contract (verify coverage for the active provider):** the shared diagnostics engine reports these per thread in the `investigation` JSON field, up to the thread's first file change. It covers tool calls, tokens, unique files read, repeated reads and searches, and CCC/CGC/LSP call counts, and its `tools` line gives total tool calls. It reads them from Codex's structured `item_completed` records. Rework caused by insufficient investigation cannot be measured mechanically from rollouts and stays a review judgement. The AutoDev MCP's `compare_session_investigations` operation aggregates these metrics directly from two session IDs, showing before/after totals and means, metric-specific observed/missing counts, unavailable-thread counts, and after-minus-before deltas. It accepts before/after session IDs, fetches both reports through the authenticated Control API and validates their shared report schema. It is descriptive only and does not establish causation; missing observations are not treated as zero.

## Required Validation Before Tool-Surface Changes

Before changing agent tool exposure:

1. inspect the installed/current versions of **CGC, CCC, and `lsp-mcp-server`**;
2. enumerate their actual exposed tools and schemas;
3. cross-validate the overlap assumptions above;
4. distinguish exact duplicates from superficially similar tools with materially different semantics;
5. propose the smallest normal-agent tool surface;
6. identify tools to hide, demote to fallback, or restrict to specialist roles;
7. preserve escape hatches where the preferred tool cannot answer correctly.

The objective is **not fewer tools for its own sake**. The objective is fewer redundant decisions, fewer duplicate queries, less repeated repository discovery, and faster movement from task → understanding → implementation.
