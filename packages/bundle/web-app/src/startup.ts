/**
 * The web app's command-line provider: it parses the `yharness --profile web` flag
 * family (`--host`, `--port`, `--public-url`, `--trusted-host`, `--no-open`)
 * and its `--help` text, then provides the immutable values as
 * {@link WEB_STARTUP_SERVICE}. Ordinary rows inject that service before
 * reading it from lazy config.
 * @module @yharness/web-app/startup
 */

import { basename, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Command } from 'commander'
import type { Context } from '@yharness/cordis'
import { parseCmdline, type AppReady } from '@yharness/cmdline'
import type { LaunchEnvironmentSnapshot } from '@yharness/launch-environment'
import { parsePublicUrl } from './public-url.ts'
import { mountManagedAdmission } from './managed-admission.ts'

/** Stable Cordis plugin name. */
export const name = 'web-startup'

/** Services required before the flags can be resolved. */
export const inject = ['cmdlineArgs']

/** Service provided by this ordinary plugin and injected by flag-configured rows. */
export const WEB_STARTUP_SERVICE = 'webStartup'

/** What the web rows read from {@link WEB_STARTUP_SERVICE}. */
export interface WebStartupValues {
  /** Whether this invocation opens the default browser after startup. */
  openBrowser: boolean
  /** `--host`, absent when the invocation did not name one. */
  host?: string
  /** `--port`, absent when the invocation did not name one. */
  port?: number
  /**
   * `--public-url`, absent when not specified: the advertised HTTP(S) root.
   * See [public deployments](../README.md#public-deployments).
   */
  publicUrl?: string
  /** Explicit `--trusted-host` authorities, in argument order. */
  trustedHosts: string[]
}

/** The web flag family, as commander parsed it. */
interface WebOptions {
  host?: string
  open: boolean
  port?: string
  publicUrl?: string
  trustedHost?: string[]
}

/**
 * This app's command: its flags, its description, and its help text.
 * @returns a fresh program, so one process can parse more than once (tests).
 */
function webCommand(): Command {
  return new Command()
    .name('yharness --profile web')
    .description('Serve the Y Harness browser UI.')
    .helpOption('-h, --help', 'show this help')
    .option('--host <host>', 'bind host')
    .option('--no-open', 'do not open the Web UI in the default browser')
    .option('--port <port>', 'listen port; pass 0 to let the OS pick a free one')
    .option('--public-url <url>', 'advertise this HTTP(S) root in the printed, opened, and web-surface forms; grants no trust')
    .option('--trusted-host <authority...>', 'extra authority the /api browser-trust fence accepts (host or host:port; repeatable)')
    .addHelpText('after', `
Examples:
  yharness --profile web                          serve on the composed host and port
  yharness --profile web --no-open                serve without opening a browser
  yharness --profile web --port 8080              serve on another port
  yharness --profile web --public-url https://app.example/ui/ --trusted-host app.example
                                             advertise a prefix-stripping HTTPS proxy entry and admit its authority
`)
}

/**
 * Parse and provide the Web invocation as an ordinary Cordis service. The
 * command's action publishes the flags this invocation named; `--host 0.0.0.0`,
 * a non-numeric `--port`, or a malformed `--public-url` is a usage error, so on
 * rejection (and on `--help`) nothing is provided.
 * @param ctx - plugin context carrying the command line.
 */
export function apply(ctx: Context): void {
  const program = webCommand()
  program.action(() => {
    const options = program.opts<WebOptions>()
    if (options.host === '0.0.0.0') {
      program.error('error: --host 0.0.0.0 is intentionally not supported yet for safety: it would expose remote code execution to the network; use 127.0.0.1 instead')
    }
    if (options.port !== undefined && !/^\d+$/.test(options.port)) {
      program.error(`error: --port must be a number, got ${JSON.stringify(options.port)}`)
    }
    if (options.publicUrl !== undefined) {
      try {
        parsePublicUrl(options.publicUrl, '--public-url')
      } catch (error) {
        program.error(`error: ${(error as Error).message}`)
      }
    }
    ctx.provide(WEB_STARTUP_SERVICE, {
      openBrowser: options.open,
      ...options.host !== undefined && { host: options.host },
      ...options.port !== undefined && { port: Number(options.port) },
      ...options.publicUrl !== undefined && { publicUrl: options.publicUrl },
      trustedHosts: options.trustedHost ?? [],
    } satisfies WebStartupValues)
  })
  parseCmdline(ctx, program)
}

/**
 * Install the startup work hold for the verified systemd Web release before loading its plugin tree.
 * @param ctx The root launch context that owns the process lifetime.
 * @param ready Commits only after the tree is available for broker commands.
 * @param environment The immutable inherited systemd launch metadata.
 */
export function prepareManagedCloudAdmission(ctx: Context, ready: AppReady, environment: LaunchEnvironmentSnapshot): void {
  const invocation = environment.getFrom('INVOCATION_ID', ['process'])?.value
  const root = fileURLToPath(new URL('../../../..', import.meta.url))
  const release = basename(root)
  const uid = process.getuid?.()
  if (uid === undefined || uid === 0 || invocation === undefined || !/^[a-f0-9]{32}$/u.test(invocation)
    || dirname(root) !== '/opt/yharness-cloud' || !/^release-[a-z0-9][a-z0-9-]{0,95}$/u.test(release)) {
    throw new Error('Cloud update admission requires the installed systemd release identity')
  }
  mountManagedAdmission(ctx, ready, { release, process: { uid, pid: String(process.pid), invocation } })
}
