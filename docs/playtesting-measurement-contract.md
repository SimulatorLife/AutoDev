# Playtesting measurement and improvement contract

This is the normative measurement companion to [Playtesting Target State](playtesting-target-state.md). The target state owns architecture, tools and integration; this file owns what recorded evidence may claim, sampling, comparisons, human labels and the repeatable improvement loop. Shared Console requirements remain in [Console Target State](autodev-console-target-state.md#playtesting). The [implementation plan](playtesting-target-state-implementation.md) records where the code still differs.

Playtesting is zero-setup: no game supplies metrics, evaluators, rubrics, scenarios or seeds. Every measure below is therefore derived from what AutoDev itself observed — the launch receipt, admitted inputs, browser and process signals, frames, the agent's notes — and every interpretation of game quality is a hypothesis unless consented human evidence qualifies it. All numeric examples are **synthetic fixtures**; their thresholds test behavior and are not validated defaults for a real game.

## 1. Evidence and claims

Each episode records its observation provenance (frames, accessibility snapshots, console/network/process signals), timing clocks, the persona's information boundary, the agent model as reported by routing, and explicit missingness. Claims are bounded by that evidence:

| Claim                                            | Minimum supporting evidence                                                                                                    | What is never inferred                                                                                                  |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| The game cannot be started from its declarations | Launch receipt listing the candidates considered, their source files, and each attempt's outcome and logs                      | That no way to run it exists; that the operator misconfigured anything                                                  |
| The game crashed or logged an error              | Page-error, console or process-log event with timestamp, linked to the preceding admitted input and frame                      | A cause inside the engine without source evidence                                                                       |
| A control is broken or unresponsive              | Admitted, acknowledged input; before/after frames and accessibility state with no expected change; repetition on a fresh frame | That the control was supposed to do something the game never showed                                                     |
| The agent got stuck                              | Versioned progress signal below the stuck threshold, recovery attempts and the stopping reason                                 | A softlock in the game rather than an agent limitation, until a reproduction episode or a different persona also stalls |
| The agent misunderstood a consequence            | An expectation note recorded before the input, the observed consequence, and the comparison                                    | A human misunderstanding; a UI defect from one surprise                                                                 |
| The game is confusing, unfair or dull            | Repeated, cited observations across personas or episodes, framed as a hypothesis                                               | Human confusion or enjoyment without §7 evidence                                                                        |
| Build B is better than build A                   | A §4 comparison under matched launch conditions                                                                                | Causation from hand-picked sessions; a critic category rise as calibrated fun                                           |

**Discovery evidence packets** are the only analyst input. A packet binds the workspace, episode IDs and revisions, snapshot source, launch receipt, selected timeline windows and frames, notes, debrief and missingness of each of its one to four episodes, and the values of the [observational measures](#2-observational-measures) over exactly those episodes. It carries no score fields. The episodes are each other's only cross-session context. An interrupted episode yields a partial packet of its verified prefix, labeled partial.

## 2. Observational measures

Deterministic code — never the model — computes the measures Playtesting reports, each with its numerator, denominator, unit and missing count:

- **Launch:** episodes whose game reached `ready`; attempts per episode; launch kind used; install/build failures.
- **Stability:** episodes with a page crash, unhandled exception, console error or failed asset request; events per episode-hour of play.
- **Interaction:** admitted, rejected and unacknowledged inputs; inputs with no observable change.
- **Progress:** episodes ending stuck, blocked (`auth-or-setup-required`), out of budget, or with the focus achieved / partial / blocked / not attempted / unknown.
- **Expectation accuracy:** pre-action expectations whose recorded consequence matched, among expectations recorded before their input.
- **Cost and time:** model cost and tokens from routing telemetry, wall time, native play time (§8).

The unit of independent variation is the episode. Repeated events inside one episode are exposures, not independent units. A measure whose opportunity never occurred is `unobserved`, never zero. Analyst output may add descriptive ordinal categories for named quality dimensions (agency, pacing, clarity, tension/recovery, depth) only with cited evidence; insufficient evidence is `null`, and categories are never averaged into a number or a composite fun score.

## 3. Sampling, exposures and missingness

Freeze the episode inventory and selection seed before critique. Within each build split the critique budget between **surveillance** — seeded sampling without replacement within persona × focus × outcome strata, at least one per nonempty stratum, then proportional by population, recording N_h, n_h and inclusion probability — and **targeted discovery**, ranked by versioned anomaly signals with seeded tie breaks. Only surveillance supports population estimates; targeted reviews are reported separately with their own denominators. A deterministic measure computed over every episode reports exact batch prevalence instead.

The critique population is persisted complete episodes. Cancelled, crashed, infrastructure-failed, budget-truncated and episode-less assignments remain in the assignment denominator as unreviewable. Runtime persists the frozen assignment manifest before launching, reconciles a nonterminal batch after restart against that manifest and persisted episodes (missing assignments become infrastructure loss and the batch closes with `nonterminal-batch-recovered`), and never synthesises an episode, retry or outcome. The review cap counts persisted critique receipts, reserved per review ID before findings are written.

Keep assigned, started, launched, completed, crashed, infrastructure-failed, cancelled, budget-truncated, reviewed and eligible counts. A game crash is an observed stability outcome; an instrumentation failure is missing, not a crash or a zero. Report missingness per stratum; when it limits precision the result is inconclusive.

## 4. Build comparisons

A **PlaytestComparison** compares two builds of one workspace under **matched launch conditions**: the same persona and focus text, agent role and model route, skill and tool-surface versions, budgets and launch kind, with episodes allocated to both builds in the same batch window. A **PlaytestBenchmark** is that frozen condition set: id/version, workspace, reference build, persona × focus inventory with weights, episode counts per cell, measures with direction and meaningful margin, guardrails, independent unit, missingness bound and precision plan. Its content hash covers everything except the hash itself; Data validates it on write and read.

| Mode               | Required evidence                                                             | Claim permitted                                        |
| ------------------ | ----------------------------------------------------------------------------- | ------------------------------------------------------ |
| matched-conditions | Same frozen benchmark cells and versions on both builds, independent episodes | Difference in observed measures under those conditions |
| observational      | Comparable measures, no frozen allocation                                     | Association, with confounders listed                   |
| not-comparable     | Changed measure, model, tool surface or missing modality                      | No delta                                               |

For an oriented benefit delta d with interval [L,U] and meaningful margin m>0: improved if L>m; regressed if U<−m; no-material-change if [L,U] lies within [−m,m]; otherwise inconclusive. A guardrail with tolerated harm g passes when L>−g, breaches when U<−g, and is uncertain otherwise. The decision is `eligible-for-owner-promotion` only when the primary improves and every guardrail passes with adequate coverage; otherwise `hold-regression`, `hold-inconclusive` or `hold-not-comparable`. `playtest.decideComparison` is root/operator-only, checks the current revision and records an immutable disposition; it never deploys.

Intervals come from the pinned Runtime statistics worker (SciPy exact binomial for rates, seeded percentile bootstrap for episode-level paired or grouped differences, statsmodels for predeclared multiplicity families). AutoDev supplies the grouping and quantities, never homegrown inference math or model-computed arithmetic.

## 5. Repeated testing and confirmation

A finding may guide a fix, but the episodes that suggested it are spent for confirming it. Confirmation uses fresh episodes on the candidate build under a frozen benchmark, with one predeclared analysis and no optional stopping. Many variants with one lucky result remain unconfirmed; every attempt stays visible. Variants are ordinary builds produced by the developer's own workflow; Playtesting selects commits and never edits the game.

## 6. Evidence validation, player validity and judge drift

Four checks stay independent: schema and locator validity; deterministic fact support; independent semantic support by the `validator`, which reads the cited windows without the analyst's conclusion; and corroboration by reproduction or a second persona. Until the validator's per-claim verdict is persisted, every analyst interpretation remains a hypothesis. A submission being stored is not proof.

Adversarial fixtures: a nonexistent event, an existing but irrelevant event, a cited list that contains the supposedly absent input, a frame misread, and an omitted counterexample.

**Player validity:** a persona's claim to represent a kind of player is unvalidated until compared with consented human behavior on the same build (action agreement and divergence on matched screens, competence). Without that comparison, persona results are model-specific observations.

**Diagnostic reference corpus:** independent reviewers, blind to analyst output, label sampled problematic and ordinary episodes; issues match by category and overlapping cited window one-to-one; precision counts duplicates after the first as false positives; recall is available only within reviewed coverage. Core's `evaluatePlaytestDiagnosticCorpus` implements this arithmetic.

**Measurement version:** hash the skill and prompt, model revision as reported, tool-surface version, progress-signal and stuck-policy versions, packet selector and output schema. A change to any of them makes analyst-derived results across the change not-comparable unless a frozen judge rescoring bridges them. On any such change, and weekly while active, the existing scheduler reruns blinded repeat and second-judge checks against the corpus and quarantines failing claim types.

## 7. Human labels and change sensitivity

Human evidence enters only through **authorized CSV/JSON import** from existing survey tooling, against an approved `HumanPlaytestStudy` (workspace and build, cohort, instrument and version hash, consent and retention, timing, exposure order, independent unit, missing-item rule, optional preregistered preference plan). There are no invitations, accounts or survey platform in AutoDev.

Use published instruments unchanged: [PXI](https://playerexperienceinventory.org/docs) constructs on their native −3…+3 scale with published grouping, and [miniPXI](https://playerexperienceinventory.org/en_m) ENJ ("I had a good time playing this game.") as reported post-play enjoyment; never fold constructs into one enjoyment value or onto the analyst's ordinal categories. GUESS-18 or CORGIS subscales are used only when the study's construct calls for them.

Each response carries study, response and pseudonymous participant IDs, consent version and scope, instrument and hash, build, episode link, exposure window and order, item values or missing reasons and completion status. `(studyId, responseId)` is idempotent; duplicates are quarantined for an operator decision. Withdrawal deletes restricted responses and links and recomputes aggregates; small cells are suppressed. Raw feedback never reaches the playtester or analyst by default.

**Five-player import fixture (synthetic, descriptive only):** each plays A/B in counterbalanced order; P1 ENJ=(1,2), P2=(0,1), P3=(−1,null), P4=(2,2), P5=(1,3) then withdraws. Ten invited exposures, eight retained exposure records, seven valid ENJ responses, four retained participants, three complete pairs. A mean=0.5 (4); B mean=5/3 (3); those unequal-sample means are not the paired change. Complete-pair differences [1,1,0] average 2/3 (3 participants). P3's missing B is visible; P5 is excluded from all recomputed values; a duplicate import changes no counts. This proves import, missingness and linkage mechanics, not calibration.

**Change sensitivity** is qualified separately from absolute-rating agreement: freeze predicted direction before labels, counterbalance exposure, report ties and unable-to-judge separately, and claim a preference only when the exact-binomial lower bound on Pr(B preferred | decisive) exceeds 0.5 plus the practical margin. Core imports and aggregates preference responses; Runtime obtains the interval only from the statistics worker. Without qualifying human data, the claim is `unvalidated proxy`; with too little, `pilot correlation`; only a preregistered held-out study supports `human-calibrated for <game/build/cohort/outcome>`.

## 8. Confusion and timing

Confusion uses an ordered ladder: (1) the agent could actually read the relevant screen; (2) independent personas reach the same expectation error on the same visible state; (3) repeated pre-action expectations show it is not one unlucky outcome; (4) consented human comprehension evidence supports a human claim; (5) a developer-built changed warning moves the measure under §4. States stay distinct: `model-misunderstood`, `ui-possibly-ambiguous`, `human-confirmed-confusing`. Thresholds for stages 4–5 are preregistered in the human study plan, never universal constants. Several models are not several people.

Timing separates native browser time (mutually exclusive intervals: active interaction, required wait or animation, agent deliberation, idle, unknown) from model inference time and tool latency. Agent deliberation is not player deliberation: it is reported as its own interval and never presented as the game's pacing. Unknown intervals stay unknown, not zero. Pacing or boredom claims about humans require human reports.

## 9. Finding priority and fix lineage

A finding's stable identity hashes the workspace, the symptom class and a normalized signature of the cited evidence (error message shape, control identity from the accessibility tree, screen context); build, batch, model, persona and run IDs remain provenance, not identity. Runtime derives the signature from persisted evidence and rejects caller-supplied identity. Core owns the identity's shape: `playtestFindingIdentitySchema` is the one schema that reads an identity, and `assertPlaytestFindingIdentity` validates a stored identity through it, so the Data layer, the Control API and Runtime read an identity the same way. Same-review duplicates collapse; later sightings append revisions with unioned evidence. A review proposes at most 64 findings.

Triage is explainable, with no opaque model priority: blocking harm first (cannot launch, crash, data loss, softlock on the main path), then major progress or experience harm, then minor friction; within a class, corroborated evidence, exposure (affected episodes / eligible episodes) and breadth across personas. Operator overrides record author and reason. Core's `comparePlaytestFindings` / `triagePlaytestFindings` implement this order.

Fields stay separate: `evidenceStatus` = `hypothesis | corroborated | reproducible | refuted | insufficient`; `investigationStatus` = `new | triaged | testing | closed`; `issueStatus` is read-only from GitHub. Lineage links finding → issue/PR → candidate build → reproduction episodes on that build → comparison → owner decision → recurrence. Verification stages are `not-yet-validated`, `fixed-on-reproduced-case` (the reproduction episode no longer shows the symptom), `sustained-improvement` (a §4 comparison passed over the planned horizon), `regressed-elsewhere` and `insufficient-evidence`. A merged PR or closed issue is never evidence of a fix. A reproduced recurrence reopens the internal investigation; external reopening follows the grant's reporting mode.

## 10. Cadence, progress and retention

Reuse existing orchestration, GitHub/CI events and scheduled jobs; Playtesting has no scheduler. A workspace's cadence configuration (owned by its AutoDev workspace settings, not by the game repository) selects triggers, benchmark, budgets and critique counts. Illustrative tiers: a pull-request build runs a few short smoke episodes; a merged build runs the benchmark; an opted-in nightly run adds rotating discovery personas. Triggers deduplicate by workspace, build, benchmark, tier and event; reproducible regressions run before uncovered cells, then discovery. Transient infrastructure failures retry at most twice under the same budget; game failures are never retried for a better result. Revoking the grant cancels queued work.

**Progress view:** Overview shows reference-to-current and previous-build deltas with benchmark version, counts, missingness, cell weights, measurement version and uncertainty, plus new/fixed/recurrent findings. Core's `standardizePlaytestCohortRates` keeps raw and fixed-weight rates side by side so a changed persona mix cannot masquerade as improvement. In the synthetic fixture below the benchmark cells are an easy and a hard persona × focus cell weighted 50/50:

| Synthetic build                    | Fixed-weight completion | Raw sampled completion | Interpretation                                                            |
| ---------------------------------- | ----------------------- | ---------------------- | ------------------------------------------------------------------------- |
| A: rates 90%/50%, sample mix 50/50 | 70%                     | 70%                    | Pinned reference                                                          |
| B: rates 90%/40%, sample mix 90/10 | 65%                     | 85%                    | Apparent raw gain hides a worse hard-cell outcome; investigate regression |
| C: rates 90%/50%, sample mix 90/10 | 70%                     | 86%                    | Descriptive recovery to A; not evidence of improvement beyond A           |

Missing cells or zero denominators are explicit unknowns; these are descriptive point estimates, not intervals or promotion verdicts. Immutable aggregate snapshots may outlive their media with explicit evidence-expired labels; consent and withdrawal override ordinary retention.

## 11. Implementation acceptance ledger

Required fixtures: a game that cannot be launched; a crash after a specific input; a control that moves between frames; a confusing-but-correct screen; a weak persona on a clear game; an unchanged game with a changed model (measurement-change annotation, no improvement claim); an anomaly-enriched review sample; missing frames; a valid-looking but contradictory citation; a missed known issue and a duplicate flood; five-player import and withdrawal; a fix that clears the reproduction but regresses a guardrail; a changed persona mix across three builds; expired media. Each gate attaches actual outputs and frozen inputs; source inspection and the examples in this document are not executed tests.
