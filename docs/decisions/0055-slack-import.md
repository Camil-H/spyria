# 0055. Enterprise workspaces import a Slack export

Amends [decision 0024](0024-typed-actors-on-events.md) (the kinds of actor).

## Context

An organization moving to Spyria from Slack leaves years of channels behind, and that history is often the reason it hesitates. Slack lets a workspace's owners export it as a ZIP file: `users.json`, `channels.json` (and `groups.json`, `dms.json` and `mpims.json` when the export includes private channels and direct messages, which Slack offers on its Business+ and Enterprise Grid plans), then one JSON file per channel per day, with links to the files posted. The format is stable and well known.

Microsoft Teams has no such export. Its history comes from Microsoft Graph, under the customer's admin consent, with export APIs that Microsoft charges per message, or from a Purview eDiscovery export. It is left to an assisted migration, outside the product.

## Decision

- **Enterprise only.** On a hosted instance, the import is offered to Enterprise workspaces ([decision 0053](0053-plans-and-billing.md)), and with billing off to every workspace. Admins with `history.manage` ([decision 0054](0054-history-retention.md)) open **Workspace settings › Import from Slack** and upload the export ZIP, which is stored until the import ends and then deleted.
- **A preview first.** The import reads the ZIP and shows the channels, the number of messages and files, and how each Slack person matches. The Admin picks the channels, then starts the import. It runs as jobs, shows its progress, and can be stopped; what it already imported stays.
- **People are matched by email.**
  - A Slack person whose address is a member's is that member.
  - Anyone else becomes an imported identity: a name and an address, with no account, shown as "Name (from Slack)". When someone with that address later joins, their imported messages show as theirs, because the author is resolved when the message is read and the events are not rewritten. Bots are imported identities with their bot name.
  - Nobody is invited or given a seat by the import.
- **An imported author is a new kind of actor**, `imported`, holding the source and the Slack user id. `imported_identities` maps `(workspace_id, source, source_user_id)` to the name, the address and, once matched, the member.
- **Channels become channels.**
  - A public channel becomes a public channel, and a private channel a private one with its matched members.
  - Direct and group messages, when the export has them, become private chats of their matched participants.
  - A name already used in the workspace gets " (Slack)" added.
  - Archived channels are imported archived.
- **Messages keep their time, author and thread.**
  - Each message is posted with its original time, threads become replies, and the last edit is the text kept.
  - Slack's formatting and mentions are converted: a mention of a matched person becomes a mention, anyone else's becomes their name.
  - Each message records its Slack channel and timestamp, so running the import again skips what is already there.
  - The history period applies to the original time ([decision 0054](0054-history-retention.md)): a message already older than the period is not imported.
- **Files are downloaded from the links in the export**, which carry Slack's access token: the links are never logged, stored or shown. A file that cannot be downloaded leaves a line in its message naming it as not imported.
- **Not imported:** reactions, pins, bookmarks, canvases, huddles, apps, workflows and Slack Connect settings.
- **A workspace event records the import**, with the Admin, the channels and the counts imported.

## Alternatives

- **Import through Slack's API with a bot token.** It needs a Slack app installed by the customer's Slack admin and is rate limited, while the export is a file they can already make.
- **Invite everyone found in the export.** It would bill seats for people who may never join.
- **Rewrite the imported events once a person joins.** It would break the append-only store for a display name.
- **Offer Teams in the same screen.** Microsoft's export costs money per message and needs an approved app with admin consent, so a self-serve import would fail for most customers.

## Consequences

- An Enterprise customer brings its Slack history in one upload, and its people find their past messages when they join.
- An import adds messages that predate the workspace, so the history can start years before it was created.
- Teams customers get an assisted migration, priced in their Enterprise contract.
