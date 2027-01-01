---
name: architecture-documentation
description: Design, audit, simplify, and maintain engineering architecture documentation, code maps, ADRs, and agent context files. Use for docs-vs-self-documenting-code decisions, reducing stale or redundant implementation inventories, documenting ownership and invariants, or improving human and AI-agent codebase navigation.
targets: []
---

# Architecture Documentation

## Goal and source of truth

Make a codebase easy to navigate and change correctly for humans and agents without maintaining a second implementation in prose. Code, schemas, configuration and executable tests own current implementation facts. Documentation owns intent, architectural boundaries, significant decisions, cross-cutting constraints and the knowledge needed to locate and interpret the correct source.

Prefer self-documenting code first: meaningful names, explicit types, cohesive modules, narrow interfaces, predictable dependency direction, named constants and tests that express observable behavior. Do not compensate for obscure code by writing an encyclopedia about it. Code alone cannot reliably reveal design rationale, deliberate absences, rejected alternatives, cross-system ownership or intended future constraints.

For the evidence, trade-offs, research and comparison with existing agent skills, read [Research and community guidance](references/evidence.md). For changing code structure itself, use the architecture/code-simplification skills; this skill concerns the documentation and its relation to the implementation.

## Decide where each fact belongs

| Artifact | Best for | Avoid |
| --- | --- | --- |
| Executable source, schema, configuration, tests | Exact fields/defaults, signatures, dependency constraints, algorithms, behavior and invariants that can be checked | Hiding intent or ownership in scattered conditionals |
| Inline comments / API documentation | Non-obvious rationale, units, preconditions, public contract and edge cases beside their owner | Narrating statements or duplicating a signature |
| README / short root agent instructions | Start/build/test commands, essential project-specific rules, navigation pointers and when to load skills | Full architecture manual, all task workflows, generated file tree |
| ARCHITECTURE.md (or equivalent) | Problem, coarse domain map, dependency direction, authoritative responsibility, boundaries, stable cross-cutting contracts and entry points | Exhaustive hand-maintained field, class, function, call graph, file or test catalogs |
| Focused domain documentation | Complex domain invariants, interfaces, lifecycle, examples and non-obvious coordination that a reader needs for a specific area | Repetition of the central map or literal implementation |
| ADRs and decision records | Significant choice, context, alternatives, consequences, status and supersession | Every routine code change or dated test log in the living architecture |
| Generated reference / reports | Detailed schema, API, dependency graph, inventories and metrics that must stay exact | Hand-maintained copies of the same source |

A filename, module, symbol or field in a document is not inherently bad. Name a few important entry points when they reliably direct someone to the authoritative implementation. Prefer the stable responsibility or public contract over a volatile private pathname or signature. Link where helpful, validate links if mechanically possible, and verify the current source before changing it. Do not list all children of a directory merely because they exist.

## Audit or write documentation

1. **Identify the job and authority.** Read relevant repository rules, architecture, README, schemas, build/test configuration, code and tests. Choose the task mode: current-state map, scoped subsystem/flow, drift audit, or proposed target. Identify intended audience, scope, quality goals and existing documentation owners; label observed facts, inferences, unknowns, and proposed changes separately.
2. **Classify the content.** Separate enduring principles and boundaries, current executable facts, task-specific instructions, decision history, dated verification results and redundant restatements. A valid link is not proof that the surrounding description is current. Check representative source/symbols and test contracts before calling content obsolete. Trace one or two high-value end-to-end flows (including state transitions, failures or trust/persistence boundaries where relevant); a folder tree alone is not an architecture. For each real drift finding, record the documented claim, actual evidence, impact and whether code or docs should change.
3. **Reduce duplication and drift.** Retain durable intent and an accurate map to owners; move exact fields, implementation maps, algorithms and current metrics to authoritative code or generated reference, or delete redundant prose. Keep non-obvious facts near the responsible source. Move historical decisions that still matter into short ADRs, marked accepted/superseded; keep completed-task evidence in the project's existing history, issue/backlog or verification log instead of accumulating it in the architecture overview.
4. **Organize for progressive disclosure.** Root instructions provide concise durable constraints and a map of where to look; ARCHITECTURE describes the main domains and arrows; only split out a focused doc if it materially improves independent navigation, ownership or maintenance. Reuse existing docs instead of fragmenting them. A compact diagram or table is useful when it clarifies responsibilities or flows; do not create a mandatory collection of views or class diagrams. Skills teach repeatable task procedures, not a second codebase inventory. Do not dump every reference into every context.
5. **Keep architecture genuinely enforceable.** Where possible, use dependency-boundary rules, typed schemas, test fixtures, contract tests, or generated reports to make the constraint executable; document why it matters and how to find the enforcement. Keep generated reference content clearly distinct from human-maintained rationale; use deterministic generation and meaningful drift checks only where they pay for themselves. Never expose secrets or private configuration values in generated docs. Do not weaken tests or remove a needed rationale just to shorten prose.
6. **Maintain with the change.** If a source change alters an architectural owner, public contract, decision or stable pointer, update the relevant doc in the same shared checkout and scoped commit. If a private implementation detail changes without changing the architectural contract, the architecture doc should not need an edit. Avoid speculative broad documentation rewrites while another owner is working.

## Agent-specific guidance

- Distinguish always-on instructions from on-demand knowledge. Put only the rules that genuinely apply across tasks and a short navigation index in AGENTS.md/CLAUDE.md. Instruct agents to consult the exact domain doc or skill when relevant; don't rely on them to guess.
- Capture things the agent cannot infer reliably from code: project-specific intent, hard requirements, important historical decisions and observed recurring failure modes. Avoid generic generated codebase summaries and needless command/tool requirements that consume context or produce unnecessary work.
- Use the current checkout, language-aware search and actual source/test contracts over stale documentation or pretraining. If intended design and code disagree, report the discrepancy and verify the actual behavior; never blindly implement a historical diagram.
- Measure guidance quality with representative task outcomes, actual adherence, and cost/latency where useful. Discovery and rule compliance are different. Keep instructions that prevent real architectural regressions even if they add reasonable verification cost; do not optimize token count at the expense of correctness.

## Completion criteria

For an audit, report concrete keep/move/generate/remove recommendations with examples tied to actual owners and evidence, not only a word count. For edits, verify the new entry points, links and referenced tests; preserve indispensable intent and status; check that no conflicting second owner was created. Confirm an agent can locate the shared owner and a newcomer can explain the durable architecture without reading a catalog of private code. Keep file size proportional to value, not an arbitrary line target.
