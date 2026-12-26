# 0043. Upgrades start from the app, and the server only asks

Amended by [decision 0060](0060-upgrade-job-started-unchanged.md): only an instance serving one organization upgrades from the app; the server records the request and a job hands it over, asking the cloud to start the upgrade job, which runs as OpenTofu defined it and applies the latest release; the consequence below on what a server that is taken over can do no longer holds. Amended by [decision 0051](0051-hosts-created-by-the-instance.md): on a cloud install with the upgrade job, the server also calls the cloud itself to create, start, stop, resize and delete the runtime host VMs of workspaces, with rights bounded on each cloud.

## Context

Upgrading meant a shell on every machine involved: `spyria upgrade` on the Compose machine, `spyria setup --cloud` from the operator's workstation with OpenTofu and cloud credentials, and the update command pasted on each runtime host, through SSM, IAP or run-command on the cloud VMs.

An upgrade needs rights the server does not have and should not get: the Docker socket on a Compose install (root on the machine, for an internet-facing process), or the cloud rights `tofu apply` needs. Applications with a one-click upgrade either give the web app those rights (WordPress, Portainer) or have it ask a separate component that holds them (Home Assistant's Supervisor, Synology).

## Decision

- **The server asks; what already holds the rights does the work.**
  - A **runtime host** replaces itself with **Update now**: it already holds the Docker socket, pulls this Spyria's version of its own image and hands its connection to the replacement, or takes over again if the replacement does not connect.
  - On a **Compose install**, an `updater` service holds the Docker socket and listens only to the server on the internal network.
  - On a **cloud install**, an upgrade job in the cloud holds the deployment rights and applies the new release's modules on the install's state, which setup keeps in a bucket of that cloud. The server starts it directly, with the version to apply.
- **Only official, newer releases.**
  - A host updates only to the version of the Spyria it is connected to, from the namespace its own image came from.
  - The control plane upgrades only to a stable release newer than the one running, never down. The images and release files it runs are signed by the Publish workflow and checked before use: on Compose, the updater image of the release, verified with cosign; on a cloud, the release's OpenTofu bundle (`spyria-tofu.json`), whose checksum is in the release checksums the job verifies with cosign.
- **Who can click.**
  - Workspace hosts: whoever may manage runtimes (`runtimes.manage`). A member's machine: its owner.
  - Spyria itself: any workspace admin. A new permission would not narrow this, since an admin holds every permission of their workspace. A list of operators would be a new concept. The release rules limit what an admin of any workspace can do: start an official upgrade sooner than planned, once per release.
- **A host too old for the server stays connected if it can update itself.** Its connection stays true, **Online**; it gets no runtime work, because whether a host takes work comes from its version, not its connection, and the only command it gets is `update_host`, so **Update now** reaches it. A host older than the release that brought **Update now** is refused with the update command, as before.
- **Backups.** A Compose upgrade backs up both databases first and restores them if migrations or the health check fail, because migrations only go forward. Cloud upgrades rely on the managed database's point-in-time recovery.

## Consequences

- Offline hosts, hosts from before **Update now** and hosts started by an install's Compose file still update with the command, or with the install.
- An admin of any workspace on an instance can upgrade the instance, so the operator cannot hold back an upgrade an admin starts.
- A cloud install keeps its OpenTofu state in a bucket of its own cloud, so the upgrade job and the operator's workstation apply the same state.
- On a cloud, the permission to start the job also lets its caller change what the job runs: its command and environment on AWS, its whole template on Azure and Google Cloud. A server that is taken over can therefore act with the job's rights, admin of the account, subscription or project. This was accepted to keep the start direct; a queue the cloud reads, with the job unchanged, would close it.
