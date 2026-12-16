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
