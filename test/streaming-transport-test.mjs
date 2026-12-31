#!/usr/bin/env node
/**
 * The reply forms of the HTTP route.
 *
 * A fast call still answers with a single `application/json` body, byte for
 * byte as before. A call that outlives the grace window answers as an event
 * stream instead: status line and headers immediately, keep-alive comments
 * while the tool runs, then the JSON-RPC response as the closing `message`
 * event. That is what keeps a long `dsh_wait_session` from being killed by a
 * client's own headers timeout — the failure mode is silent, because a held
 * JSON reply sends no bytes at all until the tool returns.
 *
 * `slowReply: 'json'` is the same early opening for a caller that cannot parse
 * an event stream - the stdio bridge of 1.0.0 and 1.0.1 advertises
 * `text/event-stream` and then feeds the body to `JSON.parse` - so its slow reply
 * stays `application/json`, kept alive by whitespace ahead of the JSON value.
 *
 * The route is exercised directly, without a Harness: a stub gateway stands in
 * for the MCP method table.
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'

import { createMcpHttpHandler } from '../lib/http-route.js'

const checks = []

/** A stub gateway whose single method sleeps, then answers. */
function gateway(handler) {
  return { handle: handler }
}

/** Mount the real route on a throwaway listener. */
async function serve(handler, extra = {}) {
  const server = createServer(createMcpHttpHandler({
    gateway: handler,
    authorize: () => ({ ok: true }),
    streamAfterMs: 60,
    keepAliveMs: 25,
    ...extra,
  }))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, url: `http://127.0.0.1:${server.address().port}/mcp` }
}

/** POST one JSON-RPC request and return the raw response. */
async function post(url, message, accept = 'application/json, text/event-stream', signal) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept },
    body: JSON.stringify(message),
    signal,
  })
  return { response, body: await response.text() }
}

/** The JSON payload carried by an SSE body's last `message` event. */
function streamedPayload(body) {
  const events = body.split('\n\n').filter((chunk) => chunk.trim())
  const messages = events.filter((chunk) => chunk.startsWith('event: message'))
  assert.equal(messages.length, 1, `expected exactly one message event in: ${body}`)
  const data = messages[0].split('\n').filter((line) => line.startsWith('data:'))
  assert.equal(data.length, 1, 'the message event must carry one data line')
  return JSON.parse(data[0].slice('data:'.length).trim())
}

const fast = await serve(gateway(async (message) => ({ jsonrpc: '2.0', id: message.id, result: { fast: true } })))
try {
  const { response, body } = await post(fast.url, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'x', arguments: {} } })
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /^application\/json/)
  assert.deepEqual(JSON.parse(body), { jsonrpc: '2.0', id: 1, result: { fast: true } })
  checks.push('a fast call keeps the plain application/json reply')
} finally {
  fast.server.close()
}

const slow = await serve(gateway(async (message) => {
  await new Promise((resolve) => setTimeout(resolve, 150))
  return { jsonrpc: '2.0', id: message.id, result: { slow: true } }
}))
try {
  const { response, body } = await post(slow.url, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'x', arguments: {} } })
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /^text\/event-stream/)
  assert.ok(body.startsWith(': open\n\n'), 'the stream opens with a comment so the headers are already on the wire')
  assert.ok(body.includes(': keep-alive\n\n'), 'the stream keeps the connection busy while the tool runs')
  assert.deepEqual(streamedPayload(body), { jsonrpc: '2.0', id: 2, result: { slow: true } })
  checks.push('a slow call streams: open comment, keep-alives, then the response event')

  const jsonOnly = await post(slow.url, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'x', arguments: {} } }, 'application/json')
  assert.match(jsonOnly.response.headers.get('content-type'), /^application\/json/)
  assert.deepEqual(JSON.parse(jsonOnly.body), { jsonrpc: '2.0', id: 3, result: { slow: true } })
  checks.push('a client that only accepts JSON is never streamed to')
} finally {
  slow.server.close()
}

const failing = await serve(gateway(async () => {
  await new Promise((resolve) => setTimeout(resolve, 150))
  throw new Error('stub failure')
}))
try {
  const { body } = await post(failing.url, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'x', arguments: {} } })
  const payload = streamedPayload(body)
  assert.equal(payload.id, 4)
  assert.equal(payload.error.code, -32603)
  assert.match(payload.error.message, /stub failure/)
  checks.push('a slow failure closes the stream with a JSON-RPC error event')
} finally {
  failing.server.close()
}

const resilient = await serve(gateway(async (message) => {
  await new Promise((resolve) => setTimeout(resolve, 150))
  return { jsonrpc: '2.0', id: message.id, result: { done: true } }
}))
try {
  await assert.rejects(post(resilient.url, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'x', arguments: {} } }, 'application/json, text/event-stream', AbortSignal.timeout(100)))
  const { body } = await post(resilient.url, { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'x', arguments: {} } }, 'application/json')
  assert.equal(JSON.parse(body).result.done, true)
  checks.push('a caller that hangs up mid-stream leaves the route healthy')
} finally {
  resilient.server.close()
}

/**
 * What the stdio bridge of 1.0.0 / 1.0.1 does with a reply: it asks for both
 * forms and parses the whole body as JSON, whatever the content type says.
 */
async function legacyBridgeRead(url, message) {
  const { body } = await post(url, message)
  return JSON.parse(body)
}

const slowGateway = () => gateway(async (message) => {
  await new Promise((resolve) => setTimeout(resolve, 150))
  return { jsonrpc: '2.0', id: message.id, result: { slow: true } }
})

const hazard = await serve(slowGateway())
try {
  await assert.rejects(
    legacyBridgeRead(hazard.url, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'x', arguments: {} } }),
    SyntaxError,
    'a 1.0.0 bridge cannot read the event stream it asked for',
  )
  checks.push('the default form is unreadable for a bridge that only parses JSON (the upgrade hazard)')
} finally {
  hazard.server.close()
}

const padded = await serve(slowGateway(), { slowReply: 'json' })
try {
  const { response, body } = await post(padded.url, { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'x', arguments: {} } })
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /^application\/json/)
  assert.equal(response.headers.get('content-length'), null, 'an early-opened reply cannot announce its length')
  const lead = body.length - body.trimStart().length
  assert.ok(lead >= 2, `expected the opening byte and at least one keep-alive ahead of the value, got ${lead}`)
  assert.match(body.slice(0, lead), /^ +$/, 'the keep-alive is JSON whitespace only')
  assert.deepEqual(JSON.parse(body), { jsonrpc: '2.0', id: 8, result: { slow: true } })
  checks.push('slowReply json: a slow call stays application/json, kept alive by whitespace ahead of the value')

  assert.deepEqual(
    await legacyBridgeRead(padded.url, { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'x', arguments: {} } }),
    { jsonrpc: '2.0', id: 9, result: { slow: true } },
  )
  checks.push('slowReply json: a bridge that only parses JSON reads the slow reply')

  const jsonOnly = await post(padded.url, { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'x', arguments: {} } }, 'application/json')
  assert.match(jsonOnly.response.headers.get('content-type'), /^application\/json/)
  assert.equal(jsonOnly.response.headers.get('content-length'), null)
  assert.deepEqual(JSON.parse(jsonOnly.body), { jsonrpc: '2.0', id: 10, result: { slow: true } })
  checks.push('slowReply json: a client that only accepts JSON is kept alive too')
} finally {
  padded.server.close()
}

const paddedFast = await serve(gateway(async (message) => ({ jsonrpc: '2.0', id: message.id, result: { fast: true } })), { slowReply: 'json' })
try {
  const { response, body } = await post(paddedFast.url, { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'x', arguments: {} } })
  assert.match(response.headers.get('content-type'), /^application\/json/)
  assert.equal(body, JSON.stringify({ jsonrpc: '2.0', id: 11, result: { fast: true } }))
  assert.equal(response.headers.get('content-length'), String(Buffer.byteLength(body)))
  checks.push('slowReply json: a fast call keeps the plain body, byte for byte')
} finally {
  paddedFast.server.close()
}

const paddedFailing = await serve(gateway(async () => {
  await new Promise((resolve) => setTimeout(resolve, 150))
  throw new Error('stub failure')
}), { slowReply: 'json' })
try {
  const { response, body } = await post(paddedFailing.url, { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'x', arguments: {} } })
  assert.match(response.headers.get('content-type'), /^application\/json/)
  const payload = JSON.parse(body)
  assert.equal(payload.id, 12)
  assert.equal(payload.error.code, -32603)
  assert.match(payload.error.message, /stub failure/)
  checks.push('slowReply json: a slow failure closes with a JSON-RPC error body')
} finally {
  paddedFailing.server.close()
}

const paddedResilient = await serve(slowGateway(), { slowReply: 'json' })
try {
  await assert.rejects(post(paddedResilient.url, { jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'x', arguments: {} } }, 'application/json', AbortSignal.timeout(100)))
  const { body } = await post(paddedResilient.url, { jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'x', arguments: {} } })
  assert.equal(JSON.parse(body).result.slow, true)
  checks.push('slowReply json: a caller that hangs up mid-reply leaves the route healthy')
} finally {
  paddedResilient.server.close()
}

for (const [label, extra] of [['streamAfterMs 0', { streamAfterMs: 0 }], ['streamAfterMs 0 with slowReply json', { streamAfterMs: 0, slowReply: 'json' }]]) {
  const held = await serve(slowGateway(), extra)
  try {
    const { response, body } = await post(held.url, { jsonrpc: '2.0', id: 15, method: 'tools/call', params: { name: 'x', arguments: {} } })
    assert.match(response.headers.get('content-type'), /^application\/json/)
    assert.equal(body, JSON.stringify({ jsonrpc: '2.0', id: 15, result: { slow: true } }))
    assert.equal(response.headers.get('content-length'), String(Buffer.byteLength(body)))
    checks.push(`${label}: a slow reply is never opened early`)
  } finally {
    held.server.close()
  }
}

const unknownForm = await serve(slowGateway(), { slowReply: 'no-such-form' })
try {
  const { response, body } = await post(unknownForm.url, { jsonrpc: '2.0', id: 16, method: 'tools/call', params: { name: 'x', arguments: {} } })
  assert.match(response.headers.get('content-type'), /^text\/event-stream/)
  assert.deepEqual(streamedPayload(body), { jsonrpc: '2.0', id: 16, result: { slow: true } })
  checks.push('an unknown slowReply value falls back to the event stream')
} finally {
  unknownForm.server.close()
}

for (const check of checks) console.log(`ok - ${check}`)
console.log(`\n${checks.length} streaming transport checks passed`)
