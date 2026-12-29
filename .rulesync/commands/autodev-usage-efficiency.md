---
targets: ["*"]
description: Evaluate AutoDev and recent sessions to improve usage/token/model efficiency.
---
Analyze recent AutoDev sessions, code, and metrics to minimize token usage, context overhead, latency, and unnecessary work while maintaining or improving results.

## 1. Audit Areas

1. **Token and prompt overhead:** Excessive model usage, verbose or duplicated prompts, instructions, steering, and injected context.
2. **Session and context management:** Long-running sessions, excessive context growth, missed compaction opportunities, and failure to start fresh sessions for new tasks.
3. **Context and memory reuse:** Repeated discovery, investigation, file reads, or failure to reuse existing context, memory, caches, and prior results.
4. **Tools:** Unnecessary or repeated calls, excessive discovery, inefficient sequencing, oversized inputs/outputs, and missing output bounds.
5. **Loops and retries:** Repeated reasoning, failed attempts, excessive polling, ineffective retries, and unproductive steps.
6. **Hooks and automation:** Unnecessary triggers, excessive execution frequency, and redundant context injections.
7. **Skills:** Oversized or verbose skills, unnecessary always-loaded content, redundant skills, and opportunities to split reference files or consolidate skills.
8. **Under-delegation:** Missed opportunities to delegate focused tasks to subagents with isolated contexts, enabling parallel execution, reduced context pollution, lower token usage, and more efficient orchestration.
9. **Over-delegation and coordination overhead:** Unnecessary delegation, excessive subagent spawning, duplicated work, oversized context transfers, redundant coordination, lost subagent results, and delegation costs exceeding their benefits.
10. **Model routing:** Inefficient model selection, unnecessary escalation/fallback, and avoidable usage or latency.
11. **Workflow and code inefficiencies:** Redundant steps, repeated cross-session patterns, unnecessary custom logic, and underused existing tooling.
12. **Model switching:** Unnecessary model switching, which causes the agent to re-read the whole session on the next message, which uses more usage and invalidates the context cache.
13. **Multiple system prompts:** Since AutoDev supports dynamic routing and multiple model providers/CLIs, multiple system prompts could end up being injected into a session, which is unnecessary, confusing, wasteful, and can cause the model to behave inconsistently.

## 2. Evidence & Tooling Workflow

Use the [AutoDev session diagnostics workflow](../skills/autodev-session-diagnostics/SKILL.md) as the single source for session, fleet, hook, comparison, and live Router evidence. Use the authorized MCP operations when available, or its documented CLI fallback if the current role permits shell execution. Do not assume a listed tool is available for this session; report missing coverage or authorization instead of attempting an unsupported command or bypassing the role boundary.

Start with a bounded recent-session scan and a focused session report; request failure details and more event pages only when needed. Compare the same observation coverage across sessions, and distinguish unobserved metrics from zero. Inspect the Console Usage view for the same engine's presentation. Use `autodev-request-capture` for exact offline provider request-shape reproduction.

## 3. Procedure

1. **Inspect:** Obtain the session and fleet reports using the diagnostics workflow, then inspect targeted rollout/config/runtime files only for gaps not already surfaced.
2. **Diagnose:** Identify inefficiencies, root causes, recurring patterns, and measurable overhead.
3. **Prioritize:** Rank opportunities by expected savings, frequency, effort, and risk.
4. **Fix:** Implement simple, maintainable, systemic improvements using existing tooling where practical.
5. **Test:** Add regression tests and validate correctness, reliability, and task quality.
6. **Measure:** Compare before/after token usage, context size, tool calls, retries, latency, and costs. When live launchd services are not reinstalled/restarted yet, validate deltas by running **offline rollout/log replay** against the updated checkout logic (and clearly label offline replay vs live post-reinstall measurements).
7. **Report:** Summarize findings, fixes, verified savings, test results, and remaining opportunities.

## Requirements

- Optimize **total end-to-end efficiency**, not individual metrics at the expense of results
- Eliminate unnecessary work rather than simply shortening its output
- Preserve functionality and avoid adding unjustified complexity
- Base findings and savings on evidence; distinguish measurements from estimates
- **Implement, test, and validate fixes**, not just recommend them
