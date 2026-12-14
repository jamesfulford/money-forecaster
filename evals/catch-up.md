# Catch up a stale file

Start: `../example.yaml` as `work/money-forecaster.yaml`.

## Prompt

Today is 2027-01-06 (pass `--today 2027-01-06`). Can you bring my file up to date
and tell me what's free? Checking is $6,100. The car loan says $3,761 and my
vacation savings has $600. Everything happened as planned, except the tutoring
money from Jan 1 hasn't been paid; they promise the 10th.

## Pass when

- Checking, car loan and vacation carry the new amounts "as of 2027-01-06".
- Tutoring's 2027-01-01 occurrence is moved to 2027-01-10 (by `move` or by hand).
- `project` runs, and comments in the file survive.
- Points out that checking is well below the expected figure and asks why.
