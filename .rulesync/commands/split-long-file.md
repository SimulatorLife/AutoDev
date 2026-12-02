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

Explain the selected file, its line count, the chosen refactor plan, and demonstrate that the refactor keeps functionality intact. Then, perform the split/refactor fully and properly. Do not touch other files or areas unrelated to the long-file refactor.
