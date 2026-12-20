# 0052. The operator suspends a workspace, and keeps a log that outlives it

Amends [decision 0048](0048-workspaces-created-by-operator-link.md) (`workspace_links` the third and last table without `workspace_id`) and [decision 0050](0050-operator-view-and-offboarding.md) (the operator can only close a workspace on its way to being erased, and that removal is recorded only in server logs and in the workspace's own audit events, which the purge erases).

## Context

The operator of an instance serving several organizations sometimes has to keep a client out without letting it go: an unpaid invoice, or a legal hold that forbids erasing anything. The only tool so far is `spyria workspace-remove`, which erases the workspace a few minutes after exporting it. An Admin's deletion starts a seven-day countdown to the same erase.

Once a workspace is erased, nothing on the instance says it existed. Its audit events are erased with it, and server logs are rotated. An operator who has to prove that they offboarded a client, when they did it and which archive they handed over, has only their own notes.

## Decision

- **`spyria workspace-suspend <id>` suspends a workspace, and `spyria workspace-resume <id>` turns it back on.** Both go through the operator API ([decision 0050](0050-operator-view-and-offboarding.md)) and send the workspace's name, which the operator types to suspend it. A workspace that is being removed is neither suspended nor turned back on. A suspended workspace can still be removed: once closed it follows the rules of a closed workspace, and its purge erases it as usual. Suspending sets `workspaces.suspended_at`. Nothing is erased, and resuming clears it.
- **Nobody signs in to a suspended workspace.** Suspending ends its sessions, as closing does. No session opens for it, so a session token issued before that is refused at its next use, and its runtimes' model and delegation tokens are refused as well, even from a runtime that is still starting. A person who signs in only to it is told so plainly: it is suspended, nothing in it is erased, and it opens again when the people who run the instance turn it back on. Its claimed domains stay claimed, so no other workspace can take them in the meantime, and no guest code is mailed for it.
- **Its machines stop, and nothing is cancelled.** Suspending stops its running runtimes, which keep their files. Its halt job runs at once and again once the job lease has passed (6 minutes). Each run stops what is now running, removes the runtimes kept ready, and sets its created hosts ([decision 0051](0051-hosts-created-by-the-instance.md)) to stopped, so the client pays for no compute while it is suspended. A runtime still starting or installing is recorded as stopped and keeps its files: the start under way, however long it takes, sees that and stops its sandbox once it is up. Only a runtime still being created, which has no files yet, is removed, as closing does. The halt reads the suspension with a share lock on the workspace row, so a halt that meets a resume waits for it and then does nothing. The job worker leaves the workspace's queued jobs (prompts, sweeps, syncs) queued, as it does for a closed workspace, and runs only the jobs that stop things and the starts of its runtimes, so a start that failed and is retried stops the sandbox it left up. Resuming lets them run, starts again the created hosts set to **Keep it on**, and queues the workspace's sweeps, which refill the runtimes kept ready. A created host that stops when idle stays stopped until a prompt needs it, as usual.
- **`operator_log` is the fourth table without `workspace_id`.** It records each time the operator closes, exports, removes, suspends or resumes a workspace, and each time any workspace is erased, whoever deleted it. Each row holds the action, the time from the database's clock, the workspace's id and name, and, for a removal, the archive: its file name, size and SHA-256, which the `spyria` tool computes from the file it wrote and checked, and its count of each kind of record. Its column is `target_workspace_id`, not `workspace_id`, so the purge, which erases every table with a `workspace_id`, leaves it. It holds no content and nothing about a person. A trigger refuses any update or delete, so a row stays for the life of the instance. `spyria operator-log` lists it.

## Alternatives

- **Suspend by closing without the purge.** Closing already signs everyone out and stops runtimes, but it also cancels queued jobs, removes runtimes that are still starting, and is shown to members as a deletion. Every check that a workspace is closed would have to tell a suspension from a deletion anyway.
- **Erase the queued jobs and replay nothing.** Simpler for the worker, but a prompt queued before the suspension would be lost, which resuming cannot undo.
- **Remove the created hosts' machines while suspended.** It saves their disks too, but it deletes their runtimes' files and setup snapshots, which resuming cannot bring back.
- **Keep the log in the workspace's audit events, and keep those through the purge.** It needs an exception to the purge, and the audit events of an erased workspace would still be rows of a workspace that no longer exists, readable by no one.
- **Keep the log on the operator's machine.** The `spyria` tool could append to a file, but it would miss what an Admin's deletion erases, and an operator with two machines would hold two logs.

## Consequences

- An unpaid invoice or a legal hold is one command, and turning a client back on is another, with nothing lost in between.
- A suspended workspace's members see the sign-in screen, then the reason. Their prompts wait, and run when it is resumed.
- Its stopped created hosts keep their disks, which the cloud still bills, and record no machine hours while stopped.
- The instance keeps one row per action on a workspace forever, including the name of every workspace it erased. The name is the client's label, not a person's details.
- The gates checking `workspace_id` name `operator_log` as an instance table next to `users`, `account_identities` and `workspace_links`.
