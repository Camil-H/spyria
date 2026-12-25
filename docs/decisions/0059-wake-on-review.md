# 0059. A review that requests changes wakes the dev chat

Amends [decision 0025](0025-dev-loop.md) (quality gates) and [decision 0058](0058-several-pull-requests-per-dev-chat.md) (several pull requests per dev chat).

## Context

Quality gates hand over to the owner with "Ready for your review". When a teammate then asks for changes on GitHub, the owner has to come back to the chat and type "address the review". The agent already has the context and the branch. A merge already wakes the chat with what was left ([0058](0058-several-pull-requests-per-dev-chat.md)), and a review asking for changes is the other way a pull request goes back to its author.

## Decision

- **A Request changes review with text wakes the chat.** The review has to be submitted on the chat's current pull request, with a summary or at least one comment, by a person (not a bot) with write access to the repository. Approvals, comment-only reviews, dismissed reviews and loose comments never wake the chat.
- **Spyria checks the review on GitHub before acting.** The webhook only says that a review may wake the chat. The server then reads the review, its comments and the reviewer's permission with the App's read-only installation token. A review dismissed in the meantime, a bot, or a reviewer without write access leaves the chat quiet.
- **Quality gates send the review to the agent.** A Quality gates prompt, posted on the owner's behalf like the one after a merge, gives the review's summary and comments fenced as untrusted text, and asks the agent to make the changes, commit and call `finish_work`. The gates then run again on the same pull request. What the agent said was left after the pull request is kept unless it gives `finish_work` a new `remaining`.
- **A running gates run comes first.** If gates are still running when the review arrives, the review waits until they end, then wakes the chat.
- **One wake per review.** A GitHub delivery seen twice and a review that already woke the latest run both leave the chat quiet.
- **Reviews count toward the cap.** A wake by a review is an automatic run like a continuation after a merge: it counts toward the rule, now named **Automatic runs in a row**. The owner's AI budget is checked before each one. Past the cap, Spyria writes "Stopped after N automatic runs in a row: write to continue".
- **One switch.** **Continue after merge** becomes **Continue on its own**. It covers both reviews and merges, shows on the latest Quality gates card once it has a pull request, is on by default, and only the owner can change it.
- **Out of scope:** replying to review threads on GitHub, reviews by bots, and stacked branches.

## Consequences

- A chat runs on the owner's key and rights after a teammate's review, without a prompt from the owner. The owner agreed to it by working in a gated dev chat, and can turn it off on the card or cap it for the whole repository in the rules.
- Review text comes from anyone with write access to the repository and reaches the owner's model provider, fenced as data.
- No migration: the switch keeps its stored field (`continueAfterMerge`), and a run started by a review records the review's id on its card.

See [Dev mode](../features/dev-mode.md#several-pull-requests-in-one-chat).
