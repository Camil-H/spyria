# Machines

Where agent chats run: the workspace's runtime hosts, or a member's own machine for Claude Code and Codex. What the agent does is in [Agents](./agents.md).

## Runtime hosts and runtimes

- A **runtime** is a sandboxed container, one per runtime chat, with Pi, Node.js and npm, git, ripgrep and PDF tools.
- A **runtime host** is any machine with Docker running Spyria's host program. It connects out, so it needs no open port, and Spyria holds no key to the machine.

| | Workspace runtime host | A member's machine |
|---|---|---|
| Added by | an admin, in **Workspace settings > Runtimes** | the member, in **Profile > My machine** |
| Runs | Pi sessions of any member's runtime chats | only its owner's Claude Code and Codex sessions |
| Model calls | the prompter's API key through Spyria's gateway | the owner's subscription, directly from the machine |

## Adding a workspace runtime host

In **Workspace settings > Runtimes**, click **Add runtime host** and run the command on the machine. The code expires after 15 minutes; **New command** issues a fresh one. The host runs in a locked-down container with no privileges beyond Docker access.

Amber badges on the host's row:

- **Docker runs as root**: a rooted daemon has root on the host, even though containers are isolated.
- **Limits not enforced**: Docker cannot apply memory and process limits there.

## Versions and updates

- **Update needed**: the host is below the minimum version Spyria accepts, raised by a breaking change or a security fix. It stops with "This host is out of date: update it with `<command>`".
- **Update available**: accepted, but older than Spyria.

Either badge opens the update command, which keeps the host's pairing and sign-ins. Runtimes move to the current image when they next start, keeping their files. A member's machine shows the same badges on their profile.

## Removing a host

**Remove** disconnects a host or a member's machine for good and revokes its token; its runtimes stop and show **Could not start**. Their files stay on the machine unless **Also delete its runtimes and the files in them** is ticked; an offline host or machine deletes them when it next starts ([Operations](../guides/operations.md#removing-a-runtime-host) explains how to free the rest of the disk).

## Where a chat runs

A runtime goes to the least loaded online workspace host with room.

- Cap: one runtime per GiB of memory above the first 2 GiB, including runtimes kept ready for a repository ([Dev mode](./dev-mode.md#runtimes-kept-ready)).
- No host online: "No runtime host is available". Chosen host offline: "The runtime host is offline".

### Runtime status

Statuses: **Not started**, **Starting…**, **Installing** *tool*…, **Ready**, **Sleeping**, **Host offline**, **Could not start**.

- After an hour idle, a runtime goes **Sleeping**. The next prompt restarts it with its files.
- **Host offline**: it starts when the host returns, files intact.
- A runtime stopped or failed for 7 days is removed.

### Restarting or stopping a runtime

When **Ready**, the chat's owner and Editors can click the status:

- **Restart session**: a fresh agent process in the same runtime, with the conversation reloaded. Use it when the agent stops answering.
- **Stop runtime**: puts it to sleep.

Both stop the agent's current turn.

When a Claude Code or Codex process dies, Spyria restarts it. A prompt that failed before any output is resent once; otherwise the chat says "The agent restarted; send your message again".

### Runtime resources

- 2 GiB memory, 2 CPUs, 512 processes.
- Its own storage, kept while it sleeps: the chat's workspace, a home folder and a temporary folder.
- Runs as a non-root user; only its own folders can be written.

## Isolation and egress

- Runtimes on a host cannot reach each other where Docker isolates networks (Docker Engine on Linux; some desktop Docker products do not).
- A runtime never holds a member's key or GitHub token; its only GitHub credential is a short-lived read-only token for cloning, which the agent never sees.
- Outbound traffic is not filtered: the agent reaches whatever the host's network reaches. On a cloud host, block the metadata endpoint (`169.254.169.254`) and private ranges in the provider's firewall ([Operations](../guides/operations.md#outbound-traffic)).

## Limits and operator setup

- A host runs about 25 runtimes at once with Docker's default settings ([Operations](../guides/operations.md#many-runtimes-on-one-host) raises it).
- A host can sit behind an outbound proxy; runtimes get no proxy settings ([Operations](../guides/operations.md#behind-an-outbound-proxy)).
- Any single transfer between Spyria and a runtime is limited to 256 MiB; feature limits such as attachments and pushes are smaller.
- Two Spyria installs can share one machine's Docker without seeing each other's runtimes, as long as the operator gives each its own name when installing it.

## A member's own machine

Run Claude Code or Codex on your own subscription, on your computer. The sign-in never leaves it. **Never run it on a machine others use**: the agent runs as you and can read your sign-ins.

1. In **Profile > My machine**, click **Set up** on the Claude Code or Codex row and run the command on your computer.
2. Sign in once, in a terminal:
   - Claude Code: `docker exec -it spyria-host spyria-host login claude-code`, open the URL, sign in and paste the code.
   - Codex: `docker exec -it spyria-host spyria-host login codex`, open the URL and enter the one-time code. ChatGPT may first ask you to enable device code sign-in in its **Security** settings.
3. The row reads **Signed in**. In a new runtime chat, set **Runs on** to **Local · Claude Code** or **Local · Codex**.

On some installs the container has another name; the commands Spyria shows always use the right one.

If sign-in stays at "Waiting for spyria-host to connect to Spyria…", read `docker logs spyria-host`. When the machine shows **Offline**, **Start** shows the command to start it again; **Set up again** gives a fresh install command and keeps sign-ins.

### Sign-ins

- Sign-ins stay on your machine, outside runtimes. Tokens in the agent's output become `[redacted]` before events leave it.
- `spyria-host logout claude-code` (or `logout codex`, run with `docker exec` as above) deletes one. Codex logout is local only; to end the OpenAI session, log out of all devices in ChatGPT's **Security** settings.
- Expired: "Authentication required — sign in to *tool* again".
- Your machine installs the Spyria-tested version of each tool on first use; updating the host brings newer versions.

### What a machine session does

- Only the owner prompts; others read.
- A message sent mid-turn joins the running turn: Claude Code at once, Codex at its next step ([Agents](./agents.md#agent-chats)).
- Models come from your plan, chosen in the session chip; Spyria does not meter or budget them.
- The workspace's tools still go through Spyria, with the chat owner's access.
- Offline: prompts wait with "Your machine is offline". Without internet, Codex turns fail.

## Turning members' machines off

The switch **Members can run sessions on their own machine** is in **Workspace settings > Runtimes > Member local runtimes** (on by default). The section counts members using their machine, without naming them. When off, members cannot add a machine or start such a session (their profile says "Your workspace turned off sessions on members' machines"), and prompts in existing machine sessions get "Sessions on members' machines are turned off for this workspace".
