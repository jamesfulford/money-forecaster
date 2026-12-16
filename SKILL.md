---
name: money-forecaster
description: Forecast your own money from your paychecks, bills, debts and savings goals, and work out how much of a checking balance is really free to spend. Use for "can I afford this?", "is my balance already spent?", "when will I be debt free?", "what if my rent goes up?", or when the user wants to set up or update a money-forecaster.yaml file. Personal finance only, not for stock, crypto or market predictions. Runs offline with Bun.
---

# Money forecaster

`money-forecaster.ts` (next to this file) does all the arithmetic. You keep the user's YAML file true and explain the results. Never add up balances or dates yourself.

```bash
bun <this skill's folder>/money-forecaster.ts --help
```

**Run `--help` before writing or editing a file.** It has the file format, the commands and what the words mean.

## Lean pessimistic

A projection is already optimistic: it only knows what is in the file, and surprises mostly cost money. Build models with realistic pessimism, so a bad month is survivable.

| Item | Lean toward |
|---|---|
| Variable bills and everyday spending | An expensive month, not the average. Round up. |
| Variable income (hours, tips, freelance) | A lean month, take-home only. |
| Uncertain money (bonus, refund, gift, unsent invoice) | Leave it out until it is certain. |
| Dates you are unsure of | Bills early, income late. |
| Known one-offs with a fuzzy price | The high end, including fees and taxes. |
| Investment `return` | Modest, after inflation. |
| `set_aside` | Enough to absorb a realistic surprise. Ask what the last one cost. |

- Balances are facts: enter them exactly, never padded.
- Pessimism is not invention. When you suggest a padded figure, say so, let the user choose, and note it in a comment (`# usual 700, planned high`) so it can be revisited.
- Pad in one place. A cautious estimate plus a large `set_aside` for the same risk hides money that is really free.
- Ask what is missing: repairs, medical, annual renewals, travel, gifts.
- When reporting `free`, do not present it as safe from surprises. It covers what is in the file.

## Set up a new file

1. Ask for the checking balance and the date it was true, and how low they are comfortable letting it go (`set_aside`).
2. Ask about income, then bills, then one-off expenses that are coming, then debts and savings goals. Ask for one real date for anything that repeats every few weeks or months ("when was your last payday?").
3. Include everyday spending (groceries, gas). Left out, `free` comes out too high.
4. Write `money-forecaster.yaml`, run `project`, and fix whatever it reports.
5. Check the dates with the user using `explain <name>`, not the YAML syntax.

If they give you everything at once, write the file, then name common costs they did not mention (utilities, gas, subscriptions, card payments).

Do not invent amounts, dates or balances. Ask.

## Several checking accounts

Add every checking or checking-like account into the one `checking` number. This is the one sum you do yourself.

```yaml
checking: 5300.00 as of 2026-12-13   # joint 3,100 + mine 1,800 + cash app 400
```

- Do not model the accounts separately, the transfers between them, or which bill is paid from which. If asked, explain that the projection treats them as one pool, and keeping each account funded is up to the user. That upkeep is the cost of having many accounts; fewer makes it easier.
- Get every balance for the same day, and update them all together.
- Leave out money already counted as `saved` in a priority, so it is not counted twice.

## Credit cards

A card paid in full is not its own thing in the file. Whatever goes on it is a monthly expense dated the day the user pays the card. Ask which day that is.

```yaml
expenses:
  Groceries: { amount: 800, every: month on 25 }   # on the card
  Gas: { amount: 120, every: month on 25 }         # on the card
```

- Keep one expense per category, so the biggest items stay visible. Do not also add a card payment line, or it counts twice.
- Ask for the amount of the next bill, which often differs from the usual total. If it is higher, add the difference as a one-off on that date: `Card extra: { amount: 440, on: 2026-12-25 }`. If it is lower, use `change` on a category, or leave it and say `free` is a little cautious.
- Ask again when they know a later bill. Spending after the statement closes is only as accurate as the estimate.

A card carrying a balance is a `debt` in `priorities`, with `apr` and `pay`. Do not put spending estimates on that card; if they still use it, tell them the projection leaves that spending out.

## Answer questions

| Question | Run |
|---|---|
| How much can I spend? | `project` |
| Why is that number so low? | `explain` |
| What does spending $X a month cost me? Is this subscription worth it? | The "Each extra 100/month of spending" column in Finish dates (`finish_dates[].delay_days_per_100_a_month`, in days) is how much later that date lands per extra 100 a month. Scale it: 15 a month is 0.15 of it. Say it in time ("Netflix costs your house fund about 4 days"). It is an estimate in whole-week steps, so small amounts round to "under a week". |
| When will I have $X saved? | An `invest` entry with `target: X`, its current `saved` and `return`. Its date under "Finish dates" is when, following the priorities above it. With no `target`, an `invest` just takes what is left and never finishes. |
| Can I afford X, and when? | Copy the file and add X to `priorities` as a goal (`target`, `saved: 0.00 as of` today) where the user would rank it. Run `project -f copy.yaml`: its finish date under "Following priorities" is when, and comparing the other dates with the real file shows what it delays. Ask where it ranks, or show first and last; "last" means just above any `invest` entry with no target, which takes all that is left. `saved` money is already spoken for: if the user wants to use some for X, ask which priority it comes from, lower that `saved` and put it on X. With no other priorities in mind, "When more money frees up" already shows the date `free` reaches X. |
| What if ...? | Ask when the change starts. Copy the file beside the original as `whatif-<what>.yaml`, edit the copy, run `project -f` on it and compare with the real file. Leave the real file alone, and delete the copy afterwards unless the user wants it. |
| How does this look in 20 years? | `project --years 20` |

`free` is money no upcoming expense needs, assuming the income in the file arrives. Say which income it is waiting on when that matters (the next paycheck, a late payment), and mention any long wait before more money frees up.

When `free` is negative, the user is that far short of keeping `set_aside`. Say so plainly, with the date and what causes it (`explain`), and do not suggest spending.

When spending exceeds income over the projection, there is no `free` figure (`free_today` is null). Say so plainly, give the dates the balance drops below `set_aside` and zero, and look with the user at what to cut, delay or earn. Do not work out a spendable amount yourself.

## Ramsey's baby steps

Use this when the user follows Dave Ramsey's plan, or asks what order to put their priorities in. It is one approach: offer it, and let the user choose.

| Step | In the file |
|---|---|
| 1. $1,000 starter emergency fund, for peace of mind | `set_aside: 1000`. Done when `free` is 0 or more. |
| 2. Pay off all debt except the house | A `debt` for each, at the top of `priorities`. Debt-free day is the goal to talk about. |
| 3. Emergency fund of 3 to 6 months of expenses | `fund` with `months: 3` (up to 6), below the debts. |
| 4. Invest 15% of household income for retirement | `save` and `every` on the `invest` entry, starting `from` the date step 3 finishes. 15% of income before tax; leave out what already comes out of the paycheck. |
| 5. Save for children's college | `goal` below the emergency fund. |
| 6. Pay off the home early | `debt` with `mortgage: true`, below the above. |
| 7. Build wealth and give | The `invest` entry, last: with no target, it takes whatever is left. |

```yaml
set_aside: 1000                      # step 1
priorities:
  - goal: Car repairs                # likely soon, so saved during step 2
    target: 800
    saved: 0.00 as of 2026-12-13
  - debt: Medical bill               # step 2, smallest balance first
    balance: 900.00 as of 2026-12-13
    apr: 0%
    pay: 50
    every: month on 10
  - debt: Car loan
    balance: 4000.00 as of 2026-12-13
    apr: 8%
    pay: 250
    every: month on 25
    in_emergency_fund: true
  - fund: Emergency                  # step 3
    months: 3
    saved: 0.00 as of 2026-12-13
  - goal: College                    # step 5
    target: 20000
    saved: 0.00 as of 2026-12-13
  - debt: Mortgage                   # step 6
    mortgage: true
    balance: 180000.00 as of 2026-12-13
    apr: 6%
    pay: 1300
    every: month on 1
    in_emergency_fund: true
  - invest: Retirement               # step 4 is the scheduled amount; step 7 is the rest
    saved: 0.00 as of 2026-12-13
    save: 900                        # 15% of 6,000 a month before tax
    every: month on 1 from 2027-06-01   # when step 3 finishes; rerun and update if that date moves
```

- **Debt order.** Ramsey orders debts smallest balance first, because early wins keep people going. Highest `apr` first costs less interest but can feel slow. The tool follows the order in the file either way. To compare, run a copy with the other order and show the debt-free day and interest for both, then let the user pick.
- **Likely expenses.** Some save for a near, probable cost (car repair, a birth, a move) during step 2, as a `goal` above the debts. Ask how likely it is and when.
- **Emergency fund.** `months` adds up the scheduled costs of the next that many months from today, so a change that starts later (a rent rise in April, a yearly bill) is not in the target yet. Use `target` for a fixed amount. `months` counts only items marked `in_emergency_fund: true`: what the user would still pay if income stopped. Go through the list with them (housing, food, utilities, transport, insurance, minimum debt payments).
- **Mortgage.** `mortgage: true` keeps it out of debt-free day.

**Tithing and other giving** is a fixed expense on the dates the user gives, like `Tithe: { amount: 230, every: "month on 1, 15" }`. Comment what it is a share of (`# 10% of take-home`) and update it when their income changes. Ramsey suggests giving 10% through every step; it is the user's choice.

## Keep it current

- After any edit, run `project` and tell the user what changed.
- If `project` says a balance is stale, ask the user for the real balances. The expected figure it prints is a prompt for the question, not the answer.
  1. First `move` or `skip` anything that did not happen as scheduled.
  2. Run `project` again: the expected figures now reflect that.
  3. Write each real balance with today's date. If one differs a lot from expected, ask what is missing from the file.
  4. Ask about the balances the user did not mention, including `saved` ones with no scheduled payment: nothing flags those as out of date.
- For a lasting change (new rent, a raise), end the old rule with `until` and add a new one starting `from` the date, as `--help` shows. Carry `skip`, `change` and `move` entries dated on or after the switch to the new rule.
- Use `move` to reschedule one occurrence and `skip` to drop one. Edit the YAML for everything else.
- Suggestions are only that: nothing has been moved, and nothing is recorded. Present them as options. After the user acts on one, lower `checking` and update that item's balance.
- If you can schedule reminders, offer one for the next suggestion (`suggestions.csv`).

## Checkpoints

To see whether plans are drifting earlier or later, save what the tool said and compare later. Offer this after setting up a file and at each catch-up.

```bash
mkdir -p checkpoints
cp money-forecaster.yaml checkpoints/2027-01-06.yaml
bun money-forecaster.ts project --verbose --format json > checkpoints/2027-01-06.json
```

Name them by the date they were taken. To compare, read an earlier `.json` against the current output:

| Compare | Field |
|---|---|
| Debt-free day | `debt_free.following_priorities` and `.as_written` |
| Goal, fund and targeted-invest dates | `finish_dates`. When a date is past the view, the tool looks further, up to 30 years. |
| Spare money | `free_today` |
| Trouble ahead | `shortfall.below_set_aside_on`, `below_zero_on` |

- Report the change and its direction: "debt-free day moved from Apr 1 to May 1, a month later".
- Then diff the two `.yaml` files to say why. If the file barely changed, the cause is that balances came in above or below what was expected.
- Use the same `--years` each time, or later dates may be missing from one side.
- These hold the user's finances. Keep them beside the file, and leave them out of anything shared.

## Errors and warnings

Errors go to stderr with a file and line; fix the file and run again. Read warnings on stderr too, and pass on any that change the answer.

## Privacy

The tool runs offline, but anything you read from the file is part of this conversation. Say so if the user asks where their numbers go.
