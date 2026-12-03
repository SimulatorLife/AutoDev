---
targets: ["*"]
description: Review and refresh one document in the codebase to ensure it is accurate, up-to-date, and useful.
---
Review and improve **one documentation file** (README, guides, changelogs, onboarding notes, usage instructions, etc.). Identify and fix **at least 5 distinct issues** across these categories:

1. **Verbosity:** Unnecessarily wordy content that can be simplified.
2. **Missing details:** Important information needed for clarity, accuracy, or completeness.
3. **Duplication:** Redundant content within or across documents.
4. **Organization:** Poorly structured, grouped, or misplaced content.
5. **Formatting:** Paragraphs better presented as lists or tables.
6. **Ambiguity:** Unclear, contradictory, vague, or meaningless statements.
7. **Accuracy:** Outdated, incorrect, or misleading information.
8. **Usability:** Improve quick-start instructions, remove stale content, and cross-link related guides where useful.
9. **Maintainability:** Hardcoded, implementation-specific, or frequently changing information that creates unnecessary documentation maintenance.
10. **Broken references:** Invalid links, file paths, commands, configuration keys, code examples, or references to renamed or removed components.
11. **Current vs. target state:** Failure to clearly distinguish implemented functionality, known limitations, planned improvements, and intended architecture.
12. **Document ownership:** Content that belongs in another document. Relocate it to the appropriate existing document and cross-reference it where useful.
13. **Scope and relevance:** Content that does not serve the document’s intended purpose or audience, including unnecessary historical details, completed plans, and irrelevant information.
14. **Consistency:** Inconsistent terminology, naming, conventions, instructions, or architectural descriptions across documents.
15. **Source of truth:** Information maintained in multiple locations that should instead have a single authoritative source.
16. **Implementation alignment:** Discrepancies between documented behavior and actual implementation.
17. **Consolidation:** Fragmented or closely related content that should be combined into a cohesive section or existing document.
18. **Logical flow:** Information presented in an unintuitive order or before necessary context has been established.
19. **Conciseness and readability:** Replace overly verbose prose or lengthy paragraphs with concise bulleted lists, numbered steps, or tables where appropriate. Eliminate unnecessary wording while preserving important information and context.

Verify against the current codebase, architecture, features, configuration, and contributor workflows.

Keep changes **practical, concise, and easy to review**. Preserve important details. Exclude inline comments, docstrings, and API references.

**Final review:** Confirm all identified issues are resolved, meaningful improvements were made, and no important information was lost. Restore anything inadvertently omitted and flag unresolved inaccuracies.