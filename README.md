# Handoff: a Planner and a Builder session working together

A Claude Code mod that lets two sessions in the same project folder work as a team through one shared file, `.claude/handoff.md`:

- **Session A, the Planner**, writes a step-by-step plan and sends it with `/handoff`.
- **Session B, the Builder**, runs `/builder` once. From then on it picks up each plan sent with `/handoff`, works through the steps one by one, and records each step as it goes.
- `/report [note]` in the Builder sends its progress back. The Planner session receives it as a new message and reviews it.
- A status line in both sessions shows which step the Builder is on, for example `⇄ Builder · Builder on step 2/3: Make it print the date`.

Both sessions must run on the same machine, in the same project folder.

## Install

At the prompt of a terminal session:

```
/plugin install handoff --marketplace lknoud/claude-handoff
```

Answer `y` to add the marketplace, then pick a scope (user scope loads it in every session).

From a shell:

```
claude plugin install handoff --marketplace lknoud/claude-handoff
```

This repository is private: installing it needs read access to it on GitHub and a git credential for github.com on your machine (an SSH key, or `gh auth login` then `gh auth setup-git`).

## Commands

| Command | Where | What it does |
| --- | --- | --- |
| `/handoff` | Planner | Sends the latest numbered plan Claude wrote in this session to `.claude/handoff.md` as a new revision |
| `/handoff 1. first 2. second` | Planner | Sends the steps you type instead |
| `/builder` | Builder | Makes this session the Builder; it picks up new plans within about 2 seconds |
| `/builder stop` | Builder | Stops being the Builder |
| `/report [note]` | Builder | Sends progress and an optional note back to the Planner |

The Builder logs each step through the mod's `step` tool (in progress, done with a note, or blocked). Edit the plan by sending a new one with `/handoff`, not by editing the file: the mod rewrites `.claude/handoff.md` from the data at its end.

## Quick test

1. Planner: ask for "a 3-step plan to create hello.sh that prints today's date, then run it", then run `/handoff`.
2. Builder (a second terminal in the same folder): run `/builder` and watch the status line step through 1/3 → 3/3.
3. Builder: `/report looks good`. A few seconds later the Planner receives and reviews the report.

You may want to add `.claude/handoff.md` to your `.gitignore`.
