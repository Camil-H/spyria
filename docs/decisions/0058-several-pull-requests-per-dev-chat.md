# 0058. A dev chat works through several pull requests, one branch at a time

Amends [decision 0025](0025-dev-loop.md) (quality gates). Amended by [decision 0059](0059-wake-on-review.md) (wake on review).

## Context

A dev chat had one working branch for its whole life, so it had one pull request. Work larger than one pull request meant a new chat for each part. The agent lost the context it had built, and the owner had to restart it by hand after every merge. Claude Code and Codex already work across many steps in one session, and they keep their own context and memory. The limit came from Spyria, not from the harnesses.

## Decision

- **The agent starts the next branch.** `start_branch`, a tool of the `github` tool server, takes the name of the next piece of work. It creates `spyria/<name>-<chat id>` from the latest base branch and makes it the chat's working branch. Only the agent starts a branch, and only on the owner's prompts (an owner who wants one asks the agent). The tool refuses while the working branch's pull request is open, while the tree has uncommitted changes, and while a commit of the branch is in no pull request. The event log records the start as `branch.started`.
- **`finish_work` says what is left.** Its optional `remaining` field names the work that comes after this pull request. The Quality gates card shows it as **After merge**.
- **A merge wakes the chat.** When GitHub reports the pull request of the latest gates run as merged, and that run named what is left, Spyria posts a Quality gates prompt on the owner's behalf. The prompt gives the merge and what is left, and asks the agent to call `start_branch` and go on, or to say that nothing remains. A pull request closed without merging, a run that named nothing left, an archived chat, or an owner who left the workspace leaves the chat quiet. So does a GitHub delivery seen twice.
- **The owner can turn it off for one run.** **Continue after merge** is a switch on the latest Quality gates card, on by default, and only the owner can change it.
- **Continuations are capped.** **Pull requests in a row after merges** in the gates rules caps how many runs follow each other without a member's prompt. It defaults to 5, and 0 never continues. Past the cap, Spyria writes "Stopped after N pull requests in a row: write to continue". An owner's own prompt starts the count again. The owner's AI budget is checked before each continuation, as before each automatic step.
- **The Changes tab groups the work by pull request.** Uncommitted changes come first. Then the current branch's pull request, with that branch's commits under it. The earlier pull requests come below, newest first, each folded until opened. Their commits are read from GitHub with the App's read-only token, at most their last 30. The header chip shows only the current branch's pull request.

## Consequences

- A chat continues on the owner's key and rights after a merge it did not type a prompt for. The owner agreed to this by naming what is left, through the agent, and can turn it off on the card or for the whole repository in the rules.
- The harness keeps its context across pull requests. Spyria passes on only what `finish_work` said was left.
- No migration: the working branch, the pull request cards and the gates runs keep their shapes, and a card now records its head branch.
- A card recorded before it held its head branch counts as the working branch's only while it is open, since an open one stops a new branch from starting. A merged or closed one is an earlier pull request, so it no longer sits over the commits of the branch started after it.
- A branch start is in the event log, not in the audit log.
