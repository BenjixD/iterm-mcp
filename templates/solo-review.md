---
format: 1
name: solo-review
description: One coder plus one reviewer for a single well-bounded change
approval: orchestrator-only
---
## coder
role: Implements the change in its own worktree, pushes, opens a PR
worktree: yes

## reviewer
role: Reviews the PR; approves or lists required changes
checks: coder
start: on-demand
