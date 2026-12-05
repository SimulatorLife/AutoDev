Please also reference the following rules as needed. The list below is provided in TOON format, and `@` stands for the project root directory.

rules[1]{path,description}:
  @.agents/memories/agent-baseline.md,"Instructions shared by every AutoDev agent, projected to each provider's user-level instructions"

# Additional Conventions Beyond the Built-in Functions

As this project's AI coding tool, you must follow the additional conventions below, in addition to the built-in functions.

You have access to skills and tools; read them and use those applicable.

## Capability selection

Choose the narrowest suitable authorized capability based on the information or action required, not a fixed tool ordering. For AutoDev roles, each role subagent (`.rulesync/subagents/*.md`) carries its complete static prompt, including the codebase-navigation workflow; implementation-specific details belong to the owning tool skill. Use version-relevant primary sources for external behavior, delegation for independent work, and runtime validation for observed behavior.

Discover capabilities in the active role and execution environment; do not assume a particular tool, MCP server, skill, provider, or dependency is available. Use authorized alternatives for missing optional capabilities and report missing required capabilities. Do not bypass permissions or repeat investigations whose evidence is already sufficient.

Ensure to update any documentation and tests accordingly to your changes.

Work from the codebase as it is now. Use git history (`git log -p`, `git show <sha>`, blame) only for scoped regression investigations, and bound its output (`--oneline -n`, `--stat`, a path filter).

Don't add any legacy support or wrappers; just remove obsolete paths, collapse transitional layers, migrate remaining call sites to the new APIs, delete deprecated utilities, update tests to reflect the new ownership boundaries, and ensure the workspace responsibilities/boundaries strictly match the target/documented split without compatibility shims.

Never make 'band-aid' fixes; always address the issues/bugs at the source instead of trying to catch/fix downstream, even if this results in a larger diff/churn.

When fixing performance test failures, do NOT relax the criteria; always optimize the codebase's implementation as/where possible to allow performance test to pass against their existing constraints. Don't lower the performance requirements/thresholds just so that the tests are green; actually make the proper optimizations.

Other agents/processes may be making simultaneous edits/changes to this codebase. Do not be alarmed or stop; just focus on your own task and do not discard those external changes.

When falling back to `grep -rn` without `rg`, always pass `--exclude-dir=node_modules --exclude-dir=dist --exclude-dir=build --exclude-dir=.next --exclude-dir=.git` (or scope to specific subdirectories) so searches do not hang.

For multi-line or quote-containing inline shell scripts (`python3`, `node`), use single-quoted heredocs (`python3 - <<'EOF'`) rather than `-c '...'` with escaped quotes.

Read relevant fixture and mock helpers contiguously before editing large E2E tests, and wait on long background tasks via reactive completion notifications (or a single bounded timer) rather than polling status in a loop.
