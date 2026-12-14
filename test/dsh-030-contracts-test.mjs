#!/usr/bin/env node
/**
 * DSH 0.3.0-rc.2 contract checks.
 *
 * These pin the changes that arrived between 0.2.2-rc.2 and 0.3.0-rc.2 and are
 * not exercised by the ordinary feature suites: every WebServer route is
 * admitted through its `auth` rule before its handler (default `required`),
 * Connection's `requestRejection` became `admit`, the allowlisted configuration
 * Origin needs a `webserver/authorize` decision before the handler can align it,
 * the Host exposes its release separately from this plugin's package version,
 * and `SessionController.list` takes the request before the signal.
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { readHostVersion } from '../lib/dsh-host-version.js'
import { createPluginHarness } from './helpers/plugin-harness.mjs'

const checks = []
function passed(name) {
  checks.push(name)
  console.log('ok - ' + name)
}

const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {} },
}

// --- WebServer 0.3 route admission -------------------------------------------
{
  const h = await createPluginHarness({ label: 'dsh-030-route-auth' })
  try {
    assert.equal(h.mcpRoute.auth, 'anonymous', 'the MCP route owns its bearer-token check')
    assert.equal(h.configRoute.auth, 'anonymous', 'the configuration route owns its loopback/Origin fence')
    assert.equal(h.hooks.get('webserver/authorize'), undefined, 'no allowlist means no authorize override')
    passed('both routes declare auth: anonymous for the 0.3 route admission contract')

    const denied = await fetch(h.address, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(INITIALIZE),
    })
    assert.equal(denied.status, 401)
    assert.equal(denied.headers.get('www-authenticate'), 'Bearer realm="dsh-mcp"')
    assert.match(await denied.text(), /Unauthorized/)
    passed('a missing bearer token is answered by the plugin after route admission, not WebServer plain "unauthorized"')

    const init = await h.rpc(INITIALIZE)
    assert.ok(init.result, 'a bearer-token call reaches the plugin handler')
    const config = await fetch(h.configUrl)
    assert.equal(config.status, 200, 'the local configuration route passes the 0.3 admission emulation')
    passed('the bearer-token MCP call and the local config page pass the 0.3 route admission')
  } finally {
    await h.close()
  }
}

// --- Connection.admit replaces requestRejection ------------------------------
{
  const admitCalls = []
  const connection = {
    admit(request) {
      admitCalls.push(request)
      return request.headers?.cookie === 'dsh-session=ok'
        ? { peer: { principal: { kind: 'owner' } } }
        : { rejection: 401 }
    },
    // Deliberately no requestRejection: it does not exist on 0.3.0-rc.2.
  }
  const h = await createPluginHarness({ label: 'dsh-030-connection-admit', extraServices: { connection } })
  try {
    const allowed = await fetch(h.address, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'dsh-session=ok' },
      body: JSON.stringify(INITIALIZE),
    })
    assert.equal(allowed.status, 200, 'connection.admit({ peer }) admits without the plugin bearer token')
    assert.equal(admitCalls.length, 1)
    assert.equal(admitCalls[0].method, 'POST')
    assert.equal(admitCalls[0].url, '/mcp')
    assert.equal(admitCalls[0].headers.cookie, 'dsh-session=ok')
    passed('connection.admit PeerAdmission admits a request without the bearer token')

    const rejected = await fetch(h.address, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'dsh-session=wrong' },
      body: JSON.stringify(INITIALIZE),
    })
    assert.equal(rejected.status, 401)
    assert.equal(rejected.headers.get('www-authenticate'), 'Bearer realm="dsh-mcp"')
    passed('a connection rejection falls through to the plugin 401')

    const origin = new URL(h.configUrl).origin
    const withCookie = await fetch(h.configUrl, { headers: { origin, cookie: 'dsh-session=ok' } })
    assert.equal(withCookie.status, 200)
    const withoutCookie = await fetch(h.configUrl, { headers: { origin } })
    assert.equal(withoutCookie.status, 403)
    passed('the config page browser credential check calls connection.admit too')
  } finally {
    await h.close()
  }
}

// --- 0.2.2-rc.* compatibility fallback ---------------------------------------
{
  let requestRejections = 0
  const legacyConnection = {
    requestRejection(request) {
      requestRejections += 1
      return request.headers?.cookie === 'dsh-session=ok' ? undefined : 401
    },
  }
  const h = await createPluginHarness({ label: 'dsh-030-connection-legacy', extraServices: { connection: legacyConnection } })
  try {
    const allowed = await fetch(h.address, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'dsh-session=ok' },
      body: JSON.stringify(INITIALIZE),
    })
    assert.equal(allowed.status, 200, 'an older Connection.requestRejection service still admits requests')
    assert.ok(requestRejections > 0)
    passed('a 0.2.2-rc.* connection.requestRejection service still admits requests (fallback)')
  } finally {
    await h.close()
  }
}

// --- allowConnectionAuth stays a switch on the MCP route only ----------------
{
  const connection = { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }
  const h = await createPluginHarness({
    label: 'dsh-030-connection-off',
    extraServices: { connection },
    applyOptions: { allowConnectionAuth: false },
  })
  try {
    const denied = await fetch(h.address, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'dsh-session=ok' },
      body: JSON.stringify(INITIALIZE),
    })
    assert.equal(denied.status, 401)
    passed('allowConnectionAuth: false still keeps connection-admitted callers out of the MCP route')
  } finally {
    await h.close()
  }
}

// --- allowedConfigOrigins under webserver/authorize --------------------------
{
  const LAN = 'http://nas.example:23022'
  const h = await createPluginHarness({
    label: 'dsh-030-config-origins',
    applyOptions: { allowedConfigOrigins: [LAN] },
  })
  try {
    const authorize = h.hooks.get('webserver/authorize')
    assert.equal(typeof authorize, 'function', 'an allowlisted origin registers a webserver/authorize decision')
    const request = {
      url: new URL('http://127.0.0.1/mcp-config'),
      headers: { origin: LAN, host: '127.0.0.1:1234' },
      method: 'GET',
      transport: 'http',
    }
    assert.deepEqual(authorize(request, 'anonymous'), { kind: 'allow' })
    assert.equal(authorize({ ...request, url: new URL('http://127.0.0.1/mcp') }, 'anonymous'), undefined)
    assert.equal(authorize({ ...request, headers: { ...request.headers, origin: 'http://other.example' } }, 'anonymous'), undefined)
    assert.equal(authorize(request, 'required'), undefined)
    passed('webserver/authorize pre-admits only the allowlisted config Origin; every other request keeps the normal fence')
  } finally {
    await h.close()
  }
}

// --- the Host version is not this plugin's version ---------------------------
{
  const dir = await mkdtemp(join(tmpdir(), 'dsh-host-version-'))
  try {
    const fromGraph = { get: (name) => (name === 'clientModules'
      ? { graph: () => ({ release: { version: '0.3.0-rc.2' }, entries: [] }) }
      : undefined) }
    assert.equal(readHostVersion(fromGraph), '0.3.0-rc.2')

    const anchor = join(dir, 'package.json')
    await writeFile(anchor, JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.2' }))
    const fromProfile = { get: (name) => (name === 'clientModules'
      ? { graph: () => { throw new Error('graph is not composed yet') } }
      : name === 'profileContext' ? { installAnchor: anchor } : undefined) }
    assert.equal(readHostVersion(fromProfile), '0.2.2-rc.2')

    assert.equal(readHostVersion({ get: () => undefined }), undefined, 'an unknown Host version is absence, never the plugin version')
    passed('the Host version is read from the client graph release or the profile install anchor, never guessed')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// --- an unknown Host release stays null, never the plugin version -----------
{
  const h = await createPluginHarness({
    label: 'dsh-030-host-version-unknown',
    extraServices: { clientModules: { clientPath: () => undefined, graph: () => ({ entries: [] }) } },
  })
  try {
    const status = await h.call('dsh_status', {})
    const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
    assert.equal(status.dshVersion, null)
    assert.equal(status.version, manifest.version)
    assert.equal((await (await fetch(h.configUrl)).json()).dshVersion, null)
    passed('an unknown Host release reports dshVersion: null while version stays the plugin manifest version')
  } finally {
    await h.close()
  }
}

// --- SessionController.list(request, signal) ---------------------------------
{
  const h = await createPluginHarness({ label: 'dsh-030-list-signature' })
  try {
    await h.call('dsh_list_sessions', { limit: 1 })
    const calls = h.controllerListCalls()
    assert.ok(calls.length > 0)
    assert.deepEqual(calls.at(-1).request, {}, 'the request object is the first argument')
    assert.equal(calls.at(-1).signal, true, 'the cancellation signal is the second argument')
    passed('dsh_list_sessions calls SessionController.list({}, signal) in the 0.3 argument order')
  } finally {
    await h.close()
  }
}

console.log(checks.length + ' DSH 0.3.0-rc.2 contract checks passed')
for (const name of checks) console.log('ok - ' + name)
