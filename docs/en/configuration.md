# Configuration

> Part of [DSH MCP Server](../../README.en.md) · [Docs index](../README.md)

Every switch on the Plugins page, and every field the bundle row accepts.

## The plugin's own settings page

The panel sits on the bundle's **own page** on the Web **Plugins** page, directly under the package title
and above its component rows (the page shows it because the bundle registers a `plugins.bundle.config`
entry keyed by its package name). It also remains the bundle row's **Configure** page, so either entry
reaches the same switches. It carries every switch this plugin has, so none of them needs a YAML edit:

| Control | Writes |
|---|---|
| On/off | `exposeToDsh` |
| Surface: on demand / all at once | `exposeToDshMode` |
| Sidebar projects: join / may create | `groupSessions`, `createGroups` |
| Delivery while busy: follow the setting / queue / steer | `busyMode` (with the value the setting currently resolves to) |
| Answer approvals: on / off | `answerApprovals` |
| Answer user questions: on / off | `answerQuestions` |
| Task-start progress sync: on / off | `syncOnStart` on the `dsh-work-sync` row |

Each control saves through the profile configuration editor and reloads this plugin's row, exactly as a
hand edit would. The panel mirrors the Harness's own settings section: a bold section title with a short summary
(version, published and registered counts), then one row per setting — a 14px title over a 12px description on
the left, the control on the right, and a `.5px` hairline between rows.

The controls are the Harness's own UI primitives, not re-implementations: `Switch`, `SegmentedControl`,
`Pill` and `Button` come from `@deepseek-ai/dsh-client-ui-primitives`, which the client module loader exposes
as a platform seed. The toggles are therefore DSH's capsule switches at DSH's size, and the segmented choices are
DSH's segmented control; they track the theme by construction.

The route is loopback-only **and** browser-hardened: a request carrying a foreign `Origin`/`Sec-Fetch-Site`
is refused through DSH's own connection fence, the body must be `application/json`, unknown fields are
rejected, and an oversized body gets a `413` rather than a reset socket. A local tool that sends no
`Origin` can still POST JSON.

On DSH 0.3.0-rc.2 every WebServer route is admitted through its `auth` rule before its handler and
defaults to `required`. Both routes this plugin registers declare `auth: 'anonymous'` and keep their own
checks: the bearer token for `/mcp`, and the loopback plus Host/Origin and credential fence for the
configuration route through `connection.admit`. Connection's source checks still apply to anonymous
routes, and an `allowedConfigOrigins` entry is pre-admitted through `webserver/authorize` so the
handler can align the Origin before it checks the credential.

## Bundle row fields

The bundle row in `cordis.patch.yml` accepts (all optional). `preset` fills only the fields the row
leaves unset; an explicit field always wins:


| Field | Default | Meaning |
|---|---|---|
| `preset` | `delegate` | Named defaults: `delegate` (full delegation), `strict` (each caller sees only its own sessions; busy prompts queue), `observer` (no local tool surface, no sidebar changes, no decision answering). |
| `path` | `/mcp` | Route path on the Harness web server. |
| `token` | generated | Fixed bearer token; set this so external configs stay stable across restarts. |
| `url` | `$DSH_WEB_URL` or `http://127.0.0.1:19387` | Advertised base URL written to the endpoint file. |
| `endpointFile` | `$DSH_HOME/mcp/dsh-mcp-endpoint.json` | Where connection details are published. |
| `writeEndpointFile` | `true` | Publish the endpoint file at all. |
| `allowConnectionAuth` | `true` | Also accept requests admitted by `ctx.connection.admit` (DSH 0.2.2-rc.*: `connection.requestRejection`). |
| `defaultCwd` | Harness default | Working directory for sessions started without `cwd`. |
| `defaultModel` | Harness default model | `{ provider, model, reasoningEffort? }` for **newly started** sessions without an explicit `model`. A continued session keeps the model it already runs. |
| `turnTimeoutMs` | `1800000` | Default wait ceiling for a tool call that waits for a turn. Reaching it stops the wait, never the turn. |
| `maxConcurrentTurns` | `8` | Concurrent waited turns before new calls queue. `dsh_wait_session` starts no turn and takes no slot. |
| `answerUserRequests` | `false` | Legacy umbrella: when set, it becomes the default for both `answerApprovals` and `answerQuestions`; explicit per-kind values win. |
| `answerApprovals` | follows `answerUserRequests` | Become one of the answerers for **approvals**, so `dsh_answer_request({ decision })` can settle the one-shot permission decision; the GUI card stays in the race. An internal caller may only settle one while it already holds `danger-full-access`. |
| `answerQuestions` | follows `answerUserRequests` | Become one of the answerers for **user questions** (`ask_user_question`), so `dsh_answer_request({ answers })` can answer them. Questions carry no privilege, so an internal caller may always answer. |
| `answerOwnedSessionsOnly` | `true` | With answering on, only sessions an MCP caller created or adopted are parked; the GUI keeps every other card. |
| `requestAnswerTimeoutMs` | `600000` | How long a parked request waits for an MCP answer before it fails closed. |
| `restrictToOwner` | `false` | Confine each caller to the sessions it created or adopted: other sessions are refused by id, and `dsh_list_sessions` returns only its own. |
| `clientsFile` | `$DSH_HOME/mcp/dsh-mcp-clients.json` | Where the caller registry (agents seen + session owners) is kept, mode 0600. |
| `clientsFlushMs` | `5000` | How long registry writes are coalesced before they hit disk. |
| `exposeToDsh` | `true` | Expose the MCP tools to DSH itself. `false` keeps the endpoint MCP-only. |
| `exposeToDshMode` | `lazy` | `lazy` registers the three-tool front door, whose `dsh_mcp_tools` description already carries every published name and its required arguments (the result rows are name/purpose/native only), and lets a session open what it needs; `full` registers all twenty-six at load (permanent schema cost). An unknown value fails at load. |
| `exposeToDshPage` | `true` | Serve the loopback configuration route the Web Plugins page's switch reads and writes. |
| `configPath` | `<path>-config` | Route path of that configuration endpoint (`/mcp-config` by default). |
| `allowedConfigOrigins` | `[]` | Origins allowed to drive the settings page from **outside loopback** (absolute origins such as `http://192.168.50.216:23022`). Empty by default: `Origin` must equal `Host`. When set, a matching `Origin` is aligned to the backend Host only for the existing trust comparison; browser authentication and cross-site checks still run. The loopback requirement still holds, so the only page this can admit is the one a reverse proxy on this machine forwards. Entries are normalized as canonical origins; malformed entries fail at load. |
| `entryId` | `dsh-mcp-server` | Profile row the configuration page addresses when it saves the switch. |
| `groupSessions` | `true` | Attach the Sessions this endpoint starts to the project their directory **already** has, and, once and in the background, restore the Sessions earlier builds left in "Ungrouped". |
| `createGroups` | `false` | Let this endpoint invent a sidebar project for a directory that has none. Off by default: automation does not grow the sidebar on its own, and a Session whose directory has no project stays in Ungrouped. |
| `busyMode` | `setting` | Delivery to a session that is already running: `setting` follows the deployment's own `ui-conversation.busyEnter`, `queue` always waits for the next turn, `steer` always injects mid-turn. A caller's `mode` argument wins over all three. |
| `syncEntryId` | `dsh-work-sync` | Profile row the settings page writes the task-start sync switch to. |
| `dsh-work-sync` → `syncOnStart` | `true` | **On the sync row**: independently evaluate whether a starting task needs progress sync with agents in the same workspace. The Plugins page switch saves this row. |
| `dsh-work-sync` → `syncCooldownMs` | `300000` | How long one session waits before asking the same peer again. |
| `dsh-work-sync` → `syncWaitMs` | `120000` | How long a peer's report is awaited before the asker is told it is still working. |
| `dsh-work-sync` → `syncMaxPeers` | `3` | How many peers one round may ask. |
| `maxBodyBytes` | `8388608` | Request body ceiling of the MCP endpoint. |
| `slowReply` | `event-stream` | Form of a reply still pending after `streamAfterMs`. `event-stream`: a caller whose `Accept` names `text/event-stream` is switched to an event stream, any other caller gets one held JSON body. `json`: every caller gets one `application/json` body whose headers go out at once and which is kept alive by JSON whitespace ahead of the value — use it while a stdio bridge from 1.0.0 / 1.0.1 may still be running, because that bridge asks for an event stream it cannot parse (see [Sessions and transport](protocol.md#sessions-and-transport)). An unknown value is the default. |
| `streamAfterMs` | `10000` | How long a call may run before its reply is opened early. `0` never opens it early: one held JSON body, as in 1.0.1 and earlier. Capped at `240000`; a negative or non-numeric value is ignored. |
| `keepAliveMs` | `15000` | Interval between keep-alives once a reply has been opened early. Clamped to `1000`–`120000`; a non-numeric value is ignored. |
| `configMaxBodyBytes` | `4096` | Request body ceiling of the loopback configuration route. Separate from `maxBodyBytes` on purpose: that route only ever receives a switch patch, so it keeps a much smaller ceiling. Clamped to 1 KB - 1 MB; a value outside the range (or a non-number) is ignored. |
| `instructions` | built-in text | Replaces the instructions handed to the calling model. |

Example row:

```yaml
- insert:
    - id: dsh-mcp-server
      name: 'dsh-mcp-btwy'
      config:
        token: !!js process.env.DSH_MCP_TOKEN
        defaultCwd: /Users/me/work
```
