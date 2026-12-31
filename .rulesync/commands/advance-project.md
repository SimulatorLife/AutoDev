---
targets: ["*"]
description: Survey the codebase for outstanding tasks, gaps, inconsistencies, and tooling/telemetry misses, and prioritize the next high-value improvement.
---
Review the codebase against the project's **canonical goals, requirements, target-state documents, backlog, and in-code TODOs** to identify gaps between the current implementation and intended design.

Select a **single high-priority, concrete, well-scoped task** that meaningfully advances the project toward its target state, whether addressing missing functionality, bugs, inconsistencies, or deficiencies in architecture, code organization, permissions, tooling, dependencies, or telemetry.

Confirm its validity, ownership, context, and intended behavior. **Implement the smallest complete, production-quality solution**, including necessary tests and documentation, and run the applicable validation procedures.

Update or close the corresponding TODO or backlog item once resolved and validated. Avoid unsupported assumptions, unnecessary compatibility wrappers, unrelated cleanup, and scope expansion.