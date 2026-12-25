# Dev mode

A dev chat is an AI chat on a GitHub repository: the agent works in a clone in the chat's runtime, on its own branch, and members push and open pull requests with their own GitHub account.

## How the pieces fit

| Piece | Set up by | Used for |
|---|---|---|
| The workspace's GitHub App | an admin, in **Workspace settings > GitHub** | listing the repositories, cloning and fetching with short-lived read-only tokens, pull request and check events |
| A member's GitHub account | each member, in **Profile > MCP connections** | pushes and pull requests, authored by that member |
| The runtime | the chat's first prompt | the clone, where the agent edits, builds and commits |
| The Spyria server | always | pushing and calling GitHub's API |

A member's GitHub token never enters a runtime or a browser. The runtime hands the server only the new commits of the working branch (at most 12 MB); the server checks them and pushes with the publishing member's token, never forcing. The agent reaches GitHub through server-side tools (`push_branch`, `open_pull_request`, `read_checks`…), since `git push`, `gh` and the API have no credential inside the runtime.

## Repositories

A workspace uses exactly the repositories granted to its GitHub App's installations; to add one, change the installation on GitHub. In **Workspace settings > GitHub**, each repository has a checkbox per workspace role deciding who may start a dev chat on it: ticked by default for every role but External guest, which uses no repository until one is ticked for it.

The App needs **Contents**, **Pull requests** and **Workflows** write, and **Issues**, **Checks**, **Actions** and **Metadata** read.

## Clone and setup script

When the runtime starts, Spyria clones the repository with a read-only token the agent never sees, and checks out the chat's working branch (`spyria/<chat name>-<id>`), continuing it when it is already on GitHub. Commits are authored by the chat owner. Rules files come with the clone: Pi and Codex read `AGENTS.md`, Claude Code `CLAUDE.md`.

**Fork into my session** on a dev chat asks which branch the fork works on: **New branch**, started from the branch picked under **Starts from**: the chat's working branch (the default), the chat's base branch, or any other branch of the repository; or **Use a branch**, picked from the repository's branches like the base branch of a new chat. A new branch may start from the base branch, but **Use a branch** does not offer the chat's base branch or the repository's default branch, and Spyria never pushes onto either: changes reach them through a pull request. A fork on the chat's own working branch carries its open pull request.

The setup command is set per repository in **Workspace settings > Runtimes > Setup commands**, with a default for the others; nothing runs without one, so set `sh .spyria/setup.sh` to run a script in the repository. Setup:

- runs after the clone and before the agent starts;
- runs again on every runtime restart, so make it safe and fast to run twice;
- is readable by every member, so it must hold no secret.

Package downloads are cached per repository and chat owner on each host.

### Runtimes kept ready

A repository can keep up to 5 runtimes ready (0 by default), cloned on the default branch with setup already run, so a new dev chat on that branch starts at once. After setup succeeds in a runtime kept ready, the host keeps a snapshot every new runtime of the repository starts from. The snapshot is shared by every chat on the repository on that host: keep secrets out of what setup writes to disk.

## Quality gates

With quality gates on, the agent checks its own work before the owner sees it: it calls `finish_work`, then Spyria runs the repository's gates in order.

| Gate | Passes when |
|---|---|
| **Command** | a command run in the runtime, with setup's `PATH`, exits 0 within its timeout |
| **Code review** | a fresh subagent reviewing the diff against the rules files finds nothing important; nits and pre-existing findings never block |
| **Pull request** | the branch is pushed and the pull request opened or updated, with the owner's account and `finish_work`'s title and description |
| **CI** | every check of the pushed commit passes; if the pull request conflicts with its base, the base is merged in the runtime first and the agent resolves any conflict |

Each gate but the pull request either sends the failure back to the agent, up to a number of times set per gate, or hands over to the owner. After a fix, the gates run again from the first. The default set is a code review, the pull request and CI.

The run hands over to the owner when every gate passed ("Ready for your review on pull request #N"), a gate keeps failing, the agent ends a turn without `finish_work`, the run hits its time or cost limit or an AI budget, a member writes in the chat, the owner or an Editor presses **Stop**, or the gates are turned off. Only the owner's prompts start a run, and the gates' messages run on the owner's key.

### Several pull requests in one chat

A chat can work through several pull requests, one branch at a time, without losing the agent's context.

- **What is left.** When the agent calls `finish_work`, it can say what comes after this pull request. The Quality gates card shows it as **After merge**.
- **Continuing after a merge.** Once that pull request is merged, the chat continues on its own: a Quality gates prompt tells the agent what was merged and what was left, and the agent calls `start_branch` to start a new branch from the updated base, then works until `finish_work` again.
- **Continuing after a review.** When someone with write access to the repository submits a **Request changes** review with a comment on the chat's current pull request, a Quality gates prompt gives the agent the review's comments. The agent makes the changes and calls `finish_work`, and the gates run again on the same pull request. If gates are still running, the review waits until they end. Approvals, comment-only reviews, dismissed reviews, loose comments and bots never wake the chat, and each review wakes it at most once. The agent does not reply on GitHub.
- **Turning it off.** The owner can turn off **Continue on its own** on the latest card: the chat then continues neither after a merge nor after a review. A pull request closed without merging never continues.
- **Automatic runs in a row.** This rule caps how many runs follow each other without a member's prompt, counting both merges and reviews (5 by default, 0 never continues). Past it, the chat says "Stopped after N automatic runs in a row: write to continue". The owner's AI budget is checked before each one.
- **Starting a branch.** Only the agent starts a branch, on the owner's prompts: ask it to. It refuses while the current pull request is open, or while a commit or a change is in no pull request.
- **The Changes tab.** Uncommitted changes come first, then the current pull request with its branch's commits. Earlier pull requests come below, folded until opened, each with its last 30 commits read from GitHub. The header chip shows only the current pull request.
