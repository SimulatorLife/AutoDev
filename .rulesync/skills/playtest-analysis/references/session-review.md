# Session review submission

Full contract: docs/playtesting-measurement-contract.md and docs/playtesting-target-state.md section 8.

Retrieve the selected sessions' frozen critic input with one `playtest.prepareReview` call over all of them before analysis. The returned packet and packet artifact reference define the allowed citation boundary. Pass its exact packet ID, artifact ID, and SHA-256 to `playtest.submitDiscoveryReview`. A source fact that is not in the packet cannot be cited. Packet omissions and unavailable artifacts stay explicit, and a missing packet is not a reason to expand the evidence window.

## Writing the review

1. Provenance/coverage -- target and player identity, run completeness, which windows were supplied and which were omitted.
2. Chronological episode summary -- phase changes, decisions, visible results.
3. Authoritative metrics -- only facts Runtime recorded, never a paraphrase or your own arithmetic.
4. Scored experience dimensions -- null; describe the cited evidence instead.
5. Evidence-linked observations -- each tied to an exact step or frame.
6. Alternative explanations -- competing causes for each hypothesis (agent mistake, lag, capture gap, intended difficulty).
7. Cross-session context -- only from the packet's sibling sessions, each claim citing at least two of them.
8. Testable hypotheses/experiments -- each with a minimal test, controls, and a falsifier.
9. Evidence-status decision -- `hypothesis` or `not-observed`, per claim.
10. Suggested follow-up -- next investigation, not a fix.

State packet-specific missingness in complete prose. Placeholder or label-only text ("probe", "observed", "N/A") is not a claim.

## What submission records

A successful submission means stored, not proven. Runtime validates the review shape, locator identity, exact packet boundary, role, and packet provenance; it does not check that the reasoning is correct. Never describe an analyst interpretation as verified or corroborated.

Runtime rejects malformed, unknown, wrong-episode, and out-of-packet citations. It does not detect a contradicted absence claim or an omitted counterexample; keep those out yourself.

## No GitHub issue creation

A review never files a GitHub issue. Issue creation is a separately authorized root step using AutoDev's existing GitHub integration, and requires independent validation first.
