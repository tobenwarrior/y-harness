---
description: "Model selection for the Web GUI: the /model popup and the composer model seat over one per-session provider-grouped directory; for users and maintainers of model routing."
kind: "package-reference"
---

# @yharness/client-ui-model-selection

Desktop product events use the optional [product analytics service](../product-analytics/README.md); ordinary Web interactions are excluded.

## Summary

The Web GUI lets users switch the model, reasoning effort, and processing speed for an existing session through either the `/model` popup or the composer's model control. The composer selects a provider before showing its models; `/model` groups the same catalog by provider. The selected model determines the available effort names, the available speed tiers, and their defaults. A complete selection applies to the next request; a running step keeps the model, effort, and speed it started with. Unavailable selections retain saved IDs; request execution reports missing credentials or models.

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

DeepSeek account and API-key routes appear as separate provider groups, each exposing the same configured model catalog.

The unselected model label uses the same regular weight as an available model name and retains the saved reasoning effort caption for existing and new sessions; effort editing requires an available model. Clicking the unselected trigger opens the provider list; choosing a provider opens its model list. Escape returns to the provider list before closing.

Mount this plugin alongside `ui-conversation` and the commands package; the composer then shows the model seat next to the pending indicator, and `/model` opens the same directory as a popup. While the seat's menu is open, `↑`/`↓` move focus through root, provider, effort, and speed rows, or move the model-list highlight without leaving search. Enter and Tab settle the highlighted model or focused row; Escape and `Shift+Tab` leave a drilled pane first and otherwise close back to the trigger. Drilling focuses model search when shown, otherwise the current model, effort, or speed row, and going back lands on the cell that opened the pane left. The trigger shows the catalog name while the selected model is available, and its saved provider/model IDs when the model or provider is removed, including account sign-out. The stored provider, model, reasoning effort, and processing speed remain unchanged.

Mouse selection uses native browser clicks, including their cancellation behavior; a press alone never selects. Opening the root menu focuses its trigger, and clicking the trigger again closes the menu and returns focus there. Root rows and the search-clear button show the same fill for keyboard focus and hover, without a native outline. Selecting a model or effort returns focus to the trigger without a focus ring; leaving the trigger or reopening the menu restores its normal focus indication. While a selection from either entry is pending, focus stays on the trigger, the trigger shows a spinner in place of its chevron, and each row whose value the selection carries shows one in place of its check; a rejected selection leaves the menu open. Tab returns to model search with the current model highlighted when search is shown, otherwise to the current row.

### Model, effort, and speed

The button's model menu shows search only when the selected provider contains more than four models; smaller catalogs focus the current model or first row and support keyboard navigation directly. The `/model` command always keeps its search field. Both search fields match model names and model IDs case-insensitively, including nonconsecutive characters in order; leading and trailing spaces are ignored. Within each provider, prefix matches come first, followed by alignment score and then catalog order. `/model` hides empty model groups. Empty catalogs and queries without matches are announced through a status region. Search keeps focus while arrow keys cycle the highlighted results; Enter or Tab selects it. Left and right arrows keep their native caret behavior. Opening highlights the current model or the first available row, and editing the query resets the highlight to the first result. Reopening the model pane clears the query.

When the loaded directory contains multiple providers or more than four models, the composer's root picker also exposes a shared search field. A query ranks every routable model against its name, ID, provider name, provider route, and description, then shows the provider beside each result so a model can be selected without first drilling into a provider. Clearing the query restores the provider/model/effort/speed cells; provider-local model search keeps its existing behavior and metadata rules.

Model and reasoning-effort names use weight 400 (regular) in the composer menu, including the selected item. The search field follows the command popup's compact treatment with transparent background and border in both palettes, with no leading icon and a caption-tone placeholder. The clear button appears for a nonempty query and restores the full list with focus in the search field.

The Provider pane and `/model` groups put DeepSeek Account first and DeepSeek second; third-party providers retain their catalog order. Provider is the first interactive root row, using the catalog name or saved ID; duplicate provider names include the route ID. Selecting a provider stages a menu-local choice and opens only its models. A different provider leaves Model unselected until an explicit model acceptance; effort and speed controls remain available only for the saved provider. Duplicate model names within that provider include model IDs. Back keeps the provider draft; closing, reopening, or an authoritative selection change discards it. A rejected model selection retains the saved route and the draft. Pending selections disable provider and model choices; dismissing the menu does not undo a submitted selection, and its late completion cannot close a reopened menu. Explicit effort and speed values carry to a new model only when its metadata advertises those IDs; otherwise the target defaults apply.

When the composed Session provides a comparison runner, Shift-clicking model rows stages two or more explicit routes without changing the current Session. The menu then offers **Run with N models**. The runner receives only those routes and owns copying the current draft, creating one isolated Session/worktree per route, and applying each route at creation time; it must not call `session.selectModel` on the current Session or mutate a server-wide default. The first coordinator requires a nonblank prompt and a project directory, and declines attachments or structured editor references until their source metadata can be copied safely; the original draft text is sent byte-for-byte. The menu closes after a successful launch and reports partial launches through the app Toast while keeping the current selection untouched. A normal click remains the single-model selection flow.

The `/model` popup retains provider group headings from [ui-primitives](../ui-primitives/README.md#understand-the-implementation): transparent at rest, with the theme's 94%-opaque fill only while pinned, and `md` corners outside macOS Desktop. It shows model names as rows, without repeating providers or catalog descriptions. Both entries share localized model-search labels. Navigation chevrons use `--yh-alias-menu-icon`. The popup applies the selected model's default effort; the composer can choose any advertised effort. An adapter without reasoning metadata leaves Effort absent; there is no arbitrary effort input. Speed appears only for the exact model's advertised tiers and preserves the conversation's effort when it changes. Empty, loading, failed, and unconfigured model states refer only to the staged provider.

The composer replaces the model and effort text with the Models icon when the expanded controls cannot share one line, and restores the text when space permits. The full selection remains available in the trigger's accessible name, tooltip, and menu.

### Model label extensions

`conversation.input.model.label` is a session-scoped, inline `single` slot for the composer trigger (`placement: 'trigger'`), the root menu's current value (`'menu'`), and each model option (`'option'`). Its owner props provide `provider: { id, name }`, the exact catalog `model`, `placement`, and `selected`. Provider names are localized display names; match channels by `provider.id`, and identify a model by the provider/model ID pair. Connection URLs and credentials are not passed to the slot.

Contributions must render non-interactive inline content, such as a colored name or badge. The selector owns clicks, search, focus, disabled states, check marks, reasoning effort, and trigger accessibility text. An absent contribution, including after plugin disposal, displays the catalog name. The trigger and root-menu value use the slot only when the selected model is present in the displayed catalog; otherwise they keep the built-in placeholder. During refresh, retained catalog entries continue to use the slot. Open menus track label size changes to stay inside the viewport. `/model` command rows use the command popup's separate rendering API.

Import this package's `/client` declarations type-only, then register through `ctx.slots.inject('conversation.input.model.label', () => ctx.slots.register({ name: 'conversation.input.model.label' }, ModelLabel))`. Derive `ModelLabel` props from `PropsRuntime<'conversation.input.model.label'>`; use provider IDs to choose CSS Module classes and retain `model.name` as the text. Registration follows the declaration and contributing plugin lifetimes. Without a component replacement, styles can target the enclosing label's `data-provider-id` and `data-model-id` attributes in all three placements.

### Unroutable sessions

Catalog availability does not block sending with a saved selection; request execution reports missing credentials or unavailable models. Refreshes and refresh failures retain the last displayed selection and groups. A Host reset clears that display. Sign-out hides the account provider from the picker while preserving the saved provider/model ID and reasoning effort. Signing in restores the catalog name when that model is available again. Existing session logs remain unchanged.

### Selection failures

When another writer owns the Session, model-selection failures tell the user to quit other running DSH instances and retry.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

Menus use the shared `MenuSurface` material, including the macOS backing for background blur; custom content follows the [menu rules](../../../docs/web-styling.md#component-rules).

<details>
<summary>Implementation internals — click to expand</summary>

The composer's Provider pane and `/model` option builder share [provider ordering](src/client/provider-order.ts), while both model searches use `rankByName` within a provider. The command supplies optional groups and `searchMode: 'fuzzy-label'` through the [popupSelect API](../ui-commands/README.md#use-this-package); it rebuilds its sticky observer when rendered groups change. The command popup fills the composer overlay, while the button retains its compact menu.

Two entries over ONE per-session directory owned by `ModelDirectoryResolver` (`ctx.modelDirectories`): the `/model` popupSelect contribution (registered through `ctx.commandUi`) and the composer's named `conversation.input.model` seat both load the session's available directory through `session.models` and submit through `session.selectModel` via the same `ModelDirectory` instance, so a switch made in either entry is what the other shows next. Each load supplies that directory's live Session id to `session.modelCatalogForSession`, allowing provider-owned SDK routes to refresh safely before their first picker use. Directory loads and selections share a generation counter so an older response never overwrites a newer one. The directory publishes the latest submitted selection as `pending` until it settles or a connection reset invalidates it; a connection reset drops every resident projection and repulls the Host-restored selection before display. Directories are per-session, resolved lazily, and disposed with the session scope; addressed subagent sessions expose neither entry. Every resident directory refetches directly on forwarded `llm/adapters-updated`, `settings/document-updated`, and credential update events.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the model surface is not enough. They move from the browser surfaces to the command popup shell and the selection contract.

- [ui-commands](../ui-commands/README.md) — the popupSelect shell the `/model` contribution registers into.
- [ui-conversation](../ui-conversation/README.md) — declares the composer's `conversation.input.model` seat.
- [dsh-agent-default-model](../../core/agent-default-model/README.md) — the default-model service for sessions that never choose.
- [Client package map](../README.md) — adjacent browser UI packages.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through the `session.selectModel` selection both entries submit: the Host snapshots the complete `ModelSelection` at the next prompt-assembly boundary and owns the model-visible effect, while a running step keeps its assembled selection.

#### KV Cache effect

Switching the route can reduce or invalidate provider-side cache reuse for subsequent requests; the prompt prefix itself is untouched.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

These limits define the current model surface. They are current package constraints, not a general model-router comparison or a task backlog.

- **Comparison launch is coordinator-owned** — the picker exposes the route-selection gesture only when its optional `runComparison` injection is composed. A product composition that does not provide the coordinator keeps the single-model flow and does not show comparison controls.
- **Directory names are presentation-only** — selection and persistence use provider/model/effort ids; a provider whose catalog or exact-model metadata lookup fails lists as an unselectable failure row until reload.
- **No arbitrary effort input** — the composer offers only the exact model's adapter-advertised levels; an adapter without reasoning metadata leaves the Effort row absent.
- **No arbitrary speed input** — the Speed row exists only for a model whose adapter advertises service tiers; models on every other route keep the adapter's own default speed.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
