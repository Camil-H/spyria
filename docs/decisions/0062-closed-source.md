# 0062. Spyria is closed source

Supersedes [decision 0019](0019-business-source-license.md) and [decision 0046](0046-revenue-or-headcount-threshold.md) (the Business Source License and who uses Spyria in production for free).

## Context

Spyria was published under the Business Source License so that anyone could read it and small organizations could run it for free. It is now a hosted product with a free plan ([decision 0053](0053-plans-and-billing.md)), so a small team no longer needs to run it to use it for free, and self-hosting is part of the Enterprise plan.

## Decision

- The code is proprietary. The repository holds no license, contributor agreement or contributing guide, and takes no outside contributions.
- An organization runs its own Spyria under an Enterprise agreement, which is what grants it the use of the images and the `spyria` tool.
- There is no public installer or install guide: the public way in is the self-serve sign-up of the hosted app ([decision 0057](0057-self-serve-sign-up.md)). An Enterprise customer receives `install.sh` with its agreement.
- Every Spyria still serves `/.well-known/security.txt` with the address to report a vulnerability to, without a policy page.

## Consequences

- Versions released before this change keep the license they were released under, including their conversion to the Apache License 2.0.
- Releases stay in this repository. Once it is private, the `spyria` tool downloads them with the operator's GitHub login, and **Upgrade to …** in the app no longer finds a newer release: the operator upgrades with the tool.
- GitHub's standard runners are free for public repositories only ([decision 0021](0021-ci-on-github-actions-through-develop.md)): once the repository is private, CI uses the account's minutes.
