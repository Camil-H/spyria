# 0042. A generic OIDC provider is trusted unless it says the address is not confirmed

Amends [decision 0028](0028-generic-oidc-must-confirm-addresses.md) and [decision 0027](0027-join-by-invited-address.md), and replaces the known-identity rule of [decision 0039](0039-known-identities-and-one-entry-per-sign-in-app.md).

## Context

[Decision 0028](0028-generic-oidc-must-confirm-addresses.md) refuses a generic OIDC sign-in unless the ID token carries `email_verified: true`. The claim is optional in OpenID Connect, and providers that confirm every address often leave it out. Cloudflare Access is one: its One-time PIN proves the address by mail, yet its ID tokens never carry the claim, and a SaaS app can forward only claims its login method gave it. An install whose provider is Cloudflare Access could not create its first workspace.

Requiring the claim is stricter than common practice. Keycloak trusts a brokered provider's email when its operator turns on "Trust Email"; Grafana and GitLab trust the email of a provider their operator configured. The person who chooses a generic OIDC provider (the operator for the app of this Spyria, an Admin for a workspace's own provider) already decides who that provider admits.

## Decision

- A generic OIDC provider's address counts unless the token says `email_verified: false`. A missing claim is trusted; `false` is refused with "Your provider did not confirm this address", everywhere it was before.
- Google keeps requiring `email_verified: true`, with its hosted domain rule ([decision 0020](0020-instance-sign-in-apps.md)); it always sends the claim. Microsoft Entra keeps its own rule.
- This holds for the generic OIDC app of this Spyria and for a workspace's own generic OIDC provider alike, with no setting.
- A known identity gets no exception: a provider that says `false`, or Google without a confirmation, is refused even for a member it already signed in. Decision 0039 accepted those members to cover providers that stop sending the claim, which this decision already trusts; keeping it would let a provider that denies an address still open a session.

## Consequences

- Cloudflare Access with One-time PIN, and other providers that never send the claim, work as they are.
- The risk 0028 guarded against comes back for providers that let people set an address without proving it and stay silent about it. It stays bounded: an invite is claimed only through the provider of the workspace that sent it, and an address already bound to another account is refused. Whoever chooses such a provider is told in its documentation to check that it confirms addresses.
- With the claim missing, the token's address counts as confirmed, as with `true`: it can claim an invite sent to that address. A member refused for `false` keeps their account and membership, and signs in again once the provider confirms the address.
