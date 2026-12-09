# 0045. External guests reach only their chats, and may sign in to a workspace enforcing SSO with an account

Amends [decision 0029](0029-account-sign-in-and-workspace-sso.md) (enforced SSO opens a workspace for everyone) and [decision 0035](0035-domain-claims.md) (trust of a workspace's provider).

## Context

An organization that enforces its own provider still works with people outside it: a contractor, a client, a partner. Under decision 0029 they cannot get in, since only the workspace's provider opens it and that provider knows only the organization's people. Notion and Slack let such a workspace admit named guests who sign in their own way.

The workspace cannot control a guest's provider: it does not choose their second factor, see their devices, or learn when their employer lets them go. What it can control is what a guest reaches, how long their access lasts, and how long a sign-in stays valid. Spyria also opens every public chat and channel to every member, which suits colleagues but not outsiders.

## Decision

- **External guest is a built-in workspace role**, next to Admin and Member, with no workspace permission. Like them it cannot be edited or deleted; tools and budgets are set for it like for any role. Where every other role may use every repository until it is refused one, External guest may use none until one is granted to it. An Admin invites an external guest by inviting an address with that role. A member never becomes an external guest, nor an external guest a member, by a role change: they are removed and invited again. It is the one role Spyria checks by its id rather than by its permissions ([decision 0010](0010-permissions-as-sets.md)), as it says who a person is, someone outside the organization, rather than what they may do.
- **Only their chats.** An external guest reads and posts only in chats they are a participant of, with their chat role. Public chats and channels they are not in stay closed to them: they do not sync and cannot be joined or searched. The agent's tools are the same for a guest as for a member and reach only what the prompter reaches: the public-chat tools answer with the public chats the guest is in, channel posting needs a channel they can post in, and `read_repository` reads only a repository their role may use, as for every role. They see only the members they share a chat with, not the whole directory, and organize their own projects as every member does ([decision 0044](0044-projects-per-person.md)).
- **Access ends.** The invite sets when the guest's access ends, after 30 days, 90 days or a year, or never, which the invite form warns about. Once it ends no session opens the workspace for them, in any workspace's sign-in, and the agent stops acting for them as for a removed member: their queued prompts are skipped, Spyria's and GitHub's tools refuse a turn they started, and the chats they own freeze. This lasts until someone who may change members' roles sets a new end from today, or removes them. Only an external guest has an end to their access.
- **Enforced SSO exemption.** A workspace enforcing its own provider admits external guests through an account provider of the instance (Google, Microsoft, the instance's OIDC app), never through its own provider, if:
  - it has claimed at least one domain, so that "outside" has a meaning: an address at its claimed domains is never an external guest, which keeps its own people from getting around its provider by an account at the same address;
  - the address is at no domain claimed by another workspace, as decision 0035 keeps those addresses to their organization.
- **Short sign-ins.** A session an account opens in a workspace enforcing SSO lasts 12 hours rather than 7 days. A guest disabled at their own provider is refused at their next sign-in.
- **When trust ends** (the guest is removed or their access ends, the workspace stops enforcing SSO or releases its last claim) their sessions stop, as in decision 0035: `provider_opens_workspace` decides it on every session use, and the daily sweep deletes the sessions it no longer trusts.
- **Sign-in routing** offers an external guest the account providers only: the workspace's own provider, which would refuse them, is not offered for their invite or membership.

## Alternatives

- **Require a work account.** Asking that a guest sign in with an organization's Google Workspace or Entra tenant would put their employer's controls in front of the workspace, but it shuts out freelancers and people with a personal account, who are most of the guests a team works with.
- **A Spyria passkey for guests.** It is the only second factor the workspace could enforce without the guest's provider; left for later, as it adds a sign-in step and its own recovery.
- **A workspace permission for public chats**, which External guest would lack. It would keep decision 0010 whole, but the sign-in exemption is about who a person is, and a custom role without that permission would not make someone an outsider.
- **Same reach as a member.** Admitting guests with a normal role would only change how they sign in, but every public chat and channel would open to people outside the organization.

## Consequences

- An organization enforcing SSO can work with outside people in the chats it chooses, without an account at its provider.
- A guest's own provider decides how they sign in. The workspace sees neither their second factor nor their devices, and learns of an employer ending their account only at their next sign-in, within 12 hours.
- A guest invited without an end date keeps access until removed.

## Amendment: a code sent by email (spec 61)

A guest without Google or Microsoft, whose own provider the operator has not set up, had no way in. An address is what an invite names, so proving the address is enough.

- **External guests of a workspace enforcing SSO with a verified domain may also prove their address with a code Spyria emails**, when the operator has set email sending (`SPYRIA_SMTP_URL` and `SPYRIA_MAIL_FROM`). The code has 8 digits, is valid 10 minutes, works once, and a new request replaces it. It is sent only to an address with a pending external-guest invite or a guest membership whose access has not ended, in such a workspace; every request gets the same answer, so the sign-in screen tells nobody whether an address is invited. An address at a claimed domain is never offered a code.
- **Such a session opens only their guest workspaces**, as an external guest, for 12 hours, under the same rules as an account sign-in (access end, removal, `provider_opens_workspace`). It never opens a workspace as a member, never creates a workspace or opens a session in another workspace, and binds no account identity: the guest may still sign in later with Google or Microsoft at the same address.
- **The email holds no sign-in link**: the code is typed in the window that asked for it, so a forwarded or prefetched email signs nobody in.
- With email sending set, an Admin may invite an external guest where the instance offers no Google or Microsoft sign-in.
