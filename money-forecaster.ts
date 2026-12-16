#!/usr/bin/env bun
/**
 * money-forecaster: offline money forecast from a YAML file. No dependencies.
 *
 * Sections: dates | YAML subset parser | file format | schedules | simulation |
 * reports | rendering | editing | command line
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";

// ───────────────────────────── dates ─────────────────────────────
// A date is a whole number of days since 1970-01-01. No clocks, no timezones.

type Day = number;
const MS = 86_400_000;
const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function ymd(d: Day) {
  const date = new Date(d * MS);
  return { y: date.getUTCFullYear(), m: date.getUTCMonth() + 1, d: date.getUTCDate(), w: date.getUTCDay() };
}
const fromYMD = (y: number, m: number, d: number): Day => Math.round(Date.UTC(y, m - 1, d) / MS);
const daysInMonth = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const iso = (d: Day) => new Date(d * MS).toISOString().slice(0, 10);
const nice = (d: Day) => `${MONTHS[ymd(d).m - 1]} ${ymd(d).d} ${ymd(d).y}`;
const niceISO = (s: string) => nice(parseDate(s)!);

function parseDate(s: string): Day | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return;
  const [y, mo, d] = [+m[1], +m[2], +m[3]];
  if (mo < 1 || mo > 12 || d < 1 || d > daysInMonth(y, mo)) return;
  return fromYMD(y, mo, d);
}
function addMonths(day: Day, n: number): Day {
  const { y, m, d } = ymd(day);
  const total = y * 12 + (m - 1) + n;
  const ny = Math.floor(total / 12);
  const nm = (total % 12) + 1;
  return fromYMD(ny, nm, Math.min(d, daysInMonth(ny, nm)));
}

// ──────────────────────── YAML subset parser ────────────────────────
// Block maps and lists, one-line { } and [ ], quoted and plain text, comments.
// Everything else is rejected with a line number, including duplicate keys.

export type Node =
  | { kind: "scalar"; value: string | null; line: number; end: number }
  | { kind: "map"; entries: Entry[]; flow: boolean; line: number; end: number }
  | { kind: "list"; items: Node[]; flow: boolean; line: number; end: number };
export type Entry = { key: string; line: number; column: number; node: Node };

export type Problem = { line?: number; problem: string; how_to_fix?: string };
export class FileError extends Error {
  constructor(public problems: Problem[]) {
    super(problems.map((p) => p.problem).join("; "));
  }
}
const fail = (line: number | undefined, problem: string, how_to_fix?: string): never => {
  throw new FileError([{ line, problem, how_to_fix }]);
};

function splitComment(raw: string): [string, string] {
  let quote = "";
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (quote) {
      if (c === "\\" && quote === '"') i++;
      else if (c === quote) quote = "";
    } else if ((c === '"' || c === "'") && (i === 0 || /[\s[{,:-]/.test(raw[i - 1]))) quote = c;
    else if (c === "#" && (i === 0 || /\s/.test(raw[i - 1]))) return [raw.slice(0, i).trimEnd(), raw.slice(i)];
  }
  return [raw.trimEnd(), ""];
}

/** Splits "key: value". Returns undefined when the text is not a key. */
function splitKey(text: string): [string, string] | undefined {
  const m = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^"'[{][^:]*(?::(?!\s|$)[^:]*)*):(?:\s+(.*))?$/.exec(text);
  if (!m) return;
  return [unquote(m[1].trim()), (m[2] ?? "").trim()];
}
function unquote(s: string): string {
  if (s.startsWith('"') && s.endsWith('"') && s.length > 1) return s.slice(1, -1).replace(/\\(["\\])/g, "$1");
  if (s.startsWith("'") && s.endsWith("'") && s.length > 1) return s.slice(1, -1).replace(/''/g, "'");
  return s;
}

function parseScalar(text: string, line: number): Node {
  const quoted = text.startsWith('"') || text.startsWith("'");
  if (quoted) {
    if (!/^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*')$/.test(text))
      fail(line, `unfinished or malformed quoted text: ${text}`, "Close the quote and put nothing after it.");
    return { kind: "scalar", value: unquote(text), line, end: line };
  }
  if (/^[&*!|>%@`\]}]/.test(text))
    fail(line, `"${text[0]}" at the start of a value is not supported`, "Use plain text, or wrap the value in quotes.");
  if (/:\s|:$/.test(text)) fail(line, `unexpected ":" in "${text}"`, "Put one key on each line, or quote the value.");
  return { kind: "scalar", value: text === "" || text === "null" || text === "~" ? null : text, line, end: line };
}

function parseFlow(text: string, line: number): Node {
  let i = 0;
  const skip = () => {
    while (/\s/.test(text[i] ?? "")) i++;
  };
  const unclosed = () =>
    fail(line, `unclosed or malformed ${text[0] === "{" ? "{ }" : "[ ]"}: ${text}`, "Keep { } and [ ] on one line.");
  const token = (stopAtColon: boolean): string => {
    const start = i;
    if (text[i] === '"' || text[i] === "'") {
      const q = text[i++];
      while (i < text.length && text[i] !== q) i += text[i] === "\\" ? 2 : 1;
      if (text[i++] !== q) unclosed();
    } else {
      while (i < text.length && !",{}[]".includes(text[i]) && !(stopAtColon && text[i] === ":" && /\s/.test(text[i + 1] ?? " ")))
        i++;
    }
    return text.slice(start, i).trim();
  };
  const value = (): Node => {
    skip();
    const open = text[i];
    if (open !== "{" && open !== "[") return parseScalar(token(false), line);
    i++;
    const close = open === "{" ? "}" : "]";
    const entries: Entry[] = [];
    const items: Node[] = [];
    for (;;) {
      skip();
      if (text[i] === close) break;
      if (i >= text.length) unclosed();
      if (open === "[") items.push(value());
      else {
        const key = unquote(token(true));
        skip();
        if (!key || text[i++] !== ":") fail(line, `expected "key: value" inside { }`, `Example: { 2027-01-01: 2027-01-08 }. Quote values that contain commas: every: "month on 1, 15"`);
        if (entries.some((e) => e.key === key)) fail(line, `"${key}" appears twice inside { }`, "Keep only one.");
        entries.push({ key, line, column: 0, node: value() });
      }
      skip();
      if (text[i] === ",") i++;
      else if (text[i] !== close) unclosed();
    }
    i++;
    return open === "{"
      ? { kind: "map", entries, flow: true, line, end: line }
      : { kind: "list", items, flow: true, line, end: line };
  };
  const node = value();
  skip();
  if (i < text.length) unclosed();
  return node;
}

export function parseYaml(source: string): Node {
  type Line = { indent: number; text: string; line: number };
  const lines: Line[] = [];
  source.split(/\r?\n/).forEach((raw, index) => {
    const [code] = splitComment(raw.replace(/^\uFEFF/, ""));
    if (!code.trim()) return;
    const lead = /^\s*/.exec(code)![0];
    if (lead.includes("\t")) fail(index + 1, "tab used for indentation", "Indent with spaces.");
    if (code === "---" && lines.length === 0) return;
    lines.push({ indent: lead.length, text: code.slice(lead.length), line: index + 1 });
  });
  if (!lines.length) return { kind: "map", entries: [], flow: false, line: 1, end: 1 };

  let pos = 0;
  const isItem = (l: Line) => l.text === "-" || l.text.startsWith("- ");
  const badIndent = (l: Line): never =>
    fail(l.line, "indentation does not line up with the lines above", "Children are indented further than their parent, and siblings match exactly.");
  const inline = (text: string, line: number) =>
    text.startsWith("{") || text.startsWith("[") ? parseFlow(text, line) : parseScalar(text, line);

  const block = (indent: number): Node => (isItem(lines[pos]) ? list(indent) : map(indent));

  const map = (indent: number): Node => {
    const entries: Entry[] = [];
    const first = lines[pos].line;
    let end = first;
    while (pos < lines.length && lines[pos].indent >= indent) {
      const l = lines[pos];
      if (l.indent > indent) badIndent(l);
      if (isItem(l)) break;
      const kv = splitKey(l.text) ?? fail(l.line, `expected "name: value", found "${l.text}"`, "Add a colon after the name.");
      const [key, rest] = kv;
      const twin = entries.find((e) => e.key === key);
      if (twin) fail(l.line, `"${key}" is already defined on line ${twin.line}`, "Rename one, or merge them.");
      pos++;
      let node: Node;
      const next = lines[pos];
      if (rest) {
        node = inline(rest, l.line);
        if (next && next.indent > indent) badIndent(next);
      } else if (next && (next.indent > indent || (next.indent === indent && isItem(next)))) node = block(next.indent);
      else node = { kind: "scalar", value: null, line: l.line, end: l.line };
      entries.push({ key, line: l.line, column: indent, node });
      end = node.end;
    }
    return { kind: "map", entries, flow: false, line: first, end };
  };

  const list = (indent: number): Node => {
    const items: Node[] = [];
    const first = lines[pos].line;
    let end = first;
    while (pos < lines.length && lines[pos].indent === indent && isItem(lines[pos])) {
      const l = lines[pos];
      const rest = l.text.slice(1).trimStart();
      let node: Node;
      if (!rest) {
        pos++;
        node = lines[pos]?.indent > indent ? block(lines[pos].indent) : { kind: "scalar", value: null, line: l.line, end: l.line };
      } else if (splitKey(rest)) {
        const column = indent + l.text.length - rest.length;
        lines[pos] = { indent: column, text: rest, line: l.line };
        node = map(column);
      } else {
        pos++;
        node = inline(rest, l.line);
      }
      items.push(node);
      end = node.end;
    }
    return { kind: "list", items, flow: false, line: first, end };
  };

  const root = block(lines[0].indent);
  if (pos < lines.length) badIndent(lines[pos]);
  return root;
}

// ──────────────────────────── file format ────────────────────────────

type Kind = "income" | "expense" | "debt" | "goal" | "fund" | "invest";
type MonthDay = number | "last";
type Schedule =
  | { type: "once"; amounts: Map<Day, number> }
  | {
      type: "every";
      unit: "week" | "month" | "year";
      n: number;
      weekdays: number[];
      monthDays: MonthDay[];
      month: number;
      from?: Day;
      until?: Day;
      times?: number;
      last?: Day; // derived from times
    };
type Balance = { amount: number; asOf: Day };
export type Item = {
  name: string;
  kind: Kind;
  node: Node;
  amount: number;
  schedule?: Schedule;
  inEmergencyFund: boolean;
  mortgage?: boolean;
  skip: Set<Day>;
  change: Map<Day, number>;
  move: Map<Day, Day>;
  balance?: Balance;
  apr: number;
  growth: number;
  target?: number;
  months?: number;
};
export type Model = { checking: Balance; checkingLine: number; setAside: number; hasSetAside: boolean; items: Item[] };

const PHRASES = `"week on fri", "2 weeks from 2026-12-18", "month on 1, 15", "month on last", "3 months from 2027-03-25", "year on 04-15"`;

function distance(a: string, b: string): number {
  const row = [...Array(b.length + 1).keys()];
  for (let i = 1; i <= a.length; i++) {
    let diagonal = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = row[j];
      row[j] = Math.min(above + 1, row[j - 1] + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
      diagonal = above;
    }
  }
  return row[b.length];
}

export function loadModel(source: string): Model {
  const root = parseYaml(source);
  const problems: Problem[] = [];
  const bad = (line: number, problem: string, how_to_fix?: string) => void problems.push({ line, problem, how_to_fix });

  const fields = (node: Node, what: string, allowed: string[]): Record<string, Entry> => {
    if (node.kind !== "map") {
      bad(node.line, `${what} should be a set of "name: value" lines`);
      return {};
    }
    const out: Record<string, Entry> = {};
    for (const entry of node.entries) {
      if (allowed.includes(entry.key)) out[entry.key] = entry;
      else {
        const near = allowed.find((a) => distance(a, entry.key.toLowerCase()) <= 2);
        bad(entry.line, `unknown key "${entry.key}" in ${what}`, near ? `Did you mean "${near}"?` : `Allowed: ${allowed.join(", ")}.`);
      }
    }
    return out;
  };
  const text = (e: Entry, what: string): string | undefined => {
    if (e.node.kind === "scalar" && e.node.value !== null) return e.node.value;
    bad(e.line, `${what} needs a single value`);
  };
  const number = (raw: string, line: number, what: string): number | undefined => {
    if (/^-?\d+(\.\d{1,2})?$/.test(raw)) return Number(raw);
    bad(line, `${what} should be a plain number, not "${raw}"`, `Write it like 1500 or 1500.50, with no "$" or ",".`);
  };
  const positive = (e: Entry, what: string): number | undefined => {
    const raw = text(e, what);
    if (raw === undefined) return;
    const n = number(raw, e.line, what);
    if (n !== undefined && n <= 0) {
      bad(e.line, `${what} must be more than 0, not ${raw}`, "Amounts are positive; the section (income, expenses, priority type) says which way money moves.");
      return;
    }
    return n;
  };
  const date = (raw: string | null | undefined, line: number, what: string): Day | undefined => {
    const d = raw == null ? undefined : parseDate(raw);
    if (d === undefined) bad(line, `${what} should be a real date like 2027-01-31, not "${raw ?? ""}"`);
    return d;
  };
  const balance = (e: Entry, what: string): Balance | undefined => {
    const raw = text(e, what);
    if (raw === undefined) return;
    const m = /^(\S+)\s+as of\s+(\S+)$/.exec(raw);
    if (!m) {
      bad(e.line, `${what} needs an amount and the date it was true`, `Write it like: ${what.split(" ")[0]}: 4200.00 as of 2026-12-13`);
      return;
    }
    const amount = number(m[1], e.line, what);
    const asOf = date(m[2], e.line, `the date in ${what}`);
    return amount === undefined || asOf === undefined ? undefined : { amount, asOf };
  };
  const percent = (e: Entry, what: string): number => {
    const raw = text(e, what) ?? "";
    const m = /^(-?\d+(\.\d+)?)%$/.exec(raw);
    if (!m) bad(e.line, `${what} should be a percentage, not "${raw}"`, "Write it like 8% or 4.5%.");
    return m ? Number(m[1]) / 100 : 0;
  };

  const top = fields(root, "the file", ["checking", "set_aside", "income", "expenses", "priorities"]);
  if (!top.checking) bad(1, `missing "checking"`, "Add your balance, like: checking: 4200.00 as of 2026-12-13");
  const checking = top.checking && balance(top.checking, "checking balance");
  let setAside = 0;
  if (top.set_aside) {
    const raw = text(top.set_aside, "set_aside");
    setAside = (raw && number(raw, top.set_aside.line, "set_aside")) || 0;
    if (setAside < 0) bad(top.set_aside.line, "set_aside cannot be negative");
  }

  const items: Item[] = [];
  const seen = new Map<string, number>();
  const claim = (name: string, line: number) => {
    const twin = seen.get(name.toLowerCase());
    if (twin) bad(line, `the name "${name}" is already used on line ${twin}`, "Every income, expense and priority needs its own name.");
    seen.set(name.toLowerCase(), line);
  };
  const blank = (name: string, kind: Kind, node: Node): Item => ({
    name, kind, node, amount: 0, inEmergencyFund: false, skip: new Set(), change: new Map(), move: new Map(), apr: 0, growth: 0,
  });

  const schedule = (item: Item, f: Record<string, Entry>): Schedule | undefined => {
    const e = f.every;
    const raw = e && text(e, `"every"`);
    if (!e || raw === undefined) return;
    const m = /^(?:(\d+)\s+)?(week|month|year)s?(?:\s+on\s+(.+?))?(?:\s+from\s+(\S+))?$/i.exec(raw.trim());
    if (!m) {
      bad(e.line, `cannot read the schedule "${raw}" (${item.name})`, `Use one of: ${PHRASES}.`);
      return;
    }
    const n = m[1] ? Number(m[1]) : 1;
    const unit = m[2].toLowerCase() as "week" | "month" | "year";
    const on = m[3]?.toLowerCase();
    const from = m[4] === undefined ? undefined : date(m[4], e.line, `the "from" date`);
    const s: Schedule = { type: "every", unit, n, weekdays: [], monthDays: [], month: 0, from };
    const before = problems.length;
    if (n < 1) bad(e.line, `"${raw}" repeats every 0 ${unit}s`);
    if (n > 1 && m[4] === undefined)
      bad(e.line, `"${n} ${unit}s" needs "from <date>", any date this happens (${item.name})`, `Example: ${n} ${unit}s from 2027-01-15`);
    if (unit === "week") {
      if (n > 1 && on) bad(e.line, `leave out "on ${on}" when repeating every ${n} weeks`, `The "from" date already fixes the weekday: ${n} weeks from <date>.`);
      if (n === 1) {
        if (!on) bad(e.line, `"week" needs a day`, "Example: week on fri");
        for (const part of (on ?? "").split(",").map((p) => p.trim()).filter(Boolean)) {
          const w = WEEKDAYS.indexOf(part);
          if (w < 0) bad(e.line, `"${part}" is not a weekday`, "Use sun, mon, tue, wed, thu, fri or sat.");
          else s.weekdays.push(w);
        }
      }
    } else if (unit === "month") {
      for (const part of (on ?? "").split(",").map((p) => p.trim()).filter(Boolean)) {
        if (part === "last") s.monthDays.push("last");
        else if (/^\d+$/.test(part) && +part >= 1 && +part <= 31) s.monthDays.push(+part);
        else bad(e.line, `"${part}" is not a day of the month`, `Use 1 to 31, or "last".`);
      }
      if (!on && n === 1) bad(e.line, `"month" needs a day`, "Example: month on 1, or month on 1, 15");
      if (!on && n > 1 && from !== undefined) {
        if (ymd(from).d >= 29)
          bad(e.line, `"from ${m[4]}" is near the end of a month, so the day is ambiguous`, `Say which: ${n} months on last from ${m[4]}, or ${n} months on ${ymd(from).d} from ${m[4]}.`);
        s.monthDays.push(ymd(from).d);
      }
    } else {
      const md = on && /^(\d{2})-(\d{2})$/.exec(on);
      if (on && (!md || parseDate(`2028-${on}`) === undefined)) bad(e.line, `"${on}" is not a month and day`, "Write it like: year on 04-15");
      if (!on && n === 1) bad(e.line, `"year" needs a date`, "Example: year on 04-15");
      if (md) [s.month, s.monthDays] = [+md[1], [+md[2]]];
      else if (from !== undefined) [s.month, s.monthDays] = [ymd(from).m, [ymd(from).d]];
    }
    if (problems.length > before) return;
    if (from !== undefined) {
      if (n > 1 && unit === "week") s.weekdays = [ymd(from).w];
      if (n > 1 && !matchesPattern(s, from))
        bad(e.line, `the "from" date ${m[4]} is not a day this schedule happens`, `"from" must be one real occurrence, for example a past payday.`);
    }
    if (f.until) s.until = date(text(f.until, "until"), f.until.line, `"until"`);
    if (f.times) {
      const t = positive(f.times, "times");
      if (t !== undefined && !Number.isInteger(t)) bad(f.times.line, "times must be a whole number");
      else if (from === undefined) bad(f.times.line, `"times" needs a "from <date>" in "every" (${item.name})`, "Without a start the count would restart whenever a balance is updated.");
      else if (t !== undefined) {
        s.times = t;
        let count = 0;
        for (let d = from; d < from + 366 * 100; d++) {
          if (matchesPattern(s, d) && ++count === t) {
            s.last = d;
            break;
          }
        }
      }
    }
    return s;
  };

  const exceptions = (item: Item, f: Record<string, Entry>) => {
    const { schedule: s } = item;
    const scheduled = (raw: string | null, line: number, key: string): Day | undefined => {
      const d = date(raw, line, `a date in "${key}"`);
      if (d === undefined || !s) return d;
      if (!isScheduled(s, d)) bad(line, `${item.name} is not scheduled on ${raw}, so "${key}" cannot apply to it`, `Use a date the schedule produces (the date before any move).`);
      return d;
    };
    if (f.skip) {
      if (f.skip.node.kind !== "list") bad(f.skip.line, `"skip" should be a list`, "Example: skip: [2027-01-05]");
      else
        for (const node of f.skip.node.items) {
          const d = scheduled(node.kind === "scalar" ? node.value : null, node.line, "skip");
          if (d !== undefined) item.skip.add(d);
        }
    }
    for (const key of ["change", "move"] as const) {
      const e = f[key];
      if (!e) continue;
      if (e.node.kind !== "map") {
        bad(e.line, `"${key}" should be "date: ${key === "move" ? "new date" : "amount"}" pairs`);
        continue;
      }
      for (const pair of e.node.entries) {
        const d = scheduled(pair.key, pair.line, key);
        if (d === undefined) continue;
        if (item.skip.has(d)) bad(pair.line, `${pair.key} is in both "skip" and "${key}" (${item.name})`, "Keep one of them.");
        if (key === "change") {
          const n = positive(pair, "a changed amount");
          if (n !== undefined) item.change.set(d, n);
        } else {
          const to = date(text(pair, "a new date"), pair.line, "the new date");
          if (to !== undefined) item.move.set(d, to);
        }
      }
    }
  };

  const yes = (f: Record<string, Entry>, key: string): boolean => {
    if (!f[key]) return false;
    const raw = text(f[key], key);
    if (raw !== "true" && raw !== "false") bad(f[key].line, `${key} should be true or false, not "${raw}"`);
    return raw === "true";
  };
  const EXCEPTIONS = ["until", "times", "skip", "change", "move", "in_emergency_fund"];

  for (const [section, kind] of [["income", "income"], ["expenses", "expense"]] as const) {
    const s = top[section];
    if (!s || (s.node.kind === "scalar" && s.node.value === null)) continue;
    if (s.node.kind !== "map") {
      bad(s.line, `"${section}" should be names with details under them`, "Indent each name under the section.");
      continue;
    }
    for (const entry of s.node.entries) {
      claim(entry.key, entry.line);
      const item = blank(entry.key, kind, entry.node);
      const f = fields(entry.node, `"${entry.key}"`, ["amount", "every", "on", ...EXCEPTIONS.filter((k) => kind === "expense" || k !== "in_emergency_fund")]);
      if (entry.node.kind !== "map") continue;
      const before = problems.length;
      if (f.every && f.on) bad(f.on.line, `"${entry.key}" has both "every" and "on"`, `"every" repeats; "on" is for one-off dates.`);
      else if (!f.every && !f.on) bad(entry.line, `"${entry.key}" never happens: it needs "every" or "on"`);
      if (f.on?.node.kind === "map") {
        const amounts = new Map<Day, number>();
        for (const pair of f.on.node.entries) {
          const d = date(pair.key, pair.line, "a date under \"on\"");
          const n = positive(pair, `the amount for ${pair.key}`);
          if (d !== undefined && n !== undefined) amounts.set(d, n);
        }
        if (f.amount) bad(f.amount.line, `"${entry.key}" has "amount" and also amounts under "on"`, "Remove one.");
        item.schedule = { type: "once", amounts };
      } else {
        if (!f.amount) bad(entry.line, `"${entry.key}" needs "amount"`);
        item.amount = (f.amount && positive(f.amount, "amount")) || 0;
        if (f.on) {
          const d = date(text(f.on, "on"), f.on.line, `"on"`);
          if (d !== undefined) item.schedule = { type: "once", amounts: new Map([[d, item.amount]]) };
        } else item.schedule = schedule(item, f);
      }
      if (f.on) for (const k of ["until", "times"]) if (f[k]) bad(f[k].line, `"${k}" only works with "every"`);
      item.inEmergencyFund = yes(f, "in_emergency_fund");
      if (problems.length === before) exceptions(item, f);
      items.push(item);
    }
  }

  const priorities = top.priorities;
  if (priorities && !(priorities.node.kind === "scalar" && priorities.node.value === null)) {
    if (priorities.node.kind !== "list") bad(priorities.line, `"priorities" should be a list`, `Start each one with "- debt:", "- goal:", "- fund:" or "- invest:".`);
    else
      for (const node of priorities.node.items) {
        const KINDS = ["debt", "goal", "fund", "invest"] as const;
        const found = node.kind === "map" ? KINDS.filter((k) => node.entries.some((e) => e.key === k)) : [];
        if (node.kind !== "map" || found.length !== 1) {
          bad(node.line, `each priority needs exactly one of "debt", "goal", "fund" or "invest"`, "Example: - debt: Car loan");
          continue;
        }
        const kind = found[0];
        const payKey = kind === "debt" ? "pay" : "save";
        const own = { debt: ["balance", "apr", "mortgage"], goal: ["target", "saved"], fund: ["months", "target", "saved"], invest: ["saved", "return", "target"] }[kind];
        const f = fields(node, `this ${kind}`, [kind, ...own, payKey, "every", ...EXCEPTIONS]);
        const name = text(f[kind], `"${kind}"`);
        if (!name) continue;
        claim(name, node.line);
        const item = blank(name, kind, node);
        const before = problems.length;
        const balanceKey = kind === "debt" ? "balance" : "saved";
        if (!f[balanceKey]) bad(node.line, `${kind} "${name}" needs "${balanceKey}"`, `Example: ${balanceKey}: 1000.00 as of 2026-12-13`);
        else {
          item.balance = balance(f[balanceKey], `${balanceKey} balance`);
          if (item.balance && item.balance.amount < 0) bad(f[balanceKey].line, `${balanceKey} cannot be negative (${name})`);
        }
        if (kind === "debt") {
          if (!f.apr) bad(node.line, `debts need "apr" (${name})`, "Example: apr: 8%  (use 0% for interest-free)");
          else if ((item.apr = percent(f.apr, "apr")) < 0) bad(f.apr.line, "apr cannot be negative");
          item.mortgage = yes(f, "mortgage");
        }
        if (f.return) item.growth = percent(f.return, "return");
        if (kind === "goal") {
          if (!f.target) bad(node.line, `goal "${name}" needs "target"`);
          else item.target = positive(f.target, "target");
        }
        if (kind === "fund") {
          if (!f.months === !f.target) bad(node.line, `fund "${name}" needs exactly one of "months" or "target"`, `"months: 3" covers 3 months of the costs marked in_emergency_fund; "target: 1000" is a fixed amount.`);
          if (f.months) item.months = positive(f.months, "months");
          if (f.target) item.target = positive(f.target, "target");
          if (item.months !== undefined && !Number.isInteger(item.months)) bad(f.months.line, "months must be a whole number");
        }
        if (kind === "invest" && f.target) item.target = positive(f.target, "target");
        if (!f[payKey] !== !f.every) bad(node.line, `"${name}" needs both "${payKey}" and "every", or neither`);
        if (f[payKey]) item.amount = positive(f[payKey], payKey) || 0;
        item.schedule = schedule(item, f);
        item.inEmergencyFund = yes(f, "in_emergency_fund");
        if (!f.every) for (const k of EXCEPTIONS.slice(0, -1)) if (f[k]) bad(f[k].line, `"${k}" needs a scheduled payment ("${payKey}" and "every")`);
        if (problems.length === before) exceptions(item, f);
        items.push(item);
      }
  }

  if (problems.length) throw new FileError(problems.sort((a, b) => (a.line ?? 0) - (b.line ?? 0)));
  return { checking: checking!, checkingLine: top.checking.line, setAside, hasSetAside: !!top.set_aside, items };
}

// ───────────────────────────── schedules ─────────────────────────────

/** Does the repeating pattern land on this day? Ignores from/until/times. */
function matchesPattern(s: Extract<Schedule, { type: "every" }>, day: Day): boolean {
  const t = ymd(day);
  const length = daysInMonth(t.y, t.m);
  const onMonthDay = () => s.monthDays.some((md) => t.d === (md === "last" ? length : Math.min(md, length)));
  if (s.unit === "week") {
    if (!s.weekdays.includes(t.w)) return false;
    return s.n === 1 || (((day - s.from!) % (7 * s.n)) + 7 * s.n) % (7 * s.n) === 0;
  }
  if (!onMonthDay()) return false;
  const f = s.from === undefined ? undefined : ymd(s.from);
  if (s.unit === "month") return s.n === 1 || (((t.y - f!.y) * 12 + t.m - f!.m) % s.n + s.n) % s.n === 0;
  return t.m === s.month && (s.n === 1 || ((t.y - f!.y) % s.n + s.n) % s.n === 0);
}

function isScheduled(s: Schedule, day: Day): boolean {
  if (s.type === "once") return s.amounts.has(day);
  if (s.from !== undefined && day < s.from) return false;
  if (s.until !== undefined && day > s.until) return false;
  if (s.last !== undefined && day > s.last) return false;
  return matchesPattern(s, day);
}

/** `orig` is the date the schedule produced; `date` is when it happens after any move. */
type Occurrence = { item: Item; orig: Day; date: Day; amount: number };

function occurrences(item: Item, from: Day, to: Day): Occurrence[] {
  const s = item.schedule;
  if (!s) return [];
  const amountOn = (d: Day) => item.change.get(d) ?? (s.type === "once" ? s.amounts.get(d)! : item.amount);
  const out: Occurrence[] = [];
  const add = (orig: Day, date: Day) => out.push({ item, orig, date, amount: amountOn(orig) });
  const plain = (d: Day) => isScheduled(s, d) && !item.skip.has(d) && !item.move.has(d);
  if (s.type === "once") {
    for (const d of s.amounts.keys()) if (d >= from && d <= to && plain(d)) add(d, d);
  } else for (let d = from; d <= to; d++) if (plain(d)) add(d, d);
  for (const [orig, date] of item.move) if (date >= from && date <= to) add(orig, date);
  return out.sort((a, b) => a.date - b.date);
}

// ───────────────────────────── simulation ─────────────────────────────

const cents = (n: number) => Math.round(n * 100) / 100 || 0;

type Flow = { date: Day; item: Item; amount: number; transfer: boolean }; // amount is signed, from checking
type Transfer = { date: Day; item: Item; amount: number };
type State = { balance: number; last: Day; interest: number; finished?: Day; history: [Day, number][] };

const dailyRate = (apr: number) => (Math.pow(1 + apr / 12, 12) - 1) / 365;

function targetOf(model: Model, item: Item, today: Day): number {
  if (item.kind === "invest") return item.target ?? Infinity;
  return item.target ?? emergencyCost(model, today, item.months!);
}

/** The day a balance earning `growth` a year, with nothing added, reaches `target`. */
function growthReaches(balance: number, from: Day, growth: number, target: number): Day {
  if (balance <= 0 || growth <= 0 || !(target < Infinity)) return Infinity;
  return from + Math.ceil((365 * Math.log(target / balance)) / Math.log(1 + growth));
}

function emergencyCost(model: Model, today: Day, months: number): number {
  const end = addMonths(today, months) - 1;
  let total = 0;
  for (const item of model.items)
    if (item.inEmergencyFund && item.kind !== "fund") for (const o of occurrences(item, today, end)) total += o.amount;
  return cents(total);
}

/** Applies scheduled payments and extra transfers in date order, tracking balances. */
function simulate(model: Model, today: Day, scheduled: Occurrence[], transfers: Transfer[] = []) {
  const states = new Map<Item, State>();
  const targets = new Map<Item, number>();
  for (const item of model.items) {
    if (!item.balance) continue;
    const s: State = { balance: item.balance.amount, last: item.balance.asOf, interest: 0, history: [] };
    if (item.kind !== "debt") targets.set(item, targetOf(model, item, today));
    if (item.kind === "debt" ? s.balance <= 0 : s.balance >= targets.get(item)!) s.finished = today;
    states.set(item, s);
  }

  // Within a day: money out first, then money in, then optional transfers. Today's
  // income may not have landed, so today's transfers go ahead of it.
  const rank = (f: { date: Day; item: Item; transfer: boolean }) =>
    f.transfer ? (f.date === today ? 1 : 3) : f.item.kind === "income" ? 2 : 0;
  const all = [
    ...scheduled.map((o) => ({ date: o.date, item: o.item, amount: o.amount, transfer: false })),
    ...transfers.map((t) => ({ ...t, transfer: true })),
  ].sort((a, b) => a.date - b.date || rank(a) - rank(b));

  const flows: Flow[] = [];
  for (const f of all) {
    const { item, date } = f;
    const state = states.get(item);
    let amount = f.amount;
    if (state) {
      if (item.kind === "debt") {
        if (state.balance <= 0.005) continue;
        const interest = state.balance * dailyRate(item.apr) * Math.max(0, date - state.last);
        state.balance += interest;
        state.interest += interest;
        amount = cents(Math.min(amount, state.balance));
        state.balance = cents(state.balance - amount);
      } else {
        const target = targets.get(item)!;
        const [was, from] = [state.balance, state.last];
        state.balance *= Math.pow(1 + item.growth, Math.max(0, date - state.last) / 365);
        state.last = date;
        amount = cents(Math.min(amount, target - state.balance));
        if (amount <= 0) {
          // growth alone got it there
          if (state.balance >= target - 0.005 && state.finished === undefined) state.finished = Math.min(date, growthReaches(was, from, item.growth, target));
          continue;
        }
        state.balance = cents(state.balance + amount);
      }
      state.last = date;
      state.history.push([date, state.balance]);
      const done = item.kind === "debt" ? state.balance <= 0.005 : state.balance >= targets.get(item)! - 0.005;
      if (done && state.finished === undefined) state.finished = date;
    }
    flows.push({ date, item, amount: item.kind === "income" ? amount : -amount, transfer: f.transfer });
  }

  // Interest alone can finish something that no later payment has to top up.
  for (const [item, state] of states) {
    if (item.kind === "debt" || state.finished !== undefined) continue;
    const [date, balance] = state.history.at(-1) ?? [item.balance!.asOf, item.balance!.amount];
    const day = growthReaches(balance, date, item.growth, targets.get(item)!);
    if (day <= today + 366 * 30) state.finished = day;
  }

  /** How much more this item could take at the end of `day`. */
  const need = (item: Item, day: Day): number => {
    const state = states.get(item)!;
    let [date, balance] = [item.balance!.asOf, item.balance!.amount];
    for (const h of state.history) {
      if (h[0] > day) break;
      [date, balance] = h;
    }
    if (item.kind === "debt") return balance <= 0.005 ? 0 : cents(balance * (1 + dailyRate(item.apr) * Math.max(0, day - date)));
    return Math.max(0, cents(targets.get(item)! - balance * Math.pow(1 + item.growth, Math.max(0, day - date) / 365)));
  };
  /** Balance of the item at the end of `day`, with growth or interest to that day. */
  const valueAt = (item: Item, day: Day): number => {
    const state = states.get(item)!;
    let [date, balance] = [item.balance!.asOf, item.balance!.amount];
    for (const h of state.history) {
      if (h[0] > day) break;
      [date, balance] = h;
    }
    const days = Math.max(0, day - date);
    return item.kind === "debt" ? cents(balance * (1 + dailyRate(item.apr) * days)) : cents(balance * Math.pow(1 + item.growth, days / 365));
  };
  return { flows, states, targets, need, valueAt };
}

/** Per-day view of the checking account and what is free in it. */
function cashSeries(model: Model, flows: Flow[], today: Day, end: Day) {
  const days = end - today + 1;
  const low = new Array<number>(days);
  const close = new Array<number>(days);
  const cause = new Array<Flow | undefined>(days);
  let balance = model.checking.amount;
  let i = 0;
  for (let d = 0; d < days; d++) {
    let min = balance;
    for (; i < flows.length && flows[i].date <= today + d; i++) {
      balance = cents(balance + flows[i].amount);
      if (balance < min) [min, cause[d]] = [balance, flows[i]];
    }
    low[d] = min;
    close[d] = balance;
  }
  const after = new Array<number>(days + 1).fill(Infinity); // lowest point after day d
  for (let d = days - 1; d >= 0; d--) after[d] = Math.min(low[d], after[d + 1]);
  const freeAt = (d: number) => cents(Math.min(close[d], after[d + 1]) - model.setAside);
  const freeToday = cents(Math.min(model.checking.amount, after[0]) - model.setAside);
  const lowFreeAt = (d: number) => cents(after[d] - model.setAside); // free at the low of day d
  return { low, close, cause, freeAt, lowFreeAt, freeToday, lowest: after[0] };
}

/** Sends everything free down the priority list, each time more becomes free. */
function followPriorities(model: Model, today: Day, scheduled: Occurrence[], viewEnd: Day, cashEnd: Day) {
  const queue = model.items.filter((i) => i.balance);
  const transfers: Transfer[] = [];
  let cursor = today;
  let sim = simulate(model, today, scheduled);
  while (queue.length && transfers.length < 2000) {
    const cash = cashSeries(model, sim.flows, today, cashEnd);
    let found: Transfer | undefined;
    let day = cursor;
    for (; day <= viewEnd; day++) {
      const free = day === today ? cash.freeToday : cash.freeAt(day - today);
      if (free < 1) continue;
      const item = queue.find((i) => sim.need(i, day) >= 0.01);
      if (!item) continue;
      found = { date: day, item, amount: cents(Math.min(free, sim.need(item, day))) };
      break;
    }
    if (!found) break;
    transfers.push(found);
    cursor = day;
    sim = simulate(model, today, scheduled, transfers);
  }
  return { transfers, sim };
}

// ────────────────────────────── reports ──────────────────────────────

/** What putting some of today's free money on one item would do. */
type Option = {
  put: number;
  toward: string;
  type: Kind;
  worth?: number; // invest
  by?: string;
  finished_on?: string | null; // everything else
  brings_to?: number | null;
  target?: number | null;
  as_written?: string | null;
  months_sooner?: number | null;
  interest_saved?: number | null;
};

type Options = { today: Day; years: number; verbose: boolean };

/** Checks that every balance is still true today. Returns notes; throws if something was due. */
function checkFreshness(model: Model, today: Day): string[] {
  const warnings: string[] = [];
  const problems: Problem[] = [];
  const past = (items: Item[], asOf: Day) => items.flatMap((i) => occurrences(i, asOf, today - 1)).sort((a, b) => a.date - b.date);
  const balances = [
    { label: "checking", balance: model.checking, line: model.checkingLine, items: model.items, item: undefined as Item | undefined },
    ...model.items.filter((i) => i.balance).map((i) => ({ label: i.name, balance: i.balance!, line: i.node.line, items: [i], item: i })),
  ];
  for (const b of balances) {
    const { asOf, amount } = b.balance;
    if (asOf > today) {
      problems.push({ line: b.line, problem: `${b.label} is dated ${iso(asOf)}, which is after today (${iso(today)})`, how_to_fix: "Use the date the balance was actually true." });
      continue;
    }
    for (const i of b.items)
      if (occurrences(i, asOf, asOf).length)
        warnings.push(`${i.name} is scheduled on ${iso(asOf)}, the date of the ${b.label} balance. It is counted as NOT yet in that balance; if it already is, \`skip\` it.`);
    if (asOf === today) continue;
    const due = past(b.items, asOf);
    if (!due.length) {
      // a balance with no scheduled payments only changes when the user moves money, so nag less
      if (!b.item || b.item.schedule || today - asOf > 35)
        warnings.push(`${b.label} balance is from ${iso(asOf)} (${plural(today - asOf, "day")} old). Nothing scheduled has passed, but check it.`);
      continue;
    }
    let expected: number;
    if (!b.item) expected = cents(due.reduce((sum, o) => sum + (o.item.kind === "income" ? o.amount : -o.amount), amount));
    else {
      const sim = simulate(model, today, due);
      expected = sim.states.get(b.item)!.balance;
    }
    const listed = due.map((o) => `${o.item.name} ${o.item.kind === "income" ? "+" : "-"}${money(o.amount)} (${iso(o.date)})`);
    problems.push({
      line: b.line,
      problem: `stale: ${b.label} is as of ${iso(asOf)}. Expected since then: ${listed.join(", ")}`,
      how_to_fix: `Expected balance is ${money(expected)}. Confirm the real balance, then write it "as of ${iso(today)}". If something has not happened yet, \`move\` it to today or later.`,
    });
  }
  if (problems.length) throw new FileError(problems);
  return warnings;
}

/** A rule finished by "until" or "times" before today, usually because another replaced it. */
function ended(item: Item, today: Day): boolean {
  const s = item.schedule;
  return s?.type === "every" && (s.until ?? s.last ?? Infinity) < addMonths(today, 1) && !occurrences(item, today, today + 366 * 40).length;
}

function fileWarnings(model: Model, today: Day): string[] {
  const out: string[] = [];
  if (!model.hasSetAside) out.push("no set_aside: `free` assumes you are willing to spend down to zero.");
  if (!model.items.some((i) => i.kind === "income")) out.push("there is no income in this file.");
  for (const item of model.items) {
    const s = item.schedule;
    if (s && !occurrences(item, today, today + 366 * 40).length && !ended(item, today))
      out.push(`${item.name} never happens from ${iso(today)} on.`);
    if (item.apr > 0.4) out.push(`${item.name} has an apr of ${cents(item.apr * 100)}%. Check that it is right.`);
    if (item.kind === "debt" && s && item.balance!.amount * (item.apr / 12) >= item.amount)
      out.push(`${item.name}: the payment may not cover the interest, so it may never be paid off.`);
    if (item.balance && (item.kind === "debt" ? item.balance.amount === 0 : item.balance.amount >= targetOf(model, item, today)))
      out.push(`${item.name} is already ${item.kind === "debt" ? "paid off" : "fully funded"}.`);
    if (item.months !== undefined && !model.items.some((i) => i.inEmergencyFund)) out.push(`${item.name} counts months of costs, but nothing is marked "in_emergency_fund: true".`);
  }
  const firstInvest = model.items.findIndex((i) => i.kind === "invest" && i.target === undefined);
  if (firstInvest >= 0)
    for (const item of model.items.slice(firstInvest + 1).filter((i) => i.balance))
      out.push(`${item.name} is listed after an "invest" with no target, which takes all spare money, so it gets none.`);
  for (const e of model.items.filter((i) => i.kind === "expense"))
    for (const p of model.items.filter((i) => i.balance && i.schedule))
      if (e.amount === p.amount && JSON.stringify(shape(e)) === JSON.stringify(shape(p)))
        out.push(`${e.name} and ${p.name} have the same amount and schedule. If they are the same payment, remove ${e.name} or it counts twice.`);
  return out;
}
const shape = (i: Item) => i.schedule?.type === "every" && [i.schedule.unit, i.schedule.n, i.schedule.weekdays, i.schedule.monthDays];

function horizon(model: Model, today: Day, years: number) {
  const viewEnd = addMonths(today, 12 * years) - 1;
  const oneOffs = model.items.flatMap((i) => [...(i.schedule?.type === "once" ? i.schedule.amounts.keys() : []), ...i.move.values()]);
  const cashEnd = Math.max(addMonths(viewEnd, 12), ...oneOffs.filter((d) => d <= addMonths(today, 120)));
  return { viewEnd, cashEnd, farEnd: Math.max(cashEnd, addMonths(today, 360)) };
}

function prepare(model: Model, today: Day, years: number) {
  const ends = horizon(model, today, years);
  const scheduled = model.items.flatMap((i) => occurrences(i, today, ends.farEnd));
  const near = scheduled.filter((o) => o.date <= ends.cashEnd);
  const written = simulate(model, today, scheduled);
  const cash = cashSeries(model, written.flows, today, ends.cashEnd);
  return { ...ends, scheduled, near, written, cash };
}

type Step = { from: Day; free: number };
function freeSteps(cash: ReturnType<typeof cashSeries>, today: Day, viewEnd: Day): Step[] {
  const steps: Step[] = [{ from: today, free: cash.freeToday }];
  for (let d = 1; d <= viewEnd - today; d++) // today's income counts from tomorrow
    if (cash.freeAt(d) > steps.at(-1)!.free + 0.005) steps.push({ from: today + d, free: cash.freeAt(d) });
  return steps;
}

/** When spending exceeds income over the whole projection, no amount is free. */
function outlook(model: Model, p: ReturnType<typeof prepare>, today: Day) {
  let [income, spending, balance] = [0, 0, model.checking.amount];
  let belowSetAside: Day | undefined = balance < model.setAside ? today : undefined;
  let belowZero: Day | undefined = balance < 0 ? today : undefined;
  for (const f of p.written.flows) {
    if (f.date <= p.cashEnd) f.amount > 0 ? (income += f.amount) : (spending -= f.amount);
    balance = cents(balance + f.amount);
    if (balance < model.setAside) belowSetAside ??= f.date;
    if (balance < 0) belowZero ??= f.date;
  }
  return { downward: cents(spending) > cents(income), income: cents(income), spending: cents(spending), belowSetAside, belowZero };
}

function limitedBy(model: Model, p: ReturnType<typeof prepare>, today: Day) {
  if (p.cash.lowest >= model.checking.amount) return { date: iso(today), by: "your balance today" };
  const d = p.cash.low.indexOf(p.cash.lowest);
  const by = p.cash.cause[d]?.item.name ?? "your balance";
  const costs = p.written.flows.filter((f) => f.date <= today + d && f.amount < 0).sort((a, b) => a.amount - b.amount);
  const big = costs[0];
  const biggest_cost_before = big && big.item.name !== by ? { name: big.item.name, amount: -big.amount, date: iso(big.date) } : undefined;
  return { date: iso(today + d), by, biggest_cost_before };
}

/** A made-up expense of `amount` on the 1st of every month, for measuring what spending costs. */
const extraSpending = (amount: number): Item => ({
  name: "(extra spending)", kind: "expense", node: { kind: "scalar", value: null, line: 0, end: 0 }, amount, inEmergencyFund: false,
  skip: new Set(), change: new Map(), move: new Map(), apr: 0, growth: 0,
  schedule: { type: "every", unit: "month", n: 1, weekdays: [], monthDays: [1], month: 0 },
});

const monthsBetween = (from: Day, to: Day) => Math.round((to - from) / 30.44);

function project(model: Model, o: Options) {
  const { today, verbose } = o;
  const p = prepare(model, today, o.years);
  const { cash, viewEnd, written } = p;
  const warnings = [...checkFreshness(model, today), ...fileWarnings(model, today)];
  const cap = <T>(list: T[], n: number) => (verbose ? list : list.slice(0, n));

  const year = written.flows.filter((f) => f.date < addMonths(today, 12));
  const totals = model.items.map((item) => ({ item, total: cents(year.filter((f) => f.item === item).reduce((a, f) => a + Math.abs(f.amount), 0)) }));
  const sum = (income: boolean) => cents(totals.filter((t) => (t.item.kind === "income") === income).reduce((a, t) => a + t.total, 0));
  const [moneyIn, moneyOut] = [sum(true), sum(false)];
  const side = (income: boolean) =>
    totals
      .filter((t) => (t.item.kind === "income") === income && t.item.schedule && (verbose ? t.total > 0 || !ended(t.item, today) : t.total > 0))
      .sort((a, b) => b.total - a.total)
      .map((t) => ({
        name: t.item.name,
        type: t.item.schedule?.type === "once" ? "one-off" : t.item.kind,
        total: t.total,
        share_of_income_percent: moneyIn ? Math.round((100 * t.total) / moneyIn) : null,
      }));
  const [ins, outs] = [side(true), side(false)];

  const trend = outlook(model, p, today);
  const { downward } = trend;
  const dip = (day: Day | undefined) => (day === undefined || (!downward && day > p.cashEnd) ? null : iso(day));
  const shortfall = {
    below_set_aside_on: model.setAside > 0 ? dip(trend.belowSetAside) : null,
    below_zero_on: dip(trend.belowZero),
    spending_exceeds_income: downward,
    income_in_projection: trend.income,
    spending_in_projection: trend.spending,
    looked_until: iso(p.cashEnd),
    looked_for_dips_until: iso(downward ? p.farEnd : p.cashEnd),
  };
  if (shortfall.below_zero_on) warnings.unshift(`your balance is projected to go BELOW ZERO on ${shortfall.below_zero_on}.`);
  else if (shortfall.below_set_aside_on) warnings.unshift(`your balance is projected to go below your set_aside on ${shortfall.below_set_aside_on}.`);
  if (shortfall.spending_exceeds_income)
    warnings.push(`spending exceeds income through ${iso(p.cashEnd)}, so nothing is reported as free.`);

  const steps = downward ? [] : freeSteps(cash, today, viewEnd);
  const waits = steps.map((s, i) => (i + 1 < steps.length ? steps[i + 1].from - s.from : null));
  const longest = Math.max(0, ...waits.map((w) => w ?? 0));
  const freeOverTime = steps.map((s, i) => ({
    from: iso(s.from),
    free: s.free,
    gained: i ? cents(s.free - steps[i - 1].free) : null,
    wait_days: waits[i],
    note: i === waits.indexOf(longest) && steps.length > 2 ? "longest wait" : null,
  }));

  const free = downward ? null : cash.freeToday;
  const queue = model.items.filter((i) => i.balance);
  const options = free === null || free < 1 ? [] : queue.flatMap((item): Option[] => {
    const need = written.need(item, today);
    if (need < 0.01) return [];
    const put = cents(Math.min(free, need));
    const lump = simulate(model, today, p.scheduled, [{ date: today, item, amount: put }]);
    if (item.kind === "invest" && item.target === undefined) {
      const worth = cents(put * Math.pow(1 + item.growth, (viewEnd - today) / 365));
      return [{ put, toward: item.name, type: item.kind, worth, by: iso(viewEnd) }];
    }
    const [was, now] = [written.states.get(item)!, lump.states.get(item)!];
    return [{
      put,
      toward: item.name,
      type: item.kind,
      finished_on: now.finished === undefined ? null : iso(now.finished),
      brings_to: item.kind === "debt" ? null : cents(item.balance!.amount + put),
      target: item.kind === "debt" ? null : written.targets.get(item)!,
      as_written: was.finished === undefined ? null : iso(was.finished),
      months_sooner: was.finished !== undefined && now.finished !== undefined ? monthsBetween(now.finished, was.finished) : null,
      interest_saved: item.kind === "debt" && was.finished !== undefined ? cents(was.interest - now.interest) : null,
    }];
  });

  const plan = downward ? { transfers: [], sim: written } : followPriorities(model, today, p.near, viewEnd, p.cashEnd);
  // Dates come from looking further than the view when something is still unmet, up to 30 years.
  const goals = queue.filter((i) => i.kind !== "invest" || i.target !== undefined);
  const unmet = (sim: typeof written, by: Day) => goals.some((i) => (sim.states.get(i)!.finished ?? Infinity) > by);
  let dates = { sim: plan.sim, end: viewEnd };
  if (!downward && unmet(dates.sim, dates.end))
    for (const years of [5, 15, 30].filter((y) => y > o.years)) {
      const q = prepare(model, today, years);
      dates = { sim: followPriorities(model, today, q.near, q.viewEnd, q.cashEnd).sim, end: q.viewEnd };
      if (!unmet(dates.sim, dates.end)) break;
    }
  const finishDates = goals.map((item) => {
    const a = written.states.get(item)!.finished;
    const b = dates.sim.states.get(item)!.finished;
    return {
      name: item.name,
      type: item.kind,
      target: item.kind === "debt" ? null : written.targets.get(item)!,
      as_written: a === undefined ? null : iso(a),
      has_scheduled_payment: item.schedule !== undefined,
      following_priorities: !downward && b !== undefined && b <= dates.end ? iso(b) : null,
    };
  });
  // The day the last debt is gone.
  const debts = queue.filter((i) => i.kind === "debt" && !i.mortgage && i.balance!.amount > 0);
  const mortgages = queue.filter((i) => i.mortgage).map((i) => i.name);
  const lastPayoff = (states: typeof written.states, by: Day) => {
    const days = debts.map((i) => states.get(i)!.finished);
    return days.every((d) => d !== undefined && d <= by) ? iso(Math.max(...(days as Day[]))) : null;
  };
  const debtFree = debts.length
    ? { following_priorities: downward ? null : lastPayoff(dates.sim.states, dates.end), as_written: lastPayoff(written.states, p.farEnd), not_counting: mortgages.length ? mortgages : undefined }
    : undefined;

  // What each extra 100 a month of spending costs in time: add a monthly expense, replan, and
  // see how much later each date lands. A big test amount, scaled down, keeps whole-week steps
  // from distorting the answer.
  const delays = new Map<string, number>();
  let debtDelay: number | undefined;
  const before = (i: Item) => dates.sim.states.get(i)!.finished;
  const wanted = goals.filter((i) => before(i) !== undefined && before(i)! > today && before(i)! <= dates.end);
  const debtBefore = debtFree?.following_priorities ? parseDate(debtFree.following_priorities) : undefined;
  if (!downward && (wanted.length || debtBefore !== undefined && debtBefore > today)) {
    const years = Math.min(30, Math.ceil((dates.end - today) / 365) + 2);
    for (const test of [300, 100]) {
      const m = { ...model, items: [...model.items, extraSpending(test)] };
      const q = prepare(m, today, years);
      const sim = followPriorities(m, today, q.near, q.viewEnd, q.cashEnd).sim;
      const per100 = (a: Day, b: Day) => Math.max(0, ((b - a) * 100) / test);
      for (const i of wanted) {
        const after = sim.states.get(i)?.finished;
        if (after !== undefined && after <= q.viewEnd && !delays.has(i.name)) delays.set(i.name, per100(before(i)!, after));
      }
      if (debtBefore !== undefined && debtBefore > today && debtDelay === undefined) {
        const after = lastPayoff(sim.states, q.viewEnd);
        if (after !== null) debtDelay = per100(debtBefore, parseDate(after)!);
      }
      if (wanted.every((i) => delays.has(i.name))) break;
    }
  }

  // A transfer that finishes an item also cancels the payments that would have followed.
  const suggestions = plan.transfers.map((t, i) => {
    const row = { date: iso(t.date), amount: t.amount, to: t.item.name };
    const last = !plan.transfers.slice(i + 1).some((u) => u.item === t.item);
    if (!last || plan.sim.need(t.item, t.date) >= 0.01) return row;
    const removed = written.flows.filter((f) => f.item === t.item && f.date > t.date);
    return {
      ...row,
      completes: t.item.kind === "debt" ? "pays it off" : "fills it",
      removes_payments: removed.length ? { amount: -removed[0].amount, from: iso(removed[0].date), count: removed.length } : undefined,
    };
  });

  const covered = model.items.filter((i) => i.inEmergencyFund && !ended(i, today)).map((i) => i.name);
  const yearly = o.years < 2 ? [] : Array.from({ length: o.years }, (_, k) => {
    const day = addMonths(today, 12 * (k + 1)) - 1;
    const owned = (kinds: Kind[]) => cents(queue.filter((i) => kinds.includes(i.kind)).reduce((a, i) => a + written.valueAt(i, day), 0));
    return {
      by: iso(day),
      checking: cash.close[day - today],
      free: downward ? null : cash.freeAt(day - today),
      debt_owed: owned(["debt"]),
      saved: owned(["goal", "fund", "invest"]),
    };
  });

  const limit = downward ? null : limitedBy(model, p, today);

  const STEPS = 12, SUGGESTIONS = 6, BIGGEST = 5;
  const result = {
    today: iso(today),
    view_ends: iso(viewEnd),
    dates_looked_until: iso(dates.end),
    set_aside: model.setAside,
    checking: model.checking.amount,
    free_today: free,
    limited_by: limit,
    shortfall,
    free_over_time: cap(freeOverTime, STEPS),
    free_over_time_hidden: freeOverTime.length - cap(freeOverTime, STEPS).length,
    options_for_free_money: options,
    biggest_next_12_months: {
      money_in: cap(ins, BIGGEST),
      money_in_hidden: ins.length - cap(ins, BIGGEST).length,
      money_out: cap(outs, BIGGEST),
      money_out_hidden: outs.length - cap(outs, BIGGEST).length,
      total_in: moneyIn,
      total_out: moneyOut,
    },
    emergency_costs: covered.length ? [1, 3, 6, 12].map((months) => ({ months, cost: emergencyCost(model, today, months) })) : [],
    emergency_fund_items: verbose ? covered : undefined,
    finish_dates: finishDates.map((f) => ({ ...f, delay_days_per_100_a_month: delays.has(f.name) ? Math.round(delays.get(f.name)!) : null })),
    debt_free: debtFree ? { ...debtFree, delay_days_per_100_a_month: debtDelay === undefined ? null : Math.round(debtDelay) } : undefined,
    suggestions: cap(suggestions, SUGGESTIONS),
    suggestions_hidden: suggestions.length - cap(suggestions, SUGGESTIONS).length,
    yearly,
    warnings,
  };

  // files hold everything, whatever --verbose says
  const daily = Array.from({ length: viewEnd - today + 1 }, (_, d) => ({ date: iso(today + d), total: cash.low[d], free: downward ? null : cash.lowFreeAt(d) }));
  let balance = model.checking.amount;
  const ledger = written.flows.filter((f) => f.date <= viewEnd).map((f) => [iso(f.date), f.item.name, f.amount, (balance = cents(balance + f.amount))]);
  const csv = (rows: (string | number)[][]) =>
    rows.map((r) => r.map((c) => (/[",\n]/.test(String(c)) ? `"${String(c).replace(/"/g, '""')}"` : String(c))).join(",")).join("\n") + "\n";
  const artifacts = {
    "ledger.csv": csv([["date", "name", "amount", "balance"], ...ledger]),
    "suggestions.csv": csv([["date", "amount", "toward"], ...suggestions.map((t) => [t.date, t.amount, t.to])]),
    "chart.html": chart(daily, model.setAside),
  };
  return { result, artifacts };
}

function explain(model: Model, o: Options, name?: string) {
  const { today, verbose } = o;
  const p = prepare(model, today, o.years);
  const warnings = [...checkFreshness(model, today), ...fileWarnings(model, today)];
  if (name === undefined) {
    const trend = outlook(model, p, today);
    const runsOut = trend.belowZero ?? trend.belowSetAside;
    const limit = !trend.downward
      ? limitedBy(model, p, today)
      : runsOut === undefined
        ? { date: iso(today), by: "your balance today" }
        : { date: iso(runsOut), by: p.written.flows.find((f) => f.date === runsOut && f.amount < 0)?.item.name ?? "your balance today" };
    let balance = model.checking.amount;
    const until = parseDate(limit.date)!;
    const path = (limit.by === "your balance today" ? [] : p.written.flows.filter((f) => f.date <= until))
      .map((f) => ({ date: iso(f.date), name: f.item.name, amount: f.amount, balance: (balance = cents(balance + f.amount)) }));
    const target = trend.downward ? (trend.belowZero !== undefined ? 0 : model.setAside) : null;
    const lowestAt = path.findIndex((r) => (target === null ? r.balance === p.cash.lowest : r.balance < target));
    const upTo = lowestAt < 0 ? path : path.slice(0, lowestAt + 1);
    return {
      free_today: trend.downward ? null : p.cash.freeToday,
      spending_exceeds_income: trend.downward,
      checking: model.checking.amount,
      lowest_balance: trend.downward ? (upTo.at(-1)?.balance ?? model.checking.amount) : Math.min(p.cash.lowest, model.checking.amount),
      set_aside: model.setAside,
      limited_by: limit,
      path: verbose ? upTo : upTo.slice(-10),
      path_hidden: verbose ? 0 : Math.max(0, upTo.length - 10),
      warnings,
    };
  }
  const item = findItem(model, name);
  const rows = p.written.flows.filter((f) => f.item === item);
  const year = rows.filter((f) => f.date < addMonths(today, 12));
  const shown = rows.filter((f) => f.date <= p.viewEnd);
  return {
    name: item.name,
    type: item.kind,
    priority: item.balance ? model.items.filter((i) => i.balance).indexOf(item) + 1 : null,
    in_emergency_fund: item.inEmergencyFund,
    next_12_months: cents(year.reduce((a, f) => a + Math.abs(f.amount), 0)),
    upcoming: (verbose ? shown : shown.slice(0, 8)).map((f) => ({ date: iso(f.date), amount: f.amount })),
    warnings,
  };
}

function findItem(model: Model, name: string): Item {
  const item = model.items.find((i) => i.name.toLowerCase() === name.toLowerCase());
  if (item) return item;
  const near = model.items.find((i) => distance(i.name.toLowerCase(), name.toLowerCase()) <= 3);
  return fail(undefined, `nothing is named "${name}"`, `${near ? `Did you mean "${near.name}"? ` : ""}Names: ${model.items.map((i) => i.name).join(", ")}.`);
}

// ───────────────────────────── rendering ─────────────────────────────

function money(n: number): string {
  const v = cents(n);
  return v.toLocaleString("en-US", { minimumFractionDigits: Number.isInteger(v) ? 0 : 2, maximumFractionDigits: 2 });
}
const signed = (n: number) => (n > 0 ? "+" : "") + money(n);

/** Lays out rows in columns; `right` marks columns holding numbers. */
function table(rows: string[][], right: number[] = [], indent = "  "): string[] {
  if (!rows.length) return [];
  const widths = rows[0].map((_, c) => Math.max(...rows.map((r) => r[c].length)));
  return rows.map((r) => (indent + r.map((cell, c) => (right.includes(c) ? cell.padStart(widths[c]) : cell.padEnd(widths[c]))).join("   ")).trimEnd());
}
const section = (title: string, body: string[]) => (body.length ? ["", "", title, "", ...body] : []);
const moreLine = (n: number, what: string) => (n > 0 ? ["", `  … ${plural(n, `more ${what}`)} (--verbose shows all)`] : []);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** A length of time the way people say it: "19 days", "1 month 15 days", "2 years 3 months". */
function span(from: Day, to: Day): string {
  let months = 0;
  while (addMonths(from, months + 1) <= to) months++;
  const [years, rest, days] = [Math.floor(months / 12), months % 12, to - addMonths(from, months)];
  // "1 month 30 days" reads as nearly two months, so say it in days
  if (months && !years && days >= 28) return plural(to - from, "day");
  const parts: [number, string][] = years ? [[years, "year"], [rest, "month"]] : [[rest, "month"], [days, "day"]];
  return parts.filter(([n]) => n > 0).map(([n, word]) => plural(n, word)).join(" ") || "0 days";
}
/** How far a date is from today: "today", "in 1 month 2 days". Empty for the past. */
function fromToday(today: string, date: string): string {
  const [from, to] = [parseDate(today)!, parseDate(date)!];
  return to < from ? "" : to === from ? "today" : `in ${span(from, to)}`;
}
/** A date with its distance from today. */
function dated(today: string, date: string): string {
  const away = fromToday(today, date);
  return away ? `${niceISO(date)} (${away})` : niceISO(date);
}

function renderProject(file: string, r: ReturnType<typeof project>["result"], files: Record<string, string>): string {
  const out = [`${file} · today is ${niceISO(r.today)}`, "", ""];
  const s = r.shortfall;
  const when = (date: string) => dated(r.today, date);
  if (r.free_today === null) {
    out.push(`  NOTHING IS FREE       spending exceeds income`);
    out.push(`  Through ${niceISO(s.looked_until)}: ${money(s.spending_in_projection)} out, ${money(s.income_in_projection)} in`);
  } else out.push(`  FREE TODAY            ${money(r.free_today)}${r.free_today < 0 ? `   (you are ${money(-r.free_today)} short)` : ""}`);
  if (r.limited_by) {
    const big = "biggest_cost_before" in r.limited_by ? r.limited_by.biggest_cost_before : undefined;
    out.push(`  Limited by ${r.limited_by.by}${r.limited_by.by === "your balance today" ? "" : ` on ${when(r.limited_by.date)}`}`);
    if (big) out.push(`  Biggest cost before then: ${big.name}, ${money(big.amount)} on ${when(big.date)}`);
  }
  out.push(`  Checking ${money(r.checking)}, set aside ${money(r.set_aside)}`);
  if (s.below_set_aside_on || s.below_zero_on || r.free_today === null) out.push("");
  if (s.below_set_aside_on) out.push(`  !! Balance dips into your set aside on ${when(s.below_set_aside_on)}`);
  if (s.below_zero_on) out.push(`  !! Balance goes BELOW ZERO on ${when(s.below_zero_on)}`);
  else if (r.free_today === null) out.push(`  Balance stays above zero through ${niceISO(s.looked_for_dips_until)}`);
  const lastWait = r.free_over_time_hidden ? "" : `none before ${niceISO(r.view_ends)}`;
  out.push(
    ...section("WHEN MORE MONEY FREES UP   (if nothing extra is spent or moved)", r.free_today === null ? [] : [
      ...table(
        [
          ["From", "", "Free", "Gained", "Next increase after", ""],
          ...r.free_over_time.map((row, i) => [
            i === 0 ? "Today" : niceISO(row.from),
            i === 0 ? "" : fromToday(r.today, row.from),
            money(row.free),
            row.gained === null ? "" : signed(row.gained),
            row.wait_days === null ? lastWait : span(parseDate(row.from)!, parseDate(row.from)! + row.wait_days),
            row.note ? `← ${row.note}` : "",
          ]),
        ],
        [2, 3],
      ),
      ...moreLine(r.free_over_time_hidden, "step"),
    ]),
  );

  const today = r.today;
  const options = r.options_for_free_money.flatMap((o) => {
    const lines = ["", `  Put ${money(o.put)} toward ${o.toward}`];
    if (o.worth !== undefined) lines.push(`      Worth ${money(o.worth!)} by ${niceISO(o.by!)}`);
    else {
      const verb = o.type === "debt" ? "Paid off" : "Finished";
      if (o.finished_on === null)
        lines.push(o.type === "debt" ? "      Not paid off within 30 years" : `      Brings it to ${money(o.brings_to!)} of ${money(o.target!)}`);
      else
        lines.push(
          `      ${verb} ${o.finished_on === today ? "today" : when(o.finished_on!)}` +
            (o.as_written === null
              ? " (nothing else is scheduled to)"
              : o.months_sooner! > 0 ? `, ${span(parseDate(o.finished_on!)!, parseDate(o.as_written!)!)} sooner` : ", less than a month sooner"),
        );
      if (o.interest_saved! > 0) lines.push(`      Saves ${money(o.interest_saved!)} in interest`);
    }
    return lines;
  });
  out.push(...section("WHAT COULD YOU DO WITH YOUR FREE MONEY?   (alternatives: pick one)", options.slice(1)));

  const b = r.biggest_next_12_months;
  const flows = (rows: typeof b.money_in, hidden: number) => [
    ...table(
      rows.map((x) => ["  " + x.name, x.type === "income" || x.type === "expense" ? "" : x.type, money(x.total), x.share_of_income_percent === null ? "" : `${x.share_of_income_percent}%`]),
      [2, 3],
    ),
    ...(hidden ? [`      … ${hidden} more (--verbose shows all)`] : []),
  ];
  out.push(
    ...section("BIGGEST ITEMS, NEXT 12 MONTHS   (% = share of income)", [
      `  Money in   ${money(b.total_in)}`,
      ...flows(b.money_in, b.money_in_hidden),
      "",
      `  Money out   ${money(b.total_out)}${b.total_in ? `   (${Math.round((100 * b.total_out) / b.total_in)}% of income)` : ""}`,
      ...flows(b.money_out, b.money_out_hidden),
    ]),
  );

  out.push(
    ...section("EMERGENCY FUND: WHAT IT WOULD COVER   (items marked in_emergency_fund only)", [
      ...table(r.emergency_costs.map((e) => [plural(e.months, "month"), money(e.cost)]), [1]),
      ...(r.emergency_fund_items ? ["", `  Counted: ${r.emergency_fund_items.join(", ")}`] : []),
    ].slice(r.emergency_costs.length ? 0 : 2)),
  );

  const beyond = `after ${niceISO(r.dates_looked_until)}`;
  const costs = r.finish_dates.some((f) => f.delay_days_per_100_a_month !== null);
  const later = (days: number | null) => (days === null ? "-" : days < 4 ? "under a week later" : `${days <= 84 ? plural(Math.round(days / 7), "week") : `${(days / 30.44).toFixed(1)} months`} later`);
  out.push(
    ...section(
      "FINISH DATES",
      r.finish_dates.length
        ? [...table([
            ["", "As written", ...(r.free_today === null ? [] : ["Following priorities", ...(costs ? ["Each extra 100/month of spending"] : [])])],
            ...r.finish_dates.map((f) => [
              f.name,
              f.as_written !== null ? when(f.as_written) : f.has_scheduled_payment ? "never" : "nothing scheduled",
              ...(r.free_today === null ? [] : [f.following_priorities === null ? beyond : when(f.following_priorities), ...(costs ? [later(f.delay_days_per_100_a_month)] : [])]),
            ]),
          ]),
          ...(r.free_today === null ? [] : ["", "  As written: only scheduled payments. Following priorities: also acting on the suggestions below."]),
        ]
        : [],
    ),
  );

  const free = r.free_today === null ? undefined : r.debt_free;
  const debtFreeLines = !free
    ? []
    : [
        `  ★ DEBT-FREE DAY${free.not_counting ? ` (not counting ${free.not_counting.join(", ")})` : ""}: ${free.following_priorities === null ? `after ${niceISO(r.dates_looked_until)}` : when(free.following_priorities)}`,
        free.as_written === null
          ? "    Never, with only scheduled payments"
          : free.as_written === free.following_priorities
            ? "    The same day with only scheduled payments"
            : `    With only scheduled payments: ${when(free.as_written)}`,
        ...(free.delay_days_per_100_a_month === null ? [] : [`    Each extra 100 a month of spending makes it ${later(free.delay_days_per_100_a_month)}`]),
        ...(r.suggestions.length ? [""] : []),
      ];
  const debtNames = new Set(r.finish_dates.filter((f) => f.type === "debt" && !free?.not_counting?.includes(f.name)).map((f) => f.name));
  const lastDebtRow = r.suggestions.findLast((t) => "completes" in t && debtNames.has(t.to) && t.date === free?.following_priorities);
  out.push(
    ...section("SUGGESTIONS: WHERE TO PUT FREE MONEY, AND WHEN", [
      ...debtFreeLines,
      ...table(
        r.suggestions.map((t) => {
          const gone = "removes_payments" in t ? t.removes_payments : undefined;
          const removes = gone ? `; removes the ${money(gone.amount)} payment${gone.count > 1 ? "s from" : " on"} ${niceISO(gone.from)}` : "";
          const width = Math.max(...r.suggestions.map((s) => money(s.amount).length));
          const note = "completes" in t ? `(${t.completes}${removes})` : "";
          return [niceISO(t.date), fromToday(r.today, t.date), `put ${money(t.amount).padStart(width)} toward ${t.to}`, t === lastDebtRow ? `${note}  ★ debt free` : note];
        }),
      ),
      ...moreLine(r.suggestions_hidden, "suggestion"),
      ...(r.suggestions.length ? ["", "  Nothing has been moved. If you do one, update checking and that item's balance."] : []),
    ]),
  );

  out.push(
    ...section(
      "YEAR BY YEAR, AS WRITTEN   (today's dollars, if returns are after inflation)",
      r.yearly.length
        ? table(
            [["By", "", "Checking", "Free", "Debt owed", "Saved"], ...r.yearly.map((y) => [niceISO(y.by), `in ${span(parseDate(r.today)!, parseDate(y.by)! + 1)}`, money(y.checking), y.free === null ? "-" : money(y.free), money(y.debt_owed), money(y.saved)])],
            [2, 3, 4, 5],
          )
        : [],
    ),
  );

  out.push(...section("MORE DETAIL", table([["Chart", files["chart.html"]], ["Every transaction", files["ledger.csv"]], ...(r.suggestions.length ? [["Suggestions", files["suggestions.csv"]]] : [])])));
  return out.join("\n") + "\n";
}

type Explained = ReturnType<typeof explain>;
function renderExplain(result: Explained, today: string): string {
  if (result.path) {
    const r = result as Extract<Explained, { path: unknown[] }>;
    const head = r.free_today === null
      ? ["  NOTHING IS FREE: spending exceeds income"]
      : [`  FREE TODAY   ${money(r.free_today)}`, `  = lowest upcoming balance ${money(r.lowest_balance)} - set aside ${money(r.set_aside)}`];
    if (!r.path.length) return [...head, r.free_today === null ? "" : "  Your balance today is the lowest point.", ""].join("\n");
    return [
      ...head,
      ...section(`HOW YOUR BALANCE GETS FROM ${money(r.checking)} TO ${r.free_today === null ? money(r.lowest_balance) : "ITS LOWEST"} ON ${niceISO(r.limited_by.date)}, ${fromToday(today, r.limited_by.date).toUpperCase()}`, [
        ...(r.path_hidden ? [`  … ${r.path_hidden} earlier (--verbose shows all)`] : []),
        ...table(r.path.map((t) => [niceISO(t.date), fromToday(today, t.date), t.name, signed(t.amount), money(t.balance)]), [3, 4]),
        "",
        "  On any one day, money out is counted before money in.",
      ]),
    ].join("\n") + "\n";
  }
  const r = result as Extract<Explained, { upcoming: unknown[] }>;
  return [
    `${r.name} (${r.type}${r.priority ? `, priority ${r.priority}` : ""}${r.in_emergency_fund ? ", in emergency fund" : ""})`,
    `  ${money(r.next_12_months)} over the next 12 months`,
    ...section("UPCOMING", r.upcoming.length ? table(r.upcoming.map((u) => [niceISO(u.date), fromToday(today, u.date), signed(u.amount)]), [2]) : ["  nothing scheduled"]),
  ].join("\n") + "\n";
}

type EditResult = {
  action: string;
  file: string;
  name: string;
  from?: string;
  to?: string;
  date?: string;
  free_today_before: number | null;
  free_today_after: number | null;
  warnings: string[];
};
function renderEdit(r: EditResult, today: string): string {
  const what = r.action === "move" ? `Moved ${r.name} from ${niceISO(r.from!)} to ${dated(today, r.to!)}` : `Skipped ${r.name} on ${dated(today, r.date!)}`;
  const free = r.free_today_before === null || r.free_today_after === null ? "" : `\n  FREE TODAY   ${money(r.free_today_before)} → ${money(r.free_today_after)}`;
  return `${what} in ${r.file}${free}\n`;
}

export function toYaml(value: unknown, indent = ""): string {
  const scalar = (v: unknown) => {
    if (v === null) return "null";
    if (typeof v !== "string") return String(v);
    return /^[A-Za-z][A-Za-z0-9 _./()'-]*$/.test(v) && !/^(true|false|null|yes|no|on|off)$/i.test(v) && !v.endsWith(" ") ? v : JSON.stringify(v);
  };
  const entries = (v: object) => Object.entries(v).filter(([, x]) => x !== undefined);
  const nested = (v: unknown) => v !== null && typeof v === "object" && (Array.isArray(v) ? v.length > 0 : entries(v).length > 0);
  const empty = (v: unknown) => (Array.isArray(v) ? "[]" : v !== null && typeof v === "object" ? "{}" : scalar(v));
  if (!nested(value)) return `${indent}${empty(value)}\n`;
  if (Array.isArray(value))
    return value.map((v) => (nested(v) ? `${indent}- ${toYaml(v, indent + "  ").trimStart()}` : `${indent}- ${empty(v)}\n`)).join("");
  return entries(value as object)
    .map(([k, v]) => (nested(v) ? `${indent}${scalar(k)}:\n${toYaml(v, indent + "  ")}` : `${indent}${scalar(k)}: ${empty(v)}\n`))
    .join("");
}

function chart(daily: { date: string; total: number; free: number | null }[], setAside: number): string {
  const W = 1000, H = 420, PAD = 70;
  const showFree = daily[0].free !== null;
  const values = daily.flatMap((d) => [d.total, d.free === null ? 0 : d.free + setAside]).concat(0, setAside);
  const [lo, hi] = [Math.min(...values), Math.max(...values, 1)];
  const x = (i: number) => PAD + (i / Math.max(1, daily.length - 1)) * (W - PAD - 10);
  const y = (v: number) => 10 + (1 - (v - lo) / (hi - lo || 1)) * (H - 50);
  const path = (pick: (d: (typeof daily)[number]) => number) =>
    daily.map((d, i) => (i ? `H${x(i).toFixed(1)}V${y(pick(d)).toFixed(1)}` : `M${x(0)} ${y(pick(d)).toFixed(1)}`)).join("");
  const ticks = [0, 1, 2, 3, 4].map((i) => lo + ((hi - lo) * i) / 4);
  const dates = [0, 1, 2, 3, 4].map((i) => Math.round(((daily.length - 1) * i) / 4));
  const data = JSON.stringify(daily.map((d) => [d.date, d.total, d.free])).replace(/</g, "\\u003c");
  return `<!doctype html>
<meta charset="utf-8"><title>Money forecast</title>
<style>body{font:14px system-ui,sans-serif;margin:24px;max-width:1000px}svg{width:100%;height:auto}text{font-size:12px;fill:#666}
path{fill:none;stroke-width:2}#tip{min-height:1.5em;font-weight:600}</style>
<h2>Money forecast</h2>
<p>Lowest point of each day.</p>
<p><span style="color:#466ce0">■ Total balance</span> &nbsp; ${showFree ? '<span style="color:#2d8652">■ Free + set aside</span> &nbsp; ' : ""}<span style="color:#b8912f">┄ Set aside</span></p>
<div id="tip">Hover over the chart</div>
<svg viewBox="0 0 ${W} ${H}">
${ticks.map((t) => `<line x1="${PAD}" x2="${W - 10}" y1="${y(t)}" y2="${y(t)}" stroke="#eee"/><text x="${PAD - 6}" y="${y(t) + 4}" text-anchor="end">${money(Math.round(t))}</text>`).join("\n")}
${dates.map((i, k) => `<text x="${x(i)}" y="${H - 15}" text-anchor="${k === 0 ? "start" : k === dates.length - 1 ? "end" : "middle"}">${daily[i].date}</text>`).join("\n")}
<line x1="${PAD}" x2="${W - 10}" y1="${y(setAside)}" y2="${y(setAside)}" stroke="#b8912f" stroke-dasharray="4"/>
<path stroke="#466ce0" d="${path((d) => d.total)}"/>
${showFree ? `<path stroke="#2d8652" d="${path((d) => d.free! + setAside)}"/>` : ""}
<line id="rule" y1="10" y2="${H - 40}" stroke="#999" visibility="hidden"/>
</svg>
<script>
const data=${data},svg=document.querySelector("svg"),rule=document.getElementById("rule"),tip=document.getElementById("tip");
const n=v=>v.toLocaleString("en-US",{maximumFractionDigits:2});
svg.addEventListener("mousemove",e=>{const b=svg.getBoundingClientRect(),px=(e.clientX-b.left)/b.width*${W};
const i=Math.max(0,Math.min(data.length-1,Math.round((px-${PAD})/${W - PAD - 10}*(data.length-1))));
const lx=${PAD}+i/Math.max(1,data.length-1)*${W - PAD - 10};rule.setAttribute("x1",lx);rule.setAttribute("x2",lx);rule.setAttribute("visibility","visible");
tip.textContent=data[i][0]+" · total "+n(data[i][1])+(data[i][2]===null?"":" · free "+n(data[i][2]));});
</script>
`;
}

// ────────────────────────────── editing ──────────────────────────────
// `move` and `skip` rewrite only the lines they need to, keeping comments.

const flowText = (node: Node): string => {
  if (node.kind === "scalar") {
    const v = node.value ?? "null";
    return /[,{}[\]#]|:\s|^["'&*!|>%@`]|^\s|\s$/.test(v) ? JSON.stringify(v) : v;
  }
  if (node.kind === "list") return `[${node.items.map(flowText).join(", ")}]`;
  if (!node.entries.length) return "{}";
  return `{ ${node.entries.map((e) => `${flowText({ kind: "scalar", value: e.key, line: 0, end: 0 })}: ${flowText(e.node)}`).join(", ")} }`;
};

type Pairs = [string, string][];
/** Sets `skip`/`move`/`change` on one rule to the given pairs (skip uses only the keys). */
function setException(source: string, ruleName: string, key: "skip" | "move" | "change", pairs: Pairs): string {
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = source.split(/\r?\n/);
  const item = findItem(loadModel(source), ruleName);
  const rule = item.node as Extract<Node, { kind: "map" }>;
  const scalar = (value: string, line = 0): Node => ({ kind: "scalar", value, line, end: line });
  const value: Node =
    key === "skip"
      ? { kind: "list", items: pairs.map(([k]) => scalar(k)), flow: true, line: 0, end: 0 }
      : { kind: "map", entries: pairs.map(([k, v]) => ({ key: k, line: 0, column: 0, node: scalar(v) })), flow: true, line: 0, end: 0 };
  const existing = rule.entries.find((e) => e.key === key);

  if (rule.flow) {
    const entries = rule.entries.filter((e) => e.key !== key);
    if (pairs.length) entries.push({ key, line: 0, column: 0, node: value });
    const [code, comment] = splitComment(lines[rule.line - 1]);
    lines[rule.line - 1] = code.slice(0, code.indexOf("{")) + flowText({ ...rule, entries }) + (comment ? `  ${comment}` : "");
  } else if (existing) {
    const old = existing.node;
    const comment = splitComment(lines[existing.line - 1])[1];
    if (old.kind !== "scalar" && !old.flow && pairs.length) {
      // block form: touch only the lines that differ
      const have: [string, number][] =
        old.kind === "map" ? old.entries.map((e) => [e.key, e.line]) : old.items.map((n) => [n.kind === "scalar" ? n.value! : "", n.line]);
      const indent = /^\s*/.exec(lines[have[0][1] - 1])![0];
      const render = (k: string, v: string) => (key === "skip" ? `${indent}- ${k}` : `${indent}${k}: ${v}`);
      const added = pairs.filter(([k]) => !have.some(([h]) => h === k)).map(([k, v]) => render(k, v));
      lines.splice(old.end, 0, ...added);
      for (const [k, line] of [...have].reverse()) {
        const next = pairs.find(([p]) => p === k);
        const [code, note] = splitComment(lines[line - 1]);
        if (!next) lines.splice(line - 1, 1);
        else if (key !== "skip" && !code.endsWith(`: ${next[1]}`)) lines[line - 1] = render(...next) + (note ? `  ${note}` : "");
      }
    } else {
      const head = lines[existing.line - 1].slice(0, existing.column);
      const replacement = pairs.length ? [`${head}${key}: ${flowText(value)}${comment ? `  ${comment}` : ""}`] : [];
      lines.splice(existing.line - 1, old.end - existing.line + 1, ...replacement);
    }
  } else if (pairs.length) {
    const column = rule.entries.at(-1)!.column;
    lines.splice(rule.end, 0, `${" ".repeat(column)}${key}: ${flowText(value)}`);
  }
  return lines.join(eol);
}

function edit(source: string, action: "move" | "skip", today: Day, name: string, dateText: string, toText?: string) {
  const model = loadModel(source);
  const item = findItem(model, name);
  const need = (s: string | undefined, what: string) => parseDate(s ?? "") ?? fail(undefined, `${what} should be a date like 2027-01-31, not "${s ?? ""}"`);
  const day = need(dateText, "the date");
  const found = occurrences(item, day, day)[0];
  if (!found) {
    const moved = item.move.get(day);
    const near = occurrences(item, Math.max(model.checking.asOf, day - 120), day + 120)
      .sort((a, b) => Math.abs(a.date - day) - Math.abs(b.date - day))
      .slice(0, 4)
      .sort((a, b) => a.date - b.date);
    fail(
      undefined,
      `${item.name} has nothing on ${dateText}`,
      moved !== undefined ? `It was moved to ${iso(moved)}; use that date.` : near.length ? `Nearby dates: ${near.map((o) => iso(o.date)).join(", ")}.` : "Nothing is scheduled within 4 months of that date.",
    );
  }
  const { orig } = found!;
  const moves = new Map(item.move);
  const pairs = (m: Map<Day, Day | number>): Pairs => [...m].map(([k, v]) => [iso(k), typeof v === "number" && m === moves ? iso(v) : String(v)]);
  let next = source;
  if (action === "move") {
    const to = need(toText, "the new date");
    if (to < model.checking.asOf) fail(undefined, `${toText} is before the checking balance date (${iso(model.checking.asOf)})`, "Move it to that date or later.");
    if (to === orig) moves.delete(orig);
    else moves.set(orig, to);
    next = setException(next, item.name, "move", pairs(moves));
  } else {
    // skip and move/change on the same date is an error, so drop those first
    if (moves.delete(orig)) next = setException(next, item.name, "move", pairs(moves));
    const changes = new Map(item.change);
    if (changes.delete(orig)) next = setException(next, item.name, "change", pairs(changes));
    next = setException(next, item.name, "skip", [...item.skip, orig].sort((a, b) => a - b).map((d) => [iso(d), ""]));
  }
  loadModel(next); // never write a file we cannot read back
  const freeToday = (m: Model): number | null => {
    try {
      checkFreshness(m, today);
      const p = prepare(m, today, 2);
      return outlook(m, p, today).downward ? null : p.cash.freeToday;
    } catch (e) {
      if (e instanceof FileError) return null;
      throw e;
    }
  };
  const before = freeToday(model);
  const after = freeToday(loadModel(next));
  return { next, item: item.name, before, after };
}

// ──────────────────────────── command line ────────────────────────────

const HELP = `money-forecaster: how much of your checking balance is free to spend? Offline, from a YAML file.

Usage: money-forecaster <command> [options]

Commands:
  project                        Free money now and later, biggest items, finish dates,
                                 suggestions; writes chart and CSV files
  explain [name]                 What limits free money today, or one item's upcoming dates
  move <name> <date> <new-date>  Reschedule one occurrence (edits the file)
  skip <name> <date>             Drop one occurrence (edits the file)

Options:
  -f, --file <path>   State file (default: money-forecaster.yaml). Copy it to try a what-if.
  --format <fmt>      text (default), yaml or json
  --verbose           Show every step, item and suggestion instead of the first few
  --years <n>         project, explain: look n years ahead (default 1)
  --today <date>      Pretend today is this date (YYYY-MM-DD)
  -h, --help          This help

Words used:
  free       Money in checking that no upcoming expense needs, after your set_aside.
             When spending exceeds income, nothing is reported as free.
  set_aside  The balance you never want checking to drop below.
  as of D    A balance at the start of D, BEFORE anything scheduled on D.
  same day   Money out is counted before money in.
  as written Only scheduled payments happen.
  following priorities
             Also sending free money down the priorities list, each time more frees up.
             Those moves are only suggestions. Today's leave out income due today.
  each extra 100/month
             How much later a date lands if you spend 100 more a month. Scale it for
             other amounts: a 15 a month subscription costs about a seventh as much.

File format (amounts are positive; every balance carries its date):

  checking: 4200.00 as of 2026-12-13
  set_aside: 1000
  income:
    Paycheck: { amount: 2400, every: "month on 1, 15" }
  expenses:
    Rent: { amount: 1500, every: month on 1, in_emergency_fund: true }
    Tuition:
      on: { 2027-01-15: 3800 }           # one-off dates
  priorities:                            # spare money fills these from the top
    - fund: Emergency                    # months (of in_emergency_fund costs) or target
      months: 3
      saved: 1000.00 as of 2026-12-13
    - debt: Car loan                     # pay + every IS the expense; don't repeat it
      balance: 4000.00 as of 2026-12-13
      apr: 8%
      pay: 250
      every: month on 25                 # mortgage: true leaves it out of debt-free day
    - goal: Vacation                     # save + every optional
      target: 2000
      saved: 500.00 as of 2026-12-13
    - invest: Retirement                 # takes the rest, unless it has a target
      saved: 12000.00 as of 2026-12-13
      return: 4%                         # after inflation
      target: 200000                     # optional: stop here, and see the date it is met

  every:   week on fri | week on mon, thu | 2 weeks from <date> | month on 1, 15 |
           month on last | 3 months from <date> | year on 04-15 | 2 years from <date>
           "from <date>" is any real occurrence. Days past month end mean the last day.
  extras:  until: <date>    times: <n> (needs from)    in_emergency_fund: true
           skip: [<date>]   change: { <date>: <amount> }   move: { <date>: <new date> }
           skip/change/move affect that ONE occurrence, named by the date the
           schedule produces.
           The move and skip commands take the date it currently happens on.
           Weekends and holidays are not adjusted; use move.

A lasting change (new rent, a raise) ends one rule and starts another, each with
its own name. Carry any skip, change or move dated on or after the switch to the new one.

  Rent: { amount: 1500, every: month on 1, until: 2027-01-31 }
  Rent from Feb 2027: { amount: 1800, every: month on 1 from 2027-02-01 }

project writes chart.html, ledger.csv and suggestions.csv to .money-forecaster/<file name>/
beside the file, so each copy keeps its own.
`;

export function run(argv: string[], cwd: string): { code: number; stdout: string; stderr: string } {
  let stdout = "";
  let stderr = "";
  let format = "text";
  const done = (code: number) => ({ code, stdout, stderr });
  let file = "money-forecaster.yaml";
  try {
    const args: string[] = [];
    let today: Day | undefined;
    let years: number | undefined;
    let verbose = false;
    const usage = (message: string) => {
      stderr += `error: ${message}\nRun with --help for usage.\n`;
      return done(2);
    };
    for (let i = 0; i < argv.length; i++) {
      const [flag, inline] = argv[i].startsWith("--") ? (argv[i].split(/=(.*)/s) as [string, string?]) : [argv[i], undefined];
      const value = () => inline ?? argv[++i];
      if (flag === "-h" || flag === "--help") {
        stdout += HELP;
        return done(0);
      } else if (flag === "-f" || flag === "--file") {
        file = value();
        if (!file) return usage(`${flag} needs a path`);
      } else if (flag === "--format") {
        format = value() ?? "";
        if (!["text", "yaml", "json"].includes(format)) return usage(`--format must be text, yaml or json, not "${format}"`);
      } else if (flag === "--today") {
        const raw = value() ?? "";
        today = parseDate(raw);
        if (today === undefined) return usage(`--today needs a date like 2027-01-31, not "${raw}"`);
      } else if (flag === "--years") {
        const raw = value() ?? "";
        years = Number(raw);
        if (!Number.isInteger(years) || years < 1 || years > 60) return usage(`--years must be a whole number from 1 to 60, not "${raw}"`);
      } else if (flag === "--verbose") verbose = true;
      else if (flag.startsWith("-")) return usage(`unknown option "${flag}"`);
      else args.push(argv[i]);
    }
    const [command, ...rest] = args;
    if (!command) {
      stdout += HELP;
      return done(0);
    }
    const arity: Record<string, [number, number]> = { project: [0, 0], explain: [0, 1], move: [3, 3], skip: [2, 2] };
    if (!arity[command]) return usage(`unknown command "${command}" (commands: ${Object.keys(arity).join(", ")})`);
    if (rest.length < arity[command][0] || rest.length > arity[command][1])
      return usage(`wrong number of arguments for "${command}"${command === "move" || command === "skip" ? " (quote names that contain spaces)" : ""}`);
    if (years !== undefined && command !== "project" && command !== "explain") return usage("--years only works with project and explain");
    if (today === undefined) {
      const now = new Date();
      today = fromYMD(now.getFullYear(), now.getMonth() + 1, now.getDate());
    }
    const path = resolve(cwd, file);
    if (!existsSync(path)) fail(undefined, `there is no file at ${file}`, "Create it (see --help for the format) or point at another with -f.");
    const source = readFileSync(path, "utf8");
    const options: Options = { today, years: years ?? 1, verbose };
    const emit = (result: { warnings?: string[] }, text: () => string) => {
      for (const w of result.warnings ?? []) stderr += `warning: ${w}\n`;
      stdout += format === "json" ? JSON.stringify(result, null, 2) + "\n" : format === "yaml" ? toYaml(result) : text();
    };

    if (command === "project") {
      const { result, artifacts } = project(loadModel(source), options);
      const dir = join(dirname(path), ".money-forecaster", basename(path).replace(/\.ya?ml$/i, ""));
      mkdirSync(dir, { recursive: true });
      const files: Record<string, string> = {};
      for (const [name, content] of Object.entries(artifacts)) {
        writeFileSync(join(dir, name), content);
        files[name] = relative(cwd, join(dir, name));
      }
      const full = { file, ...result, files: { chart: files["chart.html"], ledger: files["ledger.csv"], suggestions: files["suggestions.csv"] } };
      emit(full, () => renderProject(file, result, files));
    } else if (command === "explain") {
      const result = explain(loadModel(source), options, rest[0]);
      emit(result, () => renderExplain(result, iso(today)));
    } else {
      const [name, date, to] = rest;
      const change = edit(source, command as "move" | "skip", today, name, date, to);
      const temporary = `${path}.tmp`;
      writeFileSync(temporary, change.next);
      renameSync(temporary, path);
      const result = {
        action: command,
        file,
        name: change.item,
        ...(command === "move" ? { from: date, to } : { date }),
        free_today_before: change.before,
        free_today_after: change.after,
        warnings: change.after === null ? ["the file is edited, but has stale balances, so free money was not computed. Run `project`."] : [],
      };
      emit(result, () => renderEdit(result, iso(today)));
    }
    return done(0);
  } catch (error) {
    if (!(error instanceof FileError)) throw error;
    if (format === "text") {
      for (const p of error.problems) {
        stderr += `error: ${file}${p.line ? `:${p.line}` : ""}: ${p.problem}\n`;
        if (p.how_to_fix) stderr += `  fix: ${p.how_to_fix}\n`;
      }
    } else {
      const body = { errors: error.problems.map((p) => ({ file, ...p })) };
      stderr += format === "json" ? JSON.stringify(body, null, 2) + "\n" : toYaml(body);
    }
    return done(1);
  }
}

if ((import.meta as { main?: boolean }).main) {
  const { code, stdout, stderr } = run(process.argv.slice(2), process.cwd());
  process.stderr.write(stderr);
  process.stdout.write(stdout);
  process.exitCode = code;
}
