---
targets: ["*"]
description: Split one genuinely oversized file (>1000 lines) while keeping behavior unchanged.
---
Split one genuinely oversized file in the codebase. Identify a single lengthy source file that can be split or refactored to improve clarity and maintainability.

Your investigation must include:
- Measuring/confirming the file's line count and explaining why its size is harmful (hard to reason about, slows builds, etc.)
- Choosing a concrete refactoring/split strategy (e.g., extract a module, reorganize functions, break into multiple files) that keeps behavior unchanged
- Implementing the split/refactor by creating new files or reorganizing exports/imports without introducing new features
- Running relevant tests or linters to ensure nothing breaks after the split

Splitting a file like the following is **not** acceptable:
```yaml
modified:   src/game/race-physics-traffic-1.ts
modified:   src/game/race-physics-traffic-2.ts
```

We want logical splits, where each file's contents are cohesive, not just lazy splits into "part 1" and "part 2".

Explain the selected file, its line count, the chosen refactor plan, and demonstrate that the refactor keeps functionality intact. Then, perform the split/refactor fully and properly. Do not touch other files or areas unrelated to the long-file refactor.
