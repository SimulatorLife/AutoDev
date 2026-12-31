# Testing conventions

AutoDev keeps one canonical source for every editable definition: the
`.rulesync/` tree holds the skills, commands, rules, hooks, MCP declarations,
permissions, and the role subagents (each role's static prompt and capability
declaration), and `docs/` holds the human-facing contracts. Everything
else is a projection or a test.

These conventions exist so that an ordinary content edit -- a reworded skill,
one more permission rule, a new target -- does not break a test that was only
restating that content.

## The rule

**A test asserts a contract, not a copy.**

If an assertion would fail because a canonical document was reworded, it is
restating the document rather than checking a contract, and it has to change.

The three kinds of assertion that are worth having:

- **A behavioural contract.** The code does something observable: a rule is
  enforced, a file is written with the right mode, a projection carries the
  canonical content.
- **A structural invariant.** A shape has to hold: one owner per output tree,
  no user-level skill duplicated into a folder that did not ask for it, no
  MCP server selector in a rule format that cannot express one.
- **A security invariant.** A boundary must not be crossed: the profile holds
  no MCP configuration, the permissions file is written `0600`, the helper
  resolves nothing.

## Where the expectation comes from

| The test wants to know                  | Read the expectation from                                         |
| --------------------------------------- | ----------------------------------------------------------------- |
| What a projection contains              | The canonical `.rulesync/` source                                 |
| Which target owns which feature         | `rulesync.jsonc`, read through `tests/support/rulesync-config.ts` |
| Which files a target writes             | RuleSync itself, observed by running it                           |
| Whether a tracked projection is current | RuleSync's own `--check` mode                                     |
| What a helper does                      | A synthetic fixture the test builds                               |

`tests/support/rulesync-config.ts` is the one place that reads
`rulesync.jsonc`; `tests/support/skill-document.ts` is the one place that
parses skill and command frontmatter; `tests/support/playtesting-sections.ts`
is the one place that holds the review-section contract;
`tests/support/ordering.ts` is the one place that holds the comparator the
suites sort with, so a suite's expectation orders the way production does. A
suite that needs one of them imports it rather than keeping its own copy.

## Generated artifacts

A generated artifact is an output, not a fixture.

- Do not compare a generated artifact against another generated artifact.
  That proves only that the two were generated the same way; it says nothing
  about the canonical source, and it fails whenever the source moves ahead of
  one projection.
- Do not keep a generated artifact under `tests/fixtures/`. The canonical
  source is the only tracked input.
- Drift between the canonical source and a tracked projection is detected by
  RuleSync's native `--check` mode, not by a hand-written diff. The gate
  lives in `tests/rulesync-config.test.ts`, and the installer runs the same
  primitive through `generateRepositoryRulesync(root, { check: true })`.

## Writing a test against a canonical document

Prefer the structural shape over the wording.

```ts
// Brittle: breaks on a reword.
assert.match(body, /## The 8-step review procedure/);

// Better: the procedure has to exist.
assert.ok(headings(body).some((title) => /8-step review procedure/i.test(title)));
```

```ts
// Brittle: the test now owns the production inventory.
assert.deepEqual(permissions.deny, [{ tool_name: "bash", matcher: { kind: "command", pattern: "rm -rf *" } }]);

// Better: the projection carries the canonical deny list.
assert.deepEqual(projected, canonicalDenyPatterns(home));
```

Negative assertions are the most robust kind, because a prohibition stays
true through rewording: assert that a document does **not** name a
provider-specific tool, a parent session's global tool list, or another role's
capabilities.

When a contract is genuinely a list -- the review sections, the tool
vocabulary, the roles a skill routes to -- the list lives in exactly one
shared module and the suites import it.

## Unit tests of a transformation

A translation, a parser, or a renderer is tested with controlled inputs:

```ts
assert.deepEqual(toMcodePermissionEntry("Bash(exit 1)", home), {
    tool_name: "bash",
    matcher: { kind: "command", pattern: "exit 1" }
});
```

The input is a controlled example, not a copy of the production rule. The
test then says what the function does with it.

## What still needs a literal

Some things are contracts with the outside world and are written out on
purpose:

- a provider's file layout (`.agents/skills/`, `.github/hooks/…`);
- a protocol shape (a wire identifier, a schema version, a permission
  document's `version: 2`);
- a documented parity limit (the client that has no session-start event);
- the security rules a document has to state.

Each of these is listed in the test that owns it, with the reason it cannot
be derived.

## Suites

| Suite                                          | Owns                                                                                         |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `tests/rulesync-config.test.ts`                | The canonical target state, one owner per output tree, and the tracked-projection drift gate |
| `tests/rulesync-rules.test.ts`                 | The shared root instructions                                                                 |
| `tests/rulesync-skills.test.ts`                | The canonical skill source and the projections derived from it                               |
| `tests/rulesync-commands.test.ts`              | The canonical command catalog and its projections                                            |
| `tests/rulesync-hooks-shadow.test.ts`          | The canonical hook declarations and each client's hook file                                  |
| `tests/rulesync-permissions-inventory.test.ts` | Who owns the permissions, and what the permission documents must contain                     |
| `tests/rulesync-mcp.test.ts`                   | The canonical MCP catalogue                                                                  |
| `tests/support/rulesync-config.ts`             | The canonical RuleSync configuration, and the one accessor the suites run RuleSync through   |
| `tests/agent-instructions.test.ts`             | One instruction file, and no copies of it                                                    |

## Isolation from the operator's live state

Every Runtime and root test process loads `runtime/tests/support/isolate-autodev-state.ts` first (the `test` scripts pass it with `--import`). It gives the process its own `CODEX_HOME` and router state file, strips inherited AutoDev session and role identity plus live router credentials, keeps Keychain access off, and removes every inherited `OTEL_EXPORTER_OTLP_*` variable. The last one matters because an agent session that runs the suite inherits the live OpenLIT receiver's endpoint and credential: a test that drives a real telemetry producer would otherwise export its fixtures into the operator's Usage history, where they read as agent output. A test that exercises export names its own endpoint or installs an in-memory exporter; none removes these variables itself. Run single files through the same preload (`node --import ./runtime/tests/support/isolate-autodev-state.ts --test <file>`), or through the scoped runner the Commands `test` tool uses, which applies the preload and the `[host] ` skip pattern per package: `pnpm run check:scoped -- test --path=<file or directory> [--workspace=<package>] [--name=<pattern>]`. The same runner scopes `typecheck`, `build`, `lint`, `lint:fix`, `format`, `format:check`, `knip` and `duplicates` to selected packages and paths.

A test file that starts a Router ingress or its shared-state authority also imports that module as its first import, so running the file directly with `node --test` cannot reach the operator's Router state or its recovery lock. `runtime/tests/isolate-autodev-state.test.ts` checks both the import and a run without the preload.

That isolated state belongs to the process that created it, and the process removes it when it ends. Every suite run used to leave two directories behind in the operating system's temporary directory -- one `CODEX_HOME` and one router state directory -- and a machine that runs the suites repeatedly accumulated them until the temporary directory held hundreds of thousands of entries. A test run now leaves the temporary directory as it found it.

A suite runs the tool it is about directly. The RuleSync suites call the entry script this repository installs -- `node_modules/rulesync/dist/cli/index.js`, run with the Node binary that started the test -- through the one accessor in `tests/support/rulesync-config.ts`, and they never reach the tool through `pnpm exec`. The package manager verifies a checkout's dependencies before it runs anything (`verifyDepsBeforeRun`), and that verification is a fact about the checkout rather than about RuleSync: a suite that went through it would fail whenever the checkout's dependency state moved, which is what happened to the RuleSync suites when the workspace and lockfile changed under them.

An entrypoint test runs the entrypoint from a repository root of its own. `tests/platform/install-command.test.ts` copies the install script into a temporary root, links the Runtime and the configuration the installer reads, and puts the package script there too, so `pnpm run install:autodev` has no workspace and no lockfile to verify. The temporary root also keeps the installer's own repository root away from the operator's `.env`, which the installer loads with `--env-file-if-exists`.

The root suite reaches the network once: `tests/rulesync-skills.test.ts` installs the pinned skill sources from GitHub with `rulesync install --frozen`. An unauthenticated GitHub API allows 60 requests an hour per address, and the API serves one file at a time: the `react-best-practices` skill alone is 76 files, so a fresh checkout cannot satisfy the gate on that budget however long it waits, and the suite then fails on the quota rather than on the code. The gate passes where the pinned skills are already materialised under `.rulesync/skills/.curated/`, which is every machine that has run the install once. `GITHUB_TOKEN` (or `GH_TOKEN`) in the environment raises the limit, and the gates that run the suites pass the automatic read-only token.

## The Control API credential in a test

A test that reaches the Control API needs the service credential and the actor allowlists the Runtime reads from the environment. `runtime/tests/support/control-api-harness.ts` owns that contract: `installControlApiCredential` publishes the credential and returns the function that restores the environment it replaced, `withControlApiCredential` wraps a run in it, and `makeAuthorizedRequest` builds the request that carries the credential and the actor claim. A test states which actor it acts as and lets the owner carry the variables; it does not write `AUTODEV_CONTROL_API_TOKEN`, `AUTODEV_CONTROL_VIEWERS`, `AUTODEV_CONTROL_OPERATORS` or `AUTODEV_CONTROL_HOST_ADMINS` itself. The only place that writes those variables is the owner's own test, which sets an ambient value to prove that the restore puts it back. The credential is a contract, and a contract that every test restates is a contract that drifts: a variable the Runtime renames would leave dozens of copies of the old name behind.

The root and Console packages reach the Control API through their own surfaces -- the root package starts the Router and the Console package reads the token from its server-side client -- and the Runtime's package exports do not carry its test support, so neither reaches for this owner. They are separate contracts, not copies of it.

## The temporary directory in a test

A test that creates a temporary directory owns it, and a test that leaves it behind grows the machine's temporary directory at the rate the suites run. `runtime/tests/support/temporary-directory.ts` owns that contract: `temporaryDirectory(t, prefix)` creates the directory and registers its removal with the test context, so a passing test, a failed assertion and an early return all remove it, and the owner proves the directory is gone when the test finishes. A test states the prefix its fixture needs and lets the owner carry the lifetime; it does not call `mkdtempSync` for a directory it will have to remember to delete.

The removal is registered with the context rather than written as a `finally` in the test body, because the paths that leak are exactly the ones that never reach a `finally`: an early return, an assertion that throws first, and a fixture whose directory is handed to a helper that owns the removal nobody sees. A directory the test owns and does not remove is not a small cost -- it accumulates at the rate the suites run, and the sweep that fixes it is one file at a time. The owner lives in Runtime test support, and a suite in another package may import it directly when that suite owns a temporary directory. The sweep follows each package's test call sites while keeping cleanup with the test context.

## Changing the canonical source

1. Edit the source under `.rulesync/`.
2. Regenerate the projections: `node_modules/.bin/rulesync generate --config
rulesync.jsonc`.
3. Run the RuleSync suites: `node --test tests/rulesync-*.test.ts`.

Step 2 is what keeps the tracked projections current, and step 3 is what
proves it. Neither step involves editing a test.
