---
description: "The pi-ai-backed multi-provider adapter for users and maintainers routing the harness LLM service through pi-ai catalogs and hand-declared gateways."
kind: "package-reference"
---

# @yharness/llm-pi-ai

## Summary

`@yharness/llm-pi-ai` routes model requests to multiple pi-ai providers, OpenAI-compatible gateways, or self-hosted servers from one configuration. Installed pi-ai providers supply endpoint, protocol, and model-catalog defaults; custom routes can declare those values without code changes. Profiles and credentials are resolved for each request, so settings changes take effect on the next request without a restart. Supported providers can use stored OAuth or interactive-key sign-in with cross-process refresh locking. The package may start with no routes and activate when user settings add them.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount this plugin when a composition routes model requests through pi-ai's provider catalogs or through gateways that pi-ai's installed catalog does not describe. The `providers` dictionary is the whole configuration surface: each key is the provider route name a request selects with `GenerateOptions.provider`.

The adapter accepts the LLM service's [request-only user inputs](../llm/README.md#use-this-package) alongside durable history. User identity and attribution do not enter pi-ai content; assistant replay metadata and tool-call correlation remain attached to durable messages.

### When to choose it

Choose this adapter when the same composition serves several providers, when a route needs pi-ai's catalog defaults with a few fields corrected, or when a hand-declared gateway must be reached through its own endpoint and protocol. Choose `dsh-llm-deepseek` for the direct DeepSeek route when the deployment needs no other provider. Both adapters can be mounted together because their route names do not collide; registering a route another adapter already owns fails plugin loading.

### Local subscription connections

OpenCode Go uses the installed native `opencode-go` provider, including its Responses, Chat Completions, and Anthropic Messages endpoints. Settings requires explicit local storage consent for its API key. The installed catalog is a limited local inventory, not an entitlement check; `minimax-m2.7`, `qwen3.7-plus` and `qwen3.8-max` use Go's advertised Messages endpoint.

The native `nous` route uses Portal device authorization and the account's authenticated model catalog. The Models card offers Hermes-compatible device login using the public `hermes-cli` client ID by default, or a custom public client ID. Nous consent may identify Hermes; Y Harness is a separate application, and an independent Y Harness registration has not been verified. Choosing a client saves public configuration; a separate Continue click and local-storage consent start authorization. Stored grants remain bound to the selected client ID. The card offers device instructions and explicit model selection, and clears the local grant on disconnect. Portal-side revocation remains an account action.

Nous initializes its Chat Completions transport on the first inference request and uses the grant's verified inference address. Refreshes serialize through the credential store and persist rotated tokens before request-auth validation. The adapter sends only advertised reasoning efforts and requires explicitly optional reasoning metadata to disable reasoning. A cancelled attempt cannot commit before admission. Once the authorization service admits a durable save, cancellation waits for its completion. Credentials remain in the owner-only unencrypted local file. Live sign-in requires the user's explicit device-login action and browser authorization.

The `xai` route uses SuperGrok/X Premium subscription device authorization through pi-ai's bundled client. The Models card offers Continue with xAI behind explicit local-storage consent, shows the device code and verification URL, then publishes the whole installed catalog as the starter selection once the grant commits. The installed catalog (Grok 4.3 through 4.7) needs no account-specific fetch; Refresh re-reads it and republishes the saved selection. Disconnect clears the local grant and removes an OAuth-published profile while leaving an API-key profile in place. An `xai` profile naming `apiKeyEnv` keeps serving API-key requests without any subscription.

### Optional local ChatGPT backend

Deployments that supply the explicit `DSH_CODEX_BINARY`, `DSH_CODEX_NODE`, `DSH_CODEX_HOME`, `DSH_CODEX_SHELL_HOME`, and `DSH_CODEX_CWD` launch paths can expose the separate `codex-backend` route. The route is displayed to users as `ChatGPT`; `codex-backend` remains its stable internal ID for persisted settings and compatibility. The Desktop runtime carries the pinned official `@openai/codex@0.166.0` package and resolves its package-local `bin.codex` wrapper; it never falls back to `PATH` or a personal `~/.codex` profile. Desktop stores the native profile and shell home under its Y Harness data root, and the user must explicitly start device login before native credentials are written. The documented stdio app-server uses a fresh native profile and user-completed device login. The initialize handshake uses product title `Y Harness` and stable client name `deepseek-harness-local`. Codex owns its loop and tools; `DSH_CODEX_CWD` only selects the app-server launch directory, while each native turn uses the Harness session directory. A connected account publishes the route on its own until the user makes an explicit enable or disable choice, after which that stored choice stands. An enabled route refreshes the account catalog at startup and on the configured `catalogRefreshIntervalMs` cadence; periodic reads are skipped until the native account is authorized, and failed reads or writes preserve the previous catalog. Catalog effort names are preserved, including real native Ultra, and the composer offers Standard beside each catalog speed tier; the stored per-model preference is the adapter default, and an explicit conversation choice wins. Priority/Fast maps to native `serviceTier: fast`. The catalog's modality tags are republished (audio is dropped because the LLM seam cannot express it), and the turn's own images travel as native `image` inputs encoded from the durable attachment store; images inside a seeded transcript stay text placeholders. Native turns require a live Harness agent and derive cwd, file sandbox, writable roots, and approval policy from its session. Harness file policy leaves networking unrestricted. Command, file-change, and permission requests use Harness approval answerers; grants authorize one action or the requested permissions for one turn. Native questions use Harness user-question answerers and preserve selected and custom answers; secret questions require a separate credential flow. Cancellation withdraws pending interactions. The backend runs one active turn at a time. Native turns place quoted history, tool records, and any trailing Harness context before the current request. A time snapshot appended after a scheduled request leaves the scheduled request current. Native tool execution details remain outside the Harness tool transcript, while persisted Bot action records are replayed as bounded, explicitly disclosed quoted context after a cursor loss. A started Bot message without a durable settlement remains an uncertain delivery; retries use its stable message identity rather than assuming that delivery did not happen. Model listing is not account entitlement.

The `codex-backend` route is unsupported for shared sessions whose durable header has `agentPreset: 'shared-bot'`; access is rejected before sandbox-policy resolution or native thread startup.

The `dynamicToolReplayMaxBytes` connection setting bounds the UTF-8 action-history excerpt sent after a native cursor loss; it defaults to 64 KiB and accepts values from 1 KiB through 4 MiB. Omitted records are disclosed to the model, and unresolved action groups remain prioritized for recovery.

A Cloud coding session can expose the registered Mac folder tool through native Codex. Folder requests use the chat's existing approval and grant. The native action log keeps the tool results available for the same chat after a native worker restarts.

When the skill library is mounted, its Codex inventory reads metadata only from an already connected native peer, scoped to registered project directories. Library discovery does not start Codex, request sign-in, read instruction bodies, or scan the native launch directory when no project is registered. Native entries remain protected and read-only; disabled entries stay visible. Disconnected, unsupported, incomplete, and failed inventories are distinguished. Native implicit skill usage remains unknown. Existing Harness skill instructions enter native requests through the logged message path; this inventory does not add native skill-input items or infer usage from assistant text.

When the coding-session service is mounted, the already connected native peer registers source-labelled history discovery and import under its configured native-home identity. The reader uses supported original-thread APIs without launching another process or changing model/auth settings. Retained mirrors remain readable when the connection is unavailable. The [coding-session package](../../session/coding-session/README.md) owns pagination, reconciliation, limits, and the separate continuation modes.

To read a separately selected original CLI profile without enabling a model, mount `@yharness/llm-pi-ai/coding-session-source` beside `codingSessions` and a local `subprocess` provider. Its `sources` defaults to an empty list. Each entry requires an `id`, `label`, absolute original `home`, selected official package `packageManifest`, its `binary` Node wrapper, exact `binarySha256`, pinned `version: '0.160.0'`, and explicit `nodePath`, `shellHome`, and `cwd`; `graceMs` defaults to 2000. No home is inferred or scanned. `cwd` selects the launch directory, while discovery remains scoped to the selected native home. Package metadata is bounded to 64 KiB and the wrapper to 1 MiB during verification.

Mounting verifies the selected package and wrapper but starts no process. Explicit discovery or import opens a private managed stdio app-server with child-only `CODEX_HOME` and shell environment, verifies its returned native home and version, and exposes only supported thread-history reads. Full UTF-8 request/reply frames are bounded, native approval requests are refused, and each read awaits process-range quiescence before completing. Parent environment, native authentication, and model controls are not modified. Native supported reads can initialize or migrate their own index. These sources remain readers unless sequential handoff is explicitly enabled. Native-enforced exclusive continuation remains a separate unavailable capability.

### Sequential original-ID Codex handoff

An original-profile source registers a sequential writer only with both `enableSequentialProjectFiles: true` and `knownNoManagedFeatureOverrides: true`. Both fields default to false; an omitted, false or unestablished declaration leaves the source reader-only. The `codingSessions` service's `enableSequentialHandoff` setting also defaults to false and must be enabled. The user must first close the original session's other writers and keep the selected native profile unchanged until release. Claim binds the reviewed source, history revision and project to one selected live idle same-project Y root Session. It does not acquire a global external-writer lock, and the mirror is never injected as replacement native context.

`knownNoManagedFeatureOverrides` is a trusted deployment declaration that native feature requirements for the selected account, profile and machine are absent or all false and stay unchanged. It is separate from observed native requirements and the closed-writer acknowledgement. Public `configRequirements/read` runs after initialization; it cannot certify that Plugin warm startup did not already occur under forced-true requirements. Observed `requirements.featureRequirements` must be absent, null or all false; any true value, including aliases, refuses before thread operations and is rechecked during the handoff. The declaration remains an operational assumption, not a certificate, managed-policy bypass or global exclusion.

This mode permits native file operations under that root's captured file sandbox and writable roots. The pinned runtime bounds patch paths and move targets. Native shell, JavaScript/code-mode execution and multi-agent work are disabled; remembered command-policy approvals can otherwise bypass a file sandbox. Command, file-change, escalation and additive permission requests are declined. Only native questions correlated to the exact original turn reach the selected Y root. Every dispatched turn requests Standard with `serviceTierForTurn: 'default'`; the adapter supplies no new model or effort override. Native resume/configuration determines effective selection, so omission is not a guarantee that all prior model controls remain unchanged.

Each sequential stdio process uses a fresh UUID initialize client name and must confirm `remoteControl/status/read` reports `status: 'disabled'` before thread operations. Preflight disables the observed native MCP servers, Apps and plugins through supported configuration, and rechecks effective configuration before resume and each turn. The pinned native API provides no atomic configuration pin: an unrelated external edit can evade those observations or start a server before detection. This mode therefore relies on the user's unchanged-profile acknowledgement. Neither general project execution nor a tool-free native conversation mode is established by these controls.

Continue preserves the original native ID and rechecks the captured Agent, project, sandbox and retained history. Cold resume can update the native timestamp while retaining the exact title, project, saved turn IDs/statuses/order and projected public events. The held owner maps only its captured resume timestamp delta to the reviewed cursor; later timestamp or history changes and observed native process or persistence failures are refused before admission. After an owned completed turn and cold release, mirrors retain the actual native cursor. Ordinary discovery/read cursors and Host freshness checks retain their timestamp checks. Release waits for the owned process and streams to drain, rejects observed persistence or forced-exit failures, then cold-reads the original source to confirm its complete retained prefix and every dispatched completed turn. These observations establish saved public turns, not a universal recorder or private-context certificate. Unresolved ownership remains blocked after restart; do not resume externally until release succeeds. Code rollback cannot undo appended native turns. The [coding-session service](../../session/coding-session/README.md) owns the durable ownership controls and refusal states.

### Configure provider routes

Each profile may set a `retryPolicy`; omission uses normal mode with five retries. `apiKeyEnv` is a credential reference resolved per request through the harness credential seam, so no secret enters the configuration file; a reference that resolves to nothing fails the request with `MISSING_CREDENTIAL`. Omitting it leaves the route configured-but-keyless, which for an installed catalog route defers to pi-ai's provider-native ambient discovery.

```yaml
- name: '@yharness/llm-pi-ai'
  config:
    providers:
      openai:
        apiKeyEnv: OPENAI_API_KEY
        baseURL: https://proxy.example.com:8443
        reasoning: high
        requestImagePixelBudget: 4194304 # total pixels; 2048 by 2048 default
        requestImageMaxBytes: 1048576    # raw bytes before base64 expansion
        maxRequestImageBytes: 20971520   # accumulated base64 payload
        retryPolicy:
          mode: normal
          maxRetries: 3
      anthropic:
        apiKeyEnv: ANTHROPIC_API_KEY
        models:
          - id: claude-sonnet-4-5
            contextWindow: 200000
      acme-gateway:
        displayName: Acme Gateway
        apiKeyEnv: ACME_GATEWAY_API_KEY
        api: openai-completions
        baseURL: https://gateway.acme.example/v1
        compat:
          thinkingFormat: deepseek
        models:
          - id: acme-think
            name: Acme Think
            contextWindow: 262144
            reasoningEfforts:
              off:
              high: high
```

| Field | Default | Meaning |
|---|---|---|
| `apiKeyEnv` | absent | Credential reference resolved per request; omission defers to pi-ai ambient discovery |
| `displayName` | provider name | Label shown by selector surfaces |
| `api` | catalog protocol | Wire protocol; only needed for routes the catalog does not supply |
| `baseURL` | catalog endpoint | Endpoint of every model on the route |
| `models` | installed catalog | Replaces the route's catalog wholesale; each entry defaults from the installed model |
| `modelOverrides` | none | Reshapes individual installed-catalog models without replacing the rest |
| `compat` | catalog detection | Wire-compatibility switches for unrecognized endpoints |
| `defaultContextWindow` | `262,144` | Capacity fallback for undescribed models |
| `defaultMaxTokens` | `32,768` | Output-cap fallback for undescribed models |
| `requestImagePixelBudget` | `4,194,304` | Total-pixel budget for each deterministic request image |
| `requestImageMaxBytes` | `1 MiB` | Encoded-byte target for each request image before base64 expansion |
| `maxRequestImageBytes` | `20 MiB` | Aggregate base64 image-payload bound; a request whose retained images exceed it fails with `IMAGE_OFFLOAD_REQUIRED` |
| `retryPolicy` | normal, 5 retries | Provider-owned retry policy executed by `dsh-llm-retry` |

The generated [configuration catalog](../../../docs/config-catalog.md#yharnessllm-pi-ai) describes every accepted configuration field of the package-root LLM adapter and its JSDoc. The `coding-session-source` subpath uses the explicit source configuration described above.

### Sign in to a provider

A provider pi-ai ships a login for can be signed into through the harness authorization seam: the flow offers OAuth or an interactive key prompt (a key is typed into pi-ai's own login prompt, not into the settings form), and the resulting credential is stored in the harness credential store at `llm-pi-ai/<provider id>`. The stored sign-in authenticates its route beneath any `apiKeyEnv` override and refreshes itself under the store's cross-process lock; signing out deletes the stored record. A hand-declared route key outside the record grammar — a lowercase hyphenated identifier — cannot be signed into, because a record write for it refuses with `LlmError('UNSTORABLE_PROVIDER_ID')`; such a route authenticates through `apiKeyEnv` or ambient provider settings instead.

### Resolve the model catalog

A profile's `models` list replaces the route's installed catalog rather than extending it; each entry defaults its unset fields from the installed model of the same id, so narrowing a route to two models, correcting one capacity, or adding a model newer than the installed catalog are one-line edits. `modelOverrides` reshapes individual installed-catalog models without that cost — correct one model, keep the other thirty-seven — and is refused when set beside a `models` list, on a hand-declared route, or naming a model the catalog does not describe, because a silently unchanged model would be a typo someone hunts for later.

### Run with reasoning and wire compatibility

`reasoningEfforts` declares a model's selectable thinking levels: each key is a level selectors offer, its value the spelling dispatch sends on the wire, so `max: ultra` renames a level for a gateway with its own vocabulary. Omitting the field keeps the installed catalog entry's capability; `false` declares a non-reasoning model. `compat` switches reshape the request for endpoints pi-ai cannot recognize — which role carries the system prompt, which field caps output, how a thinking level travels — configurable per route and per model. A model neither the entry nor the installed catalog sizes takes the route's `defaultContextWindow` and `defaultMaxTokens` fallbacks.

For self-hosted Chat Completions endpoints, `thinkingTokenBudgetField` selects the reasoning-budget parameter, and `vllmPriority` sets an integer scheduler priority when the server enables priority scheduling. Template arguments accept `$var: thinking.budget`. `openai-responses` gateways can set `supportsMaxOutputTokens: false` to omit `max_output_tokens`; Azure and Codex transports ignore this shared compatibility field. These controls are opt-in; catalog-owned Anthropic effort and fallback capabilities are not configurable switches.

### Change configuration at runtime

Each operation captures the current `providers` Config reference. New or changed provider profiles are validated before form persistence; unchanged catalog failures remain editable. Route-set or retry-policy changes update registration atomically, preserving previous routes if another adapter owns a requested route.

### Discover models from endpoints

The plugin answers "which models can this provider serve?" for a route a configuration surface is editing or drafting. A route the installed catalog ships is answered from that catalog with no network call, preserving its `input` array as discovery `inputModalities`; only a route the catalog does not describe is interrogated over the wire. `openai-completions` and `openai-responses` use `GET {baseURL}/models` with bearer auth, while `anthropic-messages` uses native `GET /v1/models?limit=1000` semantics with `x-api-key` and `anthropic-version`; its listing URL accepts the API root with or without a trailing `/v1` because gateway documentation publishes both spellings, and only that listing URL normalizes the segment, so model requests receive the configured `baseURL` unchanged. A named configured route supplies its stored credential and profile `headers` inside the Host, so deployment headers configured through `cordis.patch.yml` or Cordis config reach model discovery without becoming discovery-request or Models-page fields; a key typed into the form still wins over the stored credential. The parser accepts either the standard `data` array or an enriched `models` map, normalizing each candidate's id, display name, context window, and output-token cap; Anthropic's `max_input_tokens` and `max_tokens` feed the same capacity fields, a map key remains the request id even when its entry names a different canonical id, primitive-valued map properties are ignored, and a missing display name falls back to that request id. The reply is candidate metadata a surface may offer for adoption — nothing is stored, and `cordis.patch.yml` remains the only thing that decides what a route serves.

### Failures and recovery

A route pi-ai does not ship needs `api`, `baseURL`, and a non-empty `models` list; an unserviceable profile is refused where it is written, naming the route and model. Failures carry stable codes: a credential that cannot be used fails with `INVALID_CREDENTIAL` naming the route and reference, a route whose `apiKeyEnv` reference resolves to nothing fails with `MISSING_CREDENTIAL`, an unconfigured model fails with `UNKNOWN_MODEL`, and terminal provider failures distinguish `QUOTA` from transient `RATE_LIMIT`. `GenerateOptions.stop` is rejected with `UNSUPPORTED_OPTION` because pi-ai's common streaming UI cannot guarantee it across providers.

Config updates strictly validate changed providers. Initial loading retains stored catalog failures as editable provider diagnostics; unchanged failed providers do not block edits elsewhere. Serviceable models remain selectable, and unresolved models fail before network I/O. Repairing or deleting the offending configuration clears its diagnostic.

Changing `displayName`, `apiKeyEnv`, or `baseURL` without resolving the provider's model errors still rejects the save. For example, renaming an OpenRouter route whose model `111` needs an `api` cannot be saved on its own: repair or remove that model in the same editor draft, then save the complete provider configuration. Intermediate repairs remain in the draft until the whole provider validates; other providers can be saved independently.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains the design behind the adapter; the observable behavior is fully covered in [Use this package](#use-this-package).

### Design philosophy

The adapter is built on immutable snapshots and per-operation resolution. Each operation captures a whole snapshot — the profiles plus a `createModels()` collection holding the `Provider` each route built — before its first `await`, and a configuration change builds a new collection rather than mutating the one in use, so a request that started under one configuration never finishes under another. A route's own credential reference resolves through the harness seam and rides as the request's `apiKey` option, which pi-ai treats as the highest-priority auth override — that is what keeps the fail-loud reference semantics. Everything that override does not cover reaches pi-ai through the collection's own auth: the credential store holds the records a login wrote and a refresh rotates (addressed as `llm-pi-ai/<provider id>`), and the auth context answers the ambient questions a provider asks while resolving. Both are stable across snapshots, so a configuration change rebuilds the collection without forgetting who is signed in. Runtime imports use pi-ai's provider, API, and utility entry points; `src/models.ts` supplies the small model-helper subset this adapter needs without evaluating pi-ai's aggregate entry point.

Host provisioning code uses `resolveApiKeyRoute()` to match a saved API key to the effective protocols and base URLs of a configured route's models. The result contains only those endpoints and the optional credential reference. It is unavailable for routes without serviceable API-key models.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Config snapshots, directory and route registration |
| [`src/auth.ts`](src/auth.ts) | The credential store and ambient auth context over the harness credential plane |
| [`src/login.ts`](src/login.ts) | Authorization flows for the installed providers that ship a login |
| [`src/config.ts`](src/config.ts) | Profile schema, resolution, and serviceability checks |
| [`src/catalog.ts`](src/catalog.ts) | Installed-catalog integration and drift gates |
| [`src/models.ts`](src/models.ts) | Model collections, static providers, and reasoning levels over narrow pi-ai entry points |
| [`src/provider.ts`](src/provider.ts) | The supported-protocol table and provider construction |
| [`src/context.ts`](src/context.ts) | Harness-to-pi-ai context conversion, image handling, replay restore |
| [`src/stream.ts`](src/stream.ts) | pi-ai event conversion into harness `StreamChunk` values |
| [`src/replay.ts`](src/replay.ts) | Versioned `ReplayEnvelope` storage and validation |
| [`src/discovery.ts`](src/discovery.ts) | Endpoint interrogation for configuration surfaces |

### Registration and directory

The plugin declares every installed catalog provider it can authenticate in the configurable-provider directory, joined with every route the current profiles declare, so configuration surfaces can offer the full catalog before any route exists. Each entry carries `declared` — whether pi-ai ships nothing under that key — because only the adapter can distinguish a hand-declared route from a narrowed catalog route. Route registration is atomic: a candidate set that collides with another adapter leaves the previous routes serving. A bare mount with zero routes is the dormant posture: nothing registers until the Config supplies profiles, and routes drop when it empties.

### Replay and vocabulary

Successful assistant responses store a versioned, lossless-JSON replay state beside the provider and model that produced them — response-level facts plus one per-block entry per streamed block. At request time, `LlmRuntime` passes replay state only when the same adapter instance owns both routes; the adapter validates it and restores native response ids, provider signatures, and optional `providerThinkingLevel` effort metadata, keeping absent effort metadata absent. Replay validates the requested model identity against the assistant source and uses it to retain same-model signatures; provider-reported response models remain diagnostic metadata. Absent or unusable replay state degrades to provider-neutral content while preserving the assistant source’s required provider and model. pi-ai tool-call arguments are parsed objects, so the adapter parses input and re-stringifies output to the harness raw-JSON convention; pi-ai in-stream error events map to terminal `finish` chunks.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the package-level contract is not enough. They move from the service contract to the twin adapter and the shared types.

- [dsh-llm service](../llm/README.md) — the provider-neutral service this adapter registers on.
- [llm-deepseek adapter](../llm-deepseek/README.md) — the direct DeepSeek twin for the `deepseek-official` route.
- [LLM streaming subsystem](../../../docs/subsystems/llm-streaming.md) — the `StreamChunk` protocol and adapter contract.
- [llm-retry](../llm-retry/README.md) — the retry executor that applies each profile's `retryPolicy`.
- [Twin LLM adapters](../../../.agents/notes/implemented/architecture/2026-06-13-twin-llm-adapters.md) — why the DeepSeek route ships two structurally different adapters.
- [Generated configuration catalog](../../../docs/config-catalog.md#yharnessllm-pi-ai) — every package-root LLM adapter config field and its source declaration.

-----

<a id="model-experience"></a>
## Model Experience

### Provider request through pi-ai

#### What the model sees

The selected catalog model receives one system prompt (`GenerateOptions.system`, otherwise the text of a leading `system` history message; a leading system message with empty text sends none), the remaining history, tools, and sampling fields supported by pi-ai's common streaming API. Each retained image is preceded by text naming its complete attachment id and actual request dimensions. When the current execution filesystem maps the attachment provider's host object, the text also carries a read-only normalized-object path and warns that normalization or request projection may have resized or re-encoded the upload. Each occurrence selected by a logged image-offload decision keeps its own identity and currently resolved access in replacement text, and its normalized attachment is not read or transformed. When the retained occurrences' exact base64 payload still exceeds the route's `maxRequestImageBytes`, the call fails with `IMAGE_OFFLOAD_REQUIRED` so `dsh-compaction-image-offload` records the selected occurrences in an `image/offload` event and retries the step. Provider-native replay metadata is restored only when the adapter validates it for the historical content.

#### Token effect

Provider tokenization governs exact input. Retained images add the stable attachment and coordinate descriptor; the offload placeholder replaces an omitted image's visual tokens. Replay metadata may let a native API reuse provider-side state. Native Codex resolves a dynamic tool’s durable image reference to an inline image for the live call. The action observer records only the attachment reference.

#### KV Cache effect

Conversion preserves logical request order, while image handles and offload placeholders add model-visible text. A changed execution-world path rewrites a historical handle and can prevent reuse from that image even when attachment identity and request bytes stay stable. Changing adapter instance, provider, model, or another upstream token has the same suffix effect. An offload decision turns an earlier image into placeholder text, so reuse ends at that message; the omission never reverts, so the prefix stays stable afterwards.

### Provider response

#### What the model sees

pi-ai events become harness reasoning, text, tool-call, usage, and finish chunks. The adapter passes parsed tool arguments to the harness as raw JSON strings.

#### Token effect

Generated content affects later inputs only after the loop records it. pi-ai folds reasoning tokens into output usage when the provider does not report them separately, and preserves its exact `totalTokens` value unchanged.

#### KV Cache effect

Recorded response content appends to the next request and does not invalidate its earlier reusable prefix. Unrecorded transport metadata and usage accounting do not affect cache identity.

### Sequential original native conversation

#### What the model sees

Codex resumes its retained original native context and receives the explicit human continuation. The mirror is not replacement model input. Native file operations use the selected Y root's captured file sandbox under the acknowledged stable-profile precondition; shell, code-mode and broader project execution are disabled.

#### Token effect

Native continuation consumes Codex model tokens; metadata discovery and mirror refresh do not. Sequential Settings turns use the selected root as authority outside AgentLoop and do not contribute normal-task evidence to automatic native learning.

#### KV Cache effect

Codex owns resume context and cache behavior under native compaction and retention. Original-ID persistence does not promise transfer of every historical token, private runtime state or live cache.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

These limits define where the adapter stops and future work begins. They are current package constraints, not a general pi-ai comparison or a task backlog.

- **`maxRequestImageBytes` counts base64 image payload only** — text, tools, descriptors, and JSON structure ride outside the bound, so it must sit below the gateway's request-body cap with headroom.
- **A sign-in lives only in the process that started it** — an authorization attempt is not durable, so reloading the page mid-login abandons it and the human starts over. Signing out is `deleteRecord` on the stored record, which forgets it locally without telling the issuer.
- **Provider-native discovery answers through this plugin's ambient context** — a route naming no credential defers to the catalog provider's own resolution, which asks for environment values (`AZURE_OPENAI_API_KEY`, `AWS_PROFILE`, and each provider's own set) and for local credential files. Both questions are answered here: the credential seam is consulted before the process environment, and file existence is checked against the host process's filesystem with `~` expanded. What it cannot do is *read* a credential file's contents — a provider that parses `~/.aws/credentials` itself does so directly, outside the seam.
- **Reset restores inherited configuration** — resetting a route supplied by a lower profile layer restores that route.
- **Complete Config replacement can remove inherited dictionary entries** — a field reset instead restores its inherited value.
- **`headers` can carry a credential the redactor never sees** — profile resolution rejects names and values Fetch cannot represent, but the dict remains plain strings; store credentials as `apiKeyEnv` references.
- **Discovery does not change configured models** — adopt discovery results explicitly into the route configuration.
- **Anthropic discovery reads at most 1,000 models** — the request uses the API's maximum page size but does not traverse `has_more`; entries beyond the first page must be added by hand.
- **One wire protocol per route** — a mixed-protocol catalog route cannot host a model of the other protocol; splitting the provider across two route keys is the workaround.
- **A modality declaration is not verified** — a model declaring `image` its gateway does not serve is refused by the provider after prompt admission. The durable image remains in history and the same misdeclared model can fail again; switching to a text-only model remains possible because the shared LLM runtime projects image references into stable text for that request.
- **An unauthenticated route depends on its protocol** — a route naming no credential resolves as configured-but-keyless, but pi-ai's OpenAI-compatible implementation still requires an API key or an `Authorization` header, so a keyless local server needs a placeholder credential referenced by `apiKeyEnv` or an `Authorization` entry in `headers`.
- **`GenerateOptions.stop` is unsupported** — pi-ai's common stream options cannot guarantee stop-sequence behavior across providers.
- **Only a leading in-history `system` message becomes pi-ai's `systemPrompt`** — this adapter uses pi-ai's single `systemPrompt` input, so a later `system` message, or a leading one when `GenerateOptions.system` is also set, folds into a `user` message at its position; provider-specific placement of the prompt follows pi-ai rather than a harness-owned wire override. Images in system or assistant history, including the leading system message, fail with `UNSUPPORTED_CONTENT` on both conversion paths.
- **Provider HTTP status is unavailable** — pi-ai error events do not expose a stable HTTP status across providers.
- **Retry policy is provider-owned, not an SDK retry** — pi-ai SDK retries stay disabled so durable agent steps and `llm/retry` events own every visible attempt, and direct `ctx.llm.stream()` calls remain single-attempt.
- **Streamed tool-call arguments are parsed once, when the call ends** — the installed pi-ai carries [`patches/@earendil-works__pi-ai@0.87.1.patch`](../../../patches/@earendil-works__pi-ai@0.87.1.patch), which removes the per-delta re-parse of the whole accumulated argument JSON in every stream adapter (upstream [earendil-works/pi#9265](https://github.com/earendil-works/pi/issues/9265)); unpatched, a multi-megabyte argument stream costs O(n²) CPU on the event loop and stalls every session in the process. Until `toolcall_end`, a pi-ai partial's tool-call `arguments` stays `{}`; this adapter reads only the delta strings and the finalized arguments. Re-apply or retire the patch on every pi-ai upgrade.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

This Dev Note is non-authoritative working context: undecided directions and notes for maintainers. Shipped behavior and accepted rationale live in the sections above, the package code, and the linked Agent Notes.

- The offered protocol set is deliberately narrower than pi-ai's full API set: Bedrock, Vertex, Azure, and Codex authenticate through flows a profile cannot completely describe with a key, an endpoint, and headers; catalog routes still reach them through their own provider, and only an explicit override is refused. Codex is sign-in-able through the authorization flow's OAuth grant.
- The `compat` switch set is pinned to pi-ai's compat types by drift gates; an upstream upgrade that adds a field, gives a further protocol a compat type, or widens a value union fails the build until someone classifies it.

</details>
