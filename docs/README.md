# Spyria documentation

Start with the architecture overview, then the page for what you are doing. The project rules for contributors are in [AGENTS.md](../AGENTS.md).

The install guides (install, one page per cloud, operations, security and troubleshooting) are also published at [spyria.dev/docs/install](https://spyria.dev/docs/install), and `deploy/install.sh` at `https://spyria.dev/install`. The site lives in its own repository, [spyria-landing](https://github.com/Camil-H/spyria-landing), which renders these pages from this folder at the commit in its `product.ref`; moving that commit to each stable release keeps the guides and `/install` matching the release the script downloads.

## Architecture

- [Overview](architecture/overview.md): the system in one diagram, the life of an agent turn, why tokens stream outside Zero, where state lives.
- [Contexts and apps](architecture/contexts.md): what each package and app owns, its entries, and how contexts talk.
- [Security](architecture/security.md): sign-in, workspace scoping, permissions and roles, credentials, rate limits, secrets and logging.
- [State machines](architecture/state-machines.md): every lifecycle (jobs, runtimes, hosts, turns, sessions, upgrades…) with its states, invariants and transitions, and the invalid states found reachable.
- [State machine audit](architecture/state-machine-audit.md): each lifecycle with its states, invariants and transition table, the invalid states and transitions the code could reach, which are fixed and which remain open, ranked by impact.

## Decisions

- [Decision records](decisions/README.md): one short record per architectural decision, with its context and consequences.

## Guides

- [Development](guides/development.md): prerequisites, the dev stack, `.env.dev`, daily commands, a local runtime host, the project layout.
- [Testing](guides/testing.md): the test layers, commands, fakes, e2e conventions, the looks, the docker suite, manual checks.
- [UI design](guides/ui-design.md): the design tokens (type scale, weights, colours) and the shared components every screen uses, and the check that enforces them.
- [Install on your own machine](guides/install.md): `install.sh` and `spyria setup` on a server or your own computer, reached through a tunnel, direct HTTPS or your own proxy, with its settings.
- Install on [AWS](guides/cloud-aws.md), [Azure](guides/cloud-azure.md) or [Google Cloud](guides/cloud-gcp.md): `spyria setup --cloud`.
- [Operations](guides/operations.md): health, logs, traces, jobs, deleting a workspace, connections, disk, backups.
- [Security](guides/security.md): secrets read from files, rotation intervals, rotating the secrets key.
- [Troubleshooting](guides/troubleshooting.md): `spyria doctor` and the symptoms that cost the most time.

## Features

- [Chats and sharing](features/chats-and-sharing.md): prompts from someone other than the owner, runtimes from a channel thread.
- [Agents](features/agents.md): harnesses, models and routing, tool management, budgets and keys.
- [Machines](features/machines.md): runtime hosts and runtimes, updates, isolation, a member's own machine.
- [Dev mode](features/dev-mode.md): how the pieces fit, repositories, clone and setup script, quality gates.
