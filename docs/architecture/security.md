# Security

This page describes who can do what in Spyria and where each credential lives. It is for operators deciding whether to trust a deployment and for contributors changing anything near sign-in, permissions, credentials or logs. The overall picture is in the [overview](overview.md). To report a vulnerability, see [SECURITY.md](../../SECURITY.md); every Spyria serves the same contact at `/.well-known/security.txt`.

## Principles

- **Everything is scoped to a workspace.** Every table except a person's own identity (`users`, `account_identities`) and the operator's workspace links (`workspace_links`) carries `workspace_id`, and every query and mutation filters on the caller's workspace.
- **A credential stays with its owner.** A member's provider keys live in the gateway, their subscription sign-ins on their own machine, their GitHub token on the server. None of them reaches a runtime.
- **Secrets never appear in logs, errors or URLs.**

## Signing in

Production sign-in is single sign-on only, through OpenID Connect, with no passwords ([decision 0029](../decisions/0029-account-sign-in-and-workspace-sso.md)); the one exception is a code by email for external guests (below). People sign in with an account at a provider of the deployment (Google, Microsoft through its `common` authority, or one OIDC issuer, set by the operator), or through a workspace's own provider when it enforces SSO (Google Workspace, Microsoft Entra of one tenant, or any OIDC issuer; [decision 0012](../decisions/0012-per-workspace-sso.md)).

- **Identities bind to the provider's account**, never to the email alone: issuer and subject, or the object id for Microsoft. An address binds only the first account of the person with that address; later address changes at the provider keep the account, and any other account carrying the same address, at the same provider or another, is refused. A Google address counts only when Google confirms it (`email_verified`, [decision 0028](../decisions/0028-generic-oidc-must-confirm-addresses.md)), a generic OIDC address unless its provider says it is not confirmed ([decision 0042](../decisions/0042-generic-oidc-trusts-an-unstated-confirmation.md)); a Microsoft guest of another tenant is never matched by address.
- **Every sign-in is checked as OIDC requires:** a login carries its own state, nonce and PKCE verifier (S256) in a cookie signed with HMAC-SHA-512 for 5 minutes; the callback refuses another state, an authorization response naming another issuer, and an ID token from another issuer or audience, with another nonce or none, a bad signature, expired, not valid yet, issued in the future or over an hour ago, or signed with an algorithm the provider does not advertise. An ID token may be signed with RSA, ECDSA, EdDSA or the post-quantum ML-DSA. A code issued to another login is refused by the provider, since its verifier does not match. The app accepts the sign-in popup's answer only from that popup, served from its own origin or the sign-in callback's (the same one in production).
- **Sign-in routes by invite, membership and claimed domain.** The screen asks for an address and shows the deployment's account providers plus the providers of workspaces enforcing SSO where that address is invited or a member, labelled by kind only, never by workspace name. An address at a claimed domain gets the claiming workspace's provider first and no account provider. Who joins what is decided only once the provider confirms the address.
- **Invites** are an allow-list kept by admins: an exact address, a role and an expiry of 7 days. They work at once and send no email; nobody joins a workspace any other way. An invite of an external guest also sets when their access ends, or never; once it ends no session opens the workspace for them, and the agent stops acting for them as for a removed member (their prompts are skipped, tools refuse their turns, the chats they own freeze), until a member who manages members sets a new end.
- **Codes by email** ([0045](../decisions/0045-external-guests.md#amendment-a-code-sent-by-email-spec-61)), offered only when email sending is set and only to addresses outside every claimed domain: 8 digits from a cryptographic random source, valid 10 minutes, single use, replaced by a new request, and ended by 5 wrong tries. Spyria keeps only an HMAC-SHA-256 of the code under `SPYRIA_TOKEN_SECRET`, compares it in constant time, and never logs, returns or stores the code or the address in clear (a failed check logs a hashed address). Requests and checks are rate limited per client address and per address, a request answers the same whether or not a code was sent, and the email holds no link that signs in. A code session opens only the guest's workspaces, as an external guest, and cannot open a session in another one.
- **Workspace SSO** is the corporate control: once a workspace enforces its own provider, only that provider opens it, for everyone, Admins included, except external guests ([0045](../decisions/0045-external-guests.md)). A workspace that also claims a domain admits external guests, at addresses outside every claimed domain, through an account provider or a code by email, for 12 hours per sign-in, so an external guest is not invited where Spyria offers neither, and a guest who tries the workspace's own provider is told to use one or to ask for a code; an address at its own claimed domains is never an external guest. An Admin confirms it by signing in through the provider with their own address. A new provider, or no longer enforcing SSO, ends every session in the workspace.
- **A workspace's provider is trusted only for its claimed domains** ([decision 0035](../decisions/0035-domain-claims.md)). A workspace claims a domain by a DNS TXT record, the only proof, and a domain belongs to one workspace of the deployment. Its provider then opens every workspace of an address at those domains, except workspaces enforcing their own provider, and refuses any address elsewhere. A workspace without a claim keeps its provider to itself: a session opened through it cannot list or open the person's other workspaces. Each session records which workspace's provider opened it, and one SQL function, `provider_opens_workspace`, checks that trust on every session use and invite acceptance, so releasing a domain or stopping SSO ends the sessions it vouched for at once. Keys, connections, machines and sessions belong to each membership anyway.
- **Creating workspaces** ([decision 0048](../decisions/0048-workspaces-created-by-operator-link.md)). Only a link from the operator creates a workspace; signing in never does. The first workspace of an empty deployment needs the setup link (`<origin>/?setup=<SPYRIA_SETUP_TOKEN>`; without it the page only says the deployment is being set up, so nobody can claim a fresh install before its owner). Every later one needs a workspace link printed by `spyria workspace-link`: an id and an expiry 7 days ahead, signed with HMAC-SHA-384 under a key derived from `SPYRIA_TOKEN_SECRET` and checked in constant time. `workspace_links` records each link once it is used or revoked, in the transaction that creates its workspace, so a link creates one workspace at most. An address at a domain another workspace claimed cannot create one, and no other workspace can invite it. The creator signs in with an account provider or with the organization's provider, which the workspace then enforces.
- **Sessions.** After sign-in the server keeps a session row (7 days) and sets an `HttpOnly`, `SameSite=Lax` cookie per workspace, scoped to `/auth` and `Secure` everywhere but `localhost`. Renewing and signing out answer only a request whose `Origin` is `SPYRIA_APP_ORIGIN` and that carries the `X-Spyria-CSRF` header, and the server allows no other origin (no CORS): the app and its API share one origin ([decision 0017](../decisions/0017-one-compose-file-one-origin.md)), and serving the app from another origin would need these checks revisited. The web app trades it for a short-lived signed token (15 minutes) that it sends on every API call, Zero sync and agent stream, and renews it in the background. A removed member's sessions stop working at the next check. Whenever a session row is deleted, however it ends (sign-out, removal, an SSO or domain change, an operator command), Postgres notifies the server, which closes that session's open agent streams and its Zero socket through `/zero` at once. An agent stream also closes when its token expires without the renewed token reaching it.
- **Ending sessions.** **Profile** > **Account** > **Sessions** lists where a member is signed in to the workspace (browser, system and when, marking this device), never a session's id, and **Sign out everywhere** ends all of their sessions in it and closes their open agent streams. A member with `members.manage` does the same for a member whose role they could grant, recorded in the audit log. Both are per workspace, like everything a membership holds: a member signed in to several workspaces signs out of each one. A session keeps the time of the provider sign-in it came from, also when it opened another workspace from a session of the person, and a session signed in before the sign-out cannot open the workspace again, directly or through another workspace; only a new sign-in through the provider does, so after a lost device the member is also signed out at the provider. Every request checks this, so a session copied from another workspace at the moment of the sign-out is refused too. Removing a member counts as a sign-out: if they are invited back, they sign in again.

Development and tests sign in through a local Dex instead (`SPYRIA_AUTH_MODE=dex`); production refuses that mode. See [install on your own machine](../guides/install.md) for the setup and [decisions](../decisions/) for why.

## Permissions and roles

Spyria checks permissions, never role names, with one exception: External guest ([0045](../decisions/0045-external-guests.md)). A role is a named set of permissions, so a custom role is a new row, not new code.

- **Workspace roles** carry workspace permissions (inviting, managing members and roles, SSO, GitHub, runtimes, costs, budgets, audit). The built-in Admin role has all of them, Member and External guest none; admins can add custom roles.
- **Chat roles** carry chat permissions (reading, prompting, configuring the session, inviting, managing participants, administering the chat). The built-ins go from Owner to Reader, and custom roles work the same way.
- A member can grant only a role whose permissions they hold themselves. Public chats, channels or AI chats, give every workspace member read and post without a role; private chats are open to their owner and invitees only. In a public AI chat a member who is not the owner prompts as a guest ([0009](../decisions/0009-agent-acts-as-the-owner.md)).
- **External guests** reach only the chats they are a participant of, public or private, and see only the members they share a chat with. They may use no GitHub repository until one is granted to their role. Public chats and channels they are not in are closed to them, and they can be removed from a public chat. The agent's tools are the same for them as for members and reach only what they reach: the public chat tools answer with the public chats they are in. Their role is never changed to or from another: they are removed and invited again.

The permissions and built-in roles are defined in `packages/kernel/src/workspace-access.ts` and `packages/kernel/src/chat-access.ts`. The app shows each permission as:

| Workspace permission | Shown as |
|---|---|
| `members.invite` | Invite members |
| `members.manage` | Change roles and remove members |
| `roles.manage` | Manage roles |
| `sso.manage` | Set up SSO |
| `github.manage` | Connect GitHub |
| `tools.manage` | Manage the tools catalogue |
| `providers.manage` | Manage AI providers |
| `runtimes.manage` | Manage runtime hosts and local sessions |
| `costs.view` | View costs |
| `budgets.manage` | Manage budgets |
| `audit.view` | View the audit log |
| `audit.manage` | Change how long audit records are kept |

| Chat permission | Shown as |
|---|---|
| `chat.read` | Read the chat |
| `chat.post` | Post and prompt the agent |
| `session.configure` | Choose the model and stop the agent |
| `tools.manage` | Manage the chat's tools |
| `members.invite` | Invite people to the chat |
| `members.manage` | Change roles and remove people |
| `chat.admin` | Rename and archive the chat, change its visibility |

Deleting the workspace is not a permission: only the built-in Admin role may.

### The tools catalogue

Admins approve the tool servers (MCP) a workspace may use; members cannot add their own ([decision 0030](../decisions/0030-workspace-tools-catalogue.md)). Each tool is marked read or write, and access is granted per workspace role only: a member who needs other tools needs another role ([decision 0036](../decisions/0036-tool-access-per-role-only.md)). Each member's gateway key gets exactly the tools their access allows, and the gateway enforces it on every call.

## What the agent may do

The agent of a chat runs in the **owner**'s runtime, and its model and tool calls use the account of the member who **prompted** ([0033](../decisions/0033-tools-on-the-prompters-account.md)):

- **Model calls** run on the prompter's own provider key, through the gateway. Each call records the chat, the prompter and the owner.
- **Tool calls** (MCP) run on the prompter's gateway key and use the prompter's access to the workspace's tools catalogue: a server each member signs in to answers with the prompter's own sign-in, never the owner's, and the prompter's approval choices apply, with the prompter answering the approval card. A prompter needs no provider key for this: their gateway key serves tools on its own ([0023](../decisions/0023-gateway-keys-serve-tools-without-model-keys.md)).
- **Shared-login servers on a guest's prompt** (an Editor or Prompter) need both the owner's and the guest's access to a tool, and a write call waits for the owner's approval in the chat unless the owner chose otherwise ([0031](../decisions/0031-tool-access-levels-and-approvals.md)).
 Spyria's `take_screenshot` is an exception: it uses no member's connections or credentials and only makes requests from inside the runtime, which the agent's shell can make anyway, including to cloud metadata addresses the runtime reaches. `open_page` and the `browser_` tools act in the browser of the member who prompted, with that member's sign-ins, never another member's (see [Members' browsers](#members-browsers)). `list_public_chats`, `search_public_chats` and `read_public_chat` read only the public, unarchived chats of the chat's workspace that the prompter reads anyway (every one for a member, the ones they are in for an external guest), and never a private chat, not even one the prompter is in, since their answer shows to everyone in the chat; the server refuses them once the prompter has left the workspace. `post_message` posts only in a channel the prompter can post in, as **Agent from** them, recorded as the agent acting for them; it is refused once they have left the workspace. The agent never exceeds what the person prompting could do, and nobody is answerable for a call on someone else's account.
- **Results are shared.** What a member's tools return is visible to everyone in the chat; each member is told so before their first prompt in a shared chat.
- **Sessions on a member's own machine** accept prompts from their owner only.
- **Publishing to GitHub** uses the GitHub account of the member who prompted or clicked, if their GitHub access in the Tools card allows it (see below).

## Credentials

| Credential | Where it lives | Who uses it |
|---|---|---|
| A member's provider API keys | The gateway, encrypted with its own key. Spyria stores a reference and the last four characters (at most half of a short key). | The server's relay, for that member's prompts only. |
| A member's tool OAuth tokens | The gateway, against the member's key for that workspace. Spyria passes a sign-in back to the gateway only from the browser that started it (a cookie tied to the sign-in's OAuth `state`), so a forwarded sign-in link cannot attach someone else's account at the tool to a member. Disconnecting deletes the gateway's copy; the gateway never returns the token, so the grant at the provider stays until the member removes it there, which the profile tells them after a disconnect. | The relay, on that member's prompts in any chat. |
| The token of the Admin who added a server each member signs in to | The gateway, against that server: the Admin signs in once when adding it. | The gateway, only to list the server's tools; members' calls use their own tokens. |
| An organization's OAuth app for a server whose provider lets no app register itself | The gateway, against that server. Spyria passes the client ID and secret once, when the server is added, and never stores, logs or returns them; its audit records only that the server has one. | The gateway, to run each member's sign-in to that server. |
| A shared-login server's secret header | The gateway, in plain text in its admin API: the gateway is reachable on the internal network only, and Spyria never logs or returns what that API answers. | The gateway, on calls to that tool server. |
| The token a runtime holds | Issued by Spyria per runtime, stored as a hash. | Valid only through Spyria's relay, during an active turn, for that turn's prompter. A runtime never sees a real provider key. |
| The key the server uses to reach a runtime's agent | Not stored: derived from a secrets key and the runtime's id when the runtime is created and on each call. The runtime records only the id of that key, so it keeps answering after a rotation until it is recreated with the current key. | The server, to talk to that runtime only. |
| Claude Code and Codex sign-ins | Docker volumes on the member's own machine. | The member's own sessions there. |
| SSO client secrets, GitHub App credentials | Postgres, sealed with AES-256-GCM under `SPYRIA_SECRETS_KEY`. Shown only as "set". | The server. |
| A member's GitHub token | Postgres, sealed. Stored only when the browser that comes back from GitHub is signed in to the workspace as the member who started the connection, so a forwarded authorize link cannot attach someone else's GitHub account. | The server, to push and open pull requests when that member prompts or clicks. |
| A runtime host's pairing token | The host's state volume. | The host, to dial in. |

### Subscriptions stay on the member's machine

Claude Code and Codex subscriptions may not be used by a third-party service, so Spyria never handles them. A member who wants to use their plan runs `spyria-host` in personal mode on their own machine and signs in there. Because the agent in that session can read the sign-in just as it could on a laptop, the host protects what leaves the machine instead:

- it forwards only the requests Spyria needs (start a conversation, prompt, interrupt, answer a question, read the working copy) and refuses anything else;
- it replaces token formats and the current token values with `[redacted]` in every frame it sends to the server.

Admins can turn these sessions off for the workspace. See [machines](../features/machines.md).

### GitHub tokens never enter a runtime

- **Cloning** uses a short-lived installation token of the workspace's GitHub App, limited to reading that one repository. It is passed to `git` as a one-off header, so it is not left in the runtime's environment or in `.git/config`.
- **Publishing** runs on the server ([decision 0011](../decisions/0011-publishing-through-server-side-bundles.md)): the runtime hands over a git bundle of the working branch (at most 12 MB), and the server pushes it with the GitHub token of the member who prompted or clicked (the owner's, for the quality gates), once the same check the agent's tools use allows that member to push. A runtime has nothing it could push with. The server checks that the bundle carries only that branch, rebuilds it in a fresh temporary repository with a git configuration of its own (no hooks, no credential helper, no URL rewrites from the runtime), and pushes without force. The server image therefore includes `git`.
- **Members' GitHub tokens** stay on the server, sealed, and are never synced to browsers. The server reads a member's GitHub login and no-reply address with their token once and caches it; only that name and address reach a runtime, as the clone's git identity.
- **Workflows.** The GitHub App asks for the Workflows permission, so the agent can change files under `.github/workflows` and the server pushes them with the publishing member's token. A pushed workflow runs on GitHub with the repository's secrets. An admin who does not want agents to change workflows does not accept that permission on the installation; GitHub then refuses any push that changes one.
- **Fetching and reading** run on the server too: the agent's `fetch_branch` and the **Update from base** action get a git bundle the server built with a read-only installation token, and its review-thread and issue tools answer from read-only installation tokens. Issue and comment text comes from anyone who can comment on the repository and reaches the agent unchanged. `read_repository` reads another repository granted to the App, if the prompter's role may use it, with a read-only installation token for that repository alone, and hands the runtime its files as a tarball (at most 12 MB) to unpack under `/workspace/repositories`; a refresh refuses to replace a path that goes through a link in the copy, so a repository's symlinks cannot point a later copy outside it. Those files reach the agent unchanged, as data. Only the chat's own repository is ever published.
- **Webhooks** arrive at `<origin>/api/github/webhooks` and are accepted only with a valid `X-Hub-Signature-256` for the webhook secret of the workspace whose App sent it (HMAC SHA-256, constant-time comparison); a body no secret signs gets `401`. A delivery id already received is ignored, so GitHub's retries are harmless.

## Runtimes and hosts

- A runtime host **dials out** to the server and accepts a fixed set of commands, each validated field by field. Spyria never opens a port on a host and never gets general access to its Docker.
- The server treats what a host sends as untrusted: each frame is checked for its shape, and a malformed one closes that host's connection. A host answers only the requests and streams the server opened on its own connection, and the runtime tokens it relays for model and tool calls count only for runtimes on that host, so a host cannot speak for another host's runtimes or chats.
- Each runtime container runs as an unprivileged user with all capabilities dropped, `no-new-privileges`, a read-only root filesystem, and limits on memory (2 GiB), CPU (2) and processes (512). Docker's init runs as its PID 1 and reaps orphaned processes, so killed commands do not stay as zombies against the process limit. It runs only the image the server names, and a host accepts just two forms of it: the published `spyria-agent` of the namespace its own image came from, by digest (pulled when missing; a tag, another name or another registry is refused), or a local content ID.
- A host and spyria-agent declare a protocol version (a host that declares none counts as protocol 0); the server takes no work to a host below its minimum and fails a runtime whose agent is below it, so a security fix in the host or the agent is enforced by raising the minimum: an old host, with its old command validation, token redaction and harness pins, runs nothing. A host that can update itself stays connected and **Online**, gets no runtime and receives only its update (`update_host`); an older one is refused ("This host is out of date") ([machines](../features/machines.md#versions-and-updates)).
- Each runtime has its own Docker network, so runtimes on one host cannot reach each other where Docker isolates networks (Docker Engine on Linux). The name `host.docker.internal` resolves to the host machine in every runtime, as on Docker Desktop, so a host run outside a container can give its runtimes its model relay address; the machine was already reachable through the network's gateway. On Docker Engine on Linux a runtime therefore reaches every port the machine listens on outside its loopback, so services on a host machine publish their ports on `127.0.0.1` (the development stack does); Docker Desktop and OrbStack also forward `host.docker.internal` to the machine's loopback, so a runtime there reaches the machine's local services. Docker tests check that a runtime reaches its model relay (the Pi test, through a real host), the internet and a port published on every interface, and not a port published on `127.0.0.1` or a service on another Docker network.
- **What a new runtime starts from is out of every chat's reach.** A package cache is shared only by one owner's runtimes on one repository. A repository's snapshot is taken only from a runtime kept ready, after its setup and before any chat has it: such a runtime belongs to no member, mounts no package cache and gets a read-only clone token only. The copy is made by a container with no network that mounts the runtime's volumes read-only, and every runtime mounts the snapshot read-only, so no agent can change what the next chats of the repository restore ([decision 0032](../decisions/0032-runtimes-kept-ready-and-setup-snapshots.md)).
- Spyria does not filter runtimes' outbound traffic. On cloud machines, block the metadata endpoint (`169.254.169.254`) and private ranges in the provider's firewall. See [outbound traffic](../guides/operations.md#outbound-traffic).

## In the browser

The server sends the web app with a Content Security Policy (`apps/server/src/web-app.ts`): it runs only its own scripts, connects only to its own origin, and cannot be framed by another site. It frames only its own pages: a web page never runs inside it, since the **Browser** tab shows a stream of the member's own browser (see below). A report the agent wrote never runs in the app's page: it is handed to `/report-frame.html`, a sandboxed frame with a policy of its own that lets the report run its scripts and load what it needs, without the app's origin, storage or session.

## Members' browsers

Each member gets their own Chromium in each AI chat ([decision 0037](../decisions/0037-a-browser-per-member-next-to-the-runtime.md)), in a container next to the chat's runtime, never inside it:

- **Shares the runtime's network, nothing else.** The browser's container joins the runtime's network namespace (`container:<runtime>`), so `localhost` reaches the runtime's dev server; it mounts only its own profile volume, never the runtime's workspace, home or credentials, so the agent's shell cannot read its cookies, profile or processes. It runs as the unprivileged user, with every capability dropped, a read-only root, its own memory, CPU and process limits, and no log driver, so frames and pages never reach the host's logs.
- **Listens on nothing the runtime reaches.** Chromium is driven through Playwright's pipe; the controller speaks to the host over the container's standard input and output, through Docker attach. The virtual display (Xvfb) listens on neither TCP nor an abstract socket, which the shared network namespace would let the runtime reach, only on a file socket inside the container. The page proxy listens on loopback, where it is reachable from the runtime but enforces the same rules on whoever uses it and holds no sign-in. Page scripts can reach the runtime's ports, so spyria-agent keeps requiring its API key.
- **Reached only for its member.** The server sends an agent's browser command to the browser of the member who prompted the turn, and the `/api/browser` stream to the signed-in member who can prompt in the chat, for their own browser only. Messages from the tab reach the browser only as known actions (pointer, keys, text, navigation, files), never as an agent command. The host knows a browser by a hash of the workspace, runtime and member.
- **Files leave the browser as files.** A download or a screenshot is saved in the browser's own volume under a random id, and the stream only says it is ready. The host reads it by that id through Docker's archive API, never by a path, and streams it to the server only as fast as the server reads it on; the server hands a download to its member through a one-use token posted in a form with their session, checked against the member the browser belongs to, so the token never shows in an address and works for nobody else. A file is removed once read, after 30 minutes while the browser runs, and with the browser's volume when the runtime stops; downloads under way stop once the files waiting in a browser pass 4 GB, so a page cannot fill the host's disk.
- **Network rules in the browser's container.** Every request goes through a proxy, loopback and link-local addresses included, which Chromium would otherwise send around it. The proxy checks each site against the workspace's allowed and blocked sites, then resolves the name, refuses internal addresses (private, link-local, shared and reserved ranges, in every IPv6 spelling of an IPv4 address) unless the admin named them, and connects to the address it checked, so a second DNS answer cannot point it elsewhere. `host.docker.internal` also resolves to nothing while internal networks are blocked. WebRTC only uses the proxy.
- **Approval and audit.** When the admin keeps it on, a form the agent submits or a script it runs waits for the member's approval; every call is a recorded tool call, and each visited address goes to the audit log without its query, fragment or the page's contents.
- **What remains.** What the agent reads in a member's browser can land in the shared chat; the tab warns the member the first time. A browser keeps its sign-ins until its runtime stops, or for the hours the admin sets.

## Rate limits and retries

The server limits sign-in, setup link checks, host connections, sync connections (`/zero` WebSockets, which the server accepts before it opens one to zero-cache), webhooks, invites, prompts, messages and new chats with in-memory token buckets, keyed by client address, workspace or member, and answers `429` with `Retry-After`. The budgets are defined in `apps/server/src/rate-limits.ts`. Behind a proxy, the client address is the socket address unless `SPYRIA_TRUSTED_PROXY=cloudflare` makes the server read Cloudflare's `CF-Connecting-IP` header; set it only when the server is reachable through Cloudflare alone.

Outbound calls have timeouts; calls that are safe to repeat are retried a few times with backoff, only on network errors and temporary HTTP failures (`packages/kernel/src/retries.ts`).

## Budgets

Budgets are a hard stop, enforced by the relay before each model call: when one of the prompter's budgets (the day's, week's or month's of their role, [decision 0038](../decisions/0038-budgets-per-role-and-period.md)) is used up, the call is refused and the chat says why. Spend is read from the gateway's logs every few seconds, so a call already in flight can overshoot a budget slightly.

The relay also refuses, before the gateway, a call to a model of a provider the workspace's AI providers allow-list leaves out.

## Secrets at rest

- `SPYRIA_SECRETS_KEY` seals, with AES-256-GCM under a key derived by HKDF-SHA-512, SSO client secrets, the GitHub App's credentials and members' GitHub tokens, and derives the key the server uses to reach each runtime. Each sealed value starts with the id of the key that sealed it (a hash prefix, never the key). It is [rotated](../guides/security.md#rotating-the-secrets-key) by keeping the previous key in `SPYRIA_PREVIOUS_SECRETS_KEYS`, which still opens and still reaches runtimes but seals nothing, sealing every stored secret again with the `secrets:reseal` operator command, and removing the previous key once no running runtime uses it. A runtime moves to the current key the next time it starts.
- The gateway's encryption key seals members' provider keys in the gateway's database with AES-256-GCM. It cannot change without wiping that database. Without it the gateway would keep them in plain text, so the production Compose file refuses to start when it is empty.
- `SPYRIA_TOKEN_SECRET` signs session tokens (HS512); changing it signs everyone out.
- Tokens Spyria stores to check later (runtime host and model tokens, claim codes, delegation tokens) are kept as SHA-512 hashes, never in clear.

In production the server refuses to start while `SPYRIA_SECRETS_KEY` or `SPYRIA_TOKEN_SECRET` is missing, shorter than 32 or 64 characters respectively, or still a development default ([troubleshooting](../guides/troubleshooting.md#the-server-keeps-restarting) lists every check).

The database is encrypted at rest by the cloud (AES-256) on [AWS](../guides/cloud-aws.md), [Azure](../guides/cloud-azure.md) and [Google Cloud](../guides/cloud-gcp.md). There, every container also checks the database's certificate and name before sending anything (`sslmode=verify-full`). On a self-hosted install Spyria does not encrypt the Postgres volume: encrypt the host's disk.

## In transit

Public HTTPS on AWS, Google Cloud and the self-hosted Caddy, and the managed databases, accept TLS 1.3 only, with the CNSA 2.0 algorithms wherever Spyria chooses them ([decision 0041](../decisions/0041-cnsa-2-for-tls-and-hashes.md)). Azure's ingress still accepts TLS 1.2, and behind a Cloudflare Tunnel the edge's TLS is set in Cloudflare. Decision 0041 says what each platform sets.

## What is logged, and what never is

Logs are one JSON line per event with a name, a one-sentence message, ids (workspace, chat, member, job, trace) and outcome attributes. See [operations](../guides/operations.md).

Never logged, returned in errors or put in URLs: tokens, keys, passwords, cookies, request bodies, prompts and model output. The server's log exporter also drops any attribute whose name contains a part such as `token`, `secret`, `password`, `authorization`, `cookie`, `key`, `body`, `prompt`, `content` or `query`, as a second line of defence. A failed database query is logged, and shown in a chat notice, by its class and database code only, never with its parameters; a failed job keeps only the class and code of its last error (or the message of a Spyria error, which carries ids only).

What is recorded on purpose, for accountability: every model call and every tool call with its chat, prompter and owner; workspace admin actions and chat membership changes in the audit log; agent events in the chat's append-only history.
