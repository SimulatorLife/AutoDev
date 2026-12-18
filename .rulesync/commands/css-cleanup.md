---
targets: ["*"]
description: Perform a comprehensive CSS DRY / cleanup / de-duplication pass that consolidates variables and shared values.
---
There are too many CSS files, duplicate/near-duplicate CSS variables (e.g. values differing by ~1–2px), and repeated raw values that should use shared tokens. Perform a comprehensive **CSS DRY / cleanup / de-duplication pass**.

Consolidate fragmented stylesheets where ownership/cohesion improves; merge equivalent or unnecessarily near-equivalent variables, colors, spacing, borders, shadows, opacity, etc. into canonical shared values; replace genuinely repeated literals with shared variables; remove redundant selectors, declarations, overrides, dead styles, and unnecessary specificity. Prefer existing tokens over new ones, and avoid one-off variables or abstraction for its own sake.

Small visual normalization is allowed where differences appear arbitrary or unintentional, such as nearly identical colors, 1–2px differences, or inconsistent border/shadow/opacity values with no meaningful design distinction. Preserve clearly intentional differences and avoid broader redesigns or material changes to layout, behavior, responsiveness, animation, or theming.

Before removing anything as unused, thoroughly check direct, indirect, dynamic, conditional, and runtime references.

Target: fewer/cohesive CSS files, fewer canonical variables, clearer ownership, more consistent styling, less duplication, and simpler CSS.

### Concrete normalization examples

Treat values as candidates for consolidation when they serve the same visual role
and differ only slightly or inconsistently. Examples:

- Transparency: consolidate repeated near-equivalents such as
  `rgba(0, 0, 0, 0.08)`, `0.1`, and `10%` into one canonical value when they
  represent the same kind of divider, overlay, or muted surface. Keep separate
  values when they intentionally distinguish hover, disabled, backdrop, or
  elevation states.
- Borders: consolidate repeated widths such as `1px`, `1.5px`, and `2px` when
  they serve the same role. Prefer the existing border-width token where one
  fits; otherwise use a small, consistent set of named widths.
- Spacing: consolidate near-duplicate values such as `15px` and `16px` when
  they express the same spacing step. Prefer the established spacing scale.
- Colors: consolidate slightly different colors used for the same semantic
  purpose, such as equivalent muted text or surface borders. Prefer semantic
  color tokens over raw color values.
- Shadows and radii: consolidate near-duplicates when they represent the same
  component or elevation level; retain distinct values when they communicate
  a deliberate hierarchy.

For each candidate group, compare its usage and visual role before merging.
Choose a canonical value that fits the existing token system, update all
relevant references, and remove superseded tokens only after checking their
direct, indirect, dynamic, conditional, and runtime uses. Do not merge values
just because their numbers are close if they serve different roles or states.