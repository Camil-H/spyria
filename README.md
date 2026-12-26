# Spyria

A workspace where a team and its AI agents work in the same chats and channels. Each AI chat's agent runs in its own sandboxed runtime, on the prompting member's model keys, or on a member's own machine with their Claude or ChatGPT subscription. Dev chats work on GitHub repositories and end in pull requests. Admins manage members, roles, single sign-on, shared tools, budgets and the audit log.

## Use Spyria

Spyria is hosted at [app.spyria.dev](https://app.spyria.dev). [Start a workspace](https://app.spyria.dev/start), invite your team, and there is nothing to install:

- **Starter** is free for up to 5 members. Agents run on members' own machines through Claude Code or Codex.
- **Team** is priced per seat, starts with a trial, and adds runtimes for agents, external guests and custom roles.
- **Enterprise** is priced with each organization, and can include a dedicated install, a choice of region or self-hosting.

What each plan includes is on [spyria.dev/pricing](https://spyria.dev/pricing), and how to use Spyria on [spyria.dev/docs](https://spyria.dev/docs/chats-and-sharing).

## Self-host Spyria

An organization can also run Spyria itself, under an Enterprise agreement. On a machine with Docker and a hostname:

```sh
curl -fsSL https://spyria.dev/install | sh
```

Then open the setup link it prints and create the first workspace. The guides: [your own machine](docs/guides/install.md), [AWS](docs/guides/cloud-aws.md), [Azure](docs/guides/cloud-azure.md) or [Google Cloud](docs/guides/cloud-gcp.md), then [operations](docs/guides/operations.md) and [troubleshooting](docs/guides/troubleshooting.md).

## Develop Spyria

With Bun 1.5.0, Node 24 and Docker:

```sh
bun install
bun run db:migrate
bun run db:seed
bun run dev           # the app on http://localhost:5173; sign in as alice@example.com, password "password"
```

Read [AGENTS.md](AGENTS.md), the project rules for people and coding agents, before your first change. Pull requests target `develop`. The [documentation index](docs/README.md) leads to the [architecture](docs/architecture/overview.md), the [decision records](docs/decisions/README.md), and the [development](docs/guides/development.md) and [testing](docs/guides/testing.md) guides.
