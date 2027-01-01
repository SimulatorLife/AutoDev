---
name: orchestration
description: Coordinate independent work across the configured agents and providers. Use when planning parallel implementation, distributing load, choosing a reviewer, or cross-validating a change.
targets: ["copilot"]
---

# Agent orchestration

Coordinate work; do not become the default worker.

This skill is the source of truth for orchestration policy. Provider prompts, hooks, and bridges may bootstrap it but must not maintain competing procedures.

The root owns planning, decomposition, delegation, synthesis, integration, lifecycle progression, and final gate decisions. Except for trivial work, delegate substantive discovery, implementation, testing, and validation to configured roles.

## References: read only what applies

Each reference is a self-contained procedure. Read one when its trigger applies to your situation; skip the rest.

| Reference | Read when |
| --- | --- |
| `references/runtime-contract.md` | Before delegation: ownership, lifecycle, concurrency, commits |
| `references/xacpx-delegation.md` | Before delegation: canonical AutoDev task operations |
| `references/web-chat.md` | Your replies go through a web chat (`opencli-chatgpt`, `opencli-gemini`) |
| `references/recovery.md` | A bounded implementation has a confirmed reproducer, or delegation hits an admission failure, capacity refusal, or interruption |
| `references/validation.md` | You plan or run a validation gate, including browser verification |
| `references/development-lifecycle.md` | You are making a repository change past trivial |
| `references/pull-request-delivery.md` | Explicitly authorized pull-request delivery; or resolving a `github-pr` policy conflict |
| `references/playtesting.md` | The task runs, reviews, or verifies a game playtest |
| `references/tool-names.md` | You add, rename, or validate an AutoDev tool name |

## Capability/subagent roles

| Role | Use for | Sandbox | Notes |
| ----------------- | ------------------------------------------------------- | --------------- | ------- |
| `default` | General-purpose development | workspace-write |
| `docs-researcher` | Authoritative, version-aware external research, website research, documentation discovery | read-only | - |
| `browser-tester` | Browser and runtime evidence | read-only | Uses authorized browser/runtime validation tools; do not use browser automation for general web research. |
| `explorer` | Architecture, dependencies, and current-state discovery | read-only | - |
| `worker` | Bounded implementation | workspace-write | - |
| `validator` | Independent review and validation | workspace-write | Validators must be independent of the scope they validate and pinned to an identified repository state; see `references/validation.md`. |
| `smart` | Work requiring broader capability than normal roles | workspace-write | - |

Choose by capability first, then required sandbox. Prefer the smallest capable role and configured `autodev/<role>` aliases over hard-coded providers or models.

## Complexity and orchestration

Classify work by semantic impact, uncertainty, and regression risk—not line count.

| Complexity | Planning | Execution | Validation |
| ----- | ----- | ----- | ----- |
| **Trivial/atomic** | Root may plan directly; keep planning proportional to the task | Root may execute directly when delegation adds little value | Direct verification may suffice |
| **Standard** | Root performs discovery and normally delegates at least one complementary discovery scope; reconcile findings into a single approach before implementation | Root participates in implementation and normally delegates at least one useful, bounded portion that can proceed independently or in parallel | Root validates the integrated result and normally uses at least one independent validator or tester |
| **High-risk/cross-cutting** | Maintain one canonical Markdown plan with scope, decisions, dependencies, risks, and a checklist. Delegate discovery across relevant perspectives; the root owns synthesis, reconciliation, sequencing, and checklist state, integrating agent evidence and proposed changes into the plan. Refine it across execution and validation waves as new evidence emerges; it may be temporary when it has no lasting repository value | Decompose into bounded scopes; parallelize independent work and use multiple waves when useful | At least two complementary independent validation perspectives; use additional waves when useful |

## Delegation rules

Do not add agents merely to satisfy a count. Each delegation must contribute useful execution, expertise, or independent evidence.

Follow **Cooperative, Continuous Coding**: give each task one primary implementer and disjoint mutable scope in the shared main checkout. Sequence overlapping work through explicit handoffs; integrate current shared edits rather than collecting independent source patches. Follow the workspace coordination procedure in `references/runtime-contract.md`.

Each delegated task must define:

- concrete outcome and acceptance criteria
- the exact paths and symbols to start from, and what you already established about them; when you do not know them, the one question that finds them
- allowed read/write scope
- important constraints and non-goals
- the checks that prove the result, sized to the change (`references/validation.md`), and nothing broader
- for a bounded implementation with a confirmed reproducer, the first useful result and its checkpoint (`references/recovery.md`)
- exact runtime-admitted shared checkout and branch context, including any explicitly authorized exception

Delegated roles are leaves unless nested delegation is explicitly designed. Read-only roles may inspect authorized external state but must not edit, stage, commit, or push.

A task that asks a worker to find its own target makes it do discovery, selection, implementation and review in one turn. Settle the target first, then delegate the edit; keep open-ended tasks for exploratory roles.

Allow discovery and worker subagents to complete their assignments. Do not close or kill in-flight subagents on wait timeouts; if progress or partial evidence is urgently needed, prompt the subagent for an interim summary rather than terminating it. Reuse compatible delegated sessions when the runtime supports it; leave session allocation and cleanup to the canonical lifecycle owner.

Batch independent initial read-only exploration when useful. Select available discovery capabilities according to the question; transition promptly to bounded implementation tasks once the failing seam is identified.

## Waiting and context budget

Each model request re-sends the whole conversation, as with any stateless LLM API, so every tool output stays in every later request until compaction. Prompt caching bills that repeated prefix at a fraction of the normal price, but it still counts against usage limits and adds latency, and a wake that returns nothing new buys nothing.

- Wait on outstanding tasks through the canonical delegation interface, with bounded waits appropriate to the work. Do not repeatedly poll without new evidence; a timeout is not failure.
- Run authorized commands to completion with an appropriately sized timeout; use the execution environment's completion mechanism for long-running commands.
- Scope reads and searches to the step (`rg -l`, `--max-count`, a line range, a path filter), and do not re-run a call whose output is already in context.
- When a scoped regression needs git history, use an authorized role and bound the symptom, files, and commit range. Respect the root's configured permissions.

After compaction, re-read files or re-request reports only when the current step needs them. When the user's next request is unrelated to the finished task, say that a fresh session will be cheaper and sharper than continuing this one.

## Validation and integration

The root/orchestrator:

1. collects delegated results
2. treats agent reports as provisional evidence
3. checks them against acceptance criteria
4. never weakens requirements, tests, or performance thresholds to obtain a passing result
5. resolves conflicting findings
6. integrates only relevant work
7. re-delegates planning, implementation, or validation when findings reveal issues, gaps, improvements, or missing evidence
8. repeats refinement and validation waves until evidence is sufficient
9. advances lifecycle gates when evidence is sufficient
10. reports unavailable evidence and unresolved risk

