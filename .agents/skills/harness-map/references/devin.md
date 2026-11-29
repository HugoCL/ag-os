# Devin

Devin reads project skills from `.agents/skills/` and from `.devin/skills/`, and loads `AGENTS.md` and `CLAUDE.md` as always-on rules. This holds for the Devin CLI and Devin Desktop. A Devin Cloud session clones the repository into its own machine. Whether it loads the same paths is **UNCONFIRMED**, so check the loaded skills at the start of a cloud session.

- **Skills the model cannot invoke.** Devin hides a skill that sets `disable-model-invocation: true` from the list of skills the agent can invoke. Most pstack skills set it. When an instruction names one, open its `SKILL.md` and follow it.
- **Models and workers.** `run_subagent` takes a profile, not a model. `subagent_general` runs on the model of the session and can edit files. `subagent_explore` is read-only and runs on the default subagent model. A prompt cannot name a model, so a review seat that requires a specific provider cannot be filled. Report the missing seat, and compensate with a fresh-context reviewer, an adversarial brief, and evidence that can be re-run. A subagent that runs in the background is denied every tool call that needs approval, so run a worker that needs approvals in the foreground.
- **Results and questions.** A foreground subagent returns its result. A background subagent sends a completion notice. Use `ask_user_question` when it is in the tool list. Otherwise ask in the final reply.
- **PRs and issues.** Use an exposed forge tool or `gh`. Use the [vendored waiter](../../babysit-pr/scripts/pr-wait) to monitor a PR when no tracked watch is offered.
- **Hand off.** `/handoff` in a local session continues the task in a cloud session. It sends the current branch, the conversation, and the uncommitted changes, so the repository needs a remote that the cloud session can clone.
