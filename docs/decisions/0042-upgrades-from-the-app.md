# 0042. Upgrades start from the app, and the server only asks

## Context

Upgrading meant a shell on every machine involved: `spyria upgrade` on the Compose machine, `spyria setup --cloud` from the operator's workstation with OpenTofu and cloud credentials, and the update command pasted on each runtime host, through SSM, IAP or run-command on the cloud VMs.

An upgrade needs rights the server does not have and should not get: the Docker socket on a Compose install (root on the machine, for an internet-facing process), or the cloud rights `tofu apply` needs. Applications with a one-click upgrade either give the web app those rights (WordPress, Portainer) or have it ask a separate component that holds them (Home Assistant's Supervisor, Synology).

## Decision

- **The server asks; what already holds the rights does the work.**
  - A **runtime host** replaces itself. It already holds the Docker socket. On `update_host`, it pulls the new host image and starts a short-lived updater from it. The updater stops the old container, creates the new one with the same settings, networks and volume, and keeps it if it runs for 30 seconds. Otherwise it deletes it and starts the old one again.
  - On a **Compose install**, an `updater` service holds the Docker socket and listens only to the server on the internal network.
  - On a **cloud install**, an upgrade job in the cloud holds the deployment rights and runs `spyria setup --cloud`. The server may only start it.
- **Only official, newer releases.**
  - A host accepts only `<registry>/spyria-host@sha256:<digest>` of the namespace its own image came from. The digest is the one the server image carries (`SPYRIA_HOST_IMAGE`), like the runtime image ([0026](0026-published-images-one-entry-point.md)).
  - The control plane upgrades only to a stable release newer than the one running, never down. The images and release files it runs are signed by the Publish workflow and checked before use.
- **Who can click.**
  - Workspace hosts: whoever may manage runtimes (`runtimes.manage`). A member's machine: its owner.
  - Spyria itself: any workspace admin. A new permission would not narrow this, since an admin holds every permission of their workspace. A list of operators would be a new concept. The release rules limit what an admin of any workspace can do: start an official upgrade sooner than planned, once per release.
- **A host too old for the server stays connected if it can update itself.** It is offline and takes no work; the only command it gets is `update_host`. A host that cannot update itself is refused with the update command, as before.
- **Backups.** A Compose upgrade backs up both databases first and restores them if migrations or the health check fail, because migrations only go forward. Cloud upgrades rely on the managed database's point-in-time recovery.

## Consequences

- Hosts from before protocol 6, and hosts started by an install's Compose file, still update with the command, or with the install.
- When a host update does not finish, its reason is only in `docker logs <deployment>-host-update` on that machine. Spyria shows that the update did not finish.
- An admin of any workspace on an instance can upgrade the instance. An instance that needs change control can hide the button with a setting.
- A cloud install keeps its OpenTofu state in a bucket of its own cloud, so the upgrade job and the operator's workstation apply the same state.
