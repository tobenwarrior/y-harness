/** Shared request policy for the read-only GitHub calls used by Compound updates. */
import { GITHUB_CLI, githubCliRequest } from './github-cli.ts'

/** Explicit repository token or the local GitHub CLI connection. */
export type GitHubAccess = string | typeof GITHUB_CLI

const TRUSTED_GITHUB_HOSTS = new Set(['api.github.com', 'raw.githubusercontent.com'])

/**
 * Build headers for a GitHub request without allowing a managed credential to
 * reach a host outside GitHub's API and raw-content endpoints.
 * @param url - absolute GitHub URL that will receive the request.
 * @param token - optional managed GitHub token.
 * @param accept - media type requested by the caller.
 * @returns request headers, including authorization when configured.
 */
export function githubRequestHeaders(
  url: string,
  token: string | undefined,
  accept = 'application/vnd.github+json',
): Readonly<Record<string, string>> {
  const host = new URL(url).hostname
  if (!TRUSTED_GITHUB_HOSTS.has(host)) throw new Error('GitHub request host is not trusted')
  if (token === undefined) return { accept }
  if (host !== 'api.github.com') throw new Error('GitHub credentials require the official API host')
  if (token.trim().length === 0 || /[\r\n]/u.test(token)) throw new Error('invalid GitHub token')
  return { accept, authorization: `Bearer ${token}` }
}

/** Read a GitHub resource with the selected access; an unavailable CLI falls back to anonymous access.
 * @param url - fixed upstream resource URL.
 * @param signal - deadline and optional caller cancellation.
 * @param access - explicit token or the local CLI; omitted for anonymous reads.
 * @param accept - media type requested from GitHub.
 * @returns GitHub's response without following redirects in the built-in fetch path.
 */
export async function fetchGitHub(
  url: string, signal: AbortSignal, access?: GitHubAccess, accept?: string,
): Promise<Response> {
  const token = typeof access === 'string' ? access : undefined
  const headers = githubRequestHeaders(url, token, accept)
  if (access === GITHUB_CLI) {
    const response = await githubCliRequest(url, signal, headers.accept)
    if (response !== undefined) return response
  }
  return fetch(url, { signal, headers, redirect: 'error' })
}

/**
 * Build an authenticated Contents API URL for one commit-pinned file.
 * @param repository - GitHub owner/repository pair.
 * @param commit - commit id used as the immutable ref.
 * @param path - repository-relative file path.
 * @returns the official API URL for raw media for the file.
 */
export function githubContentsUrl(repository: string, commit: string, path: string): string {
  const encodedPath = path.split('/').map(encodeURIComponent).join('/')
  return `https://api.github.com/repos/${repository}/contents/${encodedPath}?ref=${encodeURIComponent(commit)}`
}
