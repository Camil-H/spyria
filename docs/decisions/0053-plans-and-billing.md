# 0053. A hosted instance sells plans per workspace, billed by the day through Stripe

Amends [decision 0005](0005-runtime-hosts-dial-out.md) (an organization pairs the runtime hosts it has), [decision 0048](0048-workspaces-created-by-operator-link.md) (nobody creates a workspace without an operator link; self-serve creation comes later) and [decision 0051](0051-hosts-created-by-the-instance.md) (pricing and plans are outside Spyria).

## Context

A hosted instance serves several organizations ([decision 0049](0049-one-organization-or-several.md)), and each one now gets its workspace from an operator link and costs the operator whatever its runtimes use. To be a product, it needs a free way in, a paid plan that scales with the team, and an enterprise plan negotiated by hand. The limits have to be enforced by the server, as every rule is. A self-hosted instance is different: the license ([decision 0046](0046-revenue-or-headcount-threshold.md)) is its contract, and it never talks to a payment provider.

Billing depends on facts that only the instance has: who joined, who left, how many tool servers and how many machine hours. The landing site only shows prices. Card payments, 3D Secure, stored cards, retries after a failed payment, invoices and tax are Stripe Billing's job: an orchestrator that routes single payments between providers would have to rebuild all of that before it routed a single renewal.

## Decision

### Where billing runs

- **Billing is an instance setting.** `SPYRIA_BILLING` is `off` (the default) or `stripe`, in `.env` or the OpenTofu variable `billing`. `stripe` needs `SPYRIA_ORGANIZATIONS=several`, the Stripe secret key and the webhook signing secret (both read from files like every other secret, never logged), and the price ids of the plans and of an hour of each host size. The server refuses to start with `stripe` and anything missing, and names the missing setting.
- **The setting arrives in two steps.** The first release reads `SPYRIA_BILLING` in the server only, refuses `stripe` without `SPYRIA_ORGANIZATIONS=several`, and starts new workspaces on Starter with it. `spyria setup`, Compose and OpenTofu do not carry it yet, so billing stays off on every install. The Stripe settings, their check at start and the passthrough to `.env` and the OpenTofu variable `billing` arrive with checkout.
- **With billing off, there are no plans.** Every workspace has every feature and no limit, as today. A self-hosted instance and a dedicated Enterprise install run this way.
- **A `billing` context owns the plans.** Stripe is an outbound adapter behind a `PaymentProvider` contract in that context. Other contexts read a workspace's limits through the billing context's published entry, from their own integrations, behind a `PlanLimits` contract they own. No card data reaches Spyria: cards are entered in Stripe Checkout and managed in the Stripe customer portal.
- **The landing site shows the prices and links to the app.** "Start free" and "Start the Team trial" open the instance's sign-in, then the creation screen. Prices on the landing site are kept equal to the Stripe prices by hand.

### Self-serve workspaces

- **With billing on, anyone who signs in with an account of the instance can create a workspace**, from the same first-workspace screen as a workspace link. It starts on Starter. Operator links keep working and create a Starter workspace too.
- **One address creates one Starter workspace.** An account whose address already created a workspace that is still on Starter is refused a second one, with the reason. Once that workspace is on Team or Enterprise, or erased, the address may create another. A workspace link from the operator is not counted.

### Plans

- **Starter** is free:
  - **People:** up to 5 members and no external guests.
  - **Tools:** up to 5 tool servers in the catalogue ([decision 0030](0030-workspace-tools-catalogue.md)).
  - **Roles:** the built-in roles only, no custom roles.
  - **History:** 90 days ([decision 0054](0054-history-retention.md)).
  - **Runtimes:** none. The workspace uses no runtime host of any kind: none of the instance's, none created for it ([decision 0051](0051-hosts-created-by-the-instance.md)) and none it pairs itself ([decision 0005](0005-runtime-hosts-dial-out.md)), whose pairing is refused. Agents run on members' own machines through Claude Code or Codex ([decision 0007](0007-subscriptions-on-the-members-machine.md)), so Pi chats and dev chats with quality gates need Team. This keeps free runtimes from being used to mine cryptocurrency, and gives a single rule with no exception to check.
  - **Included as on every plan:** SSO enforcement, domain claims and budgets per role.
- **Team** is priced per seat, monthly or yearly. The yearly price is 11 times the monthly one.
  - **Limits:** unlimited members and guests, custom roles, unlimited history.
  - **Runtime hours:** each seat includes runtime hours, and use beyond them is billed at the hourly price of each host size.
- **Enterprise** has everything in Team, plus SCIM, audit log export, the internet allowlist for runtimes, approval rules set by Admins, history retention settings and the Slack import ([decision 0055](0055-slack-import.md)). It also covers a dedicated install, a choice of region, or self-hosting under a commercial license. On the hosted instance, only the operator sets it, with `spyria workspace-plan <id> enterprise`, through the operator API ([decision 0050](0050-operator-view-and-offboarding.md)). The command takes the included runtime hours of each size, or none for no cap, and is recorded in `operator_log` ([decision 0052](0052-workspace-suspension-and-operator-log.md)). Its invoices are issued outside Checkout.
- A feature that is not built yet is gated by its plan when it ships, by the same `PlanLimits` contract.
- **Workspaces that exist before billing is turned on are grandfathered.** They keep every feature with no limit, no runtime cap and no charge, as before, until the operator sets their plan. With billing on, every new workspace gets a row in the transaction that creates it, so a workspace without a row is one that existed before. The row is Starter, except for the instance's first workspace, created from the setup link: it is the operator's own, starts on Enterprise with no cap and keeps the install's runtime host ([decision 0051](0051-hosts-created-by-the-instance.md)), so the Starter rule on runtimes has no exception.

### Seats

- **A seat is a member or an external guest** whose access has not ended. Agents, pending invites and removed members take none.
- **A seat is billed for every UTC day it is held, for any part of that day.** A job runs each night for each Team workspace. It reads the previous day's joins, removals and access ends from the workspace's events, and sets the subscription's quantity to the highest number of seats held that day. An increase is prorated from the start of that day; a decrease is prorated from the start of the following day. Stripe prorates by the share of the period's days, so a month of 30 days and one of 31 are each paid in full and no more.
- **Monthly plans renew on the 1st of each month (UTC).** The first paid period runs from the end of the trial to the next 1st, and is charged by its number of days. Seat changes appear on the next invoice, as a charge or a credit.
- **Yearly plans renew on the day their paid period started.** Seat changes are prorated by the days left in the year. The nightly job invoices an increase at once, so it is not billed a year later. A decrease becomes a credit on the customer's balance, used by the next invoices.

### Trial and checkout

- **Team starts with a 7-day trial and a card on file.** An Admin chooses **Upgrade to Team** and monthly or yearly, then enters a card and a billing address, with a tax id if any, in Stripe Checkout. Tax is computed by Stripe Tax. The workspace becomes Team, in trial, when Stripe confirms the checkout, not when the browser returns.
- **One trial per workspace and per account.** A workspace or a creator account that has had a trial goes straight to a paid period.
- **During the trial, runtime use is capped** at the included hours of each size for its seats, for 7 days, with no billed extra. A runtime that would go beyond them is refused, with a plain message. A stolen card therefore buys at most a week of included hours.
- **At the end of the trial, Stripe charges the card.** If the payment fails, the workspace follows the rules for a failed payment below.

### Runtime hours on Team

- **Each host size has its own hourly price.** Small, medium and large each have a Stripe price for an hour, set by the operator from what an hour of that size costs. Hours are those of the hosts created for the workspace, per size, as [decision 0051](0051-hosts-created-by-the-instance.md) records them. A stopped host counts nothing.
- **Each size has its own allowance, pooled across the workspace.** Each seat includes a number of hours of each size, set by the instance settings `SPYRIA_RUNTIME_HOURS_PER_SEAT_SMALL`, `_MEDIUM` and `_LARGE`. The workspace's monthly allowance of a size is that number times its seats, and any member may use it. An hour of one size never uses another size's allowance.
- **Hours beyond a size's allowance are billed at that size's price.** A daily job reports the month's extra hours of each size to that size's Stripe meter, once per workspace and day; `runtime_usage_reports` records what was reported, per size, so a rerun reports nothing twice. Extra hours are billed every month, on yearly plans too, through a second subscription that holds only the meters.
- **Admins set a monthly limit on the cost of extra hours**, in **Workspace settings › Plan and billing**. By default it equals the price of the month's allowance of every size. They can raise it, lower it to zero or remove it. Once the allowance and the limit are used up, no created host starts and running ones stop, as when their idle time runs out. The chat says why and who can change it.
- **Workspace settings** shows the month's allowance and hours used per size, the extra hours per size and their cost so far.

### Changing plans

- **Starter to Team** goes through Checkout, as above.
- **Monthly to yearly** applies at once. The unused days of the month are credited against the first year.
- **Yearly to monthly** applies at the end of the year.
- **Team to Starter applies at the end of the paid period.** It is refused while the workspace has more than 5 members, any external guest, more than 5 tool servers or any custom role; the refusal lists what to change. Once the switch is scheduled, nothing that Starter refuses can be added, and the Admin can cancel the switch until the period ends. On the switch, its runtime hosts stop serving it: created hosts stop and are removed after 7 days, and hosts it paired are unpaired. History older than 90 days is hidden at once and deleted 7 days later ([decision 0054](0054-history-retention.md)). The screen says so before the Admin confirms.
- **Team or Starter to Enterprise, and back,** is the operator's command.

### Failed payments

- **A failed payment is retried for 1 day.** Admins see a notice in the app at once, with a link to the customer portal, and Stripe emails the billing contact. Stripe retries the card once, a day after the failure.
- **After the last failed retry, the subscription is canceled and the workspace falls to Starter.** Members beyond 5 keep their access, so nobody has to choose who loses it, but nobody else joins. External guests are refused, as when their access ends, until the workspace is on Team again. Tool servers beyond 5 and custom roles stay as they are, but none can be added. Its runtime hosts stop serving it: created hosts stop and keep their disks until the workspace is on Team again or 30 days have passed, and hosts it paired are refused until then. History follows Starter: hidden after 90 days, deleted 7 days later.
- **Suspension stays the operator's tool** ([decision 0052](0052-workspace-suspension-and-operator-log.md)), for fraud or a legal hold, and is not triggered by billing.

### Records and access

- **`workspace_plans`** has a row for each workspace created with billing on or given a plan by the operator: the plan and, for Enterprise, the included hours of each size, with no cap when there are none. The checkout and trial steps add the status (`trialing`, `active`, `past_due`, `canceled`), monthly or yearly, the Stripe customer and subscription ids, the current period end, any scheduled switch, the trial already used and the runtime limit. A workspace without a row is grandfathered.
- **`operator_log` records each plan the operator sets**, with the plan and its included hours, in a `plan` column that only those rows fill.
- **`billing_events`** records each Stripe webhook event by its Stripe id, with `workspace_id`. An event already recorded is acknowledged and ignored. An event for no known workspace is acknowledged and logged, with its type and id only. The webhook route checks Stripe's signature and acts only on what it reads back from Stripe's API, not on the body alone.
- **`runtime_usage_reports`** holds the reported extra hours, per workspace and day.
- **`billing.manage`** is a new workspace permission, held by Admin. It opens **Workspace settings › Plan and billing**: the plan, the seats, the trial, the next invoice, the runtime hours and limit, the switch, and a link to the customer portal for the card, invoices and tax id.
- **Refusals name the plan in plain words.** For example: "This workspace has the 5 members of the free plan. An Admin can upgrade to Team to invite more." An invite is refused once members and pending member invites reach 5, so nobody receives an invite they cannot use. Every way in (invite, invited address, domain claim, an existing invite) checks the count again, under a lock on the workspace's plan row.

## Alternatives

- **Payments in the landing site.** The landing site would have to learn every join and removal to bill seats, and write plans back through the operator API: two sources of truth, and a limit enforced by a site that cannot see the data.
- **Payments through a provider-routing orchestrator.** It would bring fraud checks and routing between providers, but renewals, prorations, trials, retries, invoices and tax would all have to be rebuilt, and Spyria would hold stored cards. Stripe can export cards to another PCI-compliant processor, so this stays open. A fraud check fits later before Checkout, behind the same contract.
- **Prorate by the second, Stripe's default.** Customers read invoices in days, and a seat added and removed within an hour would show as cents.
- **Bill seats at once on every change.** A team inviting ten people one by one would get ten invoices.
- **Renew monthly plans on the signup day.** Simpler for Stripe, but "proportional to the days of the month" would mean a month that is not the calendar month.
- **License keys for self-hosted plans.** They would gate features on installs whose contract is already the license, and would need key issuance, expiry and offline checks.
- **Backfill a grandfathered row for each existing workspace.** The migration could write one, but a workspace created after it and before billing is turned on would have none and start on Starter by mistake.
- **Put existing workspaces on Starter when billing is turned on.** A workspace over its limits would lose its runtimes and its guests the day the operator turns billing on.
- **No cap on Team runtime hours.** One runtime left running all month costs more than a seat.
- **One hour unit weighted by fixed factors** (small 1, medium 2, large 4). Simpler to show, but the factors would drift from what each size costs, and the operator could not price one size without changing the others.
- **Several Starter workspaces per address.** It lets one person split a team into several free workspaces of 5 to avoid paying, and each costs storage.

## Consequences

- An organization joins the hosted instance on its own, for free, and upgrades from the app. The operator links only Enterprise clients, or a Starter workspace they create by hand.
- Starter costs the operator storage and little else: model calls use members' own keys, and agents run on their own machines.
- An invoice lists seats by days, so a member who joined on the 20th is charged for 11 or 12 days, depending on the month.
- A workspace whose payment fails has one day to fix its card. Then it keeps its people, loses its runtimes, and loses its history older than 90 days 7 days later.
- The billing context, its three tables and its webhook route exist on every instance but do nothing with billing off.
- Tests use a fake Stripe in `apps/server/src/testing/`. No test calls Stripe.
