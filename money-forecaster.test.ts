/**
 * Run: bun test .
 * Accept new text snapshots after reading the diff: UPDATE_SNAPSHOTS=1 bun test .
 *
 * Tests say what a user wants; `Forecaster` (the protocol) knows how to do it by
 * running the real command line against real files. Nothing is mocked.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseYaml, type Node } from "./money-forecaster.ts";

const CLI = join(import.meta.dir, "money-forecaster.ts");
const SNAPSHOTS = join(import.meta.dir, "snapshots");
const TODAY = "2026-12-13"; // a Sunday

// ───────────────────────────── protocol ─────────────────────────────

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

class Forecaster {
  dir = mkdtempSync(join(tmpdir(), "money-forecaster-"));
  today = TODAY;
  constructor(file?: string) {
    dirs.push(this.dir);
    if (file !== undefined) this.givenFile(file);
  }
  givenFile(content: string, name = "money-forecaster.yaml") {
    writeFileSync(join(this.dir, name), content);
    return this;
  }
  onDay(today: string) {
    this.today = today;
    return this;
  }
  file(name = "money-forecaster.yaml") {
    return readFileSync(join(this.dir, name), "utf8");
  }
  run(...args: string[]) {
    const p = Bun.spawnSync(["bun", CLI, ...args, "--today", this.today], { cwd: this.dir });
    return { code: p.exitCode, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
  }
  private json(...args: string[]) {
    const r = this.run(...args, "--format", "json");
    if (r.code !== 0) throw new Error(`money-forecaster ${args.join(" ")} failed:\n${r.stderr}`);
    return JSON.parse(r.stdout);
  }
  project(...args: string[]) {
    return this.json("project", ...args);
  }
  explain(...args: string[]) {
    return this.json("explain", ...args);
  }
  move(name: string, from: string, to: string) {
    return this.run("move", name, from, to);
  }
  skip(name: string, date: string) {
    return this.run("skip", name, date);
  }
  /** Every date and amount a rule will produce. */
  datesOf(name: string, ...args: string[]): string[] {
    return this.json("explain", name, "--verbose", ...args).upcoming.map((u: { date: string }) => u.date);
  }
  /** What the tool says is wrong, one "line N: problem" each. */
  problems(command = "project"): string[] {
    const r = this.run(command, "--format", "json");
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    return JSON.parse(r.stderr).errors.map((e: { line?: number; problem: string }) => `${e.line ? `line ${e.line}: ` : ""}${e.problem}`);
  }
}

const forecaster = (file: string) => new Forecaster(file);
const lines = (...l: string[]) => l.join("\n") + "\n";

/** A small household: $1,000 in checking, pay every other Friday, rent on the 1st. */
const BASIC = lines(
  "checking: 1000 as of 2026-12-13",
  "set_aside: 100",
  "income:",
  "  Pay: { amount: 1000, every: 2 weeks from 2026-12-18 }",
  "expenses:",
  "  Rent: { amount: 1200, every: month on 1 }",
);

// ────────────────────────────── free money ──────────────────────────────

describe("free money", () => {
  test("is the lowest upcoming balance, less the set aside", () => {
    // 1000, +1000 on Dec 18, -1200 on Jan 1 (payday too, but money leaves first)
    const r = forecaster(BASIC).project();
    expect(r.free_today).toBe(700);
    expect(r.limited_by).toEqual({ date: "2027-01-01", by: "Rent" });
  });

  test("a far-off large expense holds money back today", () => {
    const r = forecaster(BASIC + "  Tuition:\n    on: { 2027-03-15: 6000 }\n").project();
    expect(r.limited_by).toMatchObject({ by: "Rent", date: "2027-04-01", biggest_cost_before: { name: "Tuition" } });
    expect(r.free_today).toBeLessThan(700);
  });

  test("grows in steps, with the wait between them", () => {
    const [first, second] = forecaster(BASIC).project().free_over_time;
    expect(first).toMatchObject({ from: TODAY, free: 700, gained: null });
    expect(second.from).toBe("2027-01-01");
    expect(second.wait_days).toBeGreaterThan(0);
    expect(second.gained).toBe(second.free - 700);
  });

  test("warns when the balance will run out", () => {
    const app = forecaster(lines("checking: 500 as of 2026-12-13", "set_aside: 100", "expenses:", "  Rent: { amount: 300, every: month on 1 }"));
    const r = app.project();
    expect(r.shortfall).toMatchObject({ below_set_aside_on: "2027-02-01", below_zero_on: "2027-02-01", spending_exceeds_income: true });
    expect(app.run("project").stderr).toContain("warning: your balance is projected to go BELOW ZERO on 2027-02-01");
  });

  test("reports nothing as free when spending exceeds income, only how long money lasts", () => {
    const app = forecaster(
      lines("checking: 5000 as of 2026-12-13", "set_aside: 1000", "income:", "  Gig: { amount: 100, every: month on 1 }", "expenses:", "  Rent: { amount: 500, every: month on 3 }", "priorities:", "  - goal: Trip", "    target: 900", "    saved: 0 as of 2026-12-13"),
    );
    const r = app.project();
    expect(r.free_today).toBeNull();
    expect(r.free_over_time).toEqual([]);
    expect(r.options_for_free_money).toEqual([]);
    expect(r.suggestions).toEqual([]);
    expect(r.shortfall).toMatchObject({ below_set_aside_on: "2027-11-03", below_zero_on: "2028-01-03" });
    const why = app.explain("--verbose");
    expect(why.free_today).toBeNull();
    expect(why.path.at(-1)).toMatchObject({ date: "2028-01-03", name: "Rent", balance: -200 });
    expect(app.run("project").stdout).toContain("NOTHING IS FREE");
  });

  test("still warns of running out years past what is shown", () => {
    const app = forecaster(lines("checking: 50000 as of 2026-12-13", "set_aside: 0", "expenses:", "  Rent: { amount: 1000, every: month on 1 }"));
    const r = app.project();
    expect(r.free_today).toBeNull();
    expect(r.shortfall.below_zero_on).toBe("2031-03-01");
  });

  test("looking further only changes how much is shown, not free today", () => {
    const app = forecaster(BASIC);
    const far = app.project("--years", "5");
    expect(far.free_today).toBe(app.project().free_today);
    expect(far.yearly).toHaveLength(5);
  });
});

// ─────────────────────────────── schedules ───────────────────────────────

const withRule = (every: string, extra = "") =>
  lines("checking: 100000 as of 2026-12-13", "set_aside: 0", "expenses:", "  Bill:", "    amount: 1", `    every: ${every}`) + extra;

describe("schedules", () => {
  const first = (every: string, n: number, extra = "") => forecaster(withRule(every, extra)).datesOf("Bill").slice(0, n);

  test.each([
    ["week on fri", ["2026-12-18", "2026-12-25", "2027-01-01"]],
    ["week on mon, thu", ["2026-12-14", "2026-12-17", "2026-12-21"]],
    ["2 weeks from 2026-12-18", ["2026-12-18", "2027-01-01", "2027-01-15"]],
    ["2 weeks from 2020-01-10", ["2026-12-18", "2027-01-01", "2027-01-15"]],
    ["month on 1, 15", ["2026-12-15", "2027-01-01", "2027-01-15"]],
    ["month on 31", ["2026-12-31", "2027-01-31", "2027-02-28"]],
    ["month on last", ["2026-12-31", "2027-01-31", "2027-02-28"]],
    ["month on 30, last", ["2026-12-30", "2026-12-31", "2027-01-30"]],
    ["3 months from 2027-03-25", ["2027-03-25", "2027-06-25", "2027-09-25"]],
    ["3 months from 2026-03-25", ["2026-12-25", "2027-03-25", "2027-06-25"]],
    ["2 months on last from 2027-02-28", ["2027-02-28", "2027-04-30", "2027-06-30"]],
    ["month on 5 from 2027-03-01", ["2027-03-05", "2027-04-05", "2027-05-05"]],
  ])("%s", (every, dates) => {
    expect(first(every, dates.length)).toEqual(dates);
  });

  test("yearly on Feb 29 falls on the 28th in ordinary years", () => {
    expect(forecaster(withRule("year on 02-29")).datesOf("Bill", "--years", "3")).toContain("2027-02-28");
    expect(forecaster(withRule("year on 02-29")).datesOf("Bill", "--years", "3")).toContain("2028-02-29");
  });

  test("every 2 years keeps its anchor", () => {
    expect(forecaster(withRule("2 years from 2025-04-15")).datesOf("Bill", "--years", "3")).toEqual(["2027-04-15", "2029-04-15"]);
  });

  test("until and times end a schedule", () => {
    expect(forecaster(withRule("month on 1", "    until: 2027-02-01\n")).datesOf("Bill")).toEqual(["2027-01-01", "2027-02-01"]);
    expect(forecaster(withRule("month on 1 from 2026-11-01", "    times: 4\n")).datesOf("Bill")).toEqual(["2027-01-01", "2027-02-01"]);
  });

  test("the same dates come out whatever day you ask", () => {
    const file = (asOf: string) => withRule("2 weeks from 2026-01-02").replace("2026-12-13", asOf);
    const early = forecaster(file("2026-12-13")).datesOf("Bill");
    const later = forecaster(file("2027-01-20")).onDay("2027-01-20").datesOf("Bill");
    expect(early.filter((d) => d >= "2027-01-20").slice(0, 5)).toEqual(later.slice(0, 5));
  });

  test("skip removes one, change re-prices one, move reschedules one", () => {
    const app = forecaster(withRule("month on 1", "    skip: [2027-01-01]\n    change: { 2027-02-01: 5 }\n    move: { 2027-02-01: 2027-02-09 }\n"));
    expect(app.explain("Bill").upcoming.slice(0, 2)).toEqual([
      { date: "2027-02-09", amount: -5 },
      { date: "2027-03-01", amount: -1 },
    ]);
  });

  test("an overdue item moved forward still happens", () => {
    const app = forecaster(withRule("month on 1", "    move: { 2026-12-01: 2026-12-20 }\n"));
    expect(app.datesOf("Bill")[0]).toBe("2026-12-20");
  });
});

// ─────────────────────────────── priorities ───────────────────────────────

const PRIORITIES = lines(
  "checking: 5000 as of 2026-12-13",
  "set_aside: 1000",
  "income:",
  "  Pay: { amount: 2000, every: month on 1 }",
  "expenses:",
  "  Rent: { amount: 1000, every: month on 5, in_emergency_fund: true }",
  "priorities:",
  "  - fund: Starter",
  "    target: 1000",
  "    saved: 500 as of 2026-12-13",
  "  - debt: Card",
  "    balance: 3000 as of 2026-12-13",
  "    apr: 24%",
  "    pay: 100",
  "    every: month on 20",
  "  - goal: Trip",
  "    target: 2000",
  "    saved: 0 as of 2026-12-13",
  "    save: 100",
  "    every: month on 2",
);

describe("priorities", () => {
  test("sends free money down the list, filling each before the next", () => {
    const r = forecaster(PRIORITIES).project("--verbose");
    const order = r.suggestions.map((t: { to: string }) => t.to).filter((to: string, i: number, all: string[]) => all[i - 1] !== to);
    expect(order).toEqual(["Starter", "Card", "Trip"]);
    expect(r.suggestions[0]).toEqual({ date: TODAY, amount: 500, to: "Starter", completes: "fills it" });
  });

  test("after acting on today's suggestions, nothing more is free and nothing dips", () => {
    const app = forecaster(PRIORITIES);
    const [first] = app.project().suggestions;
    const free = app.project().free_today;
    expect(free).toBeGreaterThan(first.amount); // the rest of today's money goes to the next item
    const sent = app
      .project()
      .suggestions.filter((t: { date: string }) => t.date === TODAY);
    const to = (name: string) => sent.filter((t: { to: string }) => t.to === name).reduce((a: number, t: { amount: number }) => a + t.amount, 0);
    app.givenFile(
      PRIORITIES.replace("checking: 5000", `checking: ${5000 - to("Starter") - to("Card") - to("Trip")}`)
        .replace("saved: 500 ", `saved: ${500 + to("Starter")} `)
        .replace("balance: 3000 ", `balance: ${3000 - to("Card")} `)
        .replace("saved: 0 ", `saved: ${to("Trip")} `),
    );
    const after = app.project();
    expect(after.free_today).toBe(0);
    expect(after.shortfall.below_set_aside_on).toBeNull();
  });

  test("today's income is not suggested until it has had a chance to land", () => {
    const app = forecaster(
      lines("checking: 1000 as of 2026-12-13", "set_aside: 100", "income:", "  Pay: { amount: 2000, on: 2026-12-13 }", "priorities:", "  - invest: Savings", "    saved: 0 as of 2026-12-13"),
    );
    const r = app.project();
    expect(r.free_today).toBe(900);
    expect(r.suggestions).toEqual([
      { date: TODAY, amount: 900, to: "Savings" },
      { date: "2026-12-14", amount: 2000, to: "Savings" },
    ]);
  });

  // Bills, pay (one landing today), a big one-off, and priorities without interest.
  const household = (checking: number, setAside: number, payDay: string, bigBill: number) =>
    lines(
      `checking: ${checking} as of 2026-12-13`,
      `set_aside: ${setAside}`,
      "income:",
      `  Pay: { amount: 1500, every: 2 weeks from ${payDay} }`,
      "expenses:",
      "  Rent: { amount: 1400, every: month on 1 }",
      "  Food: { amount: 150, every: week on sat }",
      `  Big: { amount: ${bigBill}, on: 2027-03-10 }`,
      "priorities:",
      "  - debt: Loan",
      "    balance: 2000 as of 2026-12-13",
      "    apr: 0%",
      "    pay: 200",
      "    every: month on 20",
      "  - goal: Trip",
      "    target: 3000",
      "    saved: 0 as of 2026-12-13",
      "    save: 100",
      "    every: month on 2",
      "  - invest: Savings",
      "    saved: 0 as of 2026-12-13",
    );

  test.each([
    ["payday today", household(2500, 500, "2026-12-13", 2000)],
    ["payday later", household(4000, 500, "2026-12-18", 2000)],
    ["a big bill", household(3000, 200, "2026-12-25", 4000)],
    ["no cushion", household(2000, 0, "2026-12-15", 1)],
  ])("following every suggestion never dips into the set aside: %s", (_, file) => {
    const app = forecaster(file);
    const r = app.project("--verbose");
    expect(r.shortfall.below_set_aside_on).toBeNull();
    expect(r.suggestions.length).toBeGreaterThan(5);

    // Replay what the user would live through: scheduled items plus every suggestion.
    type Event = { date: string; name: string; amount: number; rank: number };
    const rows = readFileSync(join(app.dir, ".money-forecaster/money-forecaster/ledger.csv"), "utf8").trim().split("\n").slice(1);
    const events: Event[] = [
      ...rows.map((row) => {
        const [date, name, amount] = row.split(",");
        return { date, name, amount: Number(amount), rank: Number(amount) > 0 ? 2 : 0 };
      }),
      // today's suggestions cannot count on today's income
      ...r.suggestions
        .filter((t: { date: string }) => t.date <= r.view_ends)
        .map((t: { date: string; to: string; amount: number }) => ({ date: t.date, name: t.to, amount: -t.amount, rank: t.date === TODAY ? 1 : 3 })),
    ].sort((a, b) => a.date.localeCompare(b.date) || a.rank - b.rank);

    const room: Record<string, number> = { Loan: 2000, Trip: 3000, Savings: Infinity };
    let balance = Number(/checking: (\d+)/.exec(file)![1]);
    const dips: string[] = [];
    for (const e of events) {
      // payments stop once a debt is paid or a goal is full
      const paid = e.name in room ? Math.min(-e.amount, room[e.name]) : -e.amount;
      if (e.name in room) room[e.name] -= paid;
      balance -= paid;
      if (balance < r.set_aside - 0.005) dips.push(`${e.date} ${e.name}: ${balance}`);
    }
    expect(dips).toEqual([]);
  });

  test("says which payments a finishing suggestion removes", () => {
    const app = forecaster(PRIORITIES);
    const card = app.project().suggestions.find((t: { to: string }) => t.to === "Card");
    expect(card).toMatchObject({ completes: "pays it off", removes_payments: { amount: 100, from: "2026-12-20" } });
    expect(app.run("project").stdout).toContain("(pays it off; removes the 100 payments from Dec 20 2026)");
  });

  test("says how far away dates are, the way people talk", () => {
    const app = forecaster(lines("checking: 100000 as of 2026-12-13", "expenses:", "  Bill:", "    on: { 2026-12-14: 1, 2027-01-01: 1, 2027-01-28: 1, 2027-02-12: 1, 2028-03-20: 1 }"));
    const out = app.run("explain", "Bill", "--years", "3").stdout;
    for (const away of ["in 1 day", "in 19 days", "in 1 month 15 days", "in 61 days", "in 1 year 3 months"]) expect(out).toContain(away);
  });

  test("names the debt-free day, when the last debt is gone", () => {
    const app = forecaster(PRIORITIES);
    expect(app.project().debt_free).toEqual({ following_priorities: TODAY, as_written: "2030-12-20", delay_days_per_100_a_month: null });
    expect(app.run("project").stdout).toContain("★ DEBT-FREE DAY: Dec 13 2026 (today)");
    expect(forecaster(BASIC).project().debt_free).toBeUndefined();
  });

  test("a mortgage does not hold back debt-free day", () => {
    const home = "  - debt: Home\n    mortgage: true\n    balance: 90000 as of 2026-12-13\n    apr: 6%\n    pay: 100\n    every: month on 1\n";
    expect(forecaster(PRIORITIES + home).project().debt_free).toMatchObject({ following_priorities: TODAY, not_counting: ["Home"] });
    expect(forecaster(PRIORITIES + home).run("project").stdout).toContain("DEBT-FREE DAY (not counting Home): Dec 13 2026");
  });

  test("a lasting change ends one rule and starts another without complaint", () => {
    const app = forecaster(
      lines("checking: 9000 as of 2026-12-13", "set_aside: 0", "expenses:", "  Rent: { amount: 1500, every: month on 1, until: 2026-12-31, in_emergency_fund: true }", "  Rent from 2027: { amount: 1800, every: month on 1 from 2027-01-01, in_emergency_fund: true }"),
    );
    const r = app.project("--verbose");
    expect(r.warnings.join(" ")).not.toContain("never happens");
    expect(r.biggest_next_12_months.money_out.map((m: { name: string }) => m.name)).toEqual(["Rent from 2027"]);
    expect(r.emergency_fund_items).toEqual(["Rent from 2027"]);
  });

  test("a stale file lists everything that was due", () => {
    const app = forecaster(lines("checking: 9000 as of 2026-10-13", "expenses:", "  Food: { amount: 10, every: week on sat }"));
    expect(app.problems()[0].match(/Food -10/g)).toHaveLength(9);
  });

  test("where a purchase sits in the priorities decides its date and what it delays", () => {
    const car = "  - goal: Car\n    target: 5000\n    saved: 0 as of 2026-12-13\n";
    const finish = (file: string) =>
      Object.fromEntries(forecaster(file).project().finish_dates.map((f: { name: string; following_priorities: string }) => [f.name, f.following_priorities]));
    const first = finish(PRIORITIES.replace("  - fund: Starter", car + "  - fund: Starter"));
    const last = finish(PRIORITIES + car);
    expect(first.Car < last.Car).toBe(true);
    expect(first.Trip > last.Trip).toBe(true);
  });

  test("shows finishing sooner when priorities are followed", () => {
    const card = forecaster(PRIORITIES).project().finish_dates.find((f: { name: string }) => f.name === "Card");
    expect(card.following_priorities < card.as_written).toBe(true);
  });

  describe("an invest with a target", () => {
    const nest = (target: number, extra = "") =>
      lines(
        "checking: 2000 as of 2026-12-13",
        "set_aside: 0",
        "income:",
        "  Pay: { amount: 1000, every: week on fri }",
        "priorities:",
        "  - invest: Nest egg",
        "    saved: 0 as of 2026-12-13",
        "    return: 0%",
        `    target: ${target}`,
        "  - goal: Trip",
        "    target: 1000",
        "    saved: 0 as of 2026-12-13",
        extra,
      );
    const dates = (file: string) =>
      Object.fromEntries(forecaster(file).project().finish_dates.map((f: { name: string; following_priorities: string }) => [f.name, f.following_priorities]));

    test("stops at the target, says when it is met, and lets later priorities have the rest", () => {
      const r = forecaster(nest(5000)).project("--verbose");
      expect(r.finish_dates.map((f: { name: string }) => f.name)).toEqual(["Nest egg", "Trip"]);
      expect(dates(nest(5000))).toEqual({ "Nest egg": "2027-01-01", Trip: "2027-01-08" });
      expect(r.suggestions.filter((t: { to: string }) => t.to === "Nest egg").reduce((a: number, t: { amount: number }) => a + t.amount, 0)).toBe(5000);
      expect(forecaster(nest(5000)).run("project").stderr).not.toContain("takes all spare money");
    });

    test("a date past the view still shows, by looking further", () => {
      const r = forecaster(nest(100000)).project();
      const f = r.finish_dates.find((d: { name: string }) => d.name === "Nest egg");
      expect(f.following_priorities > r.view_ends).toBe(true);
      expect(r.dates_looked_until > r.view_ends).toBe(true);
    });

    test("today's free money on it reads like a goal, not a worth", () => {
      const out = forecaster(nest(5000)).run("project").stdout;
      expect(out).toContain("Brings it to 2,000 of 5,000");
      expect(out).not.toContain("undefined");
      expect(out).not.toContain("NaN");
    });

    test("a goal that cannot be met in 30 years says so", () => {
      const r = forecaster(nest(100000000)).project();
      expect(r.finish_dates[0].following_priorities).toBeNull();
      expect(forecaster(nest(100000000)).run("project").stdout).toMatch(/Nest egg .* after \w{3} \d+ 20\d\d/);
    });

    test("interest alone can meet it, with no money moved", () => {
      const file = lines(
        "checking: 0 as of 2026-12-13",
        "set_aside: 0",
        "income:",
        "  Pay: { amount: 1000, on: 2027-06-01 }",
        "priorities:",
        "  - invest: Nest egg",
        "    saved: 990 as of 2026-12-13",
        "    return: 100%",
        "    target: 1000",
      );
      const r = forecaster(file).project();
      const f = r.finish_dates[0];
      expect(f.following_priorities < "2027-01-31").toBe(true);
      expect(r.suggestions).toEqual([]);
    });
  });

  describe("what extra spending costs", () => {
    // 1,000 a week toward a 50,000 goal: about 50 weeks. 100 a month is about 23 a week,
    // so about 23 x 50 / 1,000 = 1.15 weeks of delay.
    const saving = lines(
      "checking: 0 as of 2026-12-13",
      "set_aside: 0",
      "income:",
      "  Pay: { amount: 1000, every: week on fri }",
      "priorities:",
      "  - goal: Car",
      "    target: 50000",
      "    saved: 0 as of 2026-12-13",
    );

    test("says how much later each date lands per extra 100 a month", () => {
      const car = forecaster(saving).project().finish_dates[0];
      expect(car.delay_days_per_100_a_month).toBeGreaterThanOrEqual(6);
      expect(car.delay_days_per_100_a_month).toBeLessThanOrEqual(11);
      expect(forecaster(saving).run("project").stdout).toMatch(/Car .* 1 week later/);
    });

    test("leaves out what is already met, and is not shown when nothing is free", () => {
      const done = forecaster(PRIORITIES).project().finish_dates.find((f: { name: string }) => f.name === "Starter");
      expect(done.delay_days_per_100_a_month).toBeNull();
      const broke = forecaster(saving.replace("amount: 1000", "amount: 10").replace("income:", "expenses:\n  Rent: { amount: 500, every: week on mon }\nincome:")).project();
      expect(broke.finish_dates.every((f: { delay_days_per_100_a_month: number | null }) => f.delay_days_per_100_a_month === null)).toBe(true);
    });
  });

  test("compares what putting today's free money on each item does", () => {
    const options = forecaster(PRIORITIES).project().options_for_free_money;
    const card = options.find((o: { toward: string }) => o.toward === "Card");
    expect(card.months_sooner).toBeGreaterThan(0);
    expect(card.interest_saved).toBeGreaterThan(0);
  });

  test("a debt's payments stop when it is paid off, with the last one trimmed", () => {
    const app = forecaster(
      lines("checking: 5000 as of 2026-12-13", "set_aside: 0", "priorities:", "  - debt: Loan", "    balance: 250 as of 2026-12-13", "    apr: 0%", "    pay: 100", "    every: month on 1"),
    );
    expect(app.explain("Loan").upcoming.map((u: { amount: number }) => u.amount)).toEqual([-100, -100, -50]);
  });

  test("emergency costs count only items marked for the fund, and size a months-based fund", () => {
    const r = forecaster(PRIORITIES.replace("target: 1000\n", "months: 3\n")).project();
    expect(r.emergency_costs.map((c: { cost: number }) => c.cost)).toEqual([1000, 3000, 6000, 12000]);
    expect(r.finish_dates[0]).toMatchObject({ name: "Starter", target: 3000 });
  });

  test("biggest items are ranked by their 12 month total; --verbose lists all", () => {
    const many = BASIC + ["a", "b", "c", "d", "e", "f"].map((n, i) => `  ${n}: { amount: ${i + 1}, every: month on 3 }\n`).join("");
    const short = forecaster(many).project().biggest_next_12_months;
    expect(short.money_out.map((m: { name: string }) => m.name)).toEqual(["Rent", "f", "e", "d", "c"]);
    expect(short.money_out_hidden).toBe(2);
    expect(forecaster(many).project("--verbose").biggest_next_12_months.money_out).toHaveLength(7);
  });
});

// ─────────────────────────────── staleness ───────────────────────────────

describe("stale balances", () => {
  test("stops when something was due, and says what balance to expect", () => {
    const app = forecaster(BASIC).onDay("2026-12-20");
    const r = app.run("project");
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("Pay +1,000 (2026-12-18)");
    expect(r.stderr).toContain("Expected balance is 2,000");
  });

  test("only warns when nothing was due", () => {
    const r = forecaster(BASIC).onDay("2026-12-15").run("project");
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("2 days old");
    expect(forecaster(BASIC).onDay("2026-12-14").run("project").stderr).toContain("(1 day old)");
  });

  test("each debt balance carries its own date", () => {
    const app = forecaster(PRIORITIES.replace("checking: 5000 as of 2026-12-13", "checking: 5000 as of 2026-12-22")).onDay("2026-12-22");
    expect(app.problems().join()).toContain("stale: Card is as of 2026-12-13");
  });

  test("an item on the balance date is counted as still to come, with a warning", () => {
    const r = forecaster(BASIC.replace("2 weeks from 2026-12-18", "2 weeks from 2026-12-13")).run("project");
    expect(r.stderr).toContain("Pay is scheduled on 2026-12-13");
  });

  test("a balance from the future is an error", () => {
    expect(forecaster(BASIC).onDay("2026-12-01").problems()[0]).toContain("after today");
  });
});

// ──────────────────────────────── editing ────────────────────────────────

const COMMENTED = lines(
  "# household",
  "checking: 9000 as of 2026-12-13",
  "set_aside: 0",
  "expenses:",
  "  Rent:            # landlord",
  "    amount: 1200",
  "    every: month on 1",
  "  Gym: { amount: 45, every: month on 5 }  # cancel?",
  "",
  "  Car wash:",
  "    amount: 10",
  "    every: week on sat",
  "    skip:",
  "      - 2026-12-19  # away",
);

describe("move and skip", () => {
  test("move adds only the line it needs and keeps comments", () => {
    const app = forecaster(COMMENTED);
    const r = app.move("Rent", "2027-01-01", "2027-01-08");
    expect(r.code).toBe(0);
    expect(app.file()).toBe(COMMENTED.replace("    every: month on 1\n", "    every: month on 1\n    move: { 2027-01-01: 2027-01-08 }\n"));
    expect(app.datesOf("Rent")[0]).toBe("2027-01-08");
  });

  test("moving it again updates the entry; moving it back removes it", () => {
    const app = forecaster(COMMENTED);
    app.move("rent", "2027-01-01", "2027-01-08");
    app.move("Rent", "2027-01-08", "2027-01-12");
    expect(app.file()).toContain("move: { 2027-01-01: 2027-01-12 }");
    app.move("Rent", "2027-01-12", "2027-01-01");
    expect(app.file()).toBe(COMMENTED);
  });

  test("works on one-line rules and block lists", () => {
    const app = forecaster(COMMENTED);
    app.skip("Gym", "2027-01-05");
    app.skip("Car wash", "2026-12-26");
    expect(app.file()).toContain("Gym: { amount: 45, every: month on 5, skip: [2027-01-05] }  # cancel?");
    expect(app.file()).toContain("      - 2026-12-19  # away\n      - 2026-12-26\n");
  });

  test("skipping a moved item replaces the move", () => {
    const app = forecaster(COMMENTED);
    app.move("Rent", "2027-01-01", "2027-01-08");
    app.skip("Rent", "2027-01-08");
    expect(app.file()).not.toContain("move:");
    expect(app.file()).toContain("skip: [2027-01-01]");
  });

  test("fails, and leaves the file alone, when nothing is on that date", () => {
    const app = forecaster(COMMENTED);
    const r = app.move("Rent", "2027-01-02", "2027-01-08");
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Rent has nothing on 2027-01-02");
    expect(r.stderr).toContain("2027-01-01");
    expect(app.file()).toBe(COMMENTED);
  });

  test("can reschedule an overdue item in a stale file", () => {
    const app = forecaster(BASIC).onDay("2026-12-20");
    expect(app.move("Pay", "2026-12-18", "2026-12-21").code).toBe(0);
    expect(app.project().free_today).toBe(700);
  });

  test("suggests a name", () => {
    expect(forecaster(COMMENTED).skip("Rnet", "2027-01-01").stderr).toContain('Did you mean "Rent"?');
  });
});

// ──────────────────────────────── bad files ────────────────────────────────

describe("crazy edits are reported by line", () => {
  const OK = ["checking: 100 as of 2026-12-13", "expenses:", "  Rent:", "    amount: 10", "    every: month on 1"];
  const edit = (index: number, line: string) => lines(...OK.map((l, i) => (i === index ? line : l)));

  test.each([
    ["duplicate name", lines(...OK, "  Rent:", "    amount: 2"), 'line 6: "Rent" is already defined on line 3'],
    ["tab indent", edit(3, "\tamount: 10"), "line 4: tab used for indentation"],
    ["bad indent", edit(4, "   every: month on 1"), "line 5: indentation does not line up"],
    ["missing colon", edit(3, "    amount 10"), "line 4: expected"],
    ["unclosed brace", edit(4, "    every: month on 1\n    move: { 2027-01-01: 2027-01-02"), "line 6: unclosed"],
    ["unclosed quote", edit(2, '  "Rent:'), "line 3"],
    ["typo in a key", edit(3, "    amout: 10"), 'line 4: unknown key "amout"'],
    ["dollar sign", edit(3, "    amount: $10"), "line 4: amount should be a plain number"],
    ["negative amount", edit(3, "    amount: -10"), "line 4: amount must be more than 0"],
    ["impossible date", edit(0, "checking: 100 as of 2026-02-30"), "line 1: the date in checking balance"],
    ["balance without date", edit(0, "checking: 100"), "line 1: checking balance needs an amount and the date"],
    ["unknown schedule", edit(4, "    every: fortnightly"), 'line 5: cannot read the schedule "fortnightly"'],
    ["interval without from", edit(4, "    every: 2 weeks"), 'line 5: "2 weeks" needs "from <date>"'],
    ["weekday with interval", edit(4, "    every: 2 weeks on fri from 2026-12-18"), 'line 5: leave out "on fri"'],
    ["ambiguous month end", edit(4, "    every: 2 months from 2027-04-30"), 'line 5: "from 2027-04-30" is near the end of a month'],
    ["times without from", edit(4, "    every: month on 1\n    times: 3"), 'line 6: "times" needs'],
    ["skip of a non-date", edit(4, "    every: month on 1\n    skip: [2027-01-02]"), "line 6: Rent is not scheduled on 2027-01-02"],
    ["anchor syntax", edit(3, "    amount: &a 10"), 'line 4: "&" at the start of a value is not supported'],
    ["name used twice across sections", lines(...OK, "income:", "  rent: { amount: 5, every: month on 1 }"), "line"],
  ])("%s", (_, file, expected) => {
    expect(forecaster(file).problems().join(" | ")).toContain(expected);
  });

  test("reports every schema problem at once", () => {
    const file = lines(...OK, "priorities:", "  - debt: Loan", "    balance: 10 as of 2026-12-13");
    expect(forecaster(file.replace("amount: 10", "amount: ten")).problems().length).toBeGreaterThan(1);
  });

  test("text errors name the file and line and say how to fix it", () => {
    const r = forecaster(edit(3, "    amout: 10")).run("project");
    expect(r.stderr).toContain("error: money-forecaster.yaml:4:");
    expect(r.stderr).toContain('fix: Did you mean "amount"?');
  });

  test("a missing file says so", () => {
    expect(new Forecaster().problems()[0]).toContain("there is no file");
  });

  test("usage mistakes exit 2", () => {
    const app = forecaster(BASIC);
    for (const args of [["projct"], ["project", "--yaers", "2"], ["move", "Rent"], ["project", "--afford", "5"]]) expect(app.run(...args).code).toBe(2);
  });
});

describe("warnings", () => {
  test("flags a debt payment also listed as an expense", () => {
    const file = PRIORITIES.replace("expenses:\n", "expenses:\n  Card payment: { amount: 100, every: month on 20 }\n");
    expect(forecaster(file).run("project").stderr).toContain("Card payment and Card have the same amount and schedule");
  });

  test("appear on stderr and in the structured result", () => {
    const app = forecaster(BASIC.replace("set_aside: 100\n", ""));
    expect(app.run("project").stderr).toContain("warning: no set_aside");
    expect(app.project().warnings.join()).toContain("no set_aside");
  });
});

// The file format is a subset of YAML: a standard parser must read the same values.
test("the parser agrees with a standard YAML parser", () => {
  const plain = (n: Node): unknown =>
    n.kind === "scalar" ? n.value : n.kind === "list" ? n.items.map(plain) : Object.fromEntries(n.entries.map((e) => [e.key, plain(e.node)]));
  const text = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(text) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, text(x)])) : v === null ? null : String(v);
  const tricky = lines('"Quoted: name": "a # b"', "it's: fine  # comment", "l:", "- a: 1", "  b: [x, 'y, z']", "- c", "flow: { k: v, n: { m: 2027-01-01 } }", "empty:");
  for (const file of [BASIC, PRIORITIES, COMMENTED, tricky]) expect(plain(parseYaml(file))).toEqual(text(Bun.YAML.parse(file)));
});

// ───────────────────────────── other formats ─────────────────────────────

describe("output formats", () => {
  test("yaml carries the same data as json", () => {
    const app = forecaster(PRIORITIES);
    const yaml = Bun.YAML.parse(app.run("project", "--format", "yaml").stdout);
    expect(yaml).toEqual(app.project());
  });

  test("json and yaml shapes", () => {
    const app = forecaster(BASIC);
    expect(app.project()).toMatchSnapshot();
    expect(app.run("explain", "--format", "yaml").stdout).toMatchSnapshot();
  });

  test("writes a chart and CSV files", () => {
    const app = forecaster(BASIC);
    const { files } = app.project();
    for (const f of Object.values(files) as string[]) expect(existsSync(join(app.dir, f))).toBe(true);
    expect(app.file(files.chart)).toContain("<svg");
  });
});

// ───────────────────────────── text snapshots ─────────────────────────────
// snapshots/<name>.txt: the input file, the command and exactly what a user sees.
// These are the ones to read and critique.

const REVIEW: [name: string, file: string, args?: string[], today?: string][] = [
  ["help", "", ["--help"]],
  ["steady-household", BASIC],
  ["full-plan", readFileSync(join(import.meta.dir, "example.yaml"), "utf8")],
  ["full-plan-verbose", readFileSync(join(import.meta.dir, "example.yaml"), "utf8"), ["project", "--verbose"]],
  ["priorities", PRIORITIES],
  ["far-ahead", PRIORITIES, ["project", "--years", "10"]],
  ["saving-for-a-purchase", PRIORITIES.replace("  - debt: Card", "  - goal: Used car\n    target: 5000\n    saved: 0 as of 2026-12-13\n  - debt: Card")],
  ["running-out", lines("checking: 900 as of 2026-12-13", "set_aside: 200", "income:", "  Gig: { amount: 100, every: month on 1 }", "expenses:", "  Rent: { amount: 500, every: month on 3 }")],
  ["nothing-free", lines("checking: 300 as of 2026-12-13", "set_aside: 500", "income:", "  Pay: { amount: 900, every: month on 1 }", "expenses:", "  Rent: { amount: 800, every: month on 3 }", "priorities:", "  - goal: Trip", "    target: 500", "    saved: 0 as of 2026-12-13")],
  ["stale", PRIORITIES, ["project"], "2027-01-06"],
  ["broken-file", lines("checking: $300", "expenses:", "  Rent:", "    amout: 800", "    every: monthly", "  Gym:", "    amount: 1,000", "    every: 2 weeks")],
  ["explain-free", BASIC, ["explain"]],
  ["explain-item", PRIORITIES, ["explain", "Card"]],
  ["move", BASIC, ["move", "Rent", "2027-01-01", "2027-01-08"]],
  ["move-nothing-there", BASIC, ["move", "Rent", "2027-01-02", "2027-01-08"]],
];

describe("what a user reads", () => {
  test.each(REVIEW)("%s", (name, file, args = ["project"], today = TODAY) => {
    const app = new Forecaster(file || undefined).onDay(today);
    const r = app.run(...args);
    const shown = lines(
      `$ money-forecaster ${args.map((a) => (a.includes(" ") ? `"${a}"` : a)).join(" ")}    (today: ${today}, exit ${r.code})`,
      ...(file ? ["", "──── money-forecaster.yaml ────", file.trimEnd()] : []),
      ...(r.stderr ? ["", "──── stderr ────", r.stderr.trimEnd()] : []),
      ...(r.stdout ? ["", "──── stdout ────", r.stdout.trimEnd()] : []),
    );
    const path = join(SNAPSHOTS, `${name}.txt`);
    if (process.env.UPDATE_SNAPSHOTS) {
      mkdirSync(SNAPSHOTS, { recursive: true });
      writeFileSync(path, shown);
    }
    expect(existsSync(path), `no snapshot yet; run with UPDATE_SNAPSHOTS=1`).toBe(true);
    expect(shown).toBe(readFileSync(path, "utf8"));
  });
});
