# money-forecaster

Personal finance forecaster: how much of your checking is free to spend, and when you'll be debt free.

![Most budget tools look at the past. money-forecaster looks at the future: your free money today, and your debt-free day.](docs/hero.png)

## Looks ahead, not back

Most budget tools show where your money went. money-forecaster shows where it is going: what your paychecks, bills and debts will do to your balance over the next months and years, how much of today's balance is really free to spend, and the day you'll be debt free.

It is a skill for AI agents. You describe your paychecks, bills, debts and savings goals, the agent keeps them in a YAML file, and the tool does the arithmetic.

```
  FREE TODAY            2,115
  Limited by Tuition on Jan 15 2027 (in 1 month 2 days)
  Checking 4,200, set aside 1,000

  ★ DEBT-FREE DAY: Apr 1 2027 (in 3 months 19 days)
    With only scheduled payments: Apr 25 2028 (in 1 year 4 months)

  Dec 13 2026   today                 put 2,115 toward Emergency
  Jan 15 2027   in 1 month 2 days     put   555 toward Emergency
  Feb 1 2027    in 1 month 19 days    put 2,100 toward Emergency
```

The picture above and this text come from [example.yaml](example.yaml), with made-up numbers.

## Questions it answers

- Can I afford this, and if not, when?
- Is the money in my checking account already spoken for?
- When will I be debt free?
- What if my rent goes up?
- What does an extra $100 a month of spending cost me, in weeks?

## Install

Needs [Bun](https://bun.sh). No other dependencies.

Put this folder where your agent looks for skills. For Claude Code:

```bash
git clone https://github.com/jamesfulford/money-forecaster.git ~/.claude/skills/money-forecaster
```

Then ask your agent one of the questions above.

To use it without an agent:

```bash
bun money-forecaster.ts --help
```

```bash
bun money-forecaster.ts project -f example.yaml --today 2026-12-13
```

## Claude Personal Finance

If you use Claude with a connection to your bank accounts (for example a Plaid connector), this prompt drafts your first file from your real history. It reads your accounts and about a year of transactions, finds the paychecks, bills, debts and card spending that repeat, writes `money-forecaster.yaml`, and then asks you what it cannot know: how low you are comfortable letting checking go, cash spending, and bills that are not in the history. Check its answers before you trust the numbers.

It is a one-time start. After that the file is yours to keep up to date, and nothing needs a bank connection.

Everything the agent reads, including your transactions, goes to your model provider. Use a connector and a provider you trust with that.

```
Draft my money-forecaster.yaml from my real bank history. Use the money-forecaster
skill: read its SKILL.md and run `--help` before you write anything.

Pull, with my connected accounts:
- Every account's type and current balance, and any liabilities data (loan APR,
  minimum payment, due date).
- At least 13 months of transactions, so yearly bills show up. Page through all
  of it. If there is a recurring-transactions tool, use it as a hint only and
  check what it says against the raw transactions.

Work out, in this order:
1. Checking. Add up checking accounts only (depository, checking). Use today's
   date as the "as of" date. Pending items are not in the balance yet, so list
   them and leave them out.
2. Income. Find deposits that repeat (same payer, similar amount, regular gap).
   Give each a schedule (week, 2 weeks from <last payday>, month on 1 and 15,
   and so on), anchored on its most recent real date. Use take-home amounts. If amounts vary, use the low end of the last 6
   occurrences. Leave out one-offs: refunds, bonuses, reimbursements, cash-outs,
   gifts.
3. Bills. Find outflows that repeat, including ones that only come every few
   months or once a year. Use each bill's most recent real date to anchor it. For
   amounts that vary (utilities), use the high end of the last 6. A yearly bill
   seen only once is worth including if its name says so (membership, annual,
   renewal); mark it low confidence.
4. Everyday spending. Add one expense per category (groceries, gas, restaurants
   and so on) at a busy month for that category (about the 75th percentile of the
   last 12 months, rounded up to whole dollars), not the average. For spending
   outside a card paid monthly, use weekly only if it happens in most weeks (80%
   or more); otherwise monthly. Padding every category adds up to
   far more than any real month, so check: the categories together should land
   near a busy month for all of that spending at once, no more than about 10%
   above it. If they are over, lower the biggest ones.
5. Credit cards. If a card is paid in full each month, do not make a card payment
   line. Put all of its spending, subscriptions included, in the expenses from
   step 4, dated on the day I pay the card. If a card carries a balance, it is a
   debt in priorities, with its APR and the payment I make. Do not count the same
   spending twice.
6. Debts. Loans and carried card balances go under priorities as debts: balance as
   of today, APR, the payment, and the day it is paid.
7. Money moving between my own accounts (to savings, card payments, transfers) is
   not income or spending. Skip it. Mention regular transfers to savings, because
   they hint at a savings goal or emergency fund I might want in priorities.

Rules:
- Do not invent amounts, dates or balances. If you cannot tell, leave it out of the
  file and put it in your questions. The exception is a payment that clearly
  repeats but has something missing, such as a loan whose APR the connector does
  not return: keep it as a plain monthly expense, so `free` is not overstated, and
  ask for the missing piece.
- Anything that already posted today, income or bill, is in the balance: start its
  schedule on its next date (`from`).
- Leave `set_aside` out and ask for it. Do not guess. Until I answer, `free`
  assumes I will spend down to zero, so say that next to the number.
- Lean pessimistic, as the skill says, and note every padded figure in a comment.
- Put a short comment on each line that says what you based it on, for example
  `# 13 of 13 months, 1,450 every time`.
- Don't save or print raw transactions. Totals and counts per payee are fine. Save
  only the YAML file, and quote at most a handful of lines when you show your
  reasoning.

Then run `project`, fix every error, and reply with:
- Free today and what limits it.
- A table of what you found: name, amount, schedule, and how sure you are
  (every month for a year = high; seen two or three times = low).
- Things you left out and why.
- Your questions, at most seven, in order of how much they change the answer.
  Always ask about set_aside (how low I'm comfortable going), cash spending,
  anything paid from an account you could not see, and bills due soon that are
  not in the history.
```

<details>
<summary>Why each piece is there</summary>

- **13 months** so an annual bill is seen at least once, and a semiannual one twice.
- **Raw transactions over "recurring" labels:** connectors guess at recurrence, and a wrong label ("monthly" for a bill that varies, or a missing yearly one) shows up as a wrong forecast.
- **High end for bills, low end for income:** the skill's pessimism rule, applied to measured history.
- **Cards:** see the skill's credit card section. The main failure is counting a card payment from checking *and* the spending on the card.
- **Confidence column and questions:** the agent can read history but not intent. Plans, a new job, a move and cash spending are invisible to it.

</details>

## Privacy

The tool runs on your machine, makes no network requests and connects to no bank. An AI agent that reads your file sends what it reads to its model provider.

## What it is not

It forecasts your own money from numbers you give it. It does not predict markets, and it is not financial advice. A forecast only knows what is in the file.

## Develop

```bash
bun test .
```

Agent evals are in [evals/](evals/README.md).

## License

[MIT](LICENSE)
