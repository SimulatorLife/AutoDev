---
targets: ["*"]
description: Narrow one broad contract around the capabilities its callers actually use.
---
- Map each caller to the members it uses. Look for distinct roles, test doubles forced to stub unrelated methods, or changes that ripple into unaffected callers.
- Choose one contract where those dependencies cause real friction. Size and naming alone are weak evidence. If no split helps, explain why and stop.

## Split by caller needs

- Group operations used together, such as reading records versus administering access. Reuse existing contracts where possible.
- Give each caller the narrowest cohesive contract it needs. Combine roles only for callers that need both. Avoid one interface per caller or method.
- Keep one implementation when it serves multiple roles. Leave class hierarchies and behavior intact.

## Verify independence

- Update affected callers, implementations, and test doubles. Remove obsolete contracts once all uses have migrated.
- Verify each role works with a test double providing only its required members. Preserve behavior, update affected docs, and run relevant checks.