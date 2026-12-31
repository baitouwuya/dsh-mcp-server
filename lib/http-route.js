/**
 * Node HTTP binding for the MCP Streamable HTTP transport.
 *
 * DSH's `ctx.webServer` hands a route raw Node `IncomingMessage` /
 * `ServerResponse` objects, so this module implements the transport directly:
 * one JSON-RPC message per `POST`, `405` for the optional `GET`/`DELETE`
 * session channels this server does not use, and `202` for notifications.
 *
 * A reply normally goes out as one `application/json` body. That form has a
 * failure mode for the tools that block: while `dsh_wait_session` — or a
 * `dsh_run_prompt` waiting for its turn — is running, nothing is written: no
 * status line, no headers, no bytes, until the tool finishes. Clients built on
 * undici (Node's `fetch`, hence the stdio bridge, Claude Code, Codex, and the
 * official SDK's default dispatcher) abandon a request whose response headers
 * have not arrived within `headersTimeout`, 300 s by default, and surface it as
 * `fetch failed`. A wait longer than that ceiling then reads as a dropped
 * connection, while `dsh_read_session` — answering in milliseconds — keeps
 * working.
 *
 * So a caller that advertises `text/event-stream` gets the specification's
 * other reply form once the call turns out to be slow: status line and headers
 * immediately, an SSE comment as a keep-alive every few seconds, and the
 * JSON-RPC response as the closing `message` event. Fast calls keep the plain
 * JSON body byte for byte, and a client that only sent `Accept:
 * application/json` never sees a stream at all.
 *
 * That form needs a client that really parses an event stream. The stdio bridge
 * shipped in 1.0.0 and 1.0.1 advertises `text/event-stream` and then hands the
 * body to `JSON.parse`, so a bridge process that is still running after the
 * plugin was upgraded fails every call longer than `streamAfterMs` with a parse
 * error. `slowReply: 'json'` keeps such callers working: the slow reply stays
 * `application/json`, its headers still go out at once, and the keep-alive is
 * JSON whitespace written ahead of the one JSON value - insignificant to every
 * JSON parser, enough to keep a headers or body timeout from firing.
 *
 * @module dsh-mcp-server/http-route
 */

import { ERROR_CODES, failure, isJsonRpcMessage, McpError } from './protocol.js'

/** Default request body ceiling: MCP arguments plus prompt text stay far below this. */
export const DEFAULT_MAX_BODY_BYTES = 8 * 1024 * 1024

/** How long one call may take before its reply switches from a JSON body to SSE. */
export const DEFAULT_STREAM_AFTER_MS = 10_000

/** Interval between keep-alives once a slow reply has been opened. */
export const DEFAULT_KEEPALIVE_MS = 15_000

/**
 * Forms a reply may take once it outlives `streamAfterMs`.
 *
 * - `event-stream`: the specification's streaming form, for callers whose
 *   `Accept` names `text/event-stream`; others get a held JSON body.
 * - `json`: one `application/json` body for every caller, kept alive by JSON
 *   whitespace ahead of the value. Readable by clients that cannot parse SSE.
 */
export const SLOW_REPLY_FORMS = Object.freeze(['event-stream', 'json'])

/** The slow-reply form used when none is configured. */
export const DEFAULT_SLOW_REPLY = 'event-stream'

/** The keep-alive of the `json` slow-reply form: whitespace is legal before a JSON value. */
const JSON_KEEPALIVE = ' '

/** The longest delay a Node timer accepts; a longer one silently becomes 1 ms. */
const MAX_TIMER_MS = 2_147_483_647

/**
 * Read and parse a JSON request body.
 *
 * @param req - Node request stream.
 * @param maxBytes - hard ceiling; exceeding it rejects the request.
 * @returns the parsed JSON value.
 */
async function readJsonBody(req, maxBytes) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > maxBytes) {
      const error = new Error(`Request body exceeds ${maxBytes} bytes.`)
      error.code = 'BODY_TOO_LARGE'
      throw error
    }
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (!text.trim()) return undefined
  return JSON.parse(text)
}

/** Write a JSON response with the headers this transport relies on. */
function sendJson(res, status, payload, extraHeaders = {}) {
  sendJsonText(res, status, JSON.stringify(payload), extraHeaders)
}

/** Write already serialized JSON as a response with the headers this transport relies on. */
function sendJsonText(res, status, text, extraHeaders = {}) {
  const body = Buffer.from(text, 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
    ...extraHeaders,
  })
  res.end(body)
}

/** True when the client accepts an event-streamed reply: the spec's streaming form. */
function acceptsEventStream(req) {
  return String(req.headers.accept ?? '').toLowerCase().includes('text/event-stream')
}

/** Close a streaming reply with the serialized JSON-RPC response as its one `message` event. */
function sendStreamMessage(res, text) {
  // JSON.stringify never emits a raw newline, so one `data:` line is the whole event.
  res.write(`event: message\ndata: ${text}\n\n`)
  res.end()
}

/** Describe any value for diagnostics without assuming it is an Error, or even printable. */
function errorText(error) {
  try {
    return error instanceof Error ? error.message : String(error)
  } catch {
    return 'an error that cannot be described'
  }
}

/** The JSON text of a payload, or `undefined` for a value JSON cannot carry. */
function jsonText(payload) {
  try {
    const text = JSON.stringify(payload)
    return typeof text === 'string' ? text : undefined
  } catch {
    return undefined
  }
}

/**
 * Build the MCP route handler.
 *
 * @param options - gateway, authorization, and limits.
 * @param options.gateway - the {@link import('./protocol.js').McpGateway} to dispatch into.
 * @param options.authorize - `(req, url) => { ok: true, peer? } | { ok: false, status, message? }`.
 * @param options.identify - `({ headers, message, peer }) => caller`; attribution only, never a gate.
 * @param options.logger - `(level, message, detail?) => void`.
 * @param options.maxBodyBytes - request body ceiling.
 * @param options.path - route path, used only in diagnostics.
 * @param options.streamAfterMs - how long a call may take before its reply is opened early;
 *   `0` (or a non-finite value) never opens it early, so a slow reply is one held JSON body.
 * @param options.keepAliveMs - interval between keep-alives while an opened reply is pending;
 *   anything but a positive finite number is the default.
 * @param options.slowReply - one of {@link SLOW_REPLY_FORMS}; anything else is the default.
 * @returns a Node request handler.
 */
export function createMcpHttpHandler(options) {
  const {
    gateway,
    authorize,
    identify,
    logger = () => {},
    maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
    path = '/mcp',
    streamAfterMs = DEFAULT_STREAM_AFTER_MS,
    keepAliveMs = DEFAULT_KEEPALIVE_MS,
    slowReply = DEFAULT_SLOW_REPLY,
  } = options
  const slowReplyForm = SLOW_REPLY_FORMS.includes(slowReply) ? slowReply : DEFAULT_SLOW_REPLY
  const opensEarly = Number.isFinite(streamAfterMs) && streamAfterMs > 0
  const opensAfter = opensEarly ? Math.min(streamAfterMs, MAX_TIMER_MS) : 0
  // An interval that is not a positive number, or one a timer cannot hold, would
  // make the keep-alive fire without pause.
  const keepAliveEvery = Number.isFinite(keepAliveMs) && keepAliveMs > 0
    ? Math.min(keepAliveMs, MAX_TIMER_MS)
    : DEFAULT_KEEPALIVE_MS

  return async function handleMcpRequest(req, res) {
    const method = (req.method ?? 'GET').toUpperCase()
    const requestUrl = new URL(req.url ?? path, 'http://localhost')

    if (method === 'OPTIONS') {
      res.writeHead(204, { allow: 'POST, OPTIONS' })
      res.end()
      return
    }
    if (method !== 'POST') {
      // This server keeps no per-client state, so it owns no GET event stream
      // and no DELETE session: advertise that precisely instead of hanging.
      res.writeHead(405, { allow: 'POST, OPTIONS', 'content-type': 'text/plain; charset=utf-8' })
      res.end('Method Not Allowed: this MCP endpoint accepts POST only.\n')
      return
    }

    const decision = authorize(req, requestUrl)
    if (!decision.ok) {
      logger('warn', 'rejected request', { status: decision.status, reason: decision.message })
      res.writeHead(decision.status, {
        'content-type': 'text/plain; charset=utf-8',
        ...(decision.status === 401 ? { 'www-authenticate': 'Bearer realm="dsh-mcp"' } : {}),
      })
      res.end(decision.message ?? 'Unauthorized\n')
      return
    }

    let parsed
    try {
      parsed = await readJsonBody(req, maxBodyBytes)
    } catch (error) {
      const tooLarge = error?.code === 'BODY_TOO_LARGE'
      logger('warn', 'bad request body', { error: errorText(error) })
      sendJson(res, tooLarge ? 413 : 400, failure(null, new McpError(
        ERROR_CODES.parseError,
        tooLarge ? error.message : 'Request body is not valid JSON.',
      )))
      return
    }

    if (Array.isArray(parsed)) {
      // JSON-RPC batching was removed from MCP; refuse it explicitly.
      sendJson(res, 400, failure(null, new McpError(
        ERROR_CODES.invalidRequest,
        'JSON-RPC batches are not supported by this MCP endpoint.',
      )))
      return
    }
    if (!isJsonRpcMessage(parsed)) {
      sendJson(res, 400, failure(parsed?.id ?? null, new McpError(
        ERROR_CODES.invalidRequest,
        'Expected a JSON-RPC request object.',
      )))
      return
    }

    const controller = new AbortController()
    const abort = () => controller.abort()
    req.on('aborted', abort)
    res.on('close', () => {
      if (!res.writableEnded) abort()
    })
    // A caller that hangs up mid-reply is a disconnect, not a server fault.
    res.on('error', (error) => logger('debug', 'response stream error', { error: errorText(error) }))

    // Attribution, not authorization: `authorize` already admitted this request,
    // and a client may name itself freely. A failure here never fails the call.
    let caller
    if (typeof identify === 'function') {
      try {
        caller = identify({ headers: req.headers, message: parsed, peer: decision.peer })
      } catch (error) {
        logger('debug', 'caller identification failed', { error: errorText(error) })
      }
    }

    const context = { signal: controller.signal, peer: decision.peer, path, ...(caller === undefined ? {} : { caller }) }
    const isNotification = parsed.id === undefined || parsed.id === null
    if (isNotification) {
      // Notifications have no reply; dispatch, then acknowledge with 202.
      gateway.handle(parsed, context).catch((error) => {
        logger('warn', 'notification failed', { error: errorText(error) })
      }).finally(() => {
        if (!res.writableEnded) {
          res.writeHead(202)
          res.end()
        }
      })
      return
    }

    // A slow call is opened early the moment it outlives `streamAfterMs`, so
    // headers and keep-alives reach the client while the tool is still working.
    // `json` serves every caller that way; `event-stream` only those that asked.
    const earlyForm = !opensEarly
      ? undefined
      : slowReplyForm === 'json' ? 'json' : (acceptsEventStream(req) ? 'event-stream' : undefined)
    let streaming = false
    let keepAlive
    const stopKeepAlive = () => {
      if (keepAlive === undefined) return
      clearInterval(keepAlive)
      keepAlive = undefined
    }
    const openStream = () => {
      if (streaming || res.writableEnded || res.destroyed) return
      streaming = true
      const asJson = earlyForm === 'json'
      res.writeHead(200, {
        'content-type': asJson ? 'application/json; charset=utf-8' : 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      })
      // Send something now: from here the connection is never idle for longer
      // than `keepAliveMs`, so a headers or body timeout cannot fire mid-wait.
      res.write(asJson ? JSON_KEEPALIVE : ': open\n\n')
      keepAlive = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
          stopKeepAlive()
          return
        }
        res.write(asJson ? JSON_KEEPALIVE : ': keep-alive\n\n')
      }, keepAliveEvery)
      keepAlive.unref?.()
      logger('debug', asJson ? 'reply opened early as keep-alive JSON' : 'reply switched to an event stream', { method: parsed.method, afterMs: streamAfterMs })
    }
    const slowTimer = earlyForm !== undefined ? setTimeout(openStream, opensAfter) : undefined
    slowTimer?.unref?.()
    // A caller that has gone away needs neither an early opening nor keep-alives:
    // stop both at once rather than on the interval's next turn.
    res.on('close', () => {
      if (slowTimer !== undefined) clearTimeout(slowTimer)
      stopKeepAlive()
    })

    let response
    try {
      response = await gateway.handle(parsed, context)
    } catch (error) {
      try {
        response = failure(parsed.id, error)
      } catch (describeError) {
        // A thrown value that cannot even be described gets the generic failure below.
        logger('debug', 'failure could not be described', { error: errorText(describeError) })
      }
    } finally {
      // Whatever happened, nothing may keep writing keep-alives into this reply.
      if (slowTimer !== undefined) clearTimeout(slowTimer)
      stopKeepAlive()
    }

    const payload = response ?? failure(parsed.id, new McpError(
      ERROR_CODES.internalError,
      'No response was produced.',
    ))
    // A value JSON cannot carry (a BigInt, a cycle, a toJSON that yields nothing)
    // is only discovered here. The caller still gets a JSON-RPC answer for its id,
    // in whichever form its reply has taken.
    const text = jsonText(payload) ?? JSON.stringify(failure(parsed.id, new McpError(
      ERROR_CODES.internalError,
      'The response could not be serialized.',
    )))
    if (streaming) {
      if (!res.writableEnded && !res.destroyed) {
        try {
          // The keep-alive JSON form closes with the value its whitespace led up to.
          if (earlyForm === 'json') res.end(text)
          else sendStreamMessage(res, text)
        } catch (error) {
          // An opened reply must not be left hanging: without its closing value the
          // caller cannot tell a failed close from a tool that is still running.
          res.destroy()
          logger('debug', 'stream close failed', { error: errorText(error) })
        }
      }
      return
    }
    if (!res.writableEnded && !res.destroyed) sendJsonText(res, 200, text)
  }
}
