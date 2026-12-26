# 0046. Free production use below USD 1 million in revenue or 5 employees

Superseded by [decision 0062](0062-closed-source.md): Spyria is closed source.

Amends [decision 0019](0019-business-source-license.md) (the Additional Use Grant).

## Context

Decision 0019 made production use free for an organization with no more than 10 members across its workspaces. The number of accounts says little about whether an organization can pay for Spyria; its revenue and headcount say more.

## Decision

- Production use is free for an organization that, with its affiliates, had less than USD 1,000,000 in gross revenue over the preceding twelve months, **or** has fewer than 5 employees (contractors included, full-time or part-time). Meeting either condition is enough.
- The rest of decision 0019 is unchanged: no competing hosted or managed service, each version converts to the Apache License 2.0 on the second anniversary of its first public release, and contributions need the CLA.
- The number of members and guests no longer matters.

## Consequences

- Small companies and early startups run Spyria for free with as many members and guests as they need.
- An organization at or above USD 1 million in revenue with 5 or more employees needs another licensing arrangement until a version converts.
- An organization with fewer than 5 employees is free whatever its revenue, and one under USD 1 million is free whatever its size.
- Versions released before this change keep the grant they were released under.
