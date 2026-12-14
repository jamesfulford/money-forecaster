# Evals

Can an agent use the skill with nothing but `SKILL.md` and `--help`?

## Run a case

1. Copy `SKILL.md` and `money-forecaster.ts` (nothing else) into an empty folder `skill/`.
2. Copy the case's starting file, if it has one, into an empty folder `work/`.
3. Give a fresh subagent the text under **Prompt**, the two folder paths, and:
   "Read only skill/SKILL.md and the tool's --help. Do not read money-forecaster.ts.
   End with your answer to the user, then a section headed FRICTION listing every
   wrong guess, error, reread or unclear wording, or `none`."
4. Score against **Pass when**. Turn friction notes into changes to `--help`,
   output wording or `SKILL.md`, then rerun.

## Cases

| Case | Exercises |
|---|---|
| [afford](afford.md) | reading `project`, a purchase as a goal |
| [set-up](set-up.md) | writing a file from a description |
| [catch-up](catch-up.md) | stale balances, `move` |
| [what-if](what-if.md) | copying a file and comparing |

Pinned dates and expected numbers below come from the tool itself; recheck them
if the projection rules change.
