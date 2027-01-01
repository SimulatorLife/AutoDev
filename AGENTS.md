# Additional Conventions Beyond the Built-in Functions

As this project's AI coding tool, you must follow the additional conventions
below, in addition to the built-in functions.

Ensure to update any documentation and tests accordingly to your changes.

Work from the codebase as it is now. Use git history only for scoped regression investigations, and bound its output (e.g. a path filter).

Don't add any legacy support or wrappers; just remove obsolete paths, collapse transitional layers, migrate remaining call sites to the new APIs, delete deprecated utilities, update tests to reflect the new ownership boundaries, and ensure the workspace responsibilities/boundaries strictly match the target/documented split without compatibility shims. A rename or replacement is a full cut-over: no code, test, fixture, error message or current doc may name, detect, reject or point away from the old name, path or API (for example, no check that refuses an old config file with a message naming the new one); tests assert only the new behavior.

Never make 'band-aid' fixes; always address the issues/bugs at the source instead of trying to catch/fix downstream, even if this results in a larger diff/churn.

When fixing performance test failures, do NOT relax the criteria; always optimize the codebase's implementation as/where possible to allow performance test to pass against their existing constraints. Don't lower the performance requirements/thresholds just so that the tests are green; actually make the proper optimizations.

Follow the canonical [Shared main checkout policy](.rulesync/global/rules/agent-baseline.md#shared-main-checkout): use this central checkout on main and coordinate concurrent changes without discarding anyone else's work.

When falling back to `grep -rn` without `rg`, always pass `--exclude-dir=node_modules --exclude-dir=dist --exclude-dir=build --exclude-dir=.next --exclude-dir=.git` (or scope to specific subdirectories) so searches do not hang.

For multi-line or quote-containing inline shell scripts (`python3`, `node`), use single-quoted heredocs (`python3 - <<'EOF'`) rather than `-c '...'` with escaped quotes.

Read relevant fixture and mock helpers contiguously before editing large E2E tests, and wait on long background tasks via reactive completion notifications (or a single bounded timer) rather than polling status in a loop.

Prefer the Commands MCP over a shell for this repository's own scripts. `run_script` runs any script declared under `commands.scripts` in `autodev.jsonc`; `install:autodev` there installs this checkout. Install only when the user asks for it.
