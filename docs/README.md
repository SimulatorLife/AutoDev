# AutoDev documentation map

AutoDev keeps **one broad target-state authority** and a small set of focused operational/design documents. Do not add another repository-wide migration plan or console/platform target document when the canonical target can be updated instead.

## Canonical target

- [`autodev-console-target-state.md`](autodev-console-target-state.md) — **sole AutoDev codebase target-state authority**: agent orchestration and ACP/MCP/opencli transport gates, dependency ownership/reuse, provider routing, Rulesync/permissions, [unified desktop/IDE/CLI integration](autodev-console-target-state.md#unified-desktop-ide-cli-and-external-agent-integration), OpenLIT/OpenTelemetry, Control API, Console design/resource contracts and acceptance criteria. See also [read-only RuleSync configuration views](autodev-console-target-state.md#read-only-rulesync-configuration-views).

## Focused operational/design docs

- [`commands-mcp-migration.md`](commands-mcp-migration.md) — focused design and staged migration for allowlisted command execution using the existing MCP SDK and Execa; security, native task lifecycle, provider parity and live acceptance gates. Subordinate to the canonical target's [allowlisted command execution](autodev-console-target-state.md#allowlisted-command-execution) contract.
- [`xacpx-subagent-delegation.md`](xacpx-subagent-delegation.md) — Codex-agnostic ACP (`@agentclientprotocol/sdk` / `@ganglion/xacpx` / `acpx`) session orchestration, strict per-session provider pinning, native auto-compaction, exclusive `xacpx` MCP subagent delegation via the shared gateway, and direct `opencli` `github-worker` execution.
- [`autodev-console-migration.md`](autodev-console-migration.md) — current Console/OpenLIT migration state, current gaps, cutover dependencies, and current acceptance evidence. It must not redefine target requirements.
- [`local-setup.md`](local-setup.md) — current installation/materialization/runtime setup plus Console/OpenLIT commands, ports, service credentials, and local operational entry points. It may describe transitional native projections but does not override canonical ownership.
- [`provider-routing.md`](provider-routing.md) — current provider/router execution, retry, fallback, limits, and ACP/`opencli` policy contract. Current native role projections are transitional where the canonical target moves them to RuleSync.
- [`testing-conventions.md`](testing-conventions.md) — how the suites derive their expectations from the canonical `.rulesync/` sources, what a generated artifact may and may not be used for, and where the shared test helpers live.
- [`opencli-separate-browser.md`](opencli-separate-browser.md) — historical dedicated-browser investigation, superseded by the canonical native Browser Bridge target. Current setup and qualification requirements are in the operational documents above.
- [`playtesting-target-state.md`](playtesting-target-state.md) — zero-setup game Playtesting: launch discovery from the repository's own declarations, the game-session sandbox and recorded browser tools, the play procedure, evidence and analysis. Subordinate to the canonical target's [Playtesting](autodev-console-target-state.md#playtesting) contract for the Console, routes and approvals.
- [`playtesting-measurement-contract.md`](playtesting-measurement-contract.md) — what Playtesting evidence may claim: observational measures, sampling, build comparisons, judge drift, human labels and fix lineage.
- [`playtesting-target-state-implementation.md`](playtesting-target-state-implementation.md) — the gap between the current Playtesting code and the zero-setup target, its gates and evidence; [`playtesting-adapter-first-delivery-history.md`](playtesting-adapter-first-delivery-history.md) is archived evidence only.
- [`prompt-ownership.md`](prompt-ownership.md) — editable ownership of AutoDev RuleSync prompts versus target-repository prompts.
- [`organization-routing.md`](organization-routing.md) — Consumer-configured GitHub automation scheduler and repository routing across personal and organization-owned repositories, independent of OpenLIT tenancy.
- [`private-target-validation.md`](private-target-validation.md) — centralized validation for private target repositories.
- [`codebase-context-target.md`](codebase-context-target.md) — code-search/context tool responsibilities and target workflow.

> Custom PostgreSQL/pgvector AutoDev memory has been retired and removed; Mem0 integration remains postponed for future work.

## Public onboarding

The [root README](../README.md) is the consumer-facing product introduction and quickstart. The [README and end-user onboarding contract](autodev-console-target-state.md#readme-and-end-user-onboarding) governs its content; the local setup runbook owns detailed operational instructions. Keep examples generic, distinguish current behavior from target requirements, and never duplicate configuration authorities.

## Documentation rules

1. Update `autodev-console-target-state.md` in place for platform, dependency, agent/runtime, provider, permission, observability, Console, and shared ownership changes.
2. Update `autodev-console-migration.md` for current migration state/evidence; do not accumulate patch-by-patch history in the target spec.
3. Keep operational commands/secrets/ports in `local-setup.md` and focused subsystem details in their owning docs.
4. Keep focused docs explicitly subordinate to the canonical target when scopes overlap.
5. Delete completed ledgers and superseded target-state docs (including standalone hybrid-agent/CLI target plans) instead of retaining contradictory guidance.
6. Use repo-relative paths and avoid machine-specific absolute paths in normative documentation.
7. Generated provider configuration, OpenLIT read models, and telemetry records are never competing configuration sources of truth.

Removed/superseded documents must not be recreated as active guidance: the old platform-migration ledger, TypeScript migration target, UI control-plane target, observability target/runbook, metrics-dashboard runbook, and prompt-catalog migration ledger have all been folded into current authorities or completed.

- [ChatGPT Secure MCP Tunnel](chatgpt-secure-mcp-tunnel.md) — current installer-managed tunnel integration; the canonical target's [mandatory shared MCP gateway](autodev-console-target-state.md#mandatory-shared-mcp-gateway) governs its migration to optional external ingress.
