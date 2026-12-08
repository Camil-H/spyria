# 0044. Projects belong to one person, and each participant files a chat in their own

## Context

A project was shared by the whole workspace and a chat sat in one project, for everyone. Filing a chat changed every participant's sidebar, so it needed `chat.admin` and was recorded in the chat's history. Members who shared a chat could not organize it their own way, a guest saw the names of every project in the workspace, and a member who only read a chat could not file it at all.

## Decision

- **A project has an owner.** Only its owner sees it, renames it or archives it; to anyone else it does not exist, and asking for it is refused as not found. Every member can create projects, guests included.
- **Where a chat is filed is stored per participant**, on their `chat_participants` row next to their sidebar position. A foreign key to the project's owner and id lets Postgres refuse a placement in someone else's project.
- **Filing is personal, like ordering the sidebar.** Any participant files a chat in their own projects without `chat.admin`, and no chat event is recorded. Old `chat.moved` events stay in the history, which is append-only.
- **Archiving a project** takes its chats out of the owner's project. Archiving them with it still needs `chat.admin` on each, since archiving a chat changes it for everyone.
- **A new chat** is filed where its creator chose; a chat started from another is filed where its starter filed the source.
- **Nothing reads a chat's project anymore.** The spend report no longer breaks costs down by project, and the public chats list and the joinable chats no longer show one.
- **Shared projects were deleted on upgrade.** Every chat starts loose and each member files it again.

## Consequences

- The Zero `projects` query returns only the caller's projects. Participant rows of a chat still reach every participant, so another participant's project id, never its name, reaches the client, as their sidebar position already did.
- Costs can no longer be grouped by a team's project. A shared grouping would have to come back as its own concept rather than as a sidebar folder.
- Links to the spend report narrowed to a project are refused as an invalid filter.
