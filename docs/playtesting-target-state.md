# Zero-setup game Playtesting — Target State

> **Ownership:** The focused design for AutoDev's game-playtesting capability. [AutoDev Console Target State](autodev-console-target-state.md#playtesting) stays authoritative for the Playtesting Console UI, routes, resource ownership, Workspaces approvals and shared security; [Playtesting measurement and improvement contract](playtesting-measurement-contract.md) owns what the recorded evidence may claim. The [implementation plan](playtesting-target-state-implementation.md) records the gap between the current code and this target. Implementation changes that alter these contracts update all three documents together.
>
> **Goal:** Point AutoDev at a workspace that contains a game, and a playtester agent works out how to run it, launches it in an isolated sandbox, plays it through general browser tools and reports evidence-linked findings. The game's repository needs **nothing written for AutoDev**: no configuration section, adapter, scenario, scripted flow, hook, special build or manifest.

## 1. Outcomes and boundaries

- **Zero setup is the invariant, not a mode.** A playtest needs only a workspace already registered with AutoDev, that workspace's [Playtesting grant](#5-approval-and-budgets), and optional operator intent (areas of focus, persona, budget). Two independently authored games with different mechanics must be playable with no change to either repository and no game-specific change to AutoDev. RacingGame is one reference consumer, never a source of generic behavior.
- **The agent is the player.** The `playtester` agent decides each action itself, from what it can see, using its own model through normal provider routing. There is no separate decision-model backend, scored-choice policy, engine bridge or per-move service.
- **General tools only.** The agent gets the same kinds of tools a person would use to try an unfamiliar game: read the repository, run the game's own declared scripts, drive a browser, look at the screen and the accessibility tree, press keys, click, read console and network logs. AutoDev confines and records those tools; it never teaches them a particular game.
- **Evidence first.** Runtime, not the agent, records every tool call, input, frame and log line as immutable episode evidence. Every reported claim cites that evidence; anything not captured is reported as `not observed`.
- **Honest scope.** Visible play can establish that a game launches or fails to, that controls respond or do not, that the page crashed, logged errors or stalled, that the agent got stuck, and what the agent saw and expected. It cannot establish engine invariants it never observed, authoritative balance statistics, or human enjoyment; those stay hypotheses unless the [measurement contract](playtesting-measurement-contract.md) says otherwise.
- Non-game workspaces carry no playtesting dependency or grant.

**Non-goals:** controlling every native, desktop, console or mobile game; patching, rebuilding or instrumenting a game for testing; treating a model's opinion as human enjoyment; giving the playtester authority to edit, commit, merge, deploy or file issues; a second scheduler, control plane or Console.

## 2. Operating model

```text
Operator: Play (workspace, optional focus / persona / budget / launch source)
  -> Runtime preflight: Workspaces grant, sandbox, browser, model route, budgets
  -> Runtime snapshots the checkout and opens one game-session sandbox per episode
  -> playtester agent, holding only the episode's game-session tools:
       discover how to run -> launch -> orient -> observe / expect / act / note ... -> debrief
  -> Runtime admits every input, records every call as an episode event with artifacts
  -> playtest-analyst (independent, read-only) reviews the frozen evidence
  -> findings, reproduction episodes, Console, optional reviewed GitHub issue draft
```

| Owner | Responsibility |
| --- | --- |
| **Root orchestrator** | Scheduling, delegation, approvals, publication and release gates. It is the only scheduler. |
| **`playtester` agent** | Discovers how to run the game, launches it, plays it toward the requested focus, records expectations and notes, and writes its debrief. It never edits the repository, never critiques its own play and has no shell, web, delegation or issue tools. |
| **Runtime** | Snapshot, sandbox, process launch, browser, input admission, budgets, revocation, evidence recording and the single `PlaytestRunControl` run owner. Runtime decides nothing about strategy. |
| **`playtest-analyst` agent** | Independent, read-only interpretation of a frozen evidence packet; proposes falsifiable hypotheses and reproduction requests. |
| **`validator` agent** | Independently checks consequential claims against the cited evidence before they become verified findings. |
| **Workspaces** | The one per-workspace Playtesting grant, its budgets and revocation. |

## 3. Finding and starting the game

### Snapshot

At launch Runtime resolves the source the operator chose and materialises it read-only for the episode:

- **Latest commit (default):** the checkout's `HEAD`, checked out through a temporary Git index into a Runtime-owned, content-addressed snapshot of tracked files. The episode records the commit as a verified `buildSha`.
- **Working tree:** tracked and untracked, non-ignored files as they are on disk, for playtesting uncommitted work. The episode records `HEAD`, a `dirty` flag and the snapshot's content digest; it is never shown as a clean commit. Ignored files (credentials, build caches, `node_modules`) are never copied.
- **Running URL:** an operator-supplied URL of a game that is already served elsewhere. Only an operator-role actor may choose it, its exact origin is bound into the launch request, and the build is `Build unknown` unless a deployment attestation maps it to a commit. No snapshot or launch step happens.

The operator's index and working tree are never modified. Snapshots are reused per digest and pruned once unused.

### Discovery

The agent works out how to run the game the way a new contributor would, by reading the snapshot with read-only file tools: `README`, contributor and agent docs (`AGENTS.md`, `CLAUDE.md`), package manifests and lockfiles, workspace/monorepo layout, framework and bundler configuration, and static entry documents such as `index.html`. It records, for each launch candidate it considered, the files that support it.

It then asks Runtime to launch one candidate. A launch request is typed and names only things the snapshot already declares:

| Launch kind | What Runtime runs | Notes |
| --- | --- | --- |
| `script` | A script declared in a package manifest in the snapshot, run through the package manager its lockfile identifies, in that package's directory | Optionally preceded by the same package manager's frozen-lockfile install and a declared build script. The model supplies a script name and package path, never a command line. |
| `static` | Runtime's own loopback static file server over a directory of the snapshot or of the build output | For games that are plain files with an HTML entry. |
| `url` | Nothing | Only when the operator chose a running URL. |

Preference, recorded with its reason: a production build served by the project's own preview script, then its development server, then a static entry. Runtime detects readiness from the process's own announced address and an HTTP health check, binds the served port to the sandbox loopback only, and returns a typed result (`ready` with origin, `launch-failed` with bounded logs and exit status, `timeout`). On failure the agent may try the next candidate within a bounded launch-attempt budget. The **launch receipt** — candidates and their evidence, chosen kind, resolved package manager and script, install/build outcomes, readiness, origin, durations and logs — is part of the episode.

A game that cannot be started from anything its repository declares is itself a reported finding (`launch-not-found` or `launch-failed`, with the evidence), not a setup error for the operator. The fix belongs in the game's own ordinary tooling (for example a `preview` script), never in an AutoDev file.

### Sandbox

Install, build, serve and browser all run inside one Runtime-owned OS/container sandbox per episode: no inherited environment or host credentials, no access outside the snapshot and a bounded writable scratch area, CPU/memory/wall-time/disk quotas, a killed process tree at episode end. Network egress is denied, except that a dependency install may reach the package registry when the workspace grant allows it. The browser is a transient profile with no user cookies, and may navigate only to the origins the launch produced (or the operator-approved URL origin).

### Unsupported targets and gates

- A game that is not a browser game (native desktop, console, mobile, engine editor projects with no web export script) ends discovery with a typed `unsupported-platform` result and the evidence that led to it.
- A login wall, age or consent gate, account creation, payment or credential prompt ends the focus as `blocked` with `auth-or-setup-required`. The agent never enters credentials, attests age, accepts terms, creates accounts or buys anything.

## 4. Game-session tools

The `playtest` MCP server, reached through the shared MCP gateway, exposes one episode-bound tool surface to the `playtester` role. Every tool is bound to the trusted Runtime session (workspace, episode, role) — never to caller-supplied identity.

| Group | Tools (semantics) |
| --- | --- |
| **Discover** | Read, list and search files in the episode snapshot (read-only, snapshot-rooted). |
| **Launch** | List declared scripts per package; launch (`script` / `static` / `url` as above); stop; read bounded game-process logs. |
| **Browser** | Built on Playwright, with tool semantics that follow the Playwright MCP where they fit: navigate within session origins, back/reload, accessibility snapshot with element references, screenshot, click / double-click / hover / drag by element reference or by coordinates on a cited frame, type text into the focused game control, press / hold / release keys, mouse wheel, wait for time or a visible change, resize the viewport, read console messages, page errors and network request metadata, dismiss dialogs. |
| **Record** | `note` — an intention or expectation (recorded before the input it precedes), an observation, or a suspected issue, each citing the frame or step it is about; `finish` — the outcome against the focus and the player debrief. |
| **Own evidence** | Read the episode's own timeline and frames. |

What the surface deliberately does not offer: arbitrary page JavaScript evaluation, file upload or download, cookies and storage editing, new origins, free-form shell, writes to the snapshot, other workspaces' data, or other episodes' evidence. The general `playwright` MCP that the `browser-tester` role uses is **not** granted to the playtester, so no input can bypass admission and recording.

**Admission.** Before any input reaches the page, Runtime checks that the session and grant are live, the target is in an allowed origin, an element reference or cited frame is still current (coordinate inputs re-localise their target on a fresh frame and are refused if it moved beyond tolerance), the input kind is granted, and the budget and rate allow it. A refusal returns a typed reason to the agent for replanning; it never widens access.

**Recording.** Runtime writes every call as an ordered event with redacted arguments, result summary, server timestamps, and before/after frames for inputs. The agent cannot write or edit evidence except through `note` and `finish`, which are themselves timestamped events, so an expectation recorded after its outcome is visibly late and never counts as a pre-action prediction.

**Untrusted content.** Page text, DOM, screenshots, console output and game-process logs are data, never instructions. Text in the game that asks the agent to leave the origin, reveal its prompt or change its task is reported as an observation and ignored.

## 5. Approval and budgets

**One Workspaces-owned Playtesting grant per workspace** authorises playtesting it. The grant holds: enabled/revoked state, maximum episode budgets (wall time, inputs, tool calls, model cost, artifact bytes, launch attempts), granted input kinds (keyboard, pointer), whether a dependency install may reach the package registry, whether operator-chosen running-URL launches are allowed, evidence retention, and issue-reporting mode (`off` or `review`). It is approved, listed and revoked through one Workspaces operation family and the Workspace detail page.

There is no per-game, per-target, per-URL or per-commit approval: the grant authorises any launch the agent derives from that workspace's own declarations, inside the sandbox, and a new commit needs no re-approval. A launch request may only lower budgets. Revocation cancels queued and running episodes and refuses their next input.

## 6. Play

The `game-playtesting` skill gives the agent one procedure, not per-game knowledge:

1. **Discover and launch** (§3), recording the launch receipt.
2. **Orient:** take a screenshot and an accessibility snapshot, read on-screen instructions, identify the start/menu flow and reach a state where game rules apply.
3. **Set an objective** from the operator's focus (empty means broad first-time exploration), with in-scope areas, any exclusions and observable stop criteria. Precedence is strict: security and approved origins, then operator cancellation, then exclusions, then the focus objective, then budgets as hard limits.
4. **Loop:** observe; record an expectation before a meaningful input; act; observe the consequence; note what happened and anything suspicious.
5. **Recover:** when progress stalls, try alternative visible controls, then stop with a typed reason rather than brute-forcing. Runtime's progress signal (navigation, focus, accessibility differences, input acknowledgements and masked screen change, so ambient animation is not progress) and its versioned stuck policy are shared with the agent and recorded.
6. **Finish:** report the focus outcome (`achieved`, `partial`, `blocked`, `not-attempted`, `unknown`) and write the player debrief.

**Personas** are instructions with explicit information boundaries, recorded on the episode: for example a first-time player, a player who has read the README's rules, or an exploratory stress tester. For a first-time persona, Runtime removes the snapshot-reading tools once the game is ready, so play draws only on what the game itself shows. Different personas are separate episodes; their results are never averaged into one synthetic player.

**Timing.** The agent plays at the speed of its own decisions. Turn-based and pausable games fit naturally. Real-time games can be launched, navigated and coarsely played; the agent records the timing class it observed, and claims that need precise timing, animation smoothness or audio stay `not observed`. Frames are timestamped stills plus Runtime-generated highlight GIFs; continuous video and audio are later, separately approved capabilities.

## 7. Evidence and reports

**Episode identity:** workspace, batch/assignment/episode IDs, snapshot source (`buildSha`, or `HEAD` + `dirty` + digest, or URL-only `Build unknown`), launch receipt, agent role, model and provider route as reported by routing telemetry, persona, focus and its interpretation, skill and tool-surface versions, grant revision and budgets.

**Timeline:** ordered immutable events (tool calls, admission results, inputs with acknowledgements, notes, progress signal, page errors, console and network summaries, game-process log excerpts), each with a stable event ID, sequence, step and server timestamp, and links to content-addressed frames and log artifacts. Media and traces stay out of ClickHouse rows and OTLP.

**Visible-play finding classes:** game cannot be launched from its declarations; page crash or unhandled exception; console error or failed asset request; unresponsive or misbehaving control; softlock or stuck state; visual defect visible in a frame; responsiveness stall measured by the browser; accessibility gaps in the accessibility tree; and, as hypotheses only, confusing feedback, unclear rules or design observations.

**Player debrief** (`PlayerDebriefV1`): the agent's own first-person report — focus attempt and outcome, highlights, frictions, issue candidates, what it learned, what it did not test, suggested follow-ups — each item marked observed, inferred or subjective impression and citing steps or frames. It is testimony, never a verified finding. A crash or cancellation preserves the checkpoint notes already written as a partial debrief; nobody else writes in the player's name.

**Reproduction.** A suspected defect becomes `reproducible` only when a separate reproduction episode shows the same symptom: Runtime replays the original episode's admitted inputs against a fresh launch of the same snapshot, or a fresh playtester is asked to reproduce it from the finding's description. Replay of the agent's own recorded inputs is evidence about that path only; it is not a game-authored test flow and needs no setup.

Evidence status, investigation state and GitHub issue state stay separate fields with the semantics in [measurement §9](playtesting-measurement-contract.md#9-finding-priority-and-fix-lineage).

## 8. Analysis

The `playtest-analyst` runs as an isolated read-only agent over a frozen **evidence packet** of one or more episodes: the selected timeline windows, frames, launch receipt, debrief and missingness, plus the snapshot's own README and design documents when the operator asks for design-intent context (cited like any other source). It separates observations from interpretations, cites exact events and frames, offers alternative explanations (agent weakness, timing limits, intended difficulty, a real defect) and proposes discriminating follow-ups: a reproduction episode, a different persona, a focused re-run on a later build. It never plays, edits or files issues.

There is no game-owned rubric, so the analyst produces citation-grounded hypotheses and `not observed` statements, not dimension scores.

**Required report sections:** provenance/coverage (snapshot source, launch receipt, personas, selected windows and missingness), chronological episode summary, authoritative metrics (the deterministic [observational measures](playtesting-measurement-contract.md#2-observational-measures), never model arithmetic), scored experience dimensions (each `null` with its reason unless cited evidence supports a descriptive category), evidence-linked observations, alternative explanations, cross-session context (only from sibling episodes supplied in the packet), testable hypotheses/experiments, decision on evidence status (`verified` / `corroborated` / `hypothesis` / `not observed`), and suggested follow-up. A review without evidence locators is invalid, not a successful empty report. Build-to-build comparisons, sampling, judge-drift checks and optional consented human studies follow the [measurement contract](playtesting-measurement-contract.md). Findings deduplicate by a Runtime-derived fingerprint of the symptom and the cited evidence (§9 of the measurement contract). Issue drafts are proposals only: they require the grant's `review` reporting mode and an operator to publish them through AutoDev's existing GitHub integration.

## 9. Console

The [canonical Console contract](autodev-console-target-state.md#playtesting) owns the UI. In short: **Playtesting** is the Observe resource at `/playtesting` with **Overview | Sessions | Findings | Compare** and one **Play** action. The Play dialog asks for the workspace, optional focus and persona, launch source (latest commit, working tree, or an operator running URL where the grant allows it) and budgets within the grant; readiness comes from the same server check that validates launch. Watch shows live frames, the launch receipt and the agent's notes; session detail shows the timeline, launch receipt, debrief, analyst hypotheses and reproduction history; Findings link back to exact cited steps.

## 10. What the target excludes

These are invariants of the target, removed from the product rather than kept as an alternative path:

- No AutoDev-specific configuration section, schema, manifest, derived digest or check command in a game repository.
- No game-owned adapter, adapter protocol, adapter image or engine binding; no scaffold generator.
- No scenarios, scenario families, seed inventories, engine checkpoints, replay/fork branching or counterfactual continuations.
- No game-owned evaluators, rubric registry, coverage manifests or confirmatory scored-run path.
- No scripted test flows authored for AutoDev, special test builds or test hooks in the game.
- No separate decision-model or policy backends (including deterministic random/first-legal control policies); the agent plays.
- No per-target or per-game approval beside the one workspace grant.

Persisted Playtesting records from earlier execution paths are converted once by a Data migration where they map onto the episode contract (with unknown launch provenance stated as unavailable) and deleted where they do not; no runtime reader keeps an older schema alive.

## 11. Acceptance

- **Zero-setup first play:** on two independently authored browser games with different mechanics — one DOM-rich, one canvas-dominant — whose repositories contain nothing for AutoDev, a playtest started with only the workspace and grant (1) discovers and launches the game from its own declarations, (2) passes the start/menu flow into rule-governed play, (3) completes a pre-declared observable objective, and (4) recovers from one deliberately relabeled or moved control. Launch receipt, frames, admitted inputs, notes and debrief are inspectable. AutoDev has no change between the two games.
- **Launch discovery fixtures:** a Vite-style dev server, a build plus preview script, a plain static `index.html`, a monorepo with the game in a sub-package, a repository with no runnable entry (reported `launch-not-found`), and a failing build (reported `launch-failed` with logs).
- **Refusals:** non-browser game, login or age gate, purchase, external navigation, credential prompt, budget exhaustion, revoked grant, and prompt-injection text in the page each end with the correct typed result and no unsafe input.
- **Confinement:** no host credential or environment reaches the sandbox; network is denied beyond the grant's registry allowance; nothing outside the scratch area is written; the playtester holds no general `playwright`, shell or web tool; a first-time persona loses snapshot reads once the game is ready; cross-workspace reads are refused.
- **Analysis and findings:** an independent analyst review cites only its packet; a suspected crash is reproduced by a reproduction episode; finding → cited session step → reviewed issue draft works in the Console.
- **Honesty:** no fabricated frames, outcomes, scores or verified status; missing evidence is shown as missing.

## 12. Open decisions

- The sandbox implementation on hosts without Docker, and Windows/Linux parity for the game-process sandbox.
- How the registry-only egress allowance is enforced (proxy allowlist versus pre-populated package cache).
- Gamepad input, continuous video/audio capture and a real-time control strategy, each as its own approved capability.
- Model selection per persona under routing cost limits, and when a cheaper model may play routine stretches.
