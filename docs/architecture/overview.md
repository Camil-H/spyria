# Architecture overview

This page shows how Spyria's pieces fit together, follows one agent turn from the composer to the stored answer, and says where each kind of state lives. Read it first if you are going to change Spyria or run it; the other architecture pages go one level deeper: [contexts](contexts.md) for the code layout and [security](security.md) for the trust boundaries.

## The system in one diagram

```mermaid
flowchart LR
  subgraph Browser
    web["Web app<br/>(React, Zero client)"]
  end

  subgraph Deployment["Spyria deployment (one Docker Compose file)"]
    server["Server<br/>(Bun + Hono)"]
    zero["zero-cache"]
    gateway["Model gateway<br/>(Bifrost)"]
    pg[("Postgres")]
  end

  subgraph WorkspaceHost["Runtime host (any machine with Docker)"]
    host["spyria-host"]
    runtime["Runtime container, one per chat:<br/>spyria-agent driving Pi"]
  end

  subgraph Machine["A member's own machine"]
    phost["spyria-host --personal"]
    session["Session container:<br/>spyria-agent driving Claude Code or Codex"]
  end

  web -- "synced queries and mutations (WebSocket)" --> zero
  web -- "agent token stream (WebSocket /api/stream)" --> server
  web -- "HTTP /api, /auth" --> server
  zero -- "logical replication" --> pg
  zero -- "/api/query, /api/mutate" --> server
  server --> pg
  server -- "model and tool calls" --> gateway
  gateway --> pg
  server <-- "WebSocket /host (the host dials out)" --> host
  server <-- "WebSocket /host (the host dials out)" --> phost
  host <--> runtime
  phost <--> session
```

| Piece | What it does |
|---|---|
| Web app | The React app members use. It reads a local replica of the data it is allowed to see and writes through Zero mutators, which apply optimistically in the browser and authoritatively on the server. In production the server serves its build from the same origin. |
| Server | The control plane: sign-in, permissions, Zero's query and mutation endpoints, HTTP endpoints, the job worker, the agent bridge to runtimes, the model and tool relay to the gateway, GitHub publishing and webhooks. |
| zero-cache | Rocicorp Zero's sync service. It replicates Postgres through logical replication (publication `spyria_zero`), keeps a replica, and asks the server which rows each member may see (`/api/query`) and to run each write (`/api/mutate`). |
| Postgres | The source of truth: the data model, the append-only event store and the job queue. The gateway keeps its own database on the same server. |
| Model gateway | Bifrost. It holds members' provider keys and the OAuth tokens of their tool connections, forwards model and MCP calls, and logs usage. Spyria never stores a provider key itself. |
| Runtime host | Any machine with Docker running `spyria-host`. It dials out to the server, runs a fixed set of commands (create, start, stop, remove a runtime and install a harness), stops or deletes its runtimes once removed, and relays traffic between the server and its runtimes. It never opens an inbound port. |
| Runtime | A hardened container from Spyria's runtime image, one per chat, running `spyria-agent`. On workspace hosts `spyria-agent` drives Pi on the prompting member's API keys. |
| A member's own machine | The same host program in personal mode. It runs Claude Code or Codex on the member's own subscription; their sign-in never leaves that machine. See [machines](../features/machines.md). |

## The life of an agent turn

```mermaid
sequenceDiagram
  participant B as Browser
  participant Z as zero-cache
  participant S as Server
  participant P as Postgres
  participant H as spyria-host
  participant A as spyria-agent
  participant G as Gateway

  B->>Z: mutation: send the prompt
  Z->>S: /api/mutate
  S->>P: check chat.post, write message and event, enqueue agent.prompt (one transaction)
  P-->>Z: replication: the prompt appears for every viewer
  S->>P: job worker claims agent.prompt
  S->>H: start the chat's runtime if needed
  S->>S: route the session's model (first prompt only)
  S->>A: prompt (relayed over the host's WebSocket)
  A->>H: model call to the relay with the runtime's token
  H->>S: relay the call
  S->>S: find the turn, check the budget, swap in the prompter's key
  S->>G: model call with attribution (chat, prompter, owner)
  G-->>A: tokens stream back the same way
  A-->>S: agent events (token chunks, tool steps, turn end)
  S-->>B: token chunks over /api/stream (not stored)
  S->>P: completed items only: messages, steps, turn end
  P-->>Z: replication: the answer appears for every viewer
```

1. **The prompt is a write like any other.** The composer runs a Zero mutator. The server checks that the member has `chat.post` on the chat, applies the prompt rate limit, appends the message and its event, and enqueues an `agent.prompt` job in the same transaction. Either all of it is stored or none of it.
2. **A job starts the turn.** The job worker claims the job from Postgres (`for update skip locked`). It makes sure the chat's runtime is running (a runtime host creates or starts it), routes the session's model on its first prompt, records the active turn (who prompted, who owns the chat), and sends the prompt to `spyria-agent` through the host's relay.
3. **The agent calls the model through Spyria.** The runtime holds only a token Spyria issued for that runtime. Its model calls go to the relay address on the runtime's private network; `spyria-host` forwards them to the server, which finds the active turn, refuses the call if the prompter's budget is used up, and forwards it to the gateway with the prompter's own key and attribution labels. Tool (MCP) calls take the same path, on the prompter's key and connections (see [security](security.md#what-the-agent-may-do)).
4. **Tokens stream live; only completed items are stored.** `spyria-agent` numbers its events and keeps a bounded buffer so a reconnecting server misses nothing. The server forwards token chunks to every browser watching the chat over the `/api/stream` WebSocket, and writes only completed items (a finished text segment, a finished tool step, a question, the turn end) to Postgres. Zero then syncs those rows to every viewer.
5. **Usage is metered after the fact.** A job reads the gateway's logs every 10 seconds, every minute after a run that found no call while no turn was running, and within 10 seconds again once a turn starts; it records each model call against its prompter, chat owner, chat, turn and session. Budgets and spend read those records.

Every prompt is marked picked up (`message.picked_up`) when its turn starts, and put back (`message.requeued`) if the turn is released before the agent got it. When the turn's prompter sends another message while a turn runs, its `agent.prompt` job finds the turn held and enqueues `agent.join`, one at a time per chat, which marks the message picked up and hands it to the running turn (`/joins`: Pi's steer, or the ACP `_session/steering` extension on Claude Code and Codex when the harness advertises it at `initialize`); a hand-off the runtime refuses puts it back in the queue. Once the agent reads it (a `prompt_joined` event, reported when Pi takes the message in, or as soon as an ACP harness injects it), the turn keeps its prompt but stores its later output under the message (`chats.agent_turn_reply_to_id`). When a turn delegates work, `spyria-agent` runs sub-conversations in the same runtime, and the same path applies to each. When the member presses **Stop**, an `agent.interrupt` job cancels the turn in the runtime.

## How the agent finds tools

Spyria's own tools (`open_page`, the `browser_` tools, `take_screenshot`, `web_search`, the public chat tools, delegation, the dev chat's GitHub tools, and Pi's `ask_member`) are declared to the agent from its first call. The servers of the workspace's tools catalogue come through a separate server, and their tools are found rather than declared ([decision 0034](../decisions/0034-catalogue-tools-found-not-declared.md)):

- Pi never declares them: it reaches them from `codemode` scripts, which find tools with `searchTools()`, call them and keep only what they need from the answers, so a large server (GitHub's has over a hundred tools, about 38,000 tokens of descriptions) does not weigh on every model call. Each call in a script is one call through the gateway; a call waiting for approval holds the script until it is decided.
- Claude Code searches tool servers' tools on its own by default.
- Codex gets the catalogue as a plain MCP server and declares its tools.
- The runtime's `spyria` command reaches the same catalogue from the shell. Nothing about it is loaded up front: Claude Code and Codex read one line about it from Spyria's tool server, and Pi from a one-line skill.

## Quality gates

In a dev chat with quality gates on, the server runs the agent's work through the repository's gates once the agent calls `finish_work` ([decision 0025](../decisions/0025-dev-loop.md)), sending prompts on the owner's behalf, marked as sent by quality gates ([dev mode](../features/dev-mode.md#quality-gates)):

- The code review gate asks the agent for a subagent with a fresh context; in Claude Code it asks for a general-purpose subagent, since Explore and Plan skip `CLAUDE.md`. The subagent reports with `report_review`, listing in its `unresolved` field the ids of earlier findings that are not fixed.
- The CI gate reads the checks of the pushed commit as `read_checks` does. A CI that annotates its failing tests, as Spyria's own does ([decision 0021](../decisions/0021-ci-on-github-actions-through-develop.md)), gives the agent the file, the line and the error without any log.

## The host relay

A runtime host dials out to the server and needs no open port ([decision 0005](../decisions/0005-runtime-hosts-dial-out.md)). The host joins each runtime's own Docker bridge network to relay its model and tool calls to Spyria, and carries everything between the server and its runtimes over its one WebSocket:

- HTTP bodies between server and runtime: up to 256 MiB, relayed in 256 KiB base64 chunks.
- A runtime's event stream: 1 MiB sent ahead of acknowledgements; the host closes that stream if it holds more than 8 MiB.
- A host too old for this relay takes no work: one that can update itself stays connected to receive only its update, and an older one is refused with the command that updates it ([security](security.md#runtimes-and-hosts)).
- A runtime's start, a dev chat's clone and checkout included, must finish within 2 minutes.

A host reports its release and protocol versions when it connects, and `spyria-agent` reports its own to the server's readiness check of each runtime. On a member's machine, `spyria-host login` waits for `spyria-host --personal` to connect once, since the server names the image the sign-in runs in.

## Where state lives

| State | Where | Notes |
|---|---|---|
| Workspaces, members, chats, messages, roles, budgets, audit log | Postgres | Every table except a member's own identity (`users`) carries `workspace_id`. |
| Event history of chats | Postgres, `events` | Append-only: a trigger rejects updates and deletes, except a workspace purge, blanking the text and attachment names of a deleted message, and deleting the messages, and the agent events other than session state, dated before the workspace's history period plus 7 days ([decision 0054](../decisions/0054-history-retention.md)). Every chat's history starts with its `chat.created` event, seeded demo chats included. The `messages` table is a projection that can be rebuilt from it; a fork quotes its source from the history itself. |
| Background work | Postgres, `jobs` | The job queue; no other broker. |
| The browser's view of the data | Each browser's Zero replica, and zero-cache's replica | Rebuilt from Postgres when lost. |
| Provider API keys, tool OAuth tokens, usage logs | The gateway's own database | Spyria keeps a reference to each key and its last four characters. |
| SSO client secrets, GitHub App credentials | Postgres, sealed | Encrypted with `SPYRIA_SECRETS_KEY` (AES-256-GCM). |
| A chat's working files and agent session files | The runtime's volumes on its host | Kept when the runtime stops, so a resumed session continues. |
| A runtime host's pairing token | The host's state volume | Written once at pairing. |
| Claude Code and Codex sign-ins, installed harnesses | Volumes on the member's own machine | Never sent to the server. |

## Deployment shape

One Docker Compose file (`deploy/compose.prod.yml`) runs Postgres, the migrations, the server with the built web app, zero-cache and the gateway, with optional services for a runtime host on the same machine and a tunnel. A single HTTPS origin routes everything to the server, which forwards `/zero/*` to zero-cache; the images are published on GHCR per version, and hosts pull the runtime image by digest. Runtime hosts and members' machines connect to that origin from wherever they are. See [install on your own machine](../guides/install.md).
