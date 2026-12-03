---
description: "The browser GUI for Y Harness: interactive chat, model and settings management, and session history, for users running the Y Harness Web surface."
kind: "package-bundle"
---

# @yharness/web-app

Shipped Desktop and Web profiles keep product analytics and its OTLP transport disabled. A later profile, home, or invocation patch may explicitly mount the [product collection policy](../../client/product-analytics/README.md); ordinary Web usage remains excluded.

An explicit Desktop product-analytics overlay owns its batching and shutdown limits. The shipped bundle mounts neither its exporter nor its event producer, so collector environment variables alone do not create network traffic.

## Summary

Run `yharness --profile web` for browser chat, model and settings management, and session history, using the same model access, tools, and safety defaults as the other Y Harness surfaces. Startup prints a tokenized URL and normally opens the default browser; SSH sessions and `--no-open` require manual opening. You can change the port and allow extra hosts, but cannot bind all network interfaces. Remote access supports an advertised public HTTP(S) URL behind a prefix-stripping proxy. For one-shot command-line tasks, use `yharness --profile headless`.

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

Start the GUI, open your browser, and start talking to the agent. The flags fine-tune the invocation.

### Starting the Web GUI

```sh
yharness --profile web
yharness --profile web --no-open --port 8080
```

After startup you see a `yharness web:` line whose root URL carries a fresh process token. Unless `--no-open` or an SSH session suppresses it, the default browser opens that URL, receives a signed cookie, and redirects to the same directory without the token. You know it worked when the page loads and you can chat with the agent. Two failures to expect: if the frontend is not built, startup stops with a build hint (`pnpm run build` in a checkout); if the browser cannot be opened, a credential-free diagnostic prints to stderr while the server keeps running — open the printed startup URL yourself.

**Settings → Models** displays **DeepSeek**, using `DEEPSEEK_API_KEY`. The default is `deepseek-official` / `deepseek-flash` (DeepSeek-V41-Flash). The [DeepSeek plugin](../../llm/llm-deepseek/README.md#endpoint-and-wire-format) uses the Messages API.

Saved model selections override the composition default. The settings card accepts a Messages-compatible API address and a credential reference.

### Configuration

`--host` and `--port` configure the listener; `--public-url` names the advertised public HTTP(S) root the GUI is reached at behind a prefix-stripping proxy, and `--trusted-host` adds further accepted authorities. All are described under [Listening, trust, and public deployments](#public-deployments):

| Field | Default | Meaning |
|---|---|---|
| `openBrowser` | `true` | Open the default browser after startup; SSH launches suppress it |
| `printUrl` | `true` | Print the `yharness web:` URL line at startup |
| `surfaceContext` | `true` | Give the agent GUI-orientation context and expose `DSH_WEB_URL` to its shell commands |
| `publicUrl` | Unset | Advertised HTTP(S) application root; otherwise announce the listener's loopback URL |
| `trustedHosts` | `[]` | Extra hosts allowed to reach the GUI from the network |

The generated [configuration catalog](../../../docs/config-catalog.md#yharnessweb-app) lists this runtime plugin's accepted fields and their JSDoc. The shipped composition inserts the `schedule` service row and the `ui-schedule` task page row, while the clock reading and the four reminder tools belong to the `standard`, `cordis`, and `ptc` presets. The `tool-subagent` and `tool-subagent-fork` rows in those presets deny the four tools, so a delegated child's scope never lists them. The `shared-bot` preset provides scoped web search using the configured search provider, with no page fetch, shell, filesystem, scheduling, delegation, or Bot-management tools.

<a id="public-deployments"></a>
### Listening, trust, and public deployments

By default the GUI listens on loopback and accepts connections from this machine only; repeatable `--trusted-host` adds the authorities its Host/Origin fence accepts, so a remote browser reaches it behind a prefix-stripping proxy or through a port-forwarding client that presents a trusted hostname.

`--public-url` advertises the HTTP(S) root browsers use — the printed and opened startup URL, the Web-surface orientation, and the `DSH_WEB_URL` shell variable. Existing scripts may continue using that variable as the compatibility interface. Advertisement grants no trust: the browser-visible authority must also be named with `--trusted-host`. The flag configures no listener, routing, or cookie scope, because the proxy owns the external leg: [Publish the Web UI behind a reverse proxy](../../../docs/user/guide/public-deployments.md) lists what such a deployment must provide.

The printed URL contains a process credential; share it only with intended users, and `printUrl: false` suppresses the line with or without `--public-url`.

### Running over SSH

When you launch `yharness --profile web` over SSH, the URL line still prints but the browser is not opened for you: the SSH client or editor owns the local forwarding address. Without an advertised root the printed URL names the remote host's loopback endpoint, which you reach through your forwarding address. With `--public-url` the printed URL is the authenticated advertised root; the browser handoff stays suppressed, because opening a browser on the remote host cannot reach your screen.

### Private Computer

The optional `computer` configuration connects the Web host to a private X11 desktop. The shipped overlay reads `YH_VPS_DISPLAY` and `YH_VPS_XAUTHORITY`. Use the [VPS setup guide](../../../docs/user/guide/vps.md#watch-and-control-the-computer) to install and supervise the desktop.

The owner-authenticated Computer routes and the operator presets' `vps_computer` tool use one controller. The controller serializes input and reserves it for one browser while that browser holds a renewable lease. The shared Bot preset has no desktop access. The lease covers input through this controller. Applications running as the VPS account can still access its X11 session.

The native macOS Desktop Host registers `mac_computer` on operator presets. It relays actions over its private Electron IPC channel with the invoking Session ID. The Electron main process authorizes the currently shared Bot before capturing the primary display or delivering input. Web and Cloud deployments use the VPS configuration above.

### Mac folder access

On Linux Web deployments, every operator agent (`standard`, `cordis`, and `ptc`) registers `mac_files`. The tool queues only the pending scoped operation for the connected Desktop, which polls the authenticated `/api/mac-files/next` route over the existing Cloud local forward and posts the bounded result back. It does not mount the Mac folder in the Cloud workspace and adds no listener or SSH forwarding rule. `request_folder` first passes the normal chat approval seam, then opens native folder and confirmation dialogs on the Mac. Each agent gets a random scope, and the Mac binds the single grant to it, so another chat sees no grant and cannot replace it without an explicit revoke. Search returns bounded matching snippets; read returns at most 200 lines or 64 KiB. The Mac rejects absolute paths, `..` escapes, symlink escapes, and reads outside the granted canonical folder. Search and read share one descriptor gate: no symlink following, bounded descriptor reads, and folder/file identity revalidation immediately before content leaves. A revoke or disconnect during an awaited operation returns no content. The grant is folder-scoped, never general Mac control. `status` reports whether the Mac relay is online and which folder this chat may read. Shared Bot sessions never receive the tool. A missing Desktop poll reports that the Mac is offline, and a revoked or absent grant is a distinct failure. A relay-identity change from a restarted Cloud Host revokes grants created against the earlier process.

An operator chat can use its Cloud workspace and search or read an owner-approved folder on the connected Mac in the same conversation, including when ChatGPT uses its native backend. When asked about the Mac or Obsidian, it checks the current connection and grant. Folder approval lives on the Mac and applies to that chat. The Mac app can suggest its configured Obsidian vault. Folder reads use the existing authenticated Desktop relay.

### Per-session agent setup

Each browser session selects a shipped preset (`standard` by default). The Agent presets settings page changes the default and edits preset child plugins; saves persist in `$YH_HOME/profiles/web/cordis.patch.yml`. Existing installations may continue selecting their home with `$DSH_HOME`. Creator's plugin-management tool is enabled only when the Host provides an editable profile.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The bundle is one patch layer of six files plus one runtime glue plugin: `cordis.patch.yml` carries the host rows and the preset registry, and each `presets/<id>.patch.yml` inserts one shipped preset declaration, applied in the order `dsh.bundle.patch` lists them. The storage stack and projection cache come from the base bundle; the Web overlay's workspace and message-feedback rows consume that shared `storageDomain` service. The patch restates the surface-specific values the base deliberately omits, inserts the Web-only host rows and browser roster, then moves the agent plane behind presets. The glue plugin owns dist serving, the advertised application URL, trust sampling, prompt sections, the bash variable, and the readiness announcements. Shared Bot sessions use the `shared-bot` preset and a private temporary working directory; the collaborator route is separately allowlisted, capped, and concurrency-limited, and never exposes ordinary operator RPCs. The `office-to-pdf` row mounts one lazy [Office conversion provider](../../document/office-to-pdf/README.md) for Host consumers, including Desktop compositions using this bundle. The conversion service's Remote methods authorize preview reads, while Document Preview owns the Office viewer and Client cache.

### Patch semantics

A patch replaces the targeted row's whole `config`, so each web row restates every key it owns: the persona prefix and suffix templates, the `DSH_TOOLS_MODE` PTC mode opt-in, and the `session-query-sqlite` values on the base rows, then `insert` adds the web host rows, transport, and browser roster. The `webserver` and `web-runtime` rows inject the `webStartup` provider and read their invocation values directly; the `connection` row instead reads the bind-dependent `webRuntime` values the web-runtime row publishes, which are that provider's authorities plus the LAN literals of an all-interfaces bind. The per-agent tool rows the base mounts process-wide are disabled here and the preset roster takes over; the reasoning for each host-plane versus preset-plane decision is inline in the patch.

### Advertised application URL

Startup display and browser handoff receive the advertised root with its launch token; the web-surface prompt and `DSH_WEB_URL` receive it clean. The root itself is defined under [Listening, trust, and public deployments](#public-deployments).

### Readiness

The URL line and browser handoff are readiness signals: supervisors RPC as soon as they observe the line, and a browser requests the page as soon as it opens, so both run only after the Loader tree settles, the required-startup audit passes, and Connection authentication is available — or immediately in a hand-built tree without a Loader. Client combo JavaScript and source maps remain unmaterialized at this point. Optional plugin failures do not suppress readiness; a required startup failure or a tree disposed mid-boot announces nothing.

### LAN trust sampling

`resolveLanTrust` samples the network once at boot: a loopback bind (`127.0.0.1`) derives no LAN addresses, while an all-interfaces bind adds every non-internal IPv4 literal. The derived literals plus the explicit `--trusted-host` authorities form the `/api` browser-trust fence, and the printed LAN URL always matches that fence.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | The `web-app` glue plugin: dist resolution, advertised application URL, LAN trust sampling, prompt sections, bash variable, URL line, browser handoff |
| [`src/public-url.ts`](src/public-url.ts) | Advertised-root validation and trailing-slash normalization; a leaf module for local imports, not package API |
| [`src/startup.ts`](src/startup.ts) | The `web-startup` provider: `--host`, `--port`, `--public-url`, `--trusted-host`, `--no-open`, `--help` |
| [`cordis.patch.yml`](cordis.patch.yml) | The web patch: restated base values, web host rows, browser roster, preset registry |
| [`presets/`](presets) | One `@yharness/agent-preset` declaration per shipped preset (`standard`, `ptc`, `minimal`, `cordis`, `shared-bot`), each its own patch file |
| [`tests/web-app.spec.ts`](tests/web-app.spec.ts) | Dist resolution, fallback seat, prompt sections, readiness, advertised URL publication |
| [`tests/startup.spec.ts`](tests/startup.spec.ts) | Command-line parsing over a real Loader tree |
| [`tests/public-url.spec.ts`](tests/public-url.spec.ts) | Advertised-root parsing and normalization |
| [`tests/trusted-hosts.spec.ts`](tests/trusted-hosts.spec.ts) | LAN-trust sampling |
| [`tests/browser-open.spec.ts`](tests/browser-open.spec.ts) | Default-browser handoff after the page is reachable |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when you want to go deeper into the shared core, the browser reload pipeline, or the built frontend.

- [Bundle package map](../README.md) — the surfaces built on the same core.
- [Y Harness base bundle](../base/README.md) — the shared core the GUI runs on.
- [Client HMR](../../client/hmr/README.md) — how client-plugin changes reload during development.
- [frontend-static](../../host/frontend-static/README.md) — how the built frontend is served.
- [Generated configuration catalog](../../../docs/config-catalog.md#yharnessweb-app) — every accepted config field and its source declaration.

-----

<a id="model-experience"></a>
## Model Experience

### Harness-source and Web-surface context

#### What the model sees

When `surfaceContext` is true, the `harness:source` section identifies the on-disk Harness implementation without claiming it is the working directory, and the `app:web-surface` global section (first-party order 10100, after reusable instructions) orients the model to the GUI: the advertised application URL (defined under Listening, trust, and public deployments above), the "this page" referent, the update contract (the reload receiver is always on; no-refresh reloads additionally need the `pnpm run dev:web` watcher), and the instruction not to start replacement servers. `DSH_WEB_URL` additionally appears in the managed bash environment with its description, resolved per invocation from the live server. When it is false, neither section nor the variable is registered.

#### Token effect

One source line and one prompt paragraph per session plus two managed-environment variable lines; constant per process.

#### KV Cache effect

Source and Web sections follow first-party reusable instructions. Different checkout paths or application URLs leave that preceding prefix unchanged when tools and configuration match; provider cache reuse is not guaranteed.

### Mac files tool

#### What the model sees

Operator agents see the `mac_files` tool schema and its result text. A grant result names the exact folder; search results carry relative paths, line numbers, and bounded snippets; read results carry a bounded line window. The tool description tells the model to request a folder first, never ask for a whole vault or folder listing, use relative paths, and explain an offline Mac or revoked grant. The scope is not model-visible.

#### Token effect

One tool schema per operator session plus the size of the bounded result the call returns. Search and read caps bound the result tokens; the hard-coded caps are security invariants, not configuration.

#### KV Cache effect

The tool schema sits in the stable request prefix. Each result appends after that prefix, so repeated calls do not rewrite earlier content.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

These limits tell you what to expect in unusual setups — a source checkout, SSH sessions, or strict networks. They are current package constraints, not a general browser comparison or a task backlog.

- **The frontend must be built** — a source checkout needs `pnpm run build` first; startup stops with a build hint when the dist is missing, and there is no source-serving fallback.
- **The listener has no TLS** — protect the external leg with a TLS-terminating proxy; an HTTP advertised root sends credentials without encryption.
- **LAN addresses are sampled once at startup** — interface changes after boot are not re-advertised; the printed LAN URL always matches what was sampled.
- **Only the handoff start is observable** — the GUI reports that the browser was asked to open, not that it actually opened; a later browser exit is never reported, and the printed URL is your manual fallback.
- **SSH sessions keep the URL but skip the browser handoff** — without an advertised root the printed URL names the remote host's loopback endpoint; the SSH client or editor must expose and open the local forwarded address.
- **`BROWSER` overrides only come from the environment** — a discovered `.env` cannot set `BROWSER`; only an inherited value can choose the executable for the automatic handoff.
- **Binding all network interfaces is not supported** — `--host 0.0.0.0` is rejected at startup for safety; use the default loopback host.
- **The Desktop must stay connected** — the Mac folder service is reachable only while the Desktop and its authenticated Cloud relay are running; otherwise the tool reports the Mac offline.
- **One Mac folder grant per service** — a different chat receives `grant-held` until the owner revokes the current grant; grants are not transferred or merged.
- **One relay operation at a time** — a second `/api/mac-files/next` poll while one operation is active receives `busy`; the Desktop retries after the active result.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>

The Web composition includes the account Remote controller and Account settings section.
