# 0050. The operator sees workspace metadata and offboards a workspace

Amends [decision 0048](0048-workspaces-created-by-operator-link.md): `workspace_links` records a link when it is printed, with an optional note, and the `spyria` tool reaches the server through a signed operator API, which 0048 set aside.

## Context

The operator of an instance shared by several organizations needs to know who is on it and to let a client go. Until now they could not list the workspaces of a cloud install at all. The `spyria` tool reaches the database of a one-machine install only through `docker compose exec`, and a cloud install's database not at all. They could not list the links they had printed either, since a link was recorded only once used or revoked. Letting a client go took an Admin of that workspace deleting it, a seven-day wait, and nothing for the client to take away.

## Decision

- **An operator API, signed with the link key.** The server answers `/operator/*` only to a request signed with HMAC-SHA-384 ([decision 0041](0041-cnsa-2-for-tls-and-hashes.md)) under the key that signs workspace links, derived from `SPYRIA_TOKEN_SECRET`. The `spyria` tool already holds that key on a one-machine install (`.env`) and on a cloud install (the OpenTofu state). The signature covers the method, the path, the time, a random nonce and a hash of the body. The server refuses it more than five minutes from its own clock, and accepts each signature once: it keeps the signatures it accepted until they expire, so a request copied from a proxy log cannot be sent again, later or against another path. That memory is the server process's own, which suffices because every install runs one server; a restart within those five minutes forgets it. Bodies are capped at 64 KB before the signature is checked. There is no session, no UI and no account: whoever holds `SPYRIA_TOKEN_SECRET` already runs the instance.
- **The operator sees metadata only, never content.** `spyria workspaces` lists each workspace's id, name, creation date, active member count, sign-in (accounts of the instance, or its own provider and that provider's issuer) and verified claimed domains. No route of the operator API reads a chat, a message, a file or a member's address. The one exception is the archive made while removing a workspace (below), which exists to hand that content back.
- **`workspace_links` records a link when it is printed.** `spyria workspace-link` records the link's id, expiry and an optional note (`--note "Umbrella Corp"`, 200 characters at most, written by the operator, naming whom the link is for) before printing it, and prints nothing if the server does not record it. Spending or revoking it marks that row, and a link printed before this decision, with no row, is still spent or revoked as before. The check now allows a row that is neither used nor revoked, but never one that is both. `spyria workspace-link --list` shows each link as pending, used, revoked or expired. The table still has no `workspace_id`. The note is the operator's label for a client, not a person's details.
- **`spyria workspace-remove <id>` offboards a workspace in three steps, each checking the workspace's name, which the operator types.**
  1. **Close.** The server deletes the workspace exactly as an Admin's deletion does: its sessions end, its queued work is cancelled, its runtimes stop, a halt job follows after the job lease (6 minutes) to stop runtimes that were still starting, and its purge waits seven days. From then on nobody adds content to it.
  2. **Export.** The server streams an archive of the closed workspace (its members with their addresses and roles, its chats, its chat events, its audit events and its files, as gzipped JSON lines) from one consistent snapshot. Each file comes as a record of its metadata followed by its content in 3 MB slices, so the server holds one slice at a time whatever the files' size, and the tool checks that every declared slice arrived. A download that stops reading for five minutes ends the snapshot's transaction, so a stalled export holds no locks. It refuses before the workspace is closed and once its purge is due. The tool writes it to a file only the operator can read and checks that it is complete. If the export fails, the workspace stays closed with nothing erased, and running the command again retries it.
  3. **Purge.** In one transaction, the server releases the workspace's domain claims, so another workspace can claim them, and brings the purge forward to the later of now and the end of the job lease after closing. Both times come from the database's clock, and the queued purge job is moved to that same time, so the purge is due when the job runs and always follows the halt.
  A workspace whose Admin already deleted it is closed already: its one purge job is brought forward instead of a second being added.

## Alternatives

- **An operator page in the web app.** It needs an operator identity, sign-in and permissions beside the workspace ones, all for a few commands an operator runs from a terminal anyway.
- **Commands run through `docker compose exec` against the database**, like the existing operator CLI. They need no API, but they reach only a one-machine install, and the operator of a shared instance is the one most likely to run it on a cloud.
- **A bearer token derived from the secret.** It is simpler, but a token that leaks into a proxy log works until the secret changes. A signature binds each request to its path, body and time.
- **Remove without an archive and leave the export to the client's Admin.** A client often leaves because their Admin is gone or their contract ended, and an instance has no self-serve export today.
- **Encrypt the archive to the client.** It keeps the content from the operator's machine, but it needs a key from the client before offboarding. The archive is client data in the operator's hands for as long as it takes to hand it over, and the tool says so.
- **Export first, then close and purge.** Simpler, and a failed export leaves the workspace open, but anything written while a large archive downloads would be erased without being archived.
- **Record accepted signatures in Postgres.** It survives a restart and suits several server processes, but it needs another table without `workspace_id` for a five-minute memory that one server keeps itself.

## Consequences

- The operator of a shared instance lists its workspaces and links and offboards a client from the folder of its setup, on one machine or a cloud, with no database access.
- Anyone holding `SPYRIA_TOKEN_SECRET` can erase any workspace, and, through the archive, read it. This was already true through the database. It is now one command away, behind a typed confirmation.
- A removal erases nothing before six minutes after the workspace was closed, the time a runtime start already under way needs to be stopped.
- Changing `SPYRIA_TOKEN_SECRET` voids the operator's signatures with the unused links.
- The archive's records keep the column names of their tables, so a format change shows in its `format` field.
