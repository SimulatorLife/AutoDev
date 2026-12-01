# AutoDev provider routing

This is the focused current routing guide. The [canonical target](autodev-console-target-state.md#role-oriented-execution-and-provider-routing) owns routing, permissions, transport and product requirements. [XACPX subagent delegation](xacpx-subagent-delegation.md) describes the native ACP architecture. The former Codex Responses proxy/bridge architecture is superseded; its detailed implementation and historical experiments remain in Git history, not active setup instructions.

## Available roles and configuration

Select a named capability role, not a provider/model, when requesting routed execution. `agents/roles/*.toml` and the generated `config/execution-contract.json` define the current role capabilities and restrictions. The canonical target governs their eventual lossless Rulesync ownership.

- `config/model-routing.json` owns configured providers, model assignments, tier priority/fallback groups, enabled state, limits and provider links. Do not reproduce model names, priorities or quotas in documentation or a second registry.
- The Console **Providers** resource is the operator edit surface; changes go through the authenticated Control API. **Agents** shows effective role assignments, and **MCPs** owns the MCP configuration/exposure controls.
- Default, Smart, Orchestrator and Subagent are provider assignment scopes, not a second named-agent catalogue. The effective role/tier mapping is validated by Runtime. Transport is selected independently of role authorization; an OpenCLI-backed provider is admitted to a role exactly when the execution contract says its transport can deliver that role's contract.

## Execution transports and routing

| Role / caller | Execution path |
| --- | --- |
| Interactive coding roles, including root orchestrator and named leaves | Native ACP for CLI providers (`codex-acp`, `claude-agent-acp`, `agy acp`, `copilot --acp`, `mcode acp`); OpenCLI-backed providers drive the site's own native MCP app, so the same shared Supergateway surfaces serve both transports. |
| `github-worker` | Direct bounded opencli site execution through the Runtime's opencli integration; never fall back to ACP. |
| All orchestrators | The canonical `xacpx` MCP over Supergateway for all child operations, independent of which provider executes the parent. |

`runtime/src/router/routing.ts` owns session candidate selection, quota exclusion, pin eligibility and bounded provisional fallback; `runtime/src/xacpx/manager.ts` consumes that policy and owns transport lifecycle. Full admission and specialized direct-execution convergence remain open. XACPX owns session lifecycle and consumes the canonical allocation decision, not an independent selection policy. It rejects role changes and ineligible established pins. The Runtime exposes the ACP session lifecycle at `/v1/acp/sessions` (create/list, prompt, cancel, close). To supply a session ID on the collection POST, use the `x-autodev-session-id` header. Omit the header for a generated ID. A `sessionId` in the body is rejected. See `runtime/src/xacpx/http.ts` for the current typed request contracts and [local setup](local-setup.md) for installation. Native provider sessions own history and auto-compaction. The former per-provider Responses translation bridges, custom continuation/compaction adapters and Codex-specific tool mirroring are not prerequisites or fallback paths.

### Copilot model assignments

The Runtime ships the named IDs in the [GitHub Copilot CLI command reference](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference#supported-models). The Providers and Models views identify them as **Declared, not discovered**. Account and organization policy can still affect whether the CLI accepts a model. A named assignment passes its exact ID to `copilot --acp --stdio --model <id>`. An Auto assignment uses the provider default. Copilot model enablement is independent of other providers that serve the same ID.

### Canonical routing and fallback

The Router must select every AutoDev-managed provider/model/effort using one policy for CLI, app, root, child, XACPX, ACP and OpenCLI entrypoints: explicit intent, validated role/tier priorities, provider/model enablement, authentication, quota-axi scoped availability, health, capacity and request-outcome cooldowns. Transport adapters cannot override selection. A definitive pre-work rejection with settled cleanup can trigger bounded fallback for an unestablished allocation under the same logical task; explicit model selection is never silently substituted. Once admitted, the provider/model/role are pinned. Resume and follow-up operations stay on that session. The Runtime checks provider eligibility, model enablement, and cooldown against the session's pinned provider and model. A role assignment change applies to new sessions. No orchestrator-only mid-session hopping or provider-native child execution is permitted. A new authorized linked session is a separate identity, with previous side effects and approvals reconciled before re-dispatch.

The [canonical delegation contract](autodev-console-target-state.md#cross-provider-agent-delegation-contract) requires XACPX-only spawn, messaging, wait/results, status, cancellation, close and reuse. Preserve parent/child ownership and in-host child visibility without creating native children as a separate execution mechanism. The current `xacpx` declaration exists; exclusive gateway access and provider parity remain acceptance gates, not claims of completed deployment.

### Cooldowns and provider selection

Use the canonical [selection order and cooldown policy](autodev-console-target-state.md#resilience-mechanics-and-provider-cooldown-policy). The Router owns scoped request-outcome cooldowns and concurrency; quota-axi owns observed subscription usage, exhaustion and reset evidence. Runtime must use fresh, authoritative, safely mapped exhaustion as an allocation exclusion independent of request-outcome cooldowns. Share the evaluator with Console and share evidence across Router generations; known exhausted candidates cannot be last-resort candidates. Disabled providers or models remain configured but ineligible for new allocation. Unavailable evidence is unknown, not healthy. Never replay a potentially mutating accepted turn without reconciling it.

## MCPs, roles, and security

`.rulesync/mcp.jsonc` is the single backend declaration authority (rendered directly via `jsonc-parser` without provider-specific MCP exclusions or a temporary Codex TOML detour) and `.rulesync/permissions.jsonc` owns portable supported permissions. `config/execution-contract.json` projects full role capabilities (`readOnly`, `shell`, `hooks`, `mcp`, `mcpTools`, `mcpApprovalMode`, `mcpEnvVars`, `skills`, `skillsPolicy`, `reasoning`) without legacy provider-specific `spawnTools`, `roleMcpInjection`, `roleScopedMcp`, or `allowProviderHop` exclusions, and unknown roles fail closed. ACP provider profiles (`runtime/src/acp/provider-profiles.ts`) pass native ACP `mcpServers` on `session/new`, publish truthful per-provider CLI isolation gaps, and enforce role boundaries uniformly at AutoDev's ACP permission boundary. Read-only, shell-disabled, and sealed roles receive only their contracted tools; a provider cannot widen those grants through native configuration.

The [mandatory shared MCP gateway](autodev-console-target-state.md#mandatory-shared-mcp-gateway) is the end state for **every** AutoDev-managed MCP client, including ChatGPT as a first-class agent participant. Current direct backend projections are migration inputs only. Permissions and MCP exposure follow the assigned canonical role contract (`agents/roles/*.toml` -> `config/execution-contract.json` + `.rulesync/permissions.jsonc`), never a separate external-only read-only policy; operators may optionally narrow grants within the role's contract. Do not treat discovery or a subscription as authorization. See [ChatGPT tunnel setup](chatgpt-secure-mcp-tunnel.md) for the currently shipped authenticated ChatGPT gateway ingress.

`mcpEnvVars` is enforced at each boundary that spawns an MCP server, not by the server launcher. Codex forwards only its default safe variable set plus the declared allowlist (`mcp_servers.<name>.env_vars` is an allowlist, not an overlay), and the ChatGPT backend pool builds each backend's environment from the role environment and then deletes the gateway's own secrets (Keychain entries, the admin and OpenLIT keys, the pool token and port) before spawning it. The launcher (`runtime/src/mcp/launcher.ts`) passes the environment its parent gave it to the server it starts, so it neither widens nor narrows it; it cannot narrow it itself, because the role is not known to it for most servers. A second allowlist inside the launcher would duplicate the contract and would break the operator's own direct `autodev mcp <server>` launches, which legitimately need the invoking user's `HOME`.

## OpenCLI execution

OpenCLI is an execution transport, not a capability or permission boundary. A provider is eligible for a role when the canonical execution contract says so: `providers[].delegation` states whether the provider may drive orchestrator delegation, and `providers[].mcpIngress` states how the provider's transport reaches role-scoped MCP surfaces (`gateway`, `local`, `site-native` or `none`). No code path may special-case a provider name to decide role eligibility; a provider that cannot deliver a role's grants is refused at dispatch with a named reason instead of being routed around.

### Conversation-specific role binding

A browser-backed conversation must be bound to one role, one workspace and one coordinator. The site's native MCP integration is the binding mechanism, not a translated tool-call protocol:

- ChatGPT exposes installed apps in the composer's own "+" menu. `opencli chatgpt ask --app <app>` selects that app in the conversation before the prompt is sent, so only the selected app's tools reach the model. ChatGPT stores the app reference with the submitted turn, and the reply is matched against the app-attached turn.
- AutoDev names the app per role (`AUTODEV_CHATGPT_MCP_APP`, or `AUTODEV_CHATGPT_MCP_APP_BASE` plus the role), and the Runtime passes that name with every role turn. The operator connects the matching app in ChatGPT.
- The shared Supergateway publishes one named surface per published role at its own path, each carrying that role's tool allowlist and a role-scoped backend environment (the role identity, that role's own coordinator, and read-only confinement for read-only roles). The secure tunnel publishes one channel per role so each surface is independently addressable: the primary role on tunnel-client's required `main` channel, every additional role on a channel named after it.

No Responses translation bridge, custom tool-call text protocol, Codex-native delegation or parallel execution infrastructure is part of this path.

### Verified behaviour

The path was exercised against a live ChatGPT workspace: a conversation issued `xacpx__delegate_request` through the connected AutoDev app, the tunnel and the shared gateway, and the Runtime created the delegated task with the expected role, workspace and coordinator. `opencli chatgpt ask --app AutoDev` was verified to attach the app, submit the turn and return the reply.

`opencli-gemini` is kept at `delegation: "none"` and `mcpIngress: "site-native"`: Gemini's native MCP connectivity requires a publicly reachable remote MCP server registered in the Connected Console, and AutoDev's gateway is loopback-only with no Google private-tunnel client. That is a genuine upstream reachability gap, not an AutoDev restriction, and it must not be worked around by making the private gateway public.

Worker allocation diagnostics distinguish an unavailable OpenCLI execution transport from disabled assignments, missing model routes and cooling candidates. An all-cooling candidate set is refused rather than dispatched, and a pinned session checks cooldown against its own pinned model. The `github-worker` runner starts a fresh conversation and pins the returned native conversation ID to the AutoDev session; follow-up turns use OpenCLI's `--conversation` argument, preserve the original repository and workspace, reject missing or mismatched conversation IDs, and refuse concurrent turns or automatic replay after an uncertain result. Cancellation aborts the local CLI invocation; it does not prove that a remote browser action has stopped.

Native MCP integration investigation (2026-11-25): [OpenAI plugin metadata](https://developers.openai.com/plugins/reference) documents `openai/session` (anonymized conversation correlation), `openai/subject` and `openai/organization`. The existing gateway forwards tool-call metadata, but the XACPX stdio backend currently receives a fixed coordinator identity. Verify actual host-provided metadata and its provenance through the authenticated tunnel; do not trust a model argument, assume the anonymized identifier equals the OpenCLI browser UUID, or use correlation metadata alone as an authorization grant. Bind the authenticated principal, role, workspace and coordinator to an independently established Runtime session before admitting role-scoped calls, and verify that another conversation cannot reuse the binding. [Gemini Connected Apps](https://developers.google.com/connected-apps/mcp/) provides native remote MCP connectivity; verify its supported authenticated context and endpoint reachability separately. Do not make the existing private gateway public merely to enable Gemini.

### OpenCLI startup and visible browser ownership

The installed Runtime's role runner no longer starts OpenCLI independently. It submits a strict, authenticated role-turn request over the existing loopback browser service, using the existing `CODEX_ROUTER_OPENCLI_API_KEY` credential. The service owns native argument construction, pinned executable resolution, the selected browser mode, CDP leases, cancellation and result/error parsing. There is no direct spawn fallback or generic argv endpoint. The service credential is not forwarded into OpenCLI child processes. The site-native Gemini role does not receive ChatGPT's unsupported `--app` option.

The existing managed browser service resolves OpenCLI through `resolveOpencliCommand()`: an explicit validated `OPENCLI_BIN` override or the lockfile-pinned package entry point invoked with Runtime's Node executable. Spawn failures, signal termination and cancellation are not fabricated child exit codes; native JSON errors are preserved.

With the dedicated-browser toggle enabled, visibility-sensitive turns activate the leased target through Chromium's native CDP endpoint and hold the foreground lease until the subprocess settles. The activation raises the leased page itself (`Page.bringToFront` after the browser-level `Target.activateTarget`), so a minimized, covered or off-Space window is brought forward instead of being reported as hidden. A second turn must not steal that tab's foreground activation; cancellation quarantine retains ownership until process close. This intentionally serializes native-input commands in the dedicated browser rather than claiming multiple simultaneously visible tabs. The upstream native-input visibility check remains intact and AutoDev never spoofs `document.visibilityState`; when the page still reports itself hidden after activation, the turn is refused with the operator action named. Shared-browser mode and OS-level window occlusion can still require operator action; do not spoof visibility or automatically replay a possibly submitted turn.

Source coverage is in `runtime/tests/opencli-role.test.ts` and `runtime/tests/opencli-browser.test.ts`. Reconcile both installed Runtime services and verify actual delegated execution, dedicated-browser mode, signed-in role apps, cancellation and concurrency before claiming live acceptance. If allocation names only OpenCLI, inspect effective Console subagent assignments rather than the requested agent label. Do not silently change operator assignments or clear cooldowns.

## Observability and troubleshooting

Use the Console Providers, MCPs, Agents and Usage resources and the existing Runtime/OpenLIT diagnostics:

- Check the source-owned provider/model enablement, health, credential presence, actual version, request-outcome cooldown and separate quota report. Do not probe deleted provider bridge services or assume that an old health URL proves ACP session readiness.
- For a failed child, distinguish XACPX admission, provider selection, ACP startup, permission/MCP discovery, child execution, cancellation and final outcome. Preserve the parent/child IDs and failed-before-start reason.
- For missing tools, compare the effective role/workspace grant with actual provider/gateway discovery. Do not enable a server on the root or switch transports to bypass authorization.
- For a failed pinned session, inspect the source-confirmed error and reconcile potential side effects. Start a separate authorized session only if necessary; do not hop or replay automatically.
- Historical pre-ACP diagnostic events remain readable as historical evidence; no new provider-hop events should be produced by a pinned session.

See [local setup](local-setup.md), [session diagnostics](autodev-console-target-state.md#session-diagnostics-and-session-scoped-usage), and the canonical [telemetry contract](autodev-console-target-state.md#10-usage-and-telemetry-contract). Run the existing repository validation suites using the pinned pnpm/Node toolchain; live authenticated acceptance remains separate from source-level checks.
