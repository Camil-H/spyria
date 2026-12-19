# 0051. A cloud install creates a runtime host for any workspace that asks

Amends [decision 0005](0005-runtime-hosts-dial-out.md) (a runtime host is a machine an organization already has, paired by an admin with a copied command) and [decision 0050](0050-operator-view-and-offboarding.md) (a removed workspace leaves nothing in the cloud account).

## Context

A cloud install creates one runtime host VM, paired with the first workspace. Every other workspace has to bring a machine of its own and run the host command on it. On an instance serving several organizations, such as a hosted offering, that means a new organization's first AI chat fails until someone finds a server with Docker. Many small organizations come first, so an always-on VM for each one costs too much. Larger organizations come later and want machines of their own.

Three other shapes were weighed (see Alternatives): a shared pool of hosts run by the instance, a pool isolated by microVMs, and no hosts at all, only the command.

## Decision

- **A cloud install can create hosts; a Compose install cannot.** On an install made with `spyria setup --cloud`, members who manage runtimes (`runtimes.manage`) see **Create a host** in **Workspace settings › Runtimes**, next to **Add runtime host**, until the workspace reaches the limit the operator sets. A Compose install never shows it. What decides is whether the server can reach a cloud, not whether the instance is self-hosted or hosted: a company's own cloud install creates hosts in its own account.
- **A created host is an ordinary runtime host of its workspace.** It is a row of `runtime_hosts` with its `workspace_id`, paired with a one-time claim code like any host. Placement, runtimes kept ready, setup snapshots, **Update now** and **Remove** work as they do. One VM belongs to one workspace, so a virtual machine separates organizations, and a host never runs another workspace's runtimes.
- **The server creates the VM itself.** It calls the cloud's API directly, as it starts the upgrade job ([decision 0043](0043-upgrades-from-the-app.md)), with the server's own cloud identity. That identity may only create VMs from the deployment's host template and start, stop, resize or delete VMs carrying the deployment's tag. A separate provisioner would not add protection: a server that is taken over can already start the upgrade job, which has admin rights on the account. The VMs are not in the OpenTofu state; they are found by tag.
- **Size and idle stop are set per created host.** Size is `small`, `medium` or `large`, as for the install's host. **When idle** is **Keep it on** or **Stop after** 30 minutes, 1 hour (the default) or 4 hours without a running runtime of a chat. A stopped host keeps its disk, runtimes and snapshots. A prompt that needs it starts it again: the chat says the host is starting, and waits about a minute. Runtimes kept ready do not keep a host awake; they are dropped when it stops, as when a host goes offline, and refilled when it starts.
- **Compute hours are recorded.** Each start and stop of a created host is recorded with its size, so its hours of each size per month can be counted. A stopped host's disk is not counted. Workspace settings and the operator's view of workspaces ([decision 0050](0050-operator-view-and-offboarding.md)) show them. Pricing and plans are outside Spyria.
- **The operator sets the limit.** `SPYRIA_CREATED_HOSTS` (OpenTofu variable `created_hosts`) is the number of hosts each workspace may create: 1 by default on a cloud install, 0 to turn it off. A created host is in the install's region.
- **Nothing outlives its workspace.** Removing a created host deletes its VM and disk, with its runtimes and their files. Closing a workspace, by an Admin's deletion or the operator's offboarding, stops its VMs; erasing it deletes them. `spyria remove --cloud` deletes every VM carrying the deployment's tag before destroying the network.
- **The install's own host stays as it is.** It is managed by OpenTofu, always on, and serves the first workspace. A single-organization cloud install can create more hosts up to the limit.

## Alternatives

- **A shared pool of hosts run by the instance.** It is the cheapest per small organization and needs no wait when a host is stopped. But a runtime runs any code its prompter's agent writes, and a container does not separate customers well enough: one escape reaches other organizations' clones and files, and the host's connection, which relays every runtime's model and tool calls. Hosts would need a table without `workspace_id`, placement and fairness across workspaces, and a token speaking for several workspaces. Setup snapshots are keyed by repository and setup command only, so two workspaces with the same repository would share one.
- **A pool isolated by microVMs (Firecracker, Kata) or gVisor.** It separates customers on shared machines. Firecracker needs bare-metal instances or nested virtualization, gVisor slows the file and system calls that installs and `git` make, and runtimes kept ready, snapshots and the browser next to the runtime would all be rebuilt. With idle stop, it saves about USD 7 to 12 a month per small organization: worth it with hundreds of them, not before. It stays possible behind `SandboxProvider`.
- **No created hosts, only the command.** Nothing new to build, but a new organization's first AI chat fails until it finds a machine with Docker.
- **The upgrade job creates hosts through OpenTofu.** The state would track every VM, but creating one would take minutes, wait behind upgrades, and idle stop and start would still need direct calls.

## Consequences

- A new organization on a hosted instance gets a working runtime with one click, and a cloud account it pays for in hours.
- A stopped host adds about a minute to the first prompt after it stops. **Keep it on** removes the wait at the cost of an always-on VM.
- The server's cloud identity gains rights to create and delete VMs, limited to the deployment's template and tag.
- Before a host ever serves more than one workspace, setup snapshots must be keyed by workspace as well.
- Compose installs do not change.
