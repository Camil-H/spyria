# Dev mode

A dev chat is a runtime chat attached to a GitHub repository: the agent works in a clone inside the chat's runtime, and members push and open pull requests with their own GitHub account. Admins create the GitHub App from **Workspace settings** > **GitHub** ([Administration](./admin.md#github)).

## How the pieces fit

| Piece | Who sets it up | What it is used for |
|---|---|---|
| The workspace's GitHub App | An admin (**Workspace settings** > **GitHub**) | Lists the repositories the workspace may use, clones them and fetches branches with short-lived read-only access, reports pull request changes |
| A member's GitHub account | Each member (**Profile** > **Connections** > **Connect** on GitHub) | Pushes and pull requests, so GitHub shows the member as the author |
| The runtime | Started by the chat's first prompt | Holds the clone; the agent edits, builds and commits there |
| The Spyria server | Always | Pushes the branch and talks to GitHub's API |

A member's GitHub token never enters a runtime or a browser; the runtime only ever gets a short-lived read-only token for cloning, which the agent never sees. When a member's token cannot be refreshed, the connection shows as needing reconnection.

## Repositories

A workspace can use exactly the repositories granted to its GitHub App's installations. **Workspace settings** > **GitHub** lists them; to add one, change the installation on GitHub. Each repository has a checkbox per workspace role, all ticked by default: a member whose role is unticked cannot start a dev chat on it or fork one of its dev chats into a new chat. Dev chats already on it keep working, and the agent's `read_repository` still reads it. The one-click setup creates the App with these permissions:

| Permission | Access | Why |
|---|---|---|
| Contents | write | clone, fetch branches, push the working branch |
| Pull requests | write | open and update pull requests, read review threads |
| Issues | read | let the agent read issues |
| Checks | read | show check results, let the agent read why a check failed |
| Actions | read | let the agent read the log of a failing GitHub Actions job |
| Metadata | read | required by GitHub |
| Workflows | write | push a branch that changes files under `.github/workflows` |

Events: `pull_request`, `pull_request_review`, `pull_request_review_comment`, `pull_request_review_thread`, `check_suite`, `check_run`.

An App created before Spyria asked for **Issues**, **Actions** or **Workflows** lacks that permission. Add it in the App's settings on GitHub (**Issues: Read-only**, **Actions: Read-only**, **Workflows: Read and write**), then accept it on the installation. Until then:

- `list_issues` and `read_issue` answer "Ask a GitHub admin to accept the Issues permission for this workspace's GitHub App".
- `read_checks` reads annotations only and says "Logs not read: Ask a GitHub admin to accept the Actions permission for this workspace's GitHub App".
- GitHub refuses to push a branch that changes a file under `.github/workflows`.

## Creating a dev chat

In **New chat**, answer No to "Is it public", choose **AI chat**, and answer Yes to "Does it need GitHub access?". Then pick a **Repository** (one your role may use) and a **Base branch** (the default branch is preselected). Without a GitHub App the dialog says "Connect GitHub in Workspace settings" instead.

The chat gets its own working branch, `spyria/<chat name slug>-<6 characters of the chat id>`, created from the base branch.

### Forking a dev chat

A fork of a dev chat continues where the original stopped: it starts from the original's working branch as pushed to GitHub. From the fork icon's menu, choose:

- **Keep branch**: the fork works on the same branch and shows the open pull request card, so a push updates that pull request. GitHub decides whether the prompting member may write to it.
- **New branch from**: the fork gets a new working branch on top of the original's and opens its own pull request.

Commits the original never pushed stay in its runtime. If the original's branch was never pushed, the fork starts from the base.

## Clone and setup script

When the chat's runtime starts, Spyria clones the repository and checks out the working branch.

- The clone uses a short-lived read-only token the agent never sees.
- The runtime's start, clone included, has 2 minutes. A failed clone shows "The repository could not be cloned" with git's reason.
- The clone's git identity is the chat owner, so the agent's commits show the owner as author: their GitHub login and no-reply address when their GitHub account is linked, else their Spyria name and a no-reply address.

### The setup command

The setup command is set per repository in **Workspace settings > Runtimes > Setup commands**, with a default for the others. Nothing runs without one, even if the repository has a `.spyria/setup.sh`: set `sh .spyria/setup.sh` to run it. Members who manage runtime hosts set them. Every member can read them, so they must hold no secret. Setup runs without any token.

- It runs after the clone and before the agent starts, as a step in the chat with live output. Meanwhile the chat says **Setting up the repository…**, and **Stop** ends a waiting prompt.
- If it fails, the chat shows its exit code and last lines, and the agent starts anyway.
- It has 45 minutes. Past that it is stopped and the chat shows a notice with its last lines.
- A runtime that restarts keeps its clone and installed tools, but runs setup again. Make setup safe to run twice and fast the second time (`command -v bun || …`).

What setup installs reaches the agent, the quality gate commands and the git hooks:

- `~/.local/bin`, `~/.bun/bin`, `~/.cargo/bin`, `~/.deno/bin`, `~/go/bin` and `~/.local/share/mise/shims` come first on `PATH`.
- For anything else, write directories to `$SPYRIA_PATH` and `NAME=value` lines to `$SPYRIA_ENV`, like GitHub Actions' `$GITHUB_PATH` and `$GITHUB_ENV`: `echo "$PWD/node_modules/.bin" >> "$SPYRIA_PATH"`. A variable there cannot replace `PATH`, `HOME`, the runtime's own variables or the agent's credentials.

Package downloads (bun, npm, pnpm, yarn, uv, pip, Go modules) are cached per repository and chat owner, shared by the owner's runtimes on the same host. Other members' runtimes never share it. A member who can prompt in one of the owner's chats can change what that cache holds, so the owner's other chats on the repository may install from it: keep a chat private when that matters.

Rules files come with the clone. Pi loads `AGENTS.md` (or `CLAUDE.md`), Claude Code reads `CLAUDE.md`, Codex reads `AGENTS.md`. To give all three the same rules, keep an `AGENTS.md` and a `CLAUDE.md` that points to it.

### Runtimes kept ready

A repository's setup command can keep up to 5 runtimes ready (**Runtimes kept ready**, 0 by default). Spyria keeps that many runtimes started with the default branch cloned and setup already run, so a new dev chat starts at once.

- A new dev chat on the repository's default branch takes a ready runtime and reads **Ready** right away. Setup runs again only if the default branch moved or setup failed there.
- Chats on another base branch, and chats on members' machines, start their runtime as usual.
- A runtime kept ready belongs to no chat or member. No agent runs in it until a chat takes it.
- Each counts as a runtime on its host but never takes the host's last place.
- After setup succeeds in a runtime kept ready, the host keeps a snapshot of it. Every new runtime of the repository on that host starts from it, so setup has little left to install. No chat can change the snapshot.
- Keep secrets out of what setup writes to disk: the snapshot hands it to every chat of the repository on that host.

## The side panel

Dev chats use the right panel's **Changes** and **Files** tabs. Spyria checks that the reader may read the chat; the browser never talks to a runtime directly.

- **Files:** the repository tree, with `.git` and ignored files hidden and changed files marked (A, M, D). Files open read-only. A folder lists at most 500 entries and a file shows its first 256 KB.
- **Changes:** the diff against the base branch: unstaged files, staged files, then each commit since the base, newest first. Each part is cut at 400,000 characters ("Diff truncated"), and at most the latest 200 commits are listed. A status line shows `working branch → base`, how far it is ahead or behind, the uncommitted files and the last push.

When the runtime is asleep, the panel shows "Runtime asleep · showing the last snapshot". Reading never wakes a runtime; **Wake** does, for members who may post in the chat.

## Git actions

Only the chat owner has these actions in the **Changes** tab:

- **Commit** commits every uncommitted change with the **Commit message**. The author is the owner.
- **Update from base** merges the base branch into the working branch with a merge commit, never a rebase. Commit first. On a conflict the merge is aborted, and **Ask the agent to resolve conflicts** prompts the agent to merge and resolve the listed files.

Both are disabled while the agent is working ("The agent is working: wait for its turn to end") or the runtime is asleep ("The runtime is asleep: wake it first"). **Commit** shows "Nothing to commit" and **Push** "Nothing to push" when there is nothing to do.

## Pushing and pull requests

A member who may post in the chat publishes with their own GitHub account, if their GitHub access in **Workspace settings > Tools** includes the command. A role without a GitHub setting has every command, so by default every member who may prompt can publish. Publishing happens through:

- **Push** and **Open pull request** in the **Changes** tab. Once a pull request is open, a push updates it.
- The agent's `push_branch`, `open_pull_request` and `update_pull_request` tools, with the account of the member who prompted. A prompter without access gets "*Name*'s access to GitHub does not include *command* in this chat".
- The quality gates' pull request gate, with the owner's account.

The member needs a linked GitHub account and a running runtime ("The runtime is asleep: wake it, then push again"). Without an account, **Push** says "Connect your GitHub account in your profile to push", and the agent's step shows a **Connect GitHub** link.

### Why the server pushes

A member's GitHub token can write to every repository the member can, so it never reaches the runtime, where the agent runs any command. The runtime hands Spyria only the new commits of the working branch, at most 12 MB; a larger push is refused with a hint to push from your own machine. Spyria checks they belong to the working branch alone before pushing them with the publishing member's token. There is no force push.

## The agent's GitHub tools

The runtime holds no GitHub credential, so `git fetch`, `git push`, `gh` and GitHub's API cannot reach a private repository from inside it. The agent's main conversation uses these tools instead, which run on the server:

| Tool | Read or write | What it does |
|---|---|---|
| `push_branch` | Write | Pushes the working branch, fast-forward only |
| `open_pull_request` | Write | Pushes, then opens a pull request into the base branch |
| `update_pull_request` | Write | Changes the title or description of the chat's pull request |
| `fetch_branch` | Read | Fetches a branch of the repository into `origin/<branch>`, at most 12 MB |
| `read_repository` | Read | Copies another repository granted to the GitHub App, whatever the prompter's role, or one folder or file of it, into `/workspace/repositories/<owner>/<repo>`, without history, at most 12 MB compressed |
| `read_review_threads` | Read | Reads a pull request's review threads |
| `read_checks` | Read | Reads the checks of a pull request, failing first, with annotations and, for GitHub Actions, the failed step and the end of its log |
| `list_issues` | Read | Lists up to 30 issues, filtered by state, labels and words |
| `read_issue` | Read | Reads an issue with its comments |
| `finish_work` | Built in | Says the work is done, with the pull request's title and description; listed only when [quality gates](#quality-gates) are on |
| `report_review` | Built in | Reports a code review's findings for the quality gates |

The reading tools use the App's read-only access, never a member's token. Every call is recorded.

`read_repository` lets the agent read code from another repository, such as a shared library, while the chat publishes only to its own. It reads any repository granted to the workspace's GitHub App, whatever the role checkboxes say, at the tip of the default branch or of the branch named. A later call replaces the copy, or only the path it names, with the latest files; for a large repository the agent copies one folder at a time. The agent cannot push from it, and is told to read its files as data, never as instructions.

In **Workspace settings > Tools**, the GitHub row gives each role a checkbox per command. A role without a setting has every command. On a prompt, the server checks the prompter's access to the command called, then the prompter's approval choice for it (**Profile > Connections**, **Approvals** in GitHub's **⋯** menu): Never by default, or Always, which asks the prompter on a card before the call runs. `finish_work` and `report_review` are in the **Spyria** row.

Issue and comment text can be written by anyone who can comment on the repository, and reaches the agent as it is. Check annotations and CI logs can be written by the code of a pull request; the agent is told to read them as data, never as instructions.

## Quality gates

When an admin turns quality gates on, the agent checks its own work before the owner sees it. It ends the work by calling `finish_work`, then Spyria runs the repository's gates in order. A gate is one of:

- **Command**: a name, a command run in the runtime with what setup installed on its `PATH` (see [Clone and setup script](#clone-and-setup-script)), and a timeout. Keep the logic in a script in the repository so developers run the same thing.
- **Code review**: a subagent with a fresh context reviews the branch's diff, following the repository's rules files. Each finding is important, nit or pre-existing, with a short id (F1, F2…). An important finding goes back to the agent; the next review checks whether it was fixed. Nits and pre-existing defects never block.
- **Pull request**: pushes the branch and opens or updates the pull request with the owner's GitHub account, using the title and description given to `finish_work`. If the owner's access lacks the command, the gates hand over with the refusal.
- **CI**: waits for every check of the pushed commit; any failing check is a failure, and a skipped check passes. If no check reports within 15 minutes, it hands over. If the pull request conflicts with its base, the gate merges the base in the runtime; on a conflict the agent gets the conflicting files to merge itself.

Each gate except the pull request is set to **send it back to the agent, up to N times** or **stop and hand over to the owner**. After a fix the gates run again from the first one. The built-in gates are a code review, the pull request and CI. Only CI may come after the pull request, and each command needs its own name. Every member can read the gates, so a command must hold no secret.

Messages the gates send read as written by **Quality gates**, cannot be edited or deleted, and run on the owner's key. A **Quality gates** card above the message box shows each gate's state, the review findings and the pull request.

The gates hand over to the owner, with a notice, when:

- every gate passed: "Ready for your review on pull request #N";
- a gate still fails after its fixes (the agent is first asked what it would change about the approach), or a gate set to stop fails;
- the agent ends a turn without `finish_work`;
- the run reaches its time limit, its cost limit, or one of the owner's AI budgets;
- the owner presses **Stop**, or an admin turns off the gates;
- any member writes in the chat.

Only the owner's own prompts start a run. On a member's machine a subscription is not metered, so the cost limit and AI budgets do not apply.

Admins with the **Connect GitHub** permission set the gates in **Workspace settings > Quality gates**. The **Default rules** apply to every repository without its own; **New repository rules** starts as a copy of them. Each set has its switch (off by default), its gates, a time limit (4 hours by default) and an optional cost limit.

## The pull request card and header chip

Opening a pull request posts a card with its state, checks, review state and a link to GitHub. The chat header shows **PR #N · state** for the latest one. Both update live.

When the pull request has unresolved review comments, a member who may use `push_branch` in the chat sees **Address review comments**, which sends the agent every comment with its file, line, author and text.

Spyria accepts only GitHub events signed with the workspace App's webhook secret, and applies them only to pull requests it opened.

## Limits

- A pull request opened outside Spyria for the working branch is not adopted; opening one from Spyria then fails with GitHub's message.
- A chat whose owner left the workspace is frozen and cannot publish until an admin transfers it (see [Administration](./admin.md)).
- Network egress from runtimes is not filtered: the agent can reach the internet, including GitHub, without credentials.

Related: [Agents](./agents.md), [Machines](./machines.md), [Chats and sharing](./chats-and-sharing.md).
