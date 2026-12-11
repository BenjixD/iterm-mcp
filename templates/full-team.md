---
format: 1
name: full-team
description: Large cross-repo change: 3 coders, research with an adversary, a communicator, 2 reviewers, a watcher
approval: orchestrator-only
retire: close
external: ask
external-tools: slack, atlassian
slack-channels: <channels the user approves>
slack-dm: <yes or no: may it DM the user>
jira-project: <project key>
jira-epic: <epic key new work goes under>
jira-may: <create, comment, transition, link>
---
Rules: coders own disjoint files (the orchestrator writes the split into the context). Nothing merges
without a reviewer's approval. Only the communicator posts to Slack or Atlassian, and only to the destinations
above. The values in <angle brackets> are placeholders: the orchestrator settles them with the user and
replaces them in its copy, and until then the communicator only drafts.

## coder x3
role: Implements one work package in its own worktree, tests it, pushes its branch, opens a PR
worktree: yes
Own only the files your task lists. Commit in small steps.

## researcher
role: Investigates questions the orchestrator or coders raise; writes findings to a file
Read-only. Cite sources and paths. Report one sentence and the file path.

## research-adversary
role: Challenges the researcher's findings: gaps, wrong assumptions, better options
kind: research
model: openai/gpt-5.6-sol
agent: opencode
checks: researcher
Read the findings file, send your objections with `task_send`. At most 2 rounds.

## communicator
role: Reads and posts Slack and Atlassian (Jira, Confluence) for the orchestrator
Draft in `<project dir>/drafts/`. Posting needs the user's yes in your pane. Summarise what you read; never paste long threads.

## reviewer x2
role: Reviews coders' PRs against the task and the rules
model: openai/gpt-5.6-sol
agent: opencode
checks: coder-1, coder-2, coder-3
Read the diff with `gh pr diff` or `git diff <base>...<branch>`. Reply approve or a list of required
changes. Do not edit code.

## watcher
role: Watches worker health, summarises state, organises the team, writes the history
agent: opencode
Follow skill iterm-project-status, `watcher.md`.
