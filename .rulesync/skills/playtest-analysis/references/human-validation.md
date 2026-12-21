# Human judge/validation (conditional reference)

Full contract: docs/playtesting-measurement-contract.md section 7 ("Human labels and change sensitivity") and docs/playtesting-target-state.md section 6 (policy validity).

This is a conditional reference inside playtest-analysis, not a third skill. Read it only when the task actually supplies or requests human PXI/miniPXI labels, or preference data.

## Default: no human data means no human-proxy claim

An agent-played session is not evidence about real players. Label novice/learner UX generalizations as agent-specific observations -- state this explicitly rather than leaving an authoritative-sounding claim with a footnote.

## When human labels are supplied

- Preserve native instrument units (PXI -3..+3 per construct, miniPXI's single-item ENJ/AUT/GR/CH). Never convert them to another scale.
- A full-PXI construct is null if any constituent item is missing; miniPXI missing ENJ makes enjoyment null while other answered items stay usable.
- Keep human-measured constructs separate from analyst claims, with their own scale/source labels, and flag disagreement rather than claiming "PXI confirms fun."
- A preference claim requires a preregistered primary outcome and an interval lower bound above 0.5 plus the practical margin; otherwise report inconclusive. Ties are not wins.

## Never do

- Never relabel model confidence as human enjoyment or PXI calibration.
- Never splice scores from a changed instrument into an apparent game-progress trend; an instrument change needs a measurement-change annotation instead.
- Never store raw participant free text or direct identity in the generic LLM evidence store.

