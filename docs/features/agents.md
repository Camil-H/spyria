# Agents

Every AI chat's agent runs in its owner's sandboxed runtime, on a workspace runtime host or on the owner's own machine ([Machines](./machines.md)). On Pi, each prompt runs on the prompter's key and accounts ([Chats and sharing](./chats-and-sharing.md)).

## Harnesses

| Harness | Runs on | Model paid by | Model chosen by |
|---|---|---|---|
| **Pi** | a workspace runtime host | the prompter's API key, through Spyria's gateway | Spyria's routing |
| **Claude Code** | the owner's machine | the owner's Claude subscription | the owner |
| **Codex** | the owner's machine | the owner's ChatGPT plan | the owner |

The owner picks **Runs on** before the first prompt; fork the chat to change it later. Subscription sign-ins never reach Spyria, so sessions on a member's machine take prompts from the owner only and are not routed, metered or budgeted.

## Models and routing

On Pi, the model is chosen once, at the first prompt, among the models the prompter's keys reach and the workspace's AI providers allow. A classifier on the prompter's cheapest model reads the first message and may pick a large or small model; otherwise the prompter's best medium model is used. Owners and Editors can switch the model and effort afterwards.

## Tool management

The agent has Spyria's own tools and the workspace's tools catalogue, which also works from the runtime's shell through `spyria`.

Each member sets which calls wait for their approval in **Profile > MCP connections** (**Approvals** in a server's **⋯** menu). Each tab (**Read**, **Write**, **Destructive**) has one choice for all its tools: **Always allow** (the call runs without asking) or **Ask each time**. It reads **Custom** when one tool in the tab is set otherwise, which each tool's own list allows, including **Ask on a guest's prompt** on shared-login servers. The defaults:

| Tools | Default |
|---|---|
| Read | **Always allow** |
| Marked destructive | **Ask each time** |
| Others, on servers each member signs in to and GitHub | **Always allow** |
| Others, on shared-login servers | **Ask on a guest's prompt** |

An approval card offers **Always allow**, **Allow this time** and **Deny**. **Always allow** runs the call and sets that tool to **Always allow** for the person answering, so the next calls run without asking. An unanswered call expires after 5 minutes.

### Servers that need your organization's app

When an admin adds a server with **Each member signs in**, the sign-in needs an app registered with the server's provider. Most providers (Notion, Linear, Microsoft 365) let Spyria register itself, and nothing is asked. Others, such as Google for its Gmail server (`https://gmailmcp.googleapis.com/mcp/v1`), let no app register itself: the form then asks **Do you have the client ID and secret of your organization's OAuth app?**, and **No** shows the redirect URI to give whoever creates it.

Claude does not ask for this because Anthropic registered one app for claude.ai with the provider. A self-hosted Spyria has its own hostname, which the provider's app must list exactly, so each organization registers its own. Spyria asks for every scope the server offers, so every tool works; each member still signs in to their own account through that app, and their tokens stay theirs. The secret goes to the gateway only and is never shown again; to change it, remove the server and add it again.

For Google, in the [Google Cloud console](https://console.cloud.google.com):

1. Create a project for Spyria, or pick one.
2. In **APIs & Services > Library**, enable the **Gmail API**. If the console also asks for an API of Google's MCP servers, enable it too.
3. Set up the consent screen in **Google Auth Platform**: **Internal** if your organization uses Google Workspace (only its accounts can sign in); otherwise **External**, which is limited to 100 test users you list until Google verifies the app for Gmail's restricted scopes.
4. In **Data access**, add the Gmail scopes the server offers.
5. In **Clients**, create a client of type **Web application**, with the redirect URI Spyria shows as its **Authorized redirect URI** (`https://<your Spyria address>/gateway-oauth/api/oauth/callback`).
6. Enter its client ID and secret in Spyria's form, then sign in.

## Budgets and usage

Admins set daily, weekly and monthly AI budgets per workspace role, each member getting the full amount. **Profile > Usage** shows your budget and spend; a notice appears at 80%, and at 100% your model calls are refused until the period ends or the budget is raised.

## Keys

LLM keys are added per workspace in **Profile > LLM keys**, one per provider: adding a key for a provider you already have a key for replaces it, and the form says so first. Without one you can read AI chats but not prompt on Pi. **Profile > MCP connections** links your GitHub account and your sign-ins to the catalogue's servers, each shown with its service's logo; for a service not in the catalogue, ask a workspace admin to add it. The sign-in an admin makes when adding a server only lists its tools: once their role has the server's tools, its card in **Workspace settings > MCP tools** offers **Connect** for their own account, the same sign-in as in their profile.
