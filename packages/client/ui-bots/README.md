---
description: "Bot roster and persistent-session workspace for the Y Harness Web client."
kind: "package-reference"
---

# @yharness/client-ui-bots

## Summary

Browse persistent Bot chats in a compact roster with animated avatars, folders, and live work and attention counts. Rows use the actual selected Claude Code or Codex route and keep each chat linked to its original Session. Configure each Bot’s profile, connections, skills, and routines where the host provides those controls.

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

Mount the Client export alongside the Bot Remote, Session UI, conversation UI, locale, layout, sidebar, renderer, and Connection packages. The owner supplies plain roster rows and callbacks; the panel selects a Bot and renders the owner's persistent Session in its conversation slot. The private VPS Terminal action opens the selected Bot’s session in the shared terminal sidebar. The Host advertises this action for a Bot with a private computer. The same package registers the `@` Bot source for the ordinary composer. It searches the authorized roster by Bot name, renders the existing avatar and a `Bot` row label, and inserts a stable Bot reference that carries the identity through draft and transcript rendering. Selecting a Bot only inserts the reference. Reading a referenced Bot is handled by the existing Host Bot tools, and sending a message requires the existing explicit delivery controls. When Connection is mounted, the same Bot mode includes an invite and shared-context policy dialog for owner-side membership management and a shared workspace where an owner can create a group from accessible Bots and issue a group invite. Create or request a Bot invite for every Bot and redeem those invites before creating or joining a room; a group invite grants room access but does not replace those Bot memberships. Collaborators discover shared Bots and groups, chat through a private per-person Session, and publish explicitly acknowledged notes to a separate shared context. In shared groups, collaborators can mention specific Bots to address only those recipients.

Open **Bot options** in the chat header for profile, sharing, memories, skills, routines, and available workspace tools. The **Terminal** item shows whether the private VPS terminal has internet access configured. Use **Bot workspace options** beside **New bot** to edit the selected avatar, browse templates, and manage shared access.

**Search Bot chats** in the workspace options searches visible messages across your direct Bot conversations. Select a result to open its Bot and reveal the message. The workspace search shortcut opens the same dialog while Bots is selected.

One-to-one conversations place the user's messages on the right, show a small waiting bubble while the Bot works, and identify the final reply by name and avatar. Scheduled replies carry an expandable origin label. Composer approvals and questions stay visible while they await a response. Open the usage icon for token details.

The memory and skill editors preserve unsaved values and focus during workspace refreshes. Memory confirmation dialogs stay open across those refreshes. Saving or deleting a memory preserves a draft for another entry. Selecting another Bot loads its data. Skill policy conflicts provide an explicit reload. Routine selections and delete confirmations persist across callback updates. The `routineRevision` prop triggers a fresh routine catalog.

After loading the Bot roster, the Client fetches groups and templates in parallel to reduce the wait before it restores the selected Bot.

When the selected owner Bot requests a credential, the composer dock shows only the validated service unit, API key name, and request status. The Client never receives or edits the credential value. In the supported Cloud Desktop app, the pending card links to its native-handled Vault path; in a Web browser it explains how to open the same chat in the desktop app. Saved and cancelled requests use status-only presentation, and a broker response with no request removes the card. An explicitly shared credential request appears in the Bot’s main chat even while the owner’s chat is idle.

When a selected Bot requests sign-in from a shared chat, its owner sees the website and destination in the Bot’s main chat. **Approve sign-in** opens the native Vault with accounts assigned to that Bot.

Approval cards cancel their previous metadata read when the selected Session changes or the card unmounts. During polling, a failed read leaves the last validated metadata visible.

Open **Group settings** in a shared room to see its Bots and people. Room owners can change the name or remove a member's access to the room.

Use **Reply** on a group message to quote it in the composer and send a reply to that message. Use the reaction picker to add or remove your reaction. The transcript displays the quoted message and counts each reaction.

When a connected app requests approval in a shared conversation, choose **Allow once**, **Always allow**, or **Deny**. A remembered approval applies to the exact tool in that conversation for the person who approved it. That person can remove it from the conversation's approvals.

When a Bot asks the owner to connect GitHub, the Bot Chat shows a compact **GitHub access needed** card in the Turn tail. **Connect GitHub** opens the same redacted device-flow controls used by Bot workspace settings; the card never displays credential values or appears in Code Chat.

Change a Bot's model in its conversation composer. The picker shows models available to the backing Session on its Host. The roster shows a native runtime badge once the Session projection identifies the selected or last-used route. See the [Codex provider](../../llm/llm-pi-ai/README.md) and [Claude Code root route](../../subagent/subagent-claude-code/README.md#normal-root-turns) for setup and scope.

### When to choose it

Choose this package for a second, switchable Bot mode with a dedicated roster and expressive identity marks. Use the ordinary Session workspace when users should browse conversations without named Bot records or when the composition cannot provide the required Remote callbacks.

### Minimal configuration

The Client package has no user configuration fields. Mount its browser entry in the Client composition:

```yaml
- name: '@yharness/client-ui-bots/client'
```

The composition must provide the injected Bot Remote, Session store, locale, layout, sidebar, conversation, renderer, and slot services. The avatar-generation Remote is optional; without it the workspace still supports character editing and image upload when the corresponding Bot Remote methods are available.

### Cloud and This Mac

Cloud chats opened through the Mac app show the Cloud environment and the current per-chat Mac folder status beside the composer. **Ask to add a Mac folder** prepares a draft for the current chat. Send it to start the existing owner approval and native folder selection. The connected Mac handles folder reads and keeps its grants scoped to the selected chat.

Open **Agents** in the Mac workspace to see workers on This Mac and the connected Cloud host. Select a host, one of its registered Git projects, and an available model to start a coding task in a new worktree. The panel distinguishes a disconnected host from a connected host with no workers. **Open chat** opens the worker on the host that created it, including from a paired handoff result in the originating Bot chat.

### Computer panel

When the Host reports `available: true` from the authenticated `api/computer/status` route, the Bot header exposes a Computer action that opens the desktop beside the selected Bot conversation. The panel polls `api/computer/frame` only while visible, displays the current lease mode, and sends click, drag, scroll, keyboard, and pasted-text input only while the browser owns the control lease. Closing the panel requests lease release; server-side disconnect expiry remains the fallback.

Switching Computers or Bot Sessions clears the previous screen, discards unsent input, and ignores late input and clipboard replies. A control grant that arrives after a Session switch is returned to the original Computer.

The private VPS capabilities for **Terminal** and **Files** open the selected Bot's workspace in the existing right sidebar. Files uses a Computer-specific address, so links in the Bot's conversation can still address the Session workspace. When the Host also reports shared files, **Bot options** lists **Private workspace** and **Shared workspace**, each with its own retained tree.

The owner Bot composer dock shows pending sign-in requests when the Cloud Host enables them. A shared-browser request has a distinct title and displays its website origin without exposing credentials. **Take over** opens the same Computer panel and claims the exact request while the owner’s Bot Session stays selected; the panel shows the current confirmed HTTPS origin and withholds input until one is available. **I’m done** or **Cancel** returns the shared browser to its waiting Bot and closes the panel. Closing the panel releases the viewer lease while leaving the request reserved for reopening. A viewer without the private lease receives status in place of a screenshot. The panel clears a shared sign-in frame when the browser becomes unavailable.

The native Mac application reports `kind: 'mac'` and serves its Computer requests through its local application document. The panel shows Screen Recording and Accessibility status in a scrollable setup card before requesting native sharing approval for the selected Bot. The user takes over with the physical keyboard and mouse while the bot is paused.

### Owner callbacks

Open **App access** from a Bot’s roster menu or the roster header to allow or revoke its app access. Choose **Manage actions** to enable or disable connector actions for the workspace. Disabled actions stay in the list. **Reconnect** retries a disconnected connector using its existing Host authentication.

**Show history** above the Bot chat loads recovered Grok messages in the conversation while keeping the live composer available. The archive is read-only and retains source timestamps and available author labels. **History source** opens a supplemental export when one is available. **Bot options → Imported Grok chat** also provides **Search imported messages**, which filters the selected source by message text, attachment name, or author. The same query stays in place when you change source. A verified attachment entry shows a download control that targets the selected Bot, source, and source position through the owner-authenticated same-origin route.

Right-click in the roster and choose **Add bot folder**, or use the plus button beside **Bot folders**. Drag a Bot onto a folder heading or choose its destination in the Bot actions menu. The Host saves each Bot’s folder assignment. Empty folder names stay in browser-local storage.

Use **Delete bot** in the Bot actions menu and confirm the named Bot to delete it permanently. **Hide bot** keeps it available under **Hidden bots**. Use **Add worker** on a Bot to create an isolated checkout owned by that Bot; the worker appears beneath the Bot with its branch and state, and selecting that row opens the worker as an ordinary Session. Worker Sessions do not use subagent lineage or subagent lifecycle rules. Ask a Bot in a Git project to delegate a coding task in chat to create and start a worker in one step. Select the worker row to watch it or answer an approval, then return to the Bot chat for its result.

When the Bots panel reloads in the same tab, it reopens the last explicitly selected Bot. A roster refresh that temporarily omits that Bot keeps the remembered choice while the roster shows an available default, and the panel restores the Bot automatically when it returns. Clicking a roster row saves that choice, including a fallback Bot already on screen. Selecting a group clears the choice. Deleting the selected Bot opens the next available Bot.

`BotRoster` accepts the roster, selection, and creation callbacks. The setup dialog collects a name, role, persona, capabilities, character, and color. `BotDetail` renders the selected Bot's persistent Session and can edit its profile using the captured row revision to prevent stale changes. Optional actions support connected apps, organization, avatar editing and generation, sharing, templates, and host-local skill policies. When routine actions are mounted, the detail header opens a manager for timed and message-triggered routines with bounded history and confirmation for changes. Pinned Bots have a dedicated section. The Hidden bots section starts collapsed. Click a built-in or user folder heading to expand or collapse its rows. Collapsed headings show the row count beside the title. The selected chat stays open, and folder disclosure state persists in browser-local storage. Search reveals matching rows and restores the previous folder state when cleared.

### Visual identity

Animated characters use the selected accent color throughout their bodies. The persisted `identity` and `accent` select a character and its color; reduced-motion settings stop its animation. Generated or uploaded images remain an in-memory preview until the user chooses Use this avatar; only then does the owner commit and assign an attachment reference. Uploads accept PNG, JPEG, WebP, and GIF files up to 25 MiB and provide adjustable square cropping. Loading or failure falls back to the selected character.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The Client registration creates one controller for the Bot Remote, Session store, locale translator, and optional avatar-generation Remote. It injects the main panel, its selected-session conversation slot, and the sidebar entry as one effect; disposing the effect removes each registration and the change listener. Create retries retain the complete profile payload under one stable Bot id, and profile updates replace only user-authored fields in the roster projection while retaining the selected Session reference. Shared-group create and send retries use one principal-scoped localStorage record per operation, a server-issued principal scope, and Web Locks; a complete result clears the record, while expiry removes message text but keeps a tombstone id for reconciliation until the user explicitly recovers or discards it. New records use a versioned localStorage namespace, and the first access migrates valid records from the previous namespace before pruning; the queue acquires the catalog lock and the legacy per-operation lock, so a tab that has not loaded catalog-wide coordination must be reloaded before it retries unrelated shared-group operations. Each principal has a bounded retry quota; the Client never evicts an unresolved tombstone, and the UI asks the user to recover or explicitly discard records before accepting another operation. A reload restores the scope only through the authenticated shared-session endpoint; no operator identity is inferred in the browser. Browsers without durable storage or Web Locks fail closed before claiming safe retry. After acquiring the locks, record operations receive the storage adapter checked at admission. Targeted messages keep their exact Bot IDs in a separate versioned namespace, so a retry cannot silently become a broadcast; older tabs must reload to recover those messages. Invalid targeted retry records remain stored and block retry operations rather than losing the intended recipients. Template imports explicitly approve the pasted signed artifact only after the current code's preview, avatar, fingerprints, target-local tool view, and ephemeral approval token still match; the controller then retains an operation id while it retries the same code and name, so the Host can return one Bot after an uncertain response. Group transcripts show attributed messages and preserve the original message id for explicit retries; owner views may additionally render persisted per-recipient delivery states and safe model-turn failures. Skill policy updates carry the catalog revision and surface a conflict when another actor has changed it. Presentational components receive plain props, so Host persistence and Session navigation remain outside the UI package.

| File | Role |
|---|---|
| [`src/client/apply.ts`](src/client/apply.ts) | Client injections, locale registration, panel slots, sidebar entry, and controller lifecycle. |
| [`src/client/controller.ts`](src/client/controller.ts) | Bot roster loading, selection, Session binding, avatar loading, and owner-facing callbacks. |
| [`src/client/bot-reference-source.ts`](src/client/bot-reference-source.ts) | Authorized `@` Bot discovery, stable mention insertion, and source codec. |
| [`src/client/bot-reference-icon.tsx`](src/client/bot-reference-icon.tsx) | Reuses the Bot avatar for completion rows and inline references. |
| [`src/client/BotWorkspace.tsx`](src/client/BotWorkspace.tsx) | `BotRoster` sidebar and `BotDetail` main-panel surfaces with loading, error, empty, and creation states. |
| [`src/client/BotGroupAttachments.tsx`](src/client/BotGroupAttachments.tsx) | Group-message picker, image preview, retry, and message-scoped download presentation. |
| [`src/client/GrokHistoryAction.tsx`](src/client/GrokHistoryAction.tsx) | Read-only imported Grok history, source selection, and verified attachment downloads. |
| [`src/client/BotRoutineManager.tsx`](src/client/BotRoutineManager.tsx) | Selected-Bot routine list, details, bounded history, and lifecycle confirmations. |
| [`src/client/BotTemplatesPanel.tsx`](src/client/BotTemplatesPanel.tsx) | Safe template publishing, share-code preview/import, copy, and revocation controls. |
| [`src/client/BotSkillsManager.tsx`](src/client/BotSkillsManager.tsx) | Host-local skill catalog and per-Bot allow/deny policy editor. |
| [`src/client/BotAvatarEditor.tsx`](src/client/BotAvatarEditor.tsx) | Provider availability, description, preview, commit, and assignment flow. |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the Bot workspace is not enough. They move from the Client package group to the Host roster and the ordinary Session surface.

- [Client package map](../README.md) — adjacent browser plugins and shared Client conventions.
- [Bot roster](../../agents/bots/README.md) — durable Bot records and linked Sessions.
- [Avatar generation](../../agents/avatar-generation/README.md) — Host-side preview and attachment flow.
- [Session workspace](../ui-session/README.md) — ordinary Session navigation and conversation ownership.
- [Web client architecture](../../../docs/subsystems/web-client.md) — browser plugin composition and slot ownership.

<a id="model-experience"></a>
## Model Experience

### Bot workspace interaction

#### What the model sees

The `BotRoster` and `BotDetail` surfaces add no prompt, tool schema, or Session event. Selecting a row invokes the owner callback for the linked Session; avatar previews and roster state remain Client presentation data until a Host-owned Bot service persists them.

#### Token effect

No direct effect. The selected Session and its composed plugins determine the model request and retained history.

#### KV Cache effect

The workspace does not modify model request prefixes. Cache reuse follows the Session that the owner opens for the selected Bot.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

These limits define the current Bot workspace. They are package constraints, not a substitute for Host persistence or Session navigation.

- **Owner-supplied data and callbacks** — the component does not fetch Bots, create Sessions, or persist selection without the supplied owner functions.
- **Generated avatars require a mounted capability** — when the avatar-generation Remote or generated-avatar update route is absent, the editor keeps its Character mode and omits Generate; generation also stays unavailable when the Host reports missing provider configuration.
- **Selected conversation is composed by the owner** — the panel provides a slot and scope but does not implement transcript loading or Session lifecycle policy.
- **Model selection belongs to the backing Session** — the Bot creation form and profile editor handle the Bot identity. Available models and native runtimes depend on the Host composition and the Session’s preset.
- **Shared retry scope follows authenticated enrollment** — shared-group recovery requires the server-issued principal scope returned by Bot enrollment or the authenticated shared-session endpoint after reload; the Client does not fabricate an owner identity because the Host does not expose one through this package. The endpoint must be mounted by the shared route for reload recovery.
- **Shared retry needs browser coordination** — durable recovery requires localStorage and Web Locks. Unsupported browsers fail closed; the UI does not claim that a retry is safe when tabs cannot coordinate.
- **Skills are Host-local** — the manager edits only the selected Bot's policy on the current Host; it does not publish skills, copy policies through templates, or revoke a body already included in a completed model request.
- **Group-message attachments require Host admission** — local and shared composers stage browser files, preview images, and retain drafts after optional transport failures; the Host turns each file into an opaque ACL-scoped grant before the idempotent group send, and rejects attachment sends when the relevant admission callback or authenticated upload route is unavailable.
- **Template operation ids are controller-local** — a full browser reload before a failed import is reconciled loses the in-memory retry key; callers that need recovery across reloads can submit their own stable `importId` through the Host Remote.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
