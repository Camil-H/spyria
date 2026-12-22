# 0054. A workspace keeps its history for a period: hidden when it ends, deleted 7 days later

Amends [decision 0001](0001-postgres-source-of-truth.md) (the event store is append-only, with two exceptions).

## Context

Starter keeps 90 days of history ([decision 0053](0053-plans-and-billing.md)), and Enterprise clients ask to choose how long their history is kept, often to keep it for less. Both need messages to be deleted, and messages live as events in an append-only store, which only the workspace purge and a deleted message's redaction may change.

A downgrade, or a failed payment, should not erase years of history at once with no way back. Hiding first and deleting later leaves time to upgrade.

## Decision

- **Each workspace has a history period.** It is 90 days on Starter, which nobody can change, and unlimited on Team. On Enterprise it is unlimited by default; Admins with the new permission `history.manage`, held by Admin, can set it to 30 or 90 days, or 1, 2, 5 or 7 years, in **Workspace settings › History**. With billing off ([decision 0053](0053-plans-and-billing.md)), the setting is offered on every workspace.
- **The unit is a message, dated by when it was posted.** A message older than the period goes with all its events (posted, replied, edited, deleted) and its attachments, even if it was edited later. A reply is a message of its own, dated by its own posting. A pull request or dev-loop card is updated in place by pushes, webhooks and the loop, so it is dated by its last change instead: one still being worked on stays, and one untouched for the period goes like any message. The date is `messages.history_dated_at`, set by a trigger from the card's last `message.step_changed` event, so a rebuild gives the same date; every filter, the job and the event-store trigger compare against it. A fork copies a chat's pull request card only while it is kept. Chats and channels stay, with their names and participants. A chat whose messages are all gone shows "Messages older than 90 days were deleted", with the workspace's period.
- **When the period ends, a message is hidden.** It no longer syncs to any client, does not show in search, and is not returned by the public-chat tools or by any tool an agent calls. A reply whose parent is hidden shows "The original message is older than 90 days". Upgrading, or making the period longer, shows the message again while it still exists. Each reply keeps the posting date of its original in `messages.original_created_at`, set by a trigger when the row is written, and set to the epoch once the original is deleted, so a reply whose original is hidden or gone shows on its own in the chat, on every plan, through a plain date comparison that runs the same in the browser and on the server (Zero refuses `not(exists())` in the browser). The browser works the history date out from the workspace’s plan and chosen period, both synced through Zero (only the `workspace_id` and `plan` columns of `workspace_plans` are published), so it follows an upgrade or a new period at once; it passes that date to the chat query, and the server ignores it and applies its own, computed by the same rule.
- **Seven days later, it is deleted.** A daily job, `history.retention`, deletes for each workspace the messages dated before its period plus 7 days (by posting, or by last change for a card), with their events, attachments and `messages` rows, then the agent events (`agent.event`) dated by their own `created_at` before that cutoff, except the ones recording session state, which a resumed session needs. It works in batches, each in its own transaction, and re-checks each message's date once it holds the locks. Before deleting a pull request card's events, it copies the audit log's entries for that pull request (opened, merged, closed, reopened, turned into a draft) into `workspace_events`, where the audit retention governs them. Each chat records in `chats.last_expired_seq` the highest event number the job deleted, and a new event is numbered after it, so a number is never used twice and a read marker never stands ahead of new messages. A shorter period chosen by an Admin, or the switch to Starter, therefore deletes nothing for 7 days. The screen says so before the change is confirmed.
- **The event store's third exception.** The trigger lets a delete through when the transaction sets `spyria.expiring_history` to the event's workspace id, and the event belongs to a message dated before that workspace's period plus 7 days (`messages.history_dated_at`), or, for an `agent.event` or a posted message with no row left, was itself created before it, as the trigger reads both from the tables itself. A bug in the job cannot delete newer history.
- **Nothing is deleted from a suspended workspace** ([decision 0052](0052-workspace-suspension-and-operator-log.md)), as a suspension may be a legal hold. The job resumes when the workspace does.
- **Workspace events are not chat history.** The audit log keeps its own records whatever the period, including the last text of a deleted message (`deleted_message_texts`), which only the audit retention removes.
- **A hidden message can no longer change.** Editing or deleting a message older than the period is refused as not found, while pushes and GitHub webhooks still update a pull request card out of the period, which dates it afresh and brings it back; each run locks the chats of its batch before deleting, so a write in progress either lands before the run deletes it or finds it gone.
- **A reply may outlive its original, but never points at another workspace.** The foreign keys from a reply, thread reply or quote to its message are dropped so the reply survives the deletion; a trigger, `messages_references_same_workspace`, refuses with the same foreign-key error an id that exists only in another workspace.
- **A workspace event records each run that deleted something**: the cutoff and the number of messages and attachments deleted, with the system actor `history.retention` ([decision 0024](0024-typed-actors-on-events.md)).

## Alternatives

- **Delete as soon as the period ends.** Simpler, but a failed payment or a mistaken setting would lose history that an upgrade a day later could not bring back.
- **Hide only, never delete.** It costs storage forever for history nobody can read, and a client choosing a short period wants it gone.
- **A long grace period, such as a year.** Upgrading would bring back more history, but a client who chose a shorter period would wait a year for it to be deleted.
- **Delete by event, not by message.** A message posted 100 days ago and edited 10 days ago would keep its edit without its original, which reads as nonsense.
- **Copy old history to cold storage before deleting.** That would be a second store of what the client asked to have deleted.

## Consequences

- A Starter workspace shows 90 days of history, and an upgrade within 7 days of a message being hidden brings it back.
- An Admin who shortens the period, or a workspace that falls to Starter, has 7 days to change their mind.
- Rebuilding the `messages` projection gives the same result after a deletion, since the message's events are deleted with it.
- History an agent already read stays in its context, its session files on a runtime, or a member's own Claude Code or Codex, which Spyria does not reach.
- The gates on the event trigger test the third exception: a delete inside the period is refused, as is one without the setting or naming another workspace.
