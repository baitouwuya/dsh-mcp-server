#!/usr/bin/env node
/**
 * The stdio bridge against a stub endpoint: every reply form, and the endpoint
 * file being re-read between calls.
 *
 * The bridge is what a stdio-only harness (Claude Code, Codex, Cursor) launches,
 * so it has to understand the event-stream the route now uses for a slow call —
 * a harness that only forwarded `application/json` would fail every long
 * `dsh_wait_session` with a parse error instead. It also has to re-read the
 * endpoint file: the Harness picks its port at boot, so a cached URL points at
 * the previous instance after a restart.
 *
 * No Harness is needed here: a local stub server stands in for the endpoint.
 */
import { spawn } from 'node:child_process'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const bridge = join(import.meta.dirname, '..', 'bin', 'dsh-mcp-stdio.mjs')
const checks = []

/**
 * Start one stub endpoint.
 *
 * @param marker - value echoed back in `result.marker`, identifying this stub.
 * @param form - `json` for a plain body, `sse` for the streaming reply form,
 *   `padded` for the keep-alive JSON form of `slowReply: 'json'`, `sse-empty`
 *   for a stream that closes without a message, `sse-drop` for a stream whose
 *   connection breaks right after its message, `sse-twice` for a stream that
 *   repeats its message, `sse-broken` for a stream whose only message is not JSON,
 *   `sse-stray` for a stream that carries another call's answer and a bare `null`
 *   ahead of the right one, `sse-deep` for an answer nested too deep to be printed.
 */
async function stub(marker, form) {
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      const message = JSON.parse(body)
      const payload = { jsonrpc: '2.0', id: message.id ?? null, result: { marker, method: message.method } }
      if (form === 'sse-empty') {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store' })
        res.write(': open\n\n')
        setTimeout(() => res.end(': keep-alive\n\n'), 40)
        return
      }
      if (form === 'sse-stray') {
        const stray = { jsonrpc: '2.0', id: (message.id ?? 0) + 1000, result: { marker: 'WRONG' } }
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store' })
        res.end(`: open\n\nevent: message\ndata: ${JSON.stringify(stray)}\n\nevent: message\ndata: null\n\nevent: message\ndata: ${JSON.stringify(payload)}\n\n`)
        return
      }
      if (form === 'sse-deep') {
        const depth = 20_000
        const deep = `{"jsonrpc":"2.0","id":${JSON.stringify(message.id ?? null)},"result":${'{"a":'.repeat(depth)}1${'}'.repeat(depth)}}`
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store' })
        res.end(`: open\n\nevent: message\ndata: ${deep}\n\n`)
        return
      }
      if (form === 'sse-twice') {
        const event = `event: message\ndata: ${JSON.stringify(payload)}\n\n`
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store' })
        res.end(`: open\n\n${event}${event}`)
        return
      }
      if (form === 'sse-broken') {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store' })
        res.end(': open\n\nevent: message\ndata: {"jsonrpc":"2.0","id":\n\n')
        return
      }
      if (form === 'sse-drop') {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store' })
        res.write(`: open\n\nevent: message\ndata: ${JSON.stringify(payload)}\n\n`)
        setTimeout(() => res.socket.destroy(), 40)
        return
      }
      if (form === 'sse') {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store' })
        res.write(': open\n\n')
        setTimeout(() => {
          res.write(`: keep-alive\n\nevent: message\ndata: ${JSON.stringify(payload)}\n\n`)
          res.end()
        }, 40)
        return
      }
      if (form === 'padded') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.write(' ')
        setTimeout(() => {
          res.write(' ')
          res.end(JSON.stringify(payload))
        }, 40)
        return
      }
      const encoded = Buffer.from(JSON.stringify(payload), 'utf8')
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(encoded.length) })
      res.end(encoded)
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, url: `http://127.0.0.1:${server.address().port}/mcp` }
}

const dir = await mkdtemp(join(tmpdir(), 'dsh-bridge-'))
const endpointFile = join(dir, 'endpoint.json')
const jsonA = await stub('A', 'json')
const jsonB = await stub('B', 'json')
const sse = await stub('SSE', 'sse')
const padded = await stub('PADDED', 'padded')
const sseEmpty = await stub('EMPTY', 'sse-empty')
const sseDrop = await stub('DROP', 'sse-drop')
const sseTwice = await stub('TWICE', 'sse-twice')
const sseBroken = await stub('BROKEN', 'sse-broken')
const sseStray = await stub('STRAY', 'sse-stray')
const sseDeep = await stub('DEEP', 'sse-deep')

const env = { ...process.env }
delete env.DSH_MCP_URL
delete env.DSH_MCP_TOKEN
delete env.DSH_MCP_TIMEOUT_MS

const child = spawn(process.execPath, [bridge, '--endpoint-file', endpointFile], { stdio: ['pipe', 'pipe', 'pipe'], env })
const responses = new Map()
let stdout = ''
let stderr = ''
child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })

/** Write the endpoint the bridge should dial. */
async function pointAt(url) {
  await writeFile(endpointFile, JSON.stringify({ url, token: 'stub-token', version: '0.0.0' }), 'utf8')
}

/** Request one id and wait for the bridge to print its response line. */
async function request(id) {
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/list', params: {} }) + '\n')
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    for (const line of stdout.split('\n')) {
      if (!line.trim()) continue
      let message
      try { message = JSON.parse(line) } catch { continue }
      if (message.id === id) return message
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`timed out waiting for response ${id}; stderr=${stderr}`)
}

/** How many lines the bridge has printed for one id so far. */
function printedFor(id) {
  let count = 0
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue
    try { if (JSON.parse(line).id === id) count += 1 } catch { /* not a message */ }
  }
  return count
}

try {
  await pointAt(jsonA.url)
  const first = await request(1)
  assert.equal(first.result.marker, 'A')
  checks.push('the bridge forwards a plain application/json reply')

  await pointAt(jsonB.url)
  const second = await request(2)
  assert.equal(second.result.marker, 'B')
  checks.push('a rewritten endpoint file is re-read on the next request')

  await pointAt(sse.url)
  const third = await request(3)
  assert.equal(third.result.marker, 'SSE')
  checks.push('an event-stream reply is parsed and forwarded as one message')

  await pointAt(padded.url)
  const fourth = await request(4)
  assert.equal(fourth.result.marker, 'PADDED')
  checks.push('a keep-alive JSON reply is forwarded as one message')

  await pointAt(sseEmpty.url)
  const fifth = await request(5)
  assert.equal(fifth.error.code, -32000)
  assert.match(fifth.error.message, /ended without a response/)
  checks.push('an event stream that closes without a message is answered with an error, not silence')

  await pointAt(sseDrop.url)
  const sixth = await request(6)
  assert.equal(sixth.result.marker, 'DROP')
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(printedFor(6), 1, 'a broken connection after the reply must not add a second message')
  checks.push('a connection that breaks after the reply does not produce a second message')

  await pointAt(sseTwice.url)
  const seventh = await request(7)
  assert.equal(seventh.result.marker, 'TWICE')
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(printedFor(7), 1, 'a repeated reply must be forwarded once')
  checks.push('a stream that repeats its reply is forwarded as one message')

  await pointAt(sseBroken.url)
  const eighth = await request(8)
  assert.equal(eighth.error.code, -32000)
  assert.match(eighth.error.message, /ended without a response/)
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(printedFor(8), 1)
  checks.push('a stream whose only message is not JSON is answered with one error')

  await pointAt(sseStray.url)
  const ninth = await request(9)
  assert.equal(ninth.result.marker, 'STRAY', 'the answer that carries this id is the one forwarded')
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(printedFor(9), 1)
  assert.equal(printedFor(1009), 0, 'an answer to some other id is not passed on')
  checks.push('another call\'s answer or a bare null ahead of the reply does not displace it')

  await pointAt(sseDeep.url)
  await request(10)
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(printedFor(10), 1, 'an answer that cannot be printed is replaced by one error, not by silence')
  checks.push('an answer nested too deep to print still gets exactly one message')
} finally {
  child.stdin.end()
  child.kill('SIGKILL')
  for (const { server } of [jsonA, jsonB, sse, padded, sseEmpty, sseDrop, sseTwice, sseBroken, sseStray, sseDeep]) server.close()
  await rm(dir, { recursive: true, force: true })
}

for (const check of checks) console.log(`ok - ${check}`)
console.log(`\n${checks.length} stdio stream checks passed`)
