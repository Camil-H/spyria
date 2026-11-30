# Administration

Everything admins manage is in **Workspace settings** (the workspace menu), as cards. A member sees only the cards their role allows, and the server checks the same permission on every request. The account providers people sign in with are set by your operator for the whole Spyria ([Operations](../guides/operations.md#account-providers)).

| Section | Card | Permission needed |
|---|---|---|
| Organization | **Single sign-on** | Set up SSO |
| | **GitHub** | Connect GitHub |
| | **Members and roles** | Invite members, Change roles and remove members, or Manage roles |
| Agents | **Runtimes** | Manage runtime hosts and local sessions |
| | **AI providers** | Manage AI providers |
| | **Tools** | Manage the tools catalogue |
| | **Browser** | Manage the tools catalogue |
| | **Quality gates** | Connect GitHub |
| Usage | **Costs and AI budgets** | View costs or Manage budgets |
| | **Audit log** | View the audit log |

## Setup checklist

Until the workspace is set up, the sidebar shows **Get started** with the next task. Workspace tasks are in **Workspace settings**, personal ones in **Profile**.

| Task | Who sees it | Done once |
|---|---|---|
| Connect the GitHub App | Connect GitHub | the workspace has a GitHub App |
| Connect a runtime | Manage runtime hosts and local sessions | a runtime host has been claimed |
| Add your AI key | every member | they have an LLM key |
| Invite members | Invite members | there is an invite or another member |
| Link your GitHub account | every member, once the workspace has had a GitHub App | they linked their account |
| Add a profile picture | every member | they have a picture |

A workspace task done by one admin is done for all, and stays done even if later undone. **Skip** hides a task for you only.

## Workspace roles

The **Roles** tab of **Members and roles** (needs **Manage roles**) shows permissions by role, for **Workspace roles** and **Chat roles**.

The built-in **Admin** (every permission) and **Member** (none) cannot be changed. Custom roles combine the permissions in the table above, plus **Change how long audit records are kept**.

- You can only give a role whose permissions you hold, and only change or remove a member whose role you could give.
- Nobody changes their own role or removes themselves.
- A workspace always keeps at least one Admin.
- A role name has 1 to 40 characters, is unique (ignoring case) and cannot reuse a built-in name.
- A role still held by a member or an invite cannot be deleted.
- Role changes apply at once, with no new sign-in.

## Chat roles

A chat role decides what a participant can do in that chat (see [Chats and sharing](./chats-and-sharing.md)):

| Permission | Owner | Editor | Prompter | Reader |
|---|---|---|---|---|
| Read the chat | yes | yes | yes | yes |
| Post and prompt the agent | yes | yes | yes | |
| Choose the model and stop the agent | yes | yes | | |
| Manage the chat's tools | yes | | | |
| Invite people to the chat | yes | yes | | |
| Change roles and remove people | yes | | | |
| Rename, move and archive the chat, change its visibility | yes | | | |

A custom chat role always includes **Read the chat**, never replaces Owner, and can be given only by someone who holds all its permissions in that chat. On a public channel it must include posting. Deleting a chat role still held in a chat is refused, with the number of members and chats holding it.

## Members and invites

**Invite member** asks for an email and a role.

- An invite allows one exact address. No account is created and no email is sent: tell the person yourself.
- They sign in at that address with their own account, or through the workspace's provider when it enforces SSO. Nobody joins any other way.
- An invite expires after 7 days and can be revoked. One pending invite per address; inviting a current member is refused.
- Someone signed in with no membership or invite can create their own workspace.

### Removing a member

**Remove from workspace** takes effect at once. Their sessions end, their own machine is removed, their API keys and tool-server sign-ins are deleted, and their linked GitHub account is forgotten. They leave every chat they did not own; their name stays on past messages.

Runtime chats they owned **freeze**: participants can read them but nobody can prompt ("This chat is frozen: its owner left the workspace"), and their runtimes stop. A member with **Change roles and remove members** picks a new owner with **Transfer to**, which thaws the chat. Channels never freeze.

Inviting the address again restores their membership.

### Signing a member out

**Sign out everywhere** (for example after a lost laptop) ends every session of that member in the workspace; they stay a member. Also end their session at the provider, or it signs them in again. It needs **Change roles and remove members**, on a member whose role you could give.

Members sign themselves out from **Profile** > **Account** > **Sessions**.

## Sign-in and SSO

People sign in with an account at a provider the deployment offers; there are no passwords. **Single sign-on** makes the workspace use its organization's own provider, so people lose access when their organization account is removed. See [who can join and sign-in](../guides/who-can-join.md).

Providers:

- **Google Workspace**: accounts managed by the Google Workspace of their address's domain, and Gmail addresses.
- **Microsoft Entra**: one tenant, from its tenant id.
- **Another OIDC provider**.

Each needs a client id and secret, unless the deployment has its own app for that provider (Microsoft still asks for the tenant id). The secret is stored encrypted and never shown again. While none is enforced, the form is pre-filled if you signed in with one of these providers.

- **Enforce SSO**: you confirm by signing in through the provider with your own address; nothing changes if that fails. Then only that provider opens the workspace, for everyone, Admins included.
- Before enforcing or changing the issuer, a dialog lists members and invites at other domains than yours. They can sign in only if the provider has an account with that exact address.
- **Save and sign in again** changes the provider. A new issuer or tenant signs everyone out; a new client or secret does not.
- **Stop enforcing SSO** signs everyone out and releases the claimed domains; refused when the deployment offers no account provider.

Until a domain is claimed, signing in through the workspace's provider opens only this workspace.

### Domains

**Domains** appears once the workspace enforces SSO.

1. **Claim** a domain such as `example.com` and add the TXT record Spyria shows at your DNS provider.
2. Click **Check the record**. DNS changes can take hours.

Once claimed (see [who can join](../guides/who-can-join.md#good-to-know)):

- The domain's addresses sign in only through your provider, which also opens their other workspaces on this Spyria. They cannot create a workspace, and other workspaces cannot invite them.
- Members and invites at other domains can no longer sign in to this workspace, and cannot be invited.
- **Release** frees the domain at once.

A domain claimed by another workspace is refused, as is a claim or release that would leave your own address outside the claimed domains.

## GitHub

**GitHub** sets up the workspace's GitHub App, in one click or with **Create it manually** (for example on GitHub Enterprise). Usage: [Dev mode](./dev-mode.md).

- The App asks for contents, pull requests and workflows write; issues, checks, actions and metadata read.
- Once connected, the card shows the repositories it can reach and **Members' accounts**, whose GitHub accounts are connected.
- **Granted repositories** has a checkbox per role for each repository, all ticked by default. Members of an unticked role cannot pick that repository for a new dev chat; the agent's `read_repository` can still read it. Changes are in the audit log.
- The agent pushes and opens pull requests with the prompting member's account.
- Who may use GitHub commands is set in **Tools**.

## Runtime hosts and members' machines

**Runtimes** lists runtime hosts with their state and resources; an amber badge means Docker runs as root or limits are not enforced. See [Machines](./machines.md).

**Members can run sessions on their own machine** can be turned off to stop members adding a machine or starting a chat on one; prompts in existing chats on a machine get "Sessions on members' machines are turned off for this workspace".

**Setup commands** run when a dev chat's runtime starts (see [Dev mode](./dev-mode.md#clone-and-setup-script)):

- A **Default setup command**, plus one per repository that needs its own.
- Nothing runs without one, not even a repository's `.spyria/setup.sh`.
- A repository's own setup command can keep up to 5 runtimes ready ([Runtimes kept ready](./dev-mode.md#runtimes-kept-ready)).
- Every member can read them, so they must hold no secret.

## Browser

**Browser** sets the browser each member gets in each AI chat (see [Chats and sharing](./chats-and-sharing.md#browser)):

| Setting | Default | Effect |
|---|---|---|
| **Agents use a browser**, **Members browse** | on | separate switches; without members' browsing, members only watch |
| **Ask before the agent submits** | on | the member approves each form the agent submits and each script it runs |
| **Block internal networks** | on | pages cannot reach the host machine or private addresses, except **Internal addresses allowed**; the chat's runtime stays reachable as `localhost` |
| **Sites allowed**, **Sites blocked** | every site | each site includes its subdomains |
| **Sign-ins last at most** | until the runtime stops | past the limit, the browser and its sign-ins are removed, even in use |
| **Downloads**, **Uploads** | on | |
| **Record visited addresses** | on | each address goes to the audit log, without query or fragment, never page contents |

Changes apply to the agent's next step and to each browser when it next starts.

## Quality gates

**Quality gates** sets the checks a dev chat agent's work goes through before it reaches the owner ([Dev mode](./dev-mode.md#quality-gates)): **Default rules**, plus rules per repository, each with its own switch, gates, and time and cost limits.

## Tools

**Tools** lists the workspace's tool servers. **Spyria**'s own tools are given to every role; the browser tools are set in **Browser**, `finish_work` and `report_review` in **Quality gates**.

**GitHub** comes next. Its grid sets which commands each role may use (`push_branch`, `open_pull_request` and so on). A role without a GitHub setting has every command, so dev chats work before you set access. The same check covers the agent and the Push, Open pull request and Address review comments buttons.

### Adding a server

The rest is the workspace's catalogue of approved tool servers (MCP); members cannot add their own. **Add server** asks for a name, an address, and how members sign in:

- **Each member signs in** (default): each member connects their own account in **Profile** > **Connections**. You sign in once with **Sign in and add server** so Spyria can list the tools. The server must support OAuth dynamic client registration; GitHub's MCP server, for example, cannot be added yet. If the sign-in fails, Spyria removes the server and says why.
- **One shared login**: every call uses a secret header you enter. It is kept in the model gateway only, never in Spyria's database, and never shown again.

A server's address cannot change once added: remove it and add it again. A catalogue server cannot be named GitHub.

### Reviewing and granting access

- Spyria marks each tool read or write from what the server says. Correct any and click **Confirm**; nobody gets the server until you do. New tools count as writing until marked.
- The **Read**, **Write** and **Destructive** tabs each show a tool × role grid. A role starts with no tool.
- Access is per role only: a member who needs other tools needs another role.

The gateway enforces each member's access on every call, and a role change applies at once. An agent uses the access and accounts of the member who prompted; on a guest's prompt, a shared-login server needs both the owner's and the guest's access. Which calls wait for approval is chosen by the member whose account answers for the call: the prompter, or the chat owner on shared-login servers ([Agents](./agents.md#tool-approvals)).

## AI providers

**AI providers** chooses which model providers members can use; all are allowed by default. For a provider turned off, members cannot add a key, its models are not offered or used, and calls are refused with "*Model* is not allowed in this workspace". Existing keys stay but reach no model.

Providers: Anthropic, OpenAI, Google Gemini, Mistral, xAI, DeepSeek, Z.ai, Meta, TypeSafe (whose models route turns), and the router OpenRouter. Sessions on a member's own machine (Claude Code, Codex) are not covered.

## Spend

**Costs** (needs **View costs**) reports model calls made through the gateway; sessions on a member's own machine are not counted. Filter by period (up to a year) and by members, projects, chats or models. The page shows spend over time, tables per member, project, chat and model, which factor moved spend most since the previous period, and cost per merged pull request (**Export data** for a CSV).

Every member sees their own figures, and only theirs, in **Profile** > **Usage**.

## Budgets

On **AI budgets** (needs **Manage budgets**), set an optional dollar budget per workspace role for each day, week (from Monday) and month, in UTC. Each member gets their role's budget for themselves; it is not shared.

- **Alerts** at 80% and 100%: the member sees a notice above the composer; admins see a badge on the **Costs and AI budgets** card.
- **Hard stop** at 100%: the member's model calls, sub-agents included, are refused until the period ends or the budget is raised. The chat names the longest period used up: "<Name>'s daily AI budget is used up; a member with the Manage budgets permission can raise it in Workspace settings".

A call is priced after it runs, so a budget can be exceeded by a few seconds of calls, typically cents.

## Deleting the workspace

**Delete workspace** is at the bottom of **Workspace settings**, for the built-in Admin role only. You confirm by typing `DELETE`. At once, every member loses access and running runtimes stop.

Seven days later, Spyria erases everything for good: chats, runtimes and their files, model keys, tools, the GitHub App link, sign-in settings, the audit log, and people who belonged to no other workspace and never signed in with an account of their own. Until then, only the operator can restore it ([operations](../guides/operations.md#deleting-a-workspace)).

- The GitHub App stays installed: uninstall it on GitHub.
- When a deployment's only workspace is erased, creating one needs the setup link again ([who can join and sign-in](../guides/who-can-join.md)).

## Audit log

**Audit log** shows who changed what, newest first. The person is a member, "Alice's agent" for what an agent did in Alice's turn, "System" for a job, or "GitHub" for pull request changes from GitHub.

| Group | Records |
|---|---|
| Members | invites, joins, role changes, removals, sign-outs everywhere |
| Workspace | deletion and restore, changes to AI providers, quality gates and setup commands |
| Sign-in | SSO and domain changes |
| GitHub | App and secret changes |
| Tools | tool server changes and who may use them |
| Chats | membership, roles, visibility, transfers, deleted messages with their text |
| Tool calls | every agent tool call, with prompter, owner, tool, approval and outcome |
| Browser | settings changes, addresses visited |
| Publishing | pushes and pull request changes |
| Budgets | budget changes, thresholds reached |
| Roles | custom roles created, changed, deleted |

The log records metadata only, with one exception: **Deleted a message** shows the deleted text, in any chat, private ones included.

Filter by person, group and dates. **Export CSV** downloads the filtered records.

### Retention

**Keep audit records** (needs **Change how long audit records are kept**) is forever by default, or 1 to 36,500 days. Older workspace events, tool call records and deleted message texts are deleted daily. Chat history is deleted only with the workspace.
