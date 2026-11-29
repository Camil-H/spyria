# Agents

This page explains what happens in a runtime chat: which agent (harness) runs, how its model is chosen, and what a member sees and controls while it works. It is for members who use agent chats. Where a chat physically runs is in [Machines](./machines.md); sharing rules are in [Chats and sharing](./chats-and-sharing.md).

## Agent chats

A runtime chat pairs a conversation with an agent running in its own sandboxed **runtime**. The first prompt starts the runtime if needed (the header shows **Starting…**, then **Ready**), and the agent's reply streams into the chat as it is written. An idle runtime goes to sleep and wakes on the next prompt; its files stay.

Prompts are handled one turn at a time. A prompt sent while the agent works shows dimmed and marked **Queued**; its author can edit or delete it until the agent picks it up, and no longer after that. Queued prompts are picked up one by one, in the order they were sent, each kept as its own message:

- **Joined to the running turn:** a message from the member who prompted the running turn is handed to that turn, and the agent acts on it before the turn ends. From there the agent's output shows under that message, and the turn goes on as one turn: it keeps its first prompt, its model calls stay on the same member's key, and **Stop** ends it. Only the turn's own prompter can join it, because the rest of the turn runs on that member's key, and a quality gates prompt never joins or is joined. When the agent takes it in depends on the harness:
  - **Pi** reads it at its next step, after the command or tool call in progress.
  - **Claude Code** takes it at once: it interrupts the answer being written, or moves a running command to the background, and ends the turn only after answering it.
  - **Codex** takes it into the turn at its next step.

  On Claude Code and Codex, the message counts as picked up as soon as the harness accepts it, so its later output shows under it; two messages taken in together are answered under the later one. This needs a harness version that supports steering mid-turn (the versions Spyria installs do); with an older one, the message runs as the next turn. If Codex's turn has just ended when the message arrives, Codex starts a turn of its own for it: Spyria cancels that turn at once and the message runs as the next turn; a few words of the cancelled turn may show under the previous message, and Codex keeps the cancelled turn in its history, so it sees the message twice. Codex also refuses an image when the session's model reads only text; the message then runs as the next turn, where Codex refuses the image as usual.
- **Run as the next turn:** a message from another member, and a message sent while the runtime is asleep or the machine offline, wait for the current turn to end and start the next one. So does a message the runtime refused, or that the agent had not read yet when its turn ended with an error or was stopped; it is never lost or sent twice.

A prompt sent while the agent cannot run (no host, a start failure, a host or machine offline) gets a notice saying so and runs when the agent is back, unless it waited more than an hour: it then gets "Not sent: it waited more than an hour for the agent" and is skipped, so a prompt is not answered days after it was written. Before each turn the server checks again that its author may still post in the chat and, on a Spyria runtime, has an LLM key in the workspace; otherwise the prompt gets a notice such as "*Name* has no LLM key in this workspace" and the next one runs. In a dev chat with quality gates on, the server also sends prompts on the owner's behalf, marked as sent by quality gates; see [Dev mode](./dev-mode.md#quality-gates).

The agent runs in the chat owner's runtime (**Agent acts as** *owner* in the header), and each model call and tool call uses the key and the accounts of the member who sent the prompt. Every model call and tool call records both.

## Harnesses

A harness is the agent program that runs the loop. Spyria does not write its own model loop: it runs existing agents in its own runtimes.

| Harness | Where it runs | Pays for the model | Chosen by |
|---|---|---|---|
| **Pi** | a Spyria runtime on a workspace runtime host | the prompting member's API key, through the model gateway | Spyria's routing (below) |
| **Claude Code** | the owner's own machine | the owner's Claude subscription | the owner, from the tool's own model list |
| **Codex** | the owner's own machine | the owner's ChatGPT plan | the owner, from the tool's own model list |

The choice is **Runs on** in the chat: **Spyria runtime**, **Local · Claude Code** or **Local · Codex**. It is offered to the owner before the first prompt, only lists what is available (an online workspace host; a machine that is online and signed in to that tool), and is picked automatically when only one choice exists. Once the agent session has started, where it runs no longer changes; fork the chat to continue elsewhere.

Subscription harnesses run only on the member's own machine because a subscription sign-in must never reach Spyria's servers: Anthropic and OpenAI do not allow a third party to hold or relay those credentials. A session on a member's machine is owner-only: other participants read it but cannot prompt, and it is not routed, metered or budgeted by Spyria. See [Machines](./machines.md).

## Models and routing

On a Spyria runtime, the session's model is chosen once, at the first prompt, from the models the prompting member's keys can reach. A model is reachable when its provider has one of the member's keys in the gateway. Spyria's model list gives each model a tier (large, medium or small) and covers Anthropic, OpenAI, Mistral, Google Gemini, xAI, DeepSeek, Z.ai, Meta and OpenRouter. When the workspace has an AI providers allow-list (see [Administration](admin.md#ai-providers)), only the models of the providers it allows are reachable. Prices and context windows come from the gateway's model list, refreshed every hour.

1. A classifier reads the first message and answers two questions: the tier the task needs, and the reasoning effort (high, medium or low). It runs on the member's cheapest reachable model (a dedicated decision model when the member's keys reach one), with a 3-second timeout, and is billed to the prompter like any model call. On a new session it runs while the runtime starts, so it rarely delays the first reply.
2. Only a confident answer (at least 0.8) of `large` or `small` moves away from the default. The default is the prompter's best reachable **medium** model; when a tier has no reachable model, the nearest tier is used.
3. If the classifier fails or times out, the session falls back to the default and the decision is recorded with its reason.

The model is chosen once per session, not per turn, because switching models discards the provider's prompt cache and makes every turn reread the whole conversation.

On Spyria runtimes, the main agent asks Anthropic models to keep the conversation's prompt cache for an hour instead of five minutes, since the members of a shared chat often take longer than five minutes between prompts. Writing the hour-long cache costs more than the five-minute one, while reading it costs the same, so it pays off from the first cache hit after five minutes. Subagents keep the five-minute cache, since their task ends within one burst of calls. Each model call records the tokens it read from and wrote to the cache.

When another participant prompts later, their keys must reach the session's model; otherwise the prompt is refused with "Your keys cannot reach *model*; switch the model or add a key". Prompts from different members use different keys, so they do not share a provider's prompt cache.

## The session chip: model, effort, subagents

The chip in the chat shows the session model and effort (before the first prompt: "Model chosen at first prompt"; while the first prompt waits for its model: "Choosing model…"). A participant who may **Choose the model and stop the agent** (Owner and Editor) opens it to change:

- **Main model:** any reachable model, or one found with **Search all models** among the models the gateway lists for the member's providers. A switch asks for confirmation and shows the estimated cost of the next reply, which rereads the whole conversation with the new model. It applies at the next prompt and keeps the conversation's context.
- **Effort:** **Off**, **Minimal**, **Low**, **Medium**, **High** or **Extra high** (Pi's thinking levels).
- **Subagents:** **Auto** (each delegated task is routed on its own) or **Same as main**.

In a session on a member's machine, the owner picks the tool's own **Model** and **Effort** instead, from the lists Claude Code or Codex report.

Next to the chip, a circle shows how full the agent's context is: the tokens of its latest model call out of the model's context window, turning red from 80%, with the figures in its tooltip. It updates after every model call of the main agent, not its subagents, empties when the model is switched or a new session starts until the next call, and shows the tokens alone when the window is unknown. The tooltip shows on hover and on keyboard focus. For the calls Spyria relays, the window comes from the gateway's model list; for Claude Code and Codex on a member's subscription, both figures come from what the agent reports after each call. A member who may prompt the chat clicks the circle to **Compact the conversation** when the agent is not working: it sends `/compact`, which summarizes the earlier conversation to free up context, and the circle shrinks once it is done. Typing `/compact`, with optional instructions after it to focus the summary, does the same; Claude Code and Codex run their own `/compact`, and on a Spyria runtime the summary runs on the cheapest model as below.

## Questions

The agent can ask the member a question with suggested answers and a free answer; when only one answer is allowed, typing a free answer unticks the chosen suggestion. A question card appears in the chat; anyone who may prompt the chat answers it, and others see it read-only. Pending questions survive a page reload. A subagent cannot ask: its questions are answered automatically with "No member is available; decide yourself and state your assumption."

## Tools the agent sees

The agent has Spyria's own tools from the start: opening pages and using the browser, screenshots, web search, the public chats, delegation and, in a dev chat, GitHub. Pi and Claude Code reach the workspace's tools catalogue on demand: they search it for the tool they need instead of reading every tool's description on every call, so a large server, such as GitHub's with over a hundred tools, does not slow down or raise the cost of every model call. Codex gets the catalogue's tools like any tool server. Each call goes through Spyria with the prompter's access, approvals and audit; a call waiting for approval holds the agent until it is decided. A server switched off in the chat's **Connected tools** tab is left out and refused.

Every agent can also use the catalogue from the shell with the `spyria` command of the runtime: `spyria` lists the connected services, `spyria <service>` their tools, `spyria <service> <tool> --help` what one takes, and `spyria <service> <tool> --<argument> <value>` runs it as one call through Spyria, with the same access, approvals and audit. A refusal prints why on standard error and exits with 1. A call waiting for a member's approval can outlast the harness's shell time limit (about two minutes in Claude Code); the call may then still run, and the command says to check its effect before running it again.

## Tool approvals

A tool call can wait for approval: a **Tool approval** card shows the tool, its arguments and whose prompt it is on, and only the member whose account answers for the call answers it: the prompter on servers each member signs in to and on GitHub, the chat owner on shared-login servers. Everyone else sees whom it waits for. Each member chooses which calls wait in **Profile > Connections**, with **Approvals** in a server's **⋯** menu (GitHub's too, when their access gives them GitHub tools). It opens a tab each for the read, write and destructive tools: the write tab sets a default for the server's write tools, **Set all to** gives every read or destructive tool the same choice, and each tool has its own choice, in a searchable list that can show only the tools you changed:

- **Never**: the call runs at once.
- **Always**: every call waits, on the member's own prompts too.
- **On a guest's prompt** (shared-login servers only): the call waits when someone other than the owner prompted.

Read tools default to Never and tools the server marks destructive to Always; the other tools follow the server's default, Never on servers each member signs in to and on GitHub, and On a guest's prompt on shared-login servers. A prompter's choices apply to their own prompts in any chat on servers they sign in to and on GitHub; the chat owner's apply to shared-login servers in their chats, since those calls use the owner's access. See [Chats and sharing](./chats-and-sharing.md#prompts-from-someone-other-than-the-owner).


## Browsing

The agent browses in the browser of the member who prompted it, with that member's sign-ins, through tools of Spyria's own tool server that Pi, Claude Code and Codex all have; the member watches it live in the **Browser** tab (see [Chats and sharing](./chats-and-sharing.md#browser)). On another member's prompt, it uses that member's browser instead.

- `open_page` opens a web address, `localhost` included to reach the app the agent runs in the runtime, or a file of the project, such as an HTML report it wrote, which everyone in the chat finds in the Browser tab.
- `browser_snapshot` reads the page as an accessibility tree that gives each element a ref, such as `e5`; `browser_click`, `browser_type`, `browser_fill` and `browser_press` act on an element by its ref.
- `browser_run_javascript` reads a value from the page, `browser_wait` waits for a text or a few seconds, `browser_navigate` goes back, forward or reloads, and `browser_screenshot` sees the page as an image.

Before the agent submits a form (a click on a submit button, Enter in a form, or a button such as Buy, Pay or Send) or runs a script, the member whose browser it is approves it in the chat, unless an admin turned that off. A step whose check cannot run is refused rather than run unasked. A browser the workspace turned off for agents, a runtime that is asleep or a host without room answers with a reason the agent sees.

## Screenshots

The agent takes a screenshot of a web page with `take_screenshot`, another tool of Spyria's tool server that Pi, Claude Code and Codex all have: typically the app it runs in the runtime, such as `http://localhost:3000`, or a public page. It picks a desktop (1280×800) or mobile (390×844) viewport, the first screen or the whole page up to 10,000 pixels tall, and a light or dark theme. The screenshot is taken inside the runtime, where the app under test listens, and saved as `.spyria/screenshots/<name>.png`, a folder kept out of git: screenshots belong in the conversation, not in commits or pull requests. The agent shows one in its reply as a Markdown image (see [Chats and sharing](./chats-and-sharing.md#projects-and-chats)). Chromium comes with the runtime image, so screenshots need no download. A page that does not load within 30 seconds, or does not answer, tells the agent why.

On a Spyria runtime, Pi searches the web with `web_search`, a tool of Spyria's server that the lead agent and its sub-agents have. Pi has no search engine of its own, so the server asks a model of the member who prompted to search with its provider's own search tool (Anthropic web search, OpenAI web search or Google Search grounding), through the gateway on that member's key and budget: the search and the tokens it reads count toward the turn's usage like any model call. It picks the cheapest of the member's Anthropic, OpenAI or Gemini models and answers the agent with what the results say and the addresses of the sources, which the agent can open with `open_page` or read with `curl`. A member with none of those providers gets a refusal the agent sees, as does a model routed through a provider that drops search, such as Amazon Bedrock. Claude Code and Codex keep their own web search.

## Public chats

The agent finds what the workspace already discussed with three tools of Spyria's tool server that Pi, Claude Code and Codex all have:

- `list_public_chats` lists the workspace's public channels and public AI chats, most recently active first, with each chat's id, name, kind, project and latest message date, filtered by name or kind if the agent asks.
- `search_public_chats` searches their messages for a text, ignoring case, in every public chat or one: the 20 newest matches, each with its chat, author, date and the words around it.
- `read_public_chat` reads one public chat's messages, members' messages and the agent's replies, oldest first: its latest 40 messages, the ones before a given message, or one thread. A message longer than 1,500 characters is cut.

They read only the public, unarchived chats of the chat's workspace, which every member can read anyway: never a private chat, not even one the prompter is in, because the answer shows to everyone in the chat. Deleted messages and agent steps are left out. They use no member's connections, never wait for approval, and once the prompter has left the workspace they are refused. Each call is recorded as a read-only call of Spyria's server.

## Posting in channels

The agent posts in a channel, or replies in one of its threads, with `post_message`, another tool of Spyria's tool server that Pi, Claude Code and Codex all have. The message shows as **Agent from** the member who prompted, with the agent's robot, and posts only where that member can post: a public channel, or a private channel they post in, never one they only read, an archived channel or an AI chat. It does not add the member to the channel, nobody can edit or delete it, and it counts toward that member's limit of messages per minute. Its answer gives the new message's id but not the channel's name, since it shows to everyone in the chat. Once the prompter has left the workspace it is refused. Each call is recorded as a write call of Spyria's server.

## Delegation and subagents

On a Spyria runtime the agent has three tools for parallel work: `delegate` hands a self-contained task to a subagent that shares the runtime's files, `await_task` waits for a task still running, and `check_task` reads the steps a running task has taken so far, or cancels it. A delegated task answers within 45 seconds when it can; otherwise the agent gets a task id and collects the answer later with `await_task`. A cancelled task reads as stopped in the chat, like one stopped with the turn; `check_task` on a task that has finished returns its answer.

The subagent's model is chosen in this order:

1. a model or tier the member explicitly asked for in the prompt (if their keys cannot reach it, the closest reachable one, with a note);
2. with **Same as main**, the session model;
3. with **Auto**, a classifier call on the task: a confident tier picks the strongest reachable model of that tier, otherwise the session model.

Each delegation appears as one step, "Delegated to *model* · N steps · duration", whose own steps stream live and can be expanded. In Claude Code sessions, the tool's own subagents show as task steps.

## Steps

Between messages, the agent's work shows as collapsible steps: thoughts, commands with their output, files created or edited, tool calls ("Used *tool* (*server*)", the server named as the workspace registered it), questions and errors. A command shows its command line as soon as the agent has written it, and its output live while it runs on Pi or Codex; Claude Code reports a command's output only when it ends, so until then its step says **No output yet**. When a tool needs the prompter to connect or reconnect an account, GitHub included, the step says so, with a **Connect** or **Reconnect** link for that prompter only. Secrets that appear in output from a member's machine are stored as `[redacted]`.

A turn's finished steps fold into one line, with the agent's text between them, where the first step was: **Working · N steps** while the turn runs, **Worked for** *duration* **· N steps** once it ends, timed from the first step to the turn's last message, or to the question, error or notice that ends the fold. A fold needs at least two steps. The agent's latest text, its reply or its most recent progress note, and a step still running stay below the fold. Questions, a step that ended in an error and the stop notice never fold; the steps before and after one fold separately. A fold you open stays open as new steps arrive and after the turn ends, and stays open on that device after a reload.

Text shows live as the agent writes it, and only finished steps are kept, so a reload shows the finished steps and the turn in progress picks up streaming where it is.

## Stop

**Stop** interrupts the current turn, its running subagents and any pending tool approval, and closes the turn with "Stopped by *name*". It needs **Choose the model and stop the agent** (Owner and Editor). Prompts waiting behind the turn run next, including a message handed to the turn that the agent had not read yet.

## Long conversations

When a Pi session's context fills up, or a member compacts it from the context circle, Pi compacts the earlier conversation into a summary. Spyria makes that summary run on the prompter's cheapest reachable model rather than the session model, because summarizing does not need the strongest model. When an agent session cannot be resumed (for example after its runtime was removed), the agent starts a new one and the chat says that it does not remember earlier messages.

## Budgets and usage, as a member sees them

Admins can set an AI budget per day, week and month for each workspace role, which each member of the role gets for themselves (see [Admin](./admin.md#budgets)). As a member:

- **Profile > Usage** shows your **AI budget**, with a progress bar per period your role has a budget for ("$0.70 of $1.00 (70%)") or "No AI budget", and your own spend by chat and model, with its breakdown into factors, each with a line chart over time, for all your usage or some chats or models, and your cost per merged pull request over the chats you prompted in. You never see other members' spend there.
- At 80%, a notice above the composer of agent chats says "You have used 80% of your daily AI budget" (or weekly, monthly).
- At 100%, your model calls are refused, including your subagent and routing calls: the chat shows "*Name*'s daily AI budget is used up; a member with the Manage budgets permission can raise it in Workspace settings", naming the period that is used up, until that period ends. A raised or removed budget applies to the next call.

Budgets are checked against recorded spend, which is synced from the gateway every few seconds, so a member can go slightly over the limit (typically cents). Sessions on a member's own machine use their subscription and are neither metered nor stopped by budgets.

The **Usage** tab of a chat shows its spend per member and per model (tokens, cost and requests), since the chat started.

## Keys

A member adds their LLM API keys in **Profile > LLM keys**, per workspace, with **Add key**. Keys are stored in the model gateway only; Spyria keeps a reference and the last four characters. A member without a key can read runtime chats but cannot prompt on a Spyria runtime; tools work for them all the same. **Profile > Connections** lists your GitHub account, then, in one list, the servers of the workspace's tools catalogue you may use: those with one shared login show how many tools you may use,
 and on those each member signs in to, **Connect** signs you in with your own account, which the agent uses on your prompts in any chat; each row's **⋯** menu holds **Approvals** and **Disconnect**. Opening the profile checks each of your sign-ins with the model gateway: one without a sign-in there reads **Not connected**, and for a signed-in one Spyria runs one read-only tool of the server, so access revoked at the provider reads **Needs reconnection** before a chat runs into it.
