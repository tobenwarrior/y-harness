---
description: "Durable user-owned Bot roster with one persistent Session per Bot, including stable visual identity, event routines, and optional generated avatars."
kind: "package-reference"
---

# @yharness/bots

## Summary

Create named Bots with durable identities, one persistent Session each, and optional animated or generated avatars. Bots support routines, groups, memory, connected-app grants, and host-local skills. Group and shared-private messages can include files and images. Signed templates share approved profiles and avatars without Sessions, transcripts, credentials, paths, or local skill policies.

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

Mount this Host plugin when a composition needs user-owned Bots that map one-to-one to ordinary Sessions. The roster is exposed through the Bot Remote and does not replace ordinary Session navigation. A managed VPS Host assigns a workspace when it provisions a new Bot. Existing Bot Sessions keep their saved identity and working-directory record. Each Bot scope receives tools to list, inspect, message, create, edit, remember, list memory, and forget memory, plus membership-scoped group inspection, creation, update, and delivery; a native provider may expose the same actions through its own tool bridge. When Connection and credentials are present, the plugin also mounts the isolated self-hosted shared-Bot route.

Shared Sessions admit a scoped `web_search` from the Agent or its preset. The shipped shared preset uses the Host's configured search provider; searches consume that provider's configured account and transmit the collaborator's query to it. Global tools, page fetch, filesystem, shell, and ungranted connected apps remain unavailable. Search results are treated as untrusted external data.

When a Host supplies `ctx.botSharedBrowser`, an explicitly opted Bot may also expose the exact `shared_browser` definition inside its shared private or isolated group Agent only. The Bot service checks the live Agent, exact private binding or current group delivery turn and step, and current membership immediately before the tool body; owner Sessions, stale or competing group input, revoked principals, and fenced Sessions remain unavailable. The provider must call the supplied `authorized` callback before every browser action and saved-login poll. Call `authorized(signal)` for a read-only poll; pass a synchronous `start` callback for the final operation so the Bot service starts it under the authority lock without awaiting the operation there. The package owns admission and scoped tool visibility; the Host provider owns browser transport and any deployment grant.

The Bot Remote exposes `listConnectedApps` and `setConnectedAppAccess` for owner-local Bot access, plus `listSharedAppAccess` and `setSharedAppAccess` for the separate shared-session policy. Shared access is default-deny, stored in the shared authority with a per-Bot revision, and changed only with the expected revision; a stale write returns `gateway/conflict`. The Client uses the shared methods for the owner-facing shared-app controls. Both catalogs are derived from MCP tool definitions' Host-only source metadata and visible MCP resource servers; public names are not parsed because server and tool names may contain `__`. A shared grant is checked against the exact private binding or isolated group delivery and current collaborator membership before approval, rechecked after approval, and checked again at the last-mile body-admission seam after async wrappers settle, so owner-local access, hidden controls, or revocation during a wait cannot bypass the shared policy. If the composed approval policy asks for a decision, the service writes a durable per-call request to the shared authority mailbox and pauses the call before the provider body runs. Only the initiating collaborator's authenticated principal can list or decide that request through `bots/share/list-approvals` and `bots/share/decide-approval`; `allow` authorizes that call once and `reject` denies it. The `always-allow` decision also remembers permission for future requests from the same principal, Bot, shared conversation, app, and exact registered tool. The principal can read or revoke these permissions through `bots/share/list-approval-grants` and `bots/share/revoke-approval-grant`. The Host checks the remembered permission before invoking the app, including after a restart. Changes to the relevant access invalidate a remembered permission. Pending requests expire after 15 minutes by default (configurable from 1 second to 1 hour), and membership or app-grant revocation cancels a waiting request or blocks the later body-admission recheck. Approval previews contain only bounded JSON arguments: every scalar value is replaced with `[redacted]`, while oversized, deeply nested, or otherwise unsafe structures may be omitted or marked truncated; previews are not the provider's complete argument payload.

Owner uploads use the authenticated `/api/bots/group/uploadAttachment` streaming route. Shared collaborators use the exact authenticated `/shared-bots/bots/share/uploadAttachment` route or the bounded image-admission endpoints; both routes require an explicit message id, cap one streamed file at 20 MiB for 60 seconds, and scope the opaque grant to the caller's current ACL. Grant and lease projections reload under the shared authority lock before cross-Host reads or mutations. Shared private delivery uses an authority-locked lease that renews while the Session flushes and uses the Session's `user` message `rpcId` as its durable receipt. A revoked or changed membership cannot consume a reserved grant, a lease takeover fences stale settlement, and an uncertain lease remains retryable rather than being treated as accepted.

Group attachment downloads use authenticated owner or shared routes and require the exact group, message, and attachment identities. The Host uses the common HTTP writer for streamed attachment responses. Shared downloads recheck current group access for each streamed chunk. Responses use an attachment disposition, disable caching, and do not expose provider paths.

The shared group settings endpoint, `bots/share/group-settings`, returns the room name and active participants to authenticated room members. A room owner can rename it using the `expectedUpdatedAt` value from the settings response. The authority checks the revision and access in the same mutation. A rename keeps the group identity, Bot roster, isolated Sessions, and conversation history. Use `bots/share/manage-group-members` to remove a person from the room.

Local and shared group sends accept an optional `replyToMessageId`. The Host resolves the parent in the same group, keeps the reply text in the transcript, and includes a bounded quote from the parent in the delivered Session input. A retry uses the same parent and recipients. Use `reactGroupMessage` for local reactions or `bots/share/react-group-message` for shared reactions. The request specifies a group, message, emoji, and an idempotent `add` or `remove` action for the authenticated actor. Transcript reads return aggregate counts and the current viewer's selection state.

The Bot Remote also exposes `updateProfile` for owner-side editing of the name, role description, persona, and declared capabilities. Callers may supply the `expectedUpdatedAt` revision captured when an edit began; a changed Bot returns `gateway/conflict` without applying the stale draft. The mutation uses the same durable profile revision fence as rename and appearance updates, preserves the Bot's one Session, working directory, and preset, and treats capability values as model-facing declarations rather than permission grants. `null` clears an optional description, persona, or declaration list; provider and model switching remain outside this operation. The v4 profile successor preserves skill policy, a bounded timed-routine projection, and the setup roster across profile edits; the released v1, v2, and v3 records remain unchanged.

The owner-only `delete` Remote permanently removes a Bot's private Session, timed routines, durable roster/profile row, and owner-local group membership. It refuses provisioning Bots and active turns. A surviving group keeps its identity and transcript, including historical references to the removed Bot, even when no active member remains; creating or updating a group still requires at least two active Bots.

The Bot Remote exposes owner-scoped `listRoutines`, `pauseRoutine`, `resumeRoutine`, `deleteRoutine`, and `routineHistory` methods for the selected Bot. These methods project Host Schedule time routines and Bot message-triggered routines without activating a cold Session, reject rows owned by another owner, and return bounded delivery or model-result history for the Bot workspace.

The Bot Remote exposes `searchMessages` for the owner's direct Bot chats. The Host derives the searchable Session ids from its own Bot roster, applies the canonical Session query's current `user/message` and `assistant/message` filters, and returns each Bot id, Session id, exact matched sequence, and bounded snippet. Other private Sessions and tool or replaced events are excluded, and the result page is capped at 20 rows.

The owner-scoped `importGrokBot` Remote imports one version-one export into an existing Bot. Its preview validates the selection and returns counts without importing. Import writes memories to the existing Session log, adds workspace skills through the Bot's execution filesystem without replacing existing files, and inserts cron routines paused through Host Schedule. Managed workspace providers publish skill files in the managed Computer; Host-backed providers retain the existing working-directory behavior. An interrupted import can retry the same document without duplicating completed entries or re-pausing a routine the owner resumed. See the [VPS import guide](../../../docs/user/guide/vps.md#import-a-grok-bot-export).

The Bot Remote exposes `listSkills` and `updateSkills`; when the Host mounts `@yharness/skill`, `listSkills` returns its metadata-only catalog, and otherwise it returns an empty catalog. The Client uses these methods for the selected Bot's host-local Skills dialog. Skill bodies, filesystem paths, provider locators, credentials, and local ids stay on the Host. A Bot's scoped skill provider shadows denied names before body loading and rechecks the policy after an asynchronous body load, so revocation cannot return a delayed body to either model or user invocation. Changing the policy invalidates the live catalog. Legacy rows default to `mode: "all"`. Selected mode uses deduplicated allow and deny lists sorted in code-unit order. Policy replacements use a persisted compare-and-swap revision against the backend's current row and the same durable profile fence as rename and appearance updates; fresh reads and fenced updates are required across Hosts, and a backend without those primitives fails closed with `bot/profile-coordination-unavailable` instead of accepting a profile write. Skill catalog and invocation inputs continue using the existing `skill-catalog` and `skill-invocation` Session sources, so the policy itself adds no unlogged model-visible input.

If a Host crashes while a shared-group admission holds the profile fence, an owner must stop every Host that could still own that admission, inspect the exact durable fence token, and call `recoverSharedRosterFence` with that token, `confirmQuiescent: true`, and `acceptRaceRisk: true`. The owner Bot UI shows this opaque token and requires an explicit acknowledgement that a paused or partitioned Host cannot be disproven and may race recovery; the collaborator route exposes neither diagnostic nor recovery Remote. Recovery has no heartbeat expiry, clock, PID, or timeout inference: the owner is responsible for quiescence and explicitly accepts the race risk. Recovery compares the token inside the credential-provider write lock and refuses a missing or newer fence, but it does not infer whether the group authority committed; the owner must inspect the durable group state and retry its idempotent operation as appropriate. No Host clears an abandoned fence automatically.

### When to choose it

Choose this package when a Web surface needs named agents with durable visual identity, retryable provisioning, and one retained Session per row. Use the ordinary Session list instead when users should browse arbitrary conversations rather than a curated Bot roster.

The Linux Web profile also exposes [Mac Computer](../../../docs/user/guide/vps.md#use-the-mac-screen-from-a-cloud-chat) to private operator chats. The Host assigns a scope per Agent and forwards one admitted operation to the authenticated Desktop polling connection. The Mac owns permissions, confirmation, capture, input, expiry, and revocation.

The desktop composer reads Mac folder status through the owner route at `/api/mac-files/chat-status`. For a retained private root chat, the Host can resume the Agent before calling the existing `mac_files` status operation. The response includes only the connection state and approved read-only folder label.

### Configuration

The plugin accepts an optional deployment-local template owner key. Mount it with the storage domain, Session controller, Agent registry, system prompt service, tool runtime, attachment provider, and (for shared access) Connection and credentials supplied by the composition:

```yaml
- name: '@yharness/bots'
```

| Field | Default | Meaning |
|---|---|---|
| `shared.enabled` | `true` | Mount shared-Bot enrollment and collaborator routes when Connection and credentials are available. |
| `shared.sessionMaxAgeMs` | 30 days | Maximum collaborator cookie lifetime. |
| `shared.inviteMaxAgeMs` | 15 minutes | Maximum unused invite lifetime. |
| `shared.secureCookie` | `false` | Mark collaborator cookies Secure; required with network `trustedHosts`. |
| `shared.trustedHosts` | `[]` | Additional exact authorities accepted by the shared route. |
| `shared.membershipPollIntervalMs` | 1 second | Maximum delay before cross-process membership revocation cancels active private turns. |
| `shared.sharedApprovalTtlMs` | 15 minutes | Maximum lifetime of one pending shared connected-app approval; values are bounded to 1 second through 1 hour. |
| `shared.sharedApprovalLeaseMs` | 1 minute | Maximum time an active requester may disappear before its pending approval expires; values are bounded to 1 second through the approval lifetime. |
| `shared.sharedApprovalPollIntervalMs` | 1 second | Poll interval while a shared Session waits for its authority-backed approval decision; values are bounded to 50 milliseconds through 30 seconds. |
| `ownerId` | `local-owner` | Scope for publishing, listing, and revoking locally owned template rows; it is never embedded in a portable code. |

Bot skill assignments are Host-local and are not included in portable templates. A copied template receives the target Host's default skill policy and must be configured separately by its owner.

The Bot Remote also exposes `listTemplates`, `publishTemplate`, `revokeTemplate`, `previewTemplate`, `approveTemplate`, and `importTemplate`. Publication signs the Bot name, description, character, accent, persona, declared capabilities, portable avatar bytes, and optional Agent preset without including local runtime identities, and is allowed only for a Bot owned by the configured `ownerId`. A target Host verifies the signature and requires explicit approval of the exact preview fingerprint plus the resolved local preset and sorted tool view before a copied code can create a Bot; the preview exposes the self-asserted signing-key fingerprint, profile, persona, declared capabilities, portable avatar, and target-local effective preset/tool view so the user can make that trust decision. A resolved preview also returns an ephemeral Host-local approval token; `approveTemplate` must receive that token and the exact permission view from the same preview, so a preset or tool-permission change is rejected before any durable approval is written. Approval fails closed when that local view is unavailable, and the Host re-resolves and compares the stored view for every import, including idempotent retries and direct callers, so preset or tool-permission changes require approval again. The target then resolves its own Session, working directory, preset, and attachment reference. Supplying `importId` makes import idempotent for a caller operation: the durable binding is reserved before avatar admission and provisioning, so retries return the original Bot after a transient failure, rename, or source revocation, while different code or name metadata is rejected. Revocation is owner-scoped and Host-local: it blocks new preview/import requests that reach that Host, but it cannot revoke a copied artifact or an already imported Bot on another Host.

The Host creates its Ed25519 key on first publication and reuses it from private storage. The browser preview uses the same signed codes and requires Web Crypto with Ed25519 support on HTTPS or localhost for template operations.

### Durable lifecycle

Creation writes a `provisioning` row before it asks the Session controller to activate the explicit Session id. A failed activation leaves the row and both ids available for retry. Repeating a request with the same id and metadata adopts that row; a metadata mismatch is rejected rather than silently changing the Bot. Profile edits update only the user-authored fields on the existing row and never allocate or replace its Session.

Permanent deletion removes the Bot roster entry and its private Session. Group membership is updated in place, and group transcripts remain readable.

Group delivery repair reads a fresh Session only when the target Bot has a pending or accepted delivery to reconcile.

Shared Bot bindings validate the recorded Session directory and Agent preset from the Session header. Delivery recovery reads the event log when it needs to reconstruct durable receipts.

### Isolated coding workers

Ask an owner Bot in a Git workspace to hand off a coding task. The Bot starts an ordinary chat in an isolated Git worktree and returns the first turn's outcome. Open the worker under its Bot to watch activity, answer approvals, or send a follow-up. The worker uses the Bot's current model unless the request names another configured provider and model. Delegation preserves read-only and no-approval policies and confines workspace writes to the checkout.

For a handoff to the other host paired through the Mac app, specify its registered project by name. Each handoff requires a new approval showing the source Bot and chat, destination host, project, model, and task. The destination issues a short-lived challenge before the source attests to the approval. The destination checks the current pairing and project again before creating the worktree. The worker uses the destination's session permissions. An acknowledged result links to the worker's chat on that host. If the pairing changes before the result arrives, the Bot reports that it could not confirm the result.

### Visual identity and avatars

The Host accepts only the exported `BOT_IDENTITIES` and `BOT_ACCENTS` values, so the Client can map them to its own animated character components and design tokens. `updateAppearance` changes either family in place and keeps the one Session mapping. The first open after the animated character rollout removes selected image references from existing Bot rows while leaving their attachment data untouched; the durable marker makes this migration run once. A generated avatar is a verified `ImageAttachmentRef`; `updateAvatar` persists its canonical reference for future explicit selection, `uploadAvatar` validates and stores a user-selected PNG without an image-generation provider, `readAvatar` returns verified bytes for a preview, and `avatar: null` restores the semantic identity avatar.

### Durable memory

`remember_bot_memory` appends a `bot/memory` Session event and waits for the normal Session flush barrier before returning a memory receipt. `list_bot_memory` returns only active ids and timestamps, while `forget_bot_memory` appends a logical deletion event. Forgetting removes the entry from future memory prompts; the append-only Session log and prompts already sent to a model are not erased. Durable forget tombstones make a repeated forget idempotent after a Session restart. Memory text is bounded and presented as untrusted user-provided reference data, not as an instruction-isolation guarantee. Memory writes and deletions are approval-gated in both ordinary and native tool bridges. Ordinary scoped calls without `memoryId` derive a stable sender-and-text identity, so repeating identical normalized text reuses one active memory; supply distinct explicit ids when identical text should be retained as separate memories. Edits save a private recovery intent before appending the forget and replacement events, so an interrupted flush or restart can finish the replacement without exposing the intent in Bot roster views. Native retries recover an unsettled call's id from the Bot event log, while an explicit `memoryId` is the way to deduplicate intentionally across independent native turns.

### Imported Grok chat history

Owner-imported Grok chat archives retain source order, roles, known timestamps, and available authorship. The owner uses `bots.importGrokHistory` to store an archive on an existing Bot. A repeat import is idempotent. Updates retain every recovered record and its known fields, and can add disjoint source-sequence fragments or fill previously absent metadata. Version-two archives retain their version and every supplemental source's label, sequence coverage, and completeness markers. Imports write only the archive. The conversation header reads it through `bots.readGrokHistory`.

The Web owner can download verified files from **Imported Grok chat** when the Host has a private attachment vault. The Host checks the exact Bot, source, sequence, filename, and timestamp against the stored v2 archive, then verifies the SHA-256 digest when displaying availability and when opening the download. Missing or altered files stay unavailable. Vault metadata and bytes stay outside the archive and model-facing history.

#### Connect a private attachment vault

1. Create a directory outside the public web root and Git checkout. Give the Host process read access. Publish each reviewed file under its lowercase SHA-256 digest as a flat regular file, with a limit of 24 MiB per file. Treat these objects as immutable. Restore a missing object by atomically placing a verified copy at the digest name.
2. Write `manifest.json` in that directory. It accepts up to 2 MiB and contains one entry per verified archive position. Use `primary` for the primary source or the exact supplemental source id. Copy the archive attachment's filename and timestamp exactly, using JSON `null` for an unknown time. Omit entries whose bytes are unavailable.

   ```json
   {
     "version": 1,
     "entries": [{
       "botId": "bot-example",
       "sourceId": "primary",
       "sourceSequence": 12,
       "filename": "example.txt",
       "timestampMs": 1700000000000,
       "sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
     }]
   }
   ```

3. Set `DSH_GROK_HISTORY_ATTACHMENT_VAULT` to the absolute directory in the Host process environment. Add the following row to a private Web overlay and pass it with `dsh web --patch`. If the deployment already configures `agent-bots`, add the setting to that row and retain its other settings.

   ```yaml
   - id: agent-bots
     config:
       grokHistoryAttachmentVault: !!js process.env.DSH_GROK_HISTORY_ATTACHMENT_VAULT
   ```

4. Restart the Host after updating the manifest. An invalid configured manifest prevents the Bot service from starting. Open **Imported Grok chat** in the matching Bot to verify the download. Reopening the Bot view or reloading the page checks the current files again.

Version-one imports accept up to 512 KiB. Version-two imports accept up to 2 MiB and support supplemental sources with independent sequence numbers, unknown timestamps, and incomplete records. The import returns the total record count across the original and supplemental sources.

The scoped and native Codex tool `read_own_grok_history` is available during a direct owner turn in the Bot’s own Session. It accepts `limit` from 1 through 10 and an exclusive `before` source-sequence cursor. A version-two page lists any supplemental sources by id and label. Pass a listed id in `source` to page through that source, or omit it for the original archive. Each page includes the selected source’s `firstCachedSequence`, `totalMessages`, and bounded chronological excerpts. Use `nextBefore` to request an older page. The tool quotes transcript text and attribution as untrusted data.

The native Codex bridge exposes `vps_service_journal` for a live owner Bot Session with a VPS journal grant. It records the bounded result in the Bot’s Session and checks the current grant before replaying those records. [VPS journal configuration](../../../docs/user/guide/vps.md#read-a-filtered-journal-feed).

A live owner Bot with a desktop-only VPS grant can call `vps_computer` through native Codex. The bridge runs the registered Computer tool under the Bot’s existing tool policy. The durable action records a reference to the captured image and remains scoped to the granted Session.

### Mac folder access in coding chats

The native Codex provider exposes the Mac folder tool when the calling coding session has that tool registered. The Cloud workspace and the approved Mac folder are available in the same conversation. Mac requests use the session's current relay, approval, and read-only grant. Native results remain in the owning chat's durable action log.

### Shared Bot policy foundation

`SharedBotService` persists memberships, one-time invite associations, one private Session binding per `(Bot, principal)` pair, and durable private-session revocation tombstones in the `agent_bot_shares` domain. Pair rows use bounded `shared-v3_<sha256(bot-id)>_<sha256(principal-id)>` keys, which preserve case distinctions and are safe on case-insensitive JSON filesystems. Startup accepts predecessor `shared-v2_<bot-id>_<principal-id>` and older percent-encoded colon keys, verifies duplicate values structurally, then removes the predecessor after successor durability; malformed or conflicting pairs fail closed. Current Hosts serialize migration and membership/invite mirror writes through the shared authority credential record. This is a credential-backed fence, not a filesystem or PID-namespace lock; the JSON backend remains last-completion-wins for writers that bypass the service. Upgrade every Host before reopening the store and stop pre-migration writers; this does not claim safety for a mixed-version writer set. Authority snapshots and invite rows are not rewritten by this migration. A credential-backed membership snapshot is refreshed before each operation and by a bounded watcher, so a second Host process observes membership revocation without relying on its in-memory table. Invite associations are retained in the authority record as bounded non-secret metadata, and enrollment refreshes that record before consulting the local invite mirror, so a live secondary Host can redeem a newly issued Bot invite. The dedicated `/shared-bots` route accepts only `SHARED_BOT_ENDPOINTS`; it never mounts ordinary operator Remote APIs. Enrollment binds the cookie to the request authority, and every request derives its principal from the authenticated shared Peer; redeeming another invite while that cookie is active extends the same principal to the new Bot. `owner`, `manager`, and `collaborator` roles authorize membership operations and shared-context reads or writes; manager profile edits are currently disabled because the separate authority and Bot-row stores do not yet provide one crash-atomic authorization transaction. Shared group state is stored inside the credential-backed authority extension, with an explicit owner/member ACL, one-time group invites, a revisioned Bot roster, per-recipient delivery records, and a durable isolated `shared-bot` Session binding for each group Bot. Group create/update/inspect reads the Bot roster twice outside the authority lock and fails closed if a lifecycle or profile revision changes between reads. A principal must hold an active membership on every group Bot and an explicit group ACL entry before the route returns the group or delivers a message. These Sessions use a separate working directory, expose only the Bot name, id, and role description in the shared identity prompt, exclude operator persona and capability declarations, and never read or append the owner-local group domain or private Bot transcript. Reads of the unreleased v1 snapshot derive response reservations for pre-reservation active deliveries; current writes persist the field explicitly. The authority lock reserves the message, per-recipient rows, and response capacity before fan-out; each recipient rechecks the sender principal, current Bot memberships, ACL, and exact Session binding immediately before dispatch. Recipient admission writes a durable per-Session/message fence before enqueue and flush. That fence is non-expiring while the admission is uncertain, so a timeout or late flush cannot reuse the token; the Session log is reconciled before the fence is released or the receipt is accepted. An unresolved admission remains busy rather than risking duplicate delivery. Recovery processes bounded pending batches with bounded concurrency and fair pagination that skips rows already scheduled for backoff; it retries only pending rows with a live response reservation and never reclaims failed rows by itself. A revocation blocks dispatches not yet admitted; a dispatch already in progress may finish, but its durable row cannot be changed back from a concurrent failure. The service never extends a full transcript and cannot revoke a copied transcript or a message another Host already persisted. Local operator groups remain available. Revocation removes membership, marks its private Session binding inaccessible until active Agents quiesce, and closes the authority's access.

Operator profile mutations update a credential-backed revision fence through a pending-row transaction. A crash between the Bot-row write and revision commit is repaired from the pending record, and a Host with a stale Bot domain receives a conflict instead of overwriting a newer rename, description, appearance, or avatar update. The v1 and setup-release v2 profile revision predecessors are never rewritten or deleted. The v3 reader imports either predecessor before writing the routine-era successor, and a complete roster or explicit `null` prevents fallback to stale predecessor data. Timed routine projections are capped at 256 entries. Owner-side collaborator invites are authorized against the current authority record in the same mutation that records the invite. Shared-context storage is bounded to 256 Bot policies, 4,096 entries per authority record, and 512 entries per Bot. The write `consent` field is a caller acknowledgement; membership authorization and the Bot's enabled policy remain the security checks.

Peer delivery uses a credential-backed, cross-process message ledger and the recipient Session log as its crash-recovery receipt. The ledger retains up to 4,096 message identities; when full, it scans the complete bounded ledger and prunes only accepted identities whose exact shared-group source and isolated Session metadata are still present, including retired Sessions without a live Host binding. Otherwise it returns a retryable capacity error rather than evicting an unproven receipt. A live foreign admission lease is reported as pending/busy, never as a duplicate. Each new admission holds an exclusive lock in the isolated Session directory across follow-up, flush, and receipt commit. Shared-group admissions disable PID-based lock takeover because a shared filesystem may be mounted by Hosts with different PID namespaces; they fail closed when a sidecar remains. A fence whose recipient Session log cannot prove delivery returns `recovery: 'operator-required'`, is durably marked failed in the shared-group transcript, and is not retried indefinitely. After quiescing every Host that could own the exact Session, an owner must manually migrate any legacy PID sidecar without replacing a live lock pathname, then may call `recoverSharedGroupDelivery` with `confirmQuiescent: true`, the exact `groupId`, `botId`, `sessionId`, and `messageId`; `confirmQuiescent` is only an owner assertion, not a probe or verified fact, so a false assertion can race a live admission. Recovery never removes or replaces the lock pathname or inode, re-inspects the Session, and either records acceptance or releases the fence for the same message-id retry. A racing Host returns a busy/operator-required result. The operation is available on a fresh Host and does not rely on an in-memory takeover proof. The service never deletes an uncertain fence automatically, and transient inspections use bounded retries before requiring the same explicit action.

The owner-only Bot sharing dialog lists only recipient fences durably marked `operator-required`, projecting the exact group, Bot, isolated Session, and message ids needed for recovery; it does not include transcript text or admission tokens. Recovery still requires the same explicit quiescence and race-risk acknowledgement, revalidates the exact binding and durable receipt on the Host, and is absent from the collaborator endpoint allowlist.

The enrollment endpoint is `/shared-bots/bots/share/enroll`; an operator issues its one-time code through `ctx.remote.bots.createShareInvite`, reads the Bot-scoped roster with `listShareMembers`, reads or changes the shared-context policy with `getShareMemoryPolicy` and `setShareMemoryPolicy`, and removes non-owner members with `revokeShareMember`. After a reload, `/shared-bots` `bots/share/session` returns only the authenticated principal id and session expiry for retry-state partitioning; it does not return a bearer credential. Shared HTTP requests use `bots/share/list`, `bots/share/read-profile`, `bots/share/read-private-chat`, `bots/share/chat`, `bots/share/manage-members`, `bots/share/read-memory`, `bots/share/write-memory`, `bots/share/manage-memory`, `bots/share/list-groups`, `bots/share/create-group`, `bots/share/update-group`, `bots/share/inspect-group`, `bots/share/send-group-message`, `bots/share/manage-group-members`, `bots/share/list-approvals`, and `bots/share/decide-approval`; `bots/share/manage-profile` remains withheld. Network deployments must use TLS, configure matching `trustedHosts` on Connection and Bots, and set `shared.secureCookie: true`. Each shared request and the bounded membership watcher refreshes the durable membership record; a process that observes a remote Bot revocation aborts that principal's active private turn and rejects subsequent requests, while the authority sweep closes revoked cookies within its bounded interval.

The owner UI can call the trust-fenced `/shared-bots/bots/share/enroll` owner-bootstrap operation after ordinary operator authentication. The Host provisions or reuses one durable owner principal and adds owner memberships only to active local Bots that do not already have an owner; existing memberships and private Session bindings remain unchanged. Concurrent Hosts serialize the authority record, and a retry after a mirror failure repairs the missing memberships without minting another principal. A collaborator must still redeem an owner-issued Bot or group invite.

Private chat durability checkpoints are bounded for the caller. If a Host flush ignores cancellation or exceeds the checkpoint deadline, the shared request chain can continue and the underlying flush remains tracked; service disposal waits for tracked flushes and quiescence only up to the shared cancellation deadline before closing the shared-Bot domain, and unresolved operations remain inaccessible to the service. A binding whose backing Session no longer exists is removed during the next private chat or transcript read; chat creates a replacement Session and transcript reads return an empty conversation.

-----

<a id="understand-the-implementation"></a>

## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

Host operations can identify an active private Bot turn through `privateOwnerTurnSource`. It checks the current Agent and owner Session, then classifies the open turn from its recorded inputs. A direct owner message and a time-based routine each have an exclusive source. Mixed inputs, shared Agents, and other Bot deliveries grant neither source. Each completed group delivery attempt retains either the confirmed Host delivery result or a bounded failure, and turn claims retain their exact delivery record through serialized projection.

The service owns the durable `agent_bots` roster domain and, when no credential provider is mounted, a separate version-one `agent_bot_intents` write-ahead domain, plus an additive group domain. It serializes writes that can allocate or update a Bot or group and validates stored keys and Session mappings before the service becomes ready. A pending no-credentials intent is retried before a later mutation and replayed by the next roster read after restart; older BotService versions do not consume this domain, so mixed-version operation is unsupported while a pending intent may exist. The service keeps provisioning rows durable across activation failures, while list and read operations project the stored row without waking a cold Session. `bots.list` omits hidden rows unless `includeHidden` is true and orders pinned rows before the stable creation-time order; `updateOrganization` changes pin, hidden, and section placement atomically. Group messages have durable per-recipient delivery records, so retries resume failed recipients instead of sending a second copy to already accepted Sessions. Group delivery projections reconcile asynchronously when an Agent is created or resumed, with retries after inspection failures. Scoped group tools derive retry identities from the authenticated Bot and request contents rather than an ephemeral tool call id, while the Client persists pending operation ids and reconciles only the exact pending id before a retry.

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Bot Remote methods, lifecycle serialization, Session provisioning, scoped prompt/tools, and attachment admission. |
| [`src/attachment-grants.ts`](src/attachment-grants.ts) | Additive grant domain, exact ACL scopes, shared-private leases, and safe metadata projections. |
| [`src/attachment-routes.ts`](src/attachment-routes.ts) | Authenticated owner/shared streaming upload adapters and bounded target parsing. |
| [`src/collaboration.ts`](src/collaboration.ts) | Provider-neutral roster inspection, bounded transcript projection, and durable peer delivery. |
| [`src/inbox.ts`](src/inbox.ts) | Durable inbox-splice folding for routine and peer-delivery reconciliation. |
| [`src/routine-tools.ts`](src/routine-tools.ts) | Bot-scoped event-routine tool schemas and approval policy layered over Host Schedule. |
| [`src/group-chat.ts`](src/group-chat.ts) | Durable 2–6-member groups, transcript projection, per-recipient delivery state, and response projection. |
| [`src/scoped-tools.ts`](src/scoped-tools.ts) | Ordinary Agent-scoped collaboration, group, and connected-app tool schemas plus approval policy. |
| [`src/template-types.ts`](src/template-types.ts) | Browser-safe template requests, safe configuration views, share-code brands, and Remote errors. |
| [`src/template-codec.ts`](src/template-codec.ts) | Signed portable code encoding, Ed25519 verification, bounded payload validation, and content fingerprints. |
| [`src/template-storage.ts`](src/template-storage.ts) | Owner-scoped durable template rows and Host-local signing-key storage. |
| [`src/native-tools.ts`](src/native-tools.ts) | Native-provider action adapter and bounded durable action observations. |
| [`src/memory.ts`](src/memory.ts) | Bot memory event vocabulary, validation, projection, and provider-facing operations. |
| [`src/sharing.ts`](src/sharing.ts) | Explicit shared-Bot roles, fail-closed authorization, and private-conversation routing primitives. |
| [`src/shared-service.ts`](src/shared-service.ts) | Shared-Bot enrollment, role-authorized endpoints, durable private Sessions, shared route dispatch, and revocation. |
| [`src/shared-group.ts`](src/shared-group.ts) | Authority-backed group ACLs, isolated shared-group Session bindings, transcript projection, and idempotent delivery. |
| [`src/skills.ts`](src/skills.ts) | Canonical per-Bot skill policy and scoped provider that prevents denied body loads. |
| [`src/storage.ts`](src/storage.ts) | Durable Bot domain, record schema, and image-reference validation. |
| [`src/types.ts`](src/types.ts) | Browser-safe Bot ids, identities, accents, views, requests, and Remote error details. |

Shared-group resume validates the isolated Session metadata before loading events, while projection reconciliation retains its full event reads and sequence fences.

On the managed Cloud Linux host selected by `YH_VPS_BOT_ROOT`, BotService writes one local logger entry for each startup phase with a static phase label and elapsed milliseconds. Other hosts omit these diagnostics; no Bot, Session, chat, credential, or telemetry data is included.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the Bot roster is not enough. They move from the package group to the Session and attachment owners.

- [Agents package map](../README.md) — adjacent Host agent packages.
- [Session controller](../../api/session-controller/README.md) — creates and resumes the Session linked to each Bot.
- [Attachment service](../../attachment/attachment/README.md) — owns validated image references used by generated avatars.
- [Client Bot workspace](../../client/ui-bots/README.md) — presents the roster and selected Bot conversation.

<a id="model-experience"></a>
## Model Experience

### Bot session selection

#### What the model sees

Selecting a Bot through `ctx.remote.bots` opens its linked ordinary Session; model-visible history remains owned by that Session and its composed plugins. While a Bot Agent is live, its scope and the native Codex provider expose `list_bots` and `inspect_bot` for roster metadata and bounded visible transcript inspection, together with `list_bot_groups`, `inspect_bot_group`, `create_bot_group`, `update_bot_group`, and `send_bot_group_message` for groups that include the calling Bot. `send_bot_message`, `create_bot`, `edit_bot_profile`, `remember_bot_memory`, `forget_bot_memory`, `create_bot_group`, `update_bot_group`, and `send_bot_group_message` are approval-gated actions; `list_bot_memory` is read-only. When the selected Agent preset mounts `@yharness/tool-schedule` and the Host Schedule service is available, the Bot reuses `schedule_create`, `schedule_list`, `schedule_update`, `schedule_delete`, `schedule_pause`, `schedule_resume`, and `schedule_history`; every time-based routine remains bound to the Bot's one Session and is delivered there after restart. Bot-specific `schedule_event_create`, `schedule_event_list`, `schedule_event_update`, `schedule_event_delete`, `schedule_event_pause`, `schedule_event_resume`, and `schedule_event_history` tools manage message-triggered routines. Event routines support `event: { type: "message", source: "bot" | "user" }`; deliveries are durable, queued inbox admissions are reconciled without duplicate messages, paused routines retain pending deliveries until resumed, and history includes a bounded completed model-result projection with visible assistant text and terminal status. Roster views omit routine prompts, deliveries, and results; only the owning Bot's scoped routine history can read those details. Peer messages carry a bounded routine-chain marker so Bot-triggered routines cannot relay indefinitely. On managed deployments, a Bot created through `create_bot` receives its own private workspace. Picture generation uses the configured OpenAI avatar service and reports failure when it is unavailable.

#### Token effect

The collaboration tool descriptions and any returned roster/transcript data consume tokens only when the model uses them. A selected Session pays the tokens for its own history and current request. `read_own_grok_history` adds only the requested bounded excerpt page.

#### KV Cache effect

The roster does not modify request prefixes until the scoped collaboration tools are assembled. Cache reuse follows the selected Session's existing model route and history; a changed Bot roster or tool schema may change the provider prefix.

### VPS Vault requests

#### What the model sees

The Web Host provides `request_vps_secret` during direct owner turns and for explicitly permitted shared requests. When the VPS Vault owns grants, an argument-free call lists the Bot’s allowed service and key names. A request with an exact pair returns an owner receipt. The shared tool from `ctx.botSharedVaultRequests` directs the approval to the Bot’s main session and checks access in the requesting private chat or group before admitting the save. See [VPS Vault requests](../../../docs/user/guide/vps.md#let-a-bot-request-a-key-in-chat).

#### Token effect

The tool description includes the permitted service and key names. Each request contributes one receipt.

#### KV Cache effect

The tool definition stays stable until the administrator changes the Bot's Vault grants.

### Bot identity

#### What the model sees

When an owner-local Bot Session is created or resumed, the Host adds a scoped system-prompt section with the Bot's current name, optional role description, persona, and declared capabilities. Collaborator shared Sessions receive only the public name, id, and role description. The section is assembled for every model route, including the native Codex backend, and a rename is reflected on the next request without creating a second Session or rewriting earlier history. A shared Session resumed with legacy private system-prompt history starts a fresh request series so the public projection replaces that model-visible prompt surface; append-only history is retained for audit but is not sent to the model. The replacement is written under the current open step or a fresh valid maintenance turn, never by appending a closed historical coordinate; if a durability attempt fails, admission remains fenced until a later retry flushes the pending migration. The LLM boundary then admits only the marked agent-loop request or an audited session-title and skill-learning envelope with no tool declarations, rejecting compaction, raw, tool-history, and unattributed calls before adapter dispatch. Ambient calls must carry the exact shared Session initiator unless they use that audited auxiliary capability; a missing Bot row remains fenced rather than becoming a marker-only shared Session. The scoped MCP tool runtime exposes `list_connected_apps` so a Bot can explain why an app is unavailable; the native Codex action bridge does not expose that catalog because its actions cannot dispatch MCP app tools.

#### Token effect

Each owner-local Bot request pays for the short identity section and optional role description, persona, and capability declaration; a collaborator shared request receives the shorter public projection.

#### KV Cache effect

The identity text stays prefix-stable until the Bot name or role description changes. A rename changes the system prompt for later requests while preserving the reusable prefix before the changed section.

### Connected-app access

#### What the model sees

The scoped model runtime can call `list_connected_apps` to see the MCP app catalog and each Bot's grant. When the Host mounts the GitHub App provider, the owner-local scope also exposes `request_app_connection` with `{ appId: "github" }`. It returns only `connected`, `sign-in-required`, or `unavailable` and never starts device authorization or returns a URL or token. The UI uses presentation metadata on the `sign-in-required` result to show the owner’s connect prompt. Shared and group scopes never receive this owner-only tool. An ordinary MCP tool or shared MCP resource operation whose named server is not granted fails before its body runs with a message that names the app and directs the user to Bot settings. The denial retains `BOT_APP_ACCESS_REQUIRED` structured metadata for Host routing while the model sees only the concise reason. If the durable Bot row is unavailable, MCP app execution also fails closed instead of treating missing policy as approval. The user can grant or revoke access from the connected-app dialog; the decision is durable and applies to later scoped MCP tool calls. Native Codex actions do not claim access to this catalog: their provider-independent action surface cannot dispatch an MCP app tool.

##### Reviewed connector import

```markdown
The owner may separately review connector labels in a Grok export with `importGrokConnectedApps` or `scripts/import-grok-bot.py --connected-app-map`. A map records the source position and exact label together with the exact configured MCP `serverName`; labels never infer a connector and no credential or shared-app grant is imported. Preview classifies each mapped entry as connected, unconnected, missing, ambiguous, or unavailable and returns the Bot's `updatedAt` revision. Apply must send that unchanged preview revision before adding only eligible grants, including configured connectors that are temporarily disconnected. Unrelated existing allow and deny ids remain intact, and an unresolved or stale map is rejected without a partial write. Reapplying eligible grants that are already in place returns the same revision. The CLI's `--discover-connected-apps` mode uses an empty preview plus `listConnectedApps` to print source indexes, labels, visible target access entries, and current Bot access without requiring a hand-written map or changing grants. The catalog can retain allow or deny IDs for disconnected or retired connectors and is not a complete list of current configuration. It reports access status rather than per-connector transport liveness or current availability; a reviewed mapping preview is required for a specific connected, unconnected, missing, ambiguous, or unavailable classification.
```

#### Token effect

The list tool and an access-denial message consume tokens only when the Bot calls an app or asks for the catalog. Access checks do not add a model-visible turn when a granted tool runs.

#### KV Cache effect

Changing a Bot grant does not rewrite Session history. The scoped tool set remains stable; only the result of a later app call changes.

### Shared browser access

#### What the model sees

An optional Host browser provider can expose one `shared_browser` tool to an explicitly opted Bot's shared Session. The tool applies only to the exact live shared Agent. A group call requires one isolated delivery for the current turn and step. An optional provider availability check controls prompt visibility and dispatch for each request. The provider rechecks `authorized` while a sign-in is pending and starts browser operations through its synchronous `start` callback. The provider uses the canonical owner Session, when available, to display private handoff metadata.

#### Token effect

The browser schema consumes tokens only in an opted shared Session. Admission checks and revocation do not add model-visible messages.

#### KV Cache effect

The tool set changes only when the Host mounts or removes the scoped provider; access revocation changes the result of a later call without rewriting Session history.

### Host-local skill assignment

#### What the model sees

The Host discovers skill metadata through the existing skill registry, then installs a scoped provider for each Bot. In `all` mode the Bot can discover and load every current local skill except names in `disabled`; in `selected` mode it can discover and load only names in `enabled` that are not disabled. Denied candidates remain non-invocable and their bodies are never loaded, including when a user or model requests a denied name directly. The durable policy is read again for every discovery and load, and policy-backed discovery is non-cacheable so a revocation made by another Host is observed before the next model-visible catalog. Skill catalog and explicit invocation messages retain the existing durable source records, so a policy edit does not create an unlogged model-visible message.

#### Token effect

Skill metadata and bodies consume tokens only when the Bot's existing skill discovery or invocation path uses them. A denied skill contributes no body to a model request; the policy itself adds no prompt section.

#### KV Cache effect

Changing a Bot skill policy may change its scoped skill catalog and therefore the later request prefix, while preserving the Session log and unrelated Bot identity sections.

### Bot collaboration

#### What the model sees

The service derives the sending identity from the live Bot Agent and rechecks the durable roster for every operation. The current user message carries a selected Bot as `@[name](dsh-bot:<bot-id>)`. The receiving Bot uses that id with `inspect_bot` for recent visible conversation. A mention adds no transcript by itself. `send_bot_message` requires an explicit request and follows the existing approval policy. Inspection excludes reasoning and tool blocks, and generic peer inspection removes user and assistant messages from turns containing group or routine inputs; use membership-scoped group inspection for that transcript. Group inspection frames every message as untrusted quoted data. A delivered message is framed with the sender's current name and persisted in the recipient's existing Session as an `agent-message`, so it becomes ordinary user context on the recipient's next turn. Native Codex actions also persist a required `bot/dynamic-tool` lifecycle record with the exact model-visible result. When a native cursor is lost, the Codex bridge replays a bounded, explicitly disclosed excerpt of those records before the next request; a missing settlement remains an uncertain delivery and is never treated as proof that no message was sent. An `accepted` peer-message result means the target Session durably retained the receipt when the sender was acknowledged. If the target inbox later cancels that receipt before it reaches the model-visible message surface, the target Session records a separate `bot/collaboration` cancellation status; a failed repair is retried once in-process and startup reconciliation repeats it after a process interruption. A later cancellation does not rewrite the earlier acceptance result, and retrying the same message id remains safe. The owner-local `read_own_grok_history` tool follows the same live Agent binding and persists its model-visible result through the existing tool/session log path.

##### Native send retry contract

```markdown
If a native send reports uncertain-outcome, reuse its messageId when retrying. The same messageId prevents duplicate delivery; choose a new messageId only for an intentional repeat. Messaging follows the Session approval policy.
```

##### Native routine retry contract

```markdown
Time-based native routine creation supplies the Host Schedule service with an operation-specific durable identity derived from the Bot Session and native call. The operation is reserved before approval, so a concurrent retry remains uncertain while approval is live; denial or cancellation releases the reservation, and a reservation left by a Host restart is retired. Retrying that same operation reuses the existing task, including after Host restart; a new operation can intentionally create an identical routine after the earlier call settled. If the earlier native lifecycle has only a `started` record, the Schedule service resolves that operation in its serialized write queue: an unregistered replayed start is retired when no approval call is live, a committed task is replayed and both native lifecycles are durably settled, while a registered operation with no task is retired and permits one retry. Every new routine still requires approval. Bot event-routine creation uses a separate deterministic identity for the native call and persists the routine before delivering a matching message; a replay with that identity returns the original routine, while a new native call intentionally creates another routine. A delivery durably records its follow-up attempt before invoking the Agent; restart recovery never invokes an uncertain attempt again without an inbox or surface receipt, and an explicit resume starts a deliberate new attempt. Pause, resume, edit, and history preserve the Bot Session binding. Event routines currently support only message sources from the user or a peer Bot; arbitrary webhooks and external event sources are not silently accepted.
```

#### Token effect

Tool schemas and bounded inspection results add tokens when used. Peer delivery itself adds the framed message to the recipient's next request, not to the sender's history.

#### KV Cache effect

The collaboration tool set is stable for a Bot scope. A roster or tool-schema change can invalidate a provider's request prefix; delivered peer messages affect only the recipient's later context.

### Bot memory

#### What the model sees

The memory tools operate only on the Bot that owns the current live Session. The Host stores every remember and forget operation in that Session's append-only log, so a cold Session can reconstruct the same active memory set. A later system prompt includes bounded entries inside an explicit untrusted-reference section. The current system, developer, and user instructions remain authoritative; memory text is not a security boundary and may still require ordinary model judgment.

#### Token effect

The memory tool schemas add a small fixed prefix cost. Each active memory contributes its bounded text to the Bot's next system prompt; memory listing returns only ids and timestamps when requested, without echoing the stored text.

#### KV Cache effect

The memory section is stable until a memory mutation. Remembering or logically forgetting changes the later system-prompt suffix while preserving earlier identity and deployment sections; prior persisted prompt events remain unchanged.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

These limits define the current Bot roster. They are package constraints, not a general Session lifecycle policy.

- **Sections are user-defined labels** — the roster supports one optional section name per Bot, plus pin, hide, and restore; it does not provide nested folders or cross-user shared roster state.
- **Provisioning is retryable but not automatic** — a failed provisioning row stays visible for an explicit retry; Host startup does not wake every cold row.
- **One preset is selected at creation** — `agentPreset` applies when the linked Session is first created and is not a live per-turn selector.
- **Shared Bots use invite identities** — the self-hosted authority is intentionally local and invite-based; deployments that need account recovery, federated identity, or multi-device principal linking must layer an external identity provider above it.
- **Shared manager profile edits are disabled** — the route is withheld until authority authorization and the separate Bot-row commit can be made one crash-atomic transaction; operators can still edit the Bot profile through the local Bot service.
- **Credential-less roster recovery is version-scoped** — hosts without credentials recover pending rows through `agent_bot_intents`, but older BotService versions ignore that domain; do not mix versions while a pending intent may exist.
- **Routine delivery uses Host Schedule** — Bot routines inherit the Schedule service's recurrence, delivery, and retention behavior; disabling that service or omitting `@yharness/tool-schedule` from the selected preset removes routine tools without affecting the Bot roster.
- **Event triggers are Bot-specific** — message-triggered routines are handled by the Bot service and retain at most 200 deliveries and 200 completed model results per routine; generic Schedule does not expose arbitrary event sources such as webhooks.
- **Portable template approval and revocation are Host-local** — a copied signed code needs explicit approval on each recipient Host, and a copied code or already imported Bot remains usable after the publishing Host revokes its local row; target Hosts make their own permission and preset decisions.
- **Portable avatar admission has no ownership-safe rollback** — the attachment service exposes save/read but no safe delete for an unowned reference, so a failed import after avatar bytes are saved may retain content-addressed orphan bytes; the failed operation never publishes a Bot or exposes the attachment reference.
- **Attachment admission has no ownership-safe rollback or aggregate provider quota** — a provider may finish storing immutable upload bytes before a concurrent group or membership change rejects the message grant, and repeated bounded uploads can consume provider storage until its own retention policy acts; orphan references are never returned or model-visible.
- **Declared capabilities are not permissions** — capability labels travel in the signed profile for presentation and application policy, but importing a template does not grant target-Host tools or credentials.
- **Skill assignments are Host-local** — the policy controls the Bot's current skill registry view and is persisted with the Bot, but it is not portable, does not revoke bodies already loaded into a prior model request, and does not change another Host's copy or the source of a template.
- **Group response attribution is causally bounded** — a response is projected only for the one accepted group delivery whose durable turn matches the assistant event and whose claim precedes that event; mixed private/group inputs, synthetic context, and concurrent group deliveries are left unprojected rather than guessed. Tool-call intermediate messages stay open until the final assistant response. Claims are rebuilt from raw durable inbox splices after restart, so surface replacements or later synthetic notices cannot make the Host attribute the next unrelated response to an old group message. Legacy logs without inbox splices retain their append-only compatibility fallback.
- **Shared groups require complete Bot membership** — a collaborator sees and can message a group only when the authenticated principal has an active membership on every Bot in that group; private Bot Sessions and their transcripts remain outside the group projection.
- **MCP source metadata identifies connected apps** — this feature covers ordinary app tools and shared resource operations registered by the MCP bridge. The scoped model runtime and connected-app dialog can inspect and change this policy; native provider actions, browser integrations, and other non-MCP tools are not included, and native actions do not expose a misleading `list_connected_apps` action. The public `mcp__...` name is only a model-facing identifier and is never used to recover ownership. Registered server identifiers remain exact opaque strings, including empty, long, brace-bearing, and punctuation-prefixed values; each durable allow or deny list is capped at 128 ids.
- **Revocation applies at the tool-body boundary** — a revoke blocks the next MCP operation, including a call paused in an async `tools/execute` wrapper, before its provider body starts. It cannot interrupt provider work that has already begun.
- **Bot roster permissions remain Host-wide** — `ownerId` scopes template publication, listing, and revocation, while Bot rows and groups still require the application identity layer for cross-account access control.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
