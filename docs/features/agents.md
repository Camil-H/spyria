# Agents

What happens in a runtime chat: which agent runs, how its model is chosen, and what members see and control while it works. Where a chat runs is in [Machines](./machines.md); sharing rules are in [Chats and sharing](./chats-and-sharing.md).

## Agent chats

A runtime chat pairs a conversation with an agent running in its own sandboxed **runtime**. The first prompt starts the runtime if needed (**Starting…**, then **Ready**). An idle runtime sleeps and wakes on the next prompt; its files stay.

The agent runs in the chat owner's runtime (**Agent acts as** *owner* in the header). Each model call and tool call uses the key and accounts of the member who sent the prompt, and records both.

### Queued prompts

A prompt sent while the agent works shows as **Queued**; its author can edit or delete it until the agent picks it up. Queued prompts run in order.

- **Joined to the running turn:** a message from the member who prompted the running turn joins that turn, on that member's key. Pi and Codex read it at their next step; Claude Code takes it at once. A quality gates prompt never joins a turn or is joined by one.
- **Run as the next turn:** a message from another member, or one sent while the runtime is asleep or the machine offline. It is never lost or sent twice.

When the agent cannot run (no host, a start failure, a machine offline), the prompt gets a notice and runs when the agent is back, or is skipped after an hour with "Not sent: it waited more than an hour for the agent".

Before each turn, the server checks that the author may still post in the chat and, on a Spyria runtime, has an LLM key in the workspace. Otherwise the prompt gets a notice such as "*Name* has no LLM key in this workspace" and the next one runs. In a dev chat with quality gates on, the server also sends prompts on the owner's behalf; see [Dev mode](./dev-mode.md#quality-gates).

## Harnesses

| Harness | Where it runs | Pays for the model | Model chosen by |
|---|---|---|---|
| **Pi** | a Spyria runtime on a workspace runtime host | the prompting member's API key, through the model gateway | Spyria's routing (below) |
| **Claude Code** | the owner's own machine | the owner's Claude subscription | the owner |
| **Codex** | the owner's own machine | the owner's ChatGPT plan | the owner |

The owner picks **Runs on** before the first prompt: **Spyria runtime**, **Local · Claude Code** or **Local · Codex**. Once the session has started this no longer changes; fork the chat to continue elsewhere.

Subscription sign-ins never reach Spyria's servers, because Anthropic and OpenAI do not allow a third party to hold them. So a session on a member's machine is owner-only: others read it but cannot prompt, and Spyria does not route, meter or budget it. See [Machines](./machines.md).

## Models and routing

On a Spyria runtime, the model is chosen once per session, at the first prompt, from the models the prompting member's keys can reach. Spyria's model list covers Anthropic, OpenAI, Mistral, Google Gemini, xAI, DeepSeek, Z.ai, Meta and OpenRouter, each model in a tier (large, medium or small). If the workspace has an AI providers allow-list (see [Administration](admin.md#ai-providers)), only those providers' models are reachable.

A classifier reads the first message and suggests a tier and effort; only a confident answer (at least 0.8) of `large` or `small` moves away from the default. It runs on the member's cheapest reachable model and is billed to them. The default, also used when it fails, is the member's best reachable **medium** model.

When another participant prompts later, their keys must reach the session's model. Otherwise the prompt is refused with "Your keys cannot reach *model*; switch the model or add a key".

## The session chip: model, effort, subagents

The chip shows the session model and effort ("Model chosen at first prompt" before the first prompt, "Choosing model…" while it is chosen). A participant who may **Choose the model and stop the agent** (Owner and Editor) can change:

- **Main model:** any reachable model, or one found with **Search all models**. A switch shows the estimated cost of the next reply, which rereads the whole conversation, and applies at the next prompt.
- **Effort:** **Off**, **Minimal**, **Low**, **Medium**, **High** or **Extra high**.
- **Subagents:** **Auto** (each delegated task is routed on its own) or **Same as main**.

On a member's machine, the owner picks the tool's own **Model** and **Effort** instead.

Next to the chip, a circle shows how full the agent's context is, turning red from 80%. A member who may prompt can click it to **Compact the conversation** when the agent is not working, or type `/compact` with optional instructions for the summary. On Pi, compacting (also automatic when the context fills up) runs on the prompter's cheapest reachable model.

When a session cannot be resumed (for example after its runtime was removed), the agent starts a new one and the chat says it does not remember earlier messages.

## Questions

The agent can ask a question with suggested answers and a free answer. Anyone who may prompt the chat answers it; others see it read-only. A subagent cannot ask: its questions are answered with "No member is available; decide yourself and state your assumption."

## Tools the agent sees

The agent has Spyria's own tools from the start: the browser, screenshots, web search, the public chats, delegation and, in a dev chat, GitHub. It also reaches the workspace's tools catalogue. Every call goes through Spyria with the prompter's access, approvals and audit. A server switched off in the chat's **Connected tools** tab is refused.

The catalogue also works from the runtime's shell: `spyria` lists the connected services, `spyria <service>` their tools, and `spyria <service> <tool> --help` shows how to run one. A call waiting for approval can outlast the harness's shell time limit (about two minutes in Claude Code); the call may still run, so check its effect before running it again.

## Tool approvals

A call that waits shows a **Tool approval** card with the tool, its arguments and whose prompt it is on. Only the member whose account answers for the call can approve it: the prompter on servers each member signs in to and on GitHub, the chat owner on shared-login servers.

Each member sets which calls wait in **Profile > Connections**, with **Approvals** in a server's **⋯** menu. There is a tab each for read, write and destructive tools, with **Set all to** and a choice per tool:

- **Never**: the call runs at once.
- **Always**: every call waits, on the member's own prompts too.
- **On a guest's prompt** (shared-login servers only): the call waits when someone other than the owner prompted.

| Tools | Default |
|---|---|
| Read | Never |
| Marked destructive by the server | Always |
| Others, on servers each member signs in to and GitHub | Never |
| Others, on shared-login servers | On a guest's prompt |

A prompter's choices apply to their own prompts in any chat, on servers they sign in to and on GitHub. The chat owner's choices apply to shared-login servers in their chats. See [Chats and sharing](./chats-and-sharing.md#prompts-from-someone-other-than-the-owner).

## Browsing

The agent browses in the browser of the member who prompted it, with that member's sign-ins, and the member watches it live in the **Browser** tab (see [Chats and sharing](./chats-and-sharing.md#browser)). All three harnesses have these tools:

- `open_page` opens a web address, `localhost` in the runtime, or a project file such as an HTML report, which everyone in the chat finds in the Browser tab.
- `browser_snapshot` reads the page and gives each element a ref, such as `e5`; `browser_click`, `browser_type`, `browser_fill` and `browser_press` act on a ref.
- `browser_run_javascript` reads a value from the page, `browser_wait` waits, `browser_navigate` goes back, forward or reloads, and `browser_screenshot` sees the page as an image.

Before the agent submits a form (a submit button, Enter in a form, or a button such as Buy, Pay or Send) or runs a script, the member whose browser it is approves it in the chat, unless an admin turned that off. A step whose check cannot run is refused.

## Screenshots

`take_screenshot` captures a web page, typically the app in the runtime (such as `http://localhost:3000`) or a public page. The agent picks a desktop (1280×800) or mobile (390×844) viewport, the first screen or the whole page up to 10,000 pixels tall, and a light or dark theme. Screenshots are saved in `.spyria/screenshots/`, kept out of git, and shown in the reply as a Markdown image (see [Chats and sharing](./chats-and-sharing.md#projects-and-chats)). A page that does not load within 30 seconds tells the agent why.

On a Spyria runtime, Pi searches the web with `web_search`. It uses the cheapest of the prompter's Anthropic, OpenAI or Gemini models with that provider's own search, on the prompter's key and budget. A member with none of those providers, or on a provider that drops search such as Amazon Bedrock, gets a refusal. Claude Code and Codex use their own web search.

## Public chats

Three tools let the agent find what the workspace already discussed:

- `list_public_chats` lists public channels and public AI chats, most recently active first.
- `search_public_chats` searches their messages for a text and returns the 20 newest matches.
- `read_public_chat` reads one chat's latest 40 messages, the ones before a given message, or one thread. Messages over 1,500 characters are cut.

They read only public, unarchived chats of the workspace, never a private chat, even one the prompter is in, because the answer shows to everyone in the chat. Deleted messages and agent steps are left out. They never wait for approval and are refused once the prompter has left the workspace.

## Posting in channels

`post_message` posts a message in a channel, or replies in one of its threads, as **Agent from** the member who prompted. It posts only where that member can post, never in a channel they only read, an archived channel or an AI chat. It does not add them to the channel, nobody can edit or delete it, and it counts toward their messages per minute. Its answer leaves out the channel's name, because it shows to everyone in the chat. It is refused once the prompter has left the workspace.

## Delegation and subagents

On a Spyria runtime the agent can hand a self-contained task to a subagent that shares the runtime's files (`delegate`), wait for it (`await_task`), or check its progress or cancel it (`check_task`).

The subagent uses the model or tier the member asked for in the prompt. Otherwise it uses the session model with **Same as main**, or a model routed for its task with **Auto**.

Each delegation shows as one step, "Delegated to *model* · N steps · duration", whose own steps stream live. In Claude Code, the tool's own subagents show as task steps.

## Steps and Stop

The agent's work shows as collapsible steps: thoughts, commands and their output, file edits, tool calls ("Used *tool* (*server*)"), questions and errors. Claude Code reports a command's output only when it ends, so its step says **No output yet** until then. When a tool needs the prompter to connect an account, the step shows a **Connect** or **Reconnect** link for that prompter only. Secrets in output from a member's machine are stored as `[redacted]`.

Two or more finished steps in a row fold into one line: **Working · N steps** while they run, **Worked for** *duration* **· N steps** once done. What the agent writes between steps splits them, so the turn reads top to bottom; a one-line note written right before its steps names their fold instead ("Let me check the config · 3 steps"). Once the turn ends, everything before its answer folds into one **Worked for** *duration* **· N steps** line, the same story inside. Questions, errors and the stop notice never fold.

**Stop** interrupts the turn, its subagents and any pending tool approval, and closes the turn with "Stopped by *name*". It needs **Choose the model and stop the agent** (Owner and Editor). Queued prompts then run.

## Budgets and usage, as a member sees them

Admins can set a daily, weekly and monthly AI budget per workspace role, which each member of the role gets for themselves (see [Admin](./admin.md#budgets)).

- **Profile > Usage** shows your **AI budget** per period ("$0.70 of $1.00 (70%)" or "No AI budget"), your spend by chat and model over time, and your cost per merged pull request. You never see other members' spend.
- At 80%, a notice above the composer says "You have used 80% of your daily AI budget" (or weekly, monthly).
- At 100%, your model calls are refused, subagent and routing calls included, until the period ends: "*Name*'s daily AI budget is used up; a member with the Manage budgets permission can raise it in Workspace settings". A raised budget applies to the next call.

A member can go slightly over (typically cents). Sessions on a member's own machine are not metered or stopped by budgets. A chat's **Usage** tab shows its spend per member and per model.

## Keys

Add LLM API keys in **Profile > LLM keys**, per workspace. Keys are stored in the model gateway only; Spyria keeps a reference and the last four characters. Without a key you can read runtime chats but not prompt on a Spyria runtime.

**Profile > Connections** lists your GitHub account and the catalogue's servers you may use. On servers each member signs in to, **Connect** signs you in with your own account, used on your prompts in any chat. Each row's **⋯** menu holds **Approvals** and **Disconnect**. A sign-in whose access was revoked reads **Needs reconnection**; a missing one reads **Not connected**.
