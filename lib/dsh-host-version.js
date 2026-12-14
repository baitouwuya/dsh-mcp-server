/**
 * Which DeepSeek Harness release is running, when the Host declares it.
 *
 * This plugin imports no DSH package and no single service owns a version
 * getter, so the identity is read from surfaces the Host publishes: the
 * composed client graph's `release` (the running release, not a lockfile copy)
 * and the profile's `installAnchor` manifest (a path inside the DSH package
 * that launched this profile). Absence stays `undefined`: the plugin's own
 * package version is never guessed to be the Host version.
 *
 * @module dsh-mcp-server/dsh-host-version
 */

import { readFileSync } from 'node:fs'

/**
 * Read the running DSH release from a Host-published identity.
 *
 * @param ctx - the plugin's Cordis context.
 * @returns the host release string, or undefined when neither surface exposes one.
 */
export function readHostVersion(ctx) {
  try {
    const release = ctx?.get?.('clientModules')?.graph?.()?.release
    if (release && typeof release.version === 'string' && release.version) return release.version
  } catch {
    // The graph can throw before it is composed; try the profile anchor next.
  }
  try {
    const anchor = ctx?.get?.('profileContext')?.installAnchor
    if (typeof anchor === 'string' && anchor) {
      const manifest = JSON.parse(readFileSync(anchor, 'utf8'))
      if (typeof manifest?.version === 'string' && manifest.version) return manifest.version
    }
  } catch {
    // No profile context, or an unreadable manifest, leaves the host version unknown.
  }
  return undefined
}
