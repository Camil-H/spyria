# Machines

Agents run either on the workspace's runtime hosts (Pi) or on a member's own machine (Claude Code and Codex). What the agent does is in [Agents](./agents.md).

## Runtime hosts and runtimes

- A **runtime** is a sandboxed container, one per AI chat. Its files survive sleep (after an hour idle) and restarts; it is removed 7 days after it stops.
- A **runtime host** is a machine with Docker that runs Spyria's host program. It connects out to Spyria, so it needs no open port.

| | Workspace runtime host | A member's machine |
|---|---|---|
| Added by | an admin, in **Workspace settings > Runtimes** | the member, in **Profile > My machine** |
| Runs | Pi, for any member's AI chats | Claude Code and Codex, for its owner only |
| Model calls | the prompter's key, through Spyria's gateway | the owner's subscription |

Both are added with one command to run on the machine, `curl -fsSL <your Spyria address>/host.sh | sh -s -- <code>`. It downloads a short script from Spyria that checks Docker is running and starts the host's container; **Read the script**, next to the command, shows exactly what it runs ([Operations](../guides/operations.md#the-host-command)).

## Hosts Spyria creates

On a cloud install that keeps its state in its own cloud account, **Add runtime host** in **Workspace settings > Runtimes** offers **Hosted by Spyria**, chosen first, next to **Our machines**: Spyria creates a runtime host VM for the workspace, with no machine or command to bring ([decision 0051](../decisions/0051-hosts-created-by-the-instance.md)). The choice shows to whoever may manage runtime hosts, until the workspace has as many created hosts as the install allows (`created_hosts`, 1 by default). A Docker Compose install, or a cloud install with its own OpenTofu backend, never shows it: there **Add runtime host** only gives the command for a machine of your own.

- **Size:** Small, Medium or Large, about 6, 14 or 30 chats at once. **Edit** changes it; on a running host, the new size applies at its next start.
- **When idle:** stop after 30 minutes, 1 hour (the default) or 4 hours without a chat running, or keep it on. A chat sent while the host is stopped or stopping starts it, and says "Starting the runtime host: this takes about a minute".
- **Status:** Creating…, Starting…, Online, Stopping…, Stopped, or Could not start with the reason; **Start** or **Try again** starts it again. **Restart now** shows while it runs no chat. A machine that has not connected to Spyria 20 minutes after it started is deleted and shows Could not start; **Try again** creates a new one.
- **Machine hours this month** counts the hours the workspace's created hosts ran since the first of the month (UTC), per size; a stopped host is not counted. The operator sees the same total in `spyria workspaces`.
- **Remove** deletes the machine with its runtimes and their files. Removing the workspace deletes its created hosts too.

## Versions and updates

- **Update needed**: the host is too old for this Spyria and takes no work until it is updated. A host from the release that brought **Update now** or later stays connected and **Online**, runs no chat, and **Update now** updates it; an older one is refused and shows **Offline**. A chat waiting on such a host says so ("Your machine needs an update" on a member's machine, "The runtime host needs an update" on a workspace host), and the Runtimes card of Workspace settings counts the workspace hosts that need one.
- **Update available**: the host still works, but a newer version exists.

Both badges open the update dialog. Runtimes switch to the new version at their next start and keep their files.

**Update now** updates a connected host from Spyria, including a host too old for this Spyria that stays connected for it: the host pulls this Spyria's version of its own image, starts its replacement with the same settings, and hands over its connection; if the new host does not connect within five minutes, the old one takes over again. Whoever may manage the host sees it: an admin for a workspace host, the owner for their machine. The command to run on the host's machine stays behind **Update with a command instead**, and shows by itself once **Update now** is refused. Only the command shows when:

- the host is **Offline**;
- the host is older than the release that brought **Update now**: run the command once, and the next updates can use the button;
- the host refuses, and the dialog says why: it runs a locally built image, it is the install's own host (managed by Docker Compose, updated with `spyria upgrade`), Spyria does not run a release version, or the host already runs a newer version than Spyria.

## Removing a host

**Remove** disconnects a host or a member's machine for good; its runtimes stop. A host Spyria created is deleted, with its runtimes and their files. Tick **Also delete its runtimes and the files in them** to delete them from the machine too ([Operations](../guides/operations.md#removing-a-runtime-host)).

## Isolation and egress

- Runtimes cannot reach each other where Docker isolates networks (Docker Engine on Linux, not every desktop Docker).
- A runtime never holds a member's key or GitHub token.
- Outbound traffic is not filtered. On a cloud VM you set up yourself, block the metadata endpoint (`169.254.169.254`) and private ranges in the provider's firewall; the cloud modules do it for you.

## Behind an outbound proxy

Set `HTTPS_PROXY` (or `HTTP_PROXY`) and `NO_PROXY` before running the host command. Only the host's connection to Spyria uses the proxy ([Operations](../guides/operations.md#behind-an-outbound-proxy)).

## A member's own machine

Claude Code and Codex use your own subscription, on your computer; the sign-in never leaves it. **Never set it up on a machine others use**: the agent runs as you.

1. In **Profile > My machine**, click **Set up** on the Claude Code or Codex row and run the command.
2. Sign in once with the `login` command Spyria shows, then open the URL it prints.
3. In a new AI chat, set **Runs on** to **Local · Claude Code** or **Local · Codex**.

Only you prompt; others read. Model calls are not metered or budgeted, while the workspace's tools still go through Spyria with your access.

Admins can turn this off in **Workspace settings > Runtimes > Member local runtimes** (on by default). When off, members cannot add a machine or start such a session, and existing ones refuse prompts.
