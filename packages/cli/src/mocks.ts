import { MAX_MOCK_RULES, validateRule, type MockBook, type MockDraft, type MockOp, type MockRule } from '@capybara-devtools/protocol';

/** Apps whose rules are kept, the one changed longest ago forgotten first. */
const MAX_APPS = 50;

/** The mock rules of every app, by `perfAppKey`: a reload starts a new session, and its rules go on. */
export interface Mocks {
  /** Applies what a viewer asked and returns the rule it set; throws with why it cannot. */
  apply(app: string, op: MockOp): MockRule | undefined;
  /** Gives the app the rules of files once, when it is first seen: those someone took away since stay away. */
  seed(app: string, name: string): void;
  /** The apps that had theirs. */
  seeded(): string[];
  /** A request the rule answered: one with `times` turns itself off after the last. */
  used(app: string, ruleId: string): void;
  of(app: string): MockBook;
  /** Those with rules, as `init` and a handover carry them. */
  all(): Record<string, MockBook>;
}

/** Rules to start an app with, as `--mocks` reads them from a file; `app` is its name, and any app when missing. */
export interface MockSeed {
  app?: string;
  rules: MockDraft[];
}

export function createMocks(
  onChange: (app: string, book: MockBook) => void,
  { initial = {}, seeds = [], seeded: before = [] }: { initial?: Record<string, MockBook>; seeds?: readonly MockSeed[]; seeded?: readonly string[] } = {},
): Mocks {
  const books = new Map<string, MockBook>(Object.entries(initial));
  let counter = 0;
  const seeded = new Set<string>(before);

  const made = (draft: MockDraft, known?: string): MockRule => {
    const { id: _, enabled = true, by = 'ui', ...rule } = draft;
    return { ...rule, id: known ?? `m${Date.now().toString(36)}${++counter}`, enabled, by, at: Date.now() };
  };
  const save = (app: string, book: MockBook) => {
    books.delete(app);
    if (book.rules.length > 0) books.set(app, book);
    while (books.size > MAX_APPS) books.delete(books.keys().next().value!);
    onChange(app, book);
  };
  const of = (app: string): MockBook => books.get(app) ?? { rules: [] };
  const edit = (app: string, id: unknown, change: (rule: MockRule) => MockRule | undefined) => {
    const book = of(app);
    if (!book.rules.some((rule) => rule.id === id)) throw new Error('This rule is gone');
    save(app, { ...book, rules: book.rules.flatMap((rule) => (rule.id === id ? (change(rule) ?? []) : rule)) });
  };

  return {
    of,
    all: () => Object.fromEntries(books),

    apply(app, op) {
      switch (op.op) {
        case 'set': {
          const checked = validateRule(op.rule);
          if (!checked.ok) throw new Error(checked.error);
          const { id } = checked.rule;
          const book = of(app);
          const known = id !== undefined && book.rules.some((rule) => rule.id === id);
          if (!known && book.rules.length >= MAX_MOCK_RULES) throw new Error(`An app has at most ${MAX_MOCK_RULES} rules: remove one first`);
          const rule = made(checked.rule, known ? id : undefined);
          // A new rule is for what the person wants now, so it wins over the older ones.
          save(app, { ...book, rules: known ? book.rules.map((one) => (one.id === id ? rule : one)) : [rule, ...book.rules] });
          return rule;
        }
        case 'load': {
          if (!Array.isArray(op.rules)) throw new Error('load takes a list of rules');
          const rules = op.rules.map((draft, index) => {
            const checked = validateRule(draft);
            if (!checked.ok) throw new Error(`Rule ${index + 1}: ${checked.error}`);
            return made(checked.rule);
          });
          const { rules: own, ...book } = of(app);
          const all = op.replace ? rules : [...rules, ...own];
          if (all.length > MAX_MOCK_RULES) throw new Error(`An app has at most ${MAX_MOCK_RULES} rules, and these would make ${all.length}`);
          save(app, { ...book, rules: all });
          return undefined;
        }
        case 'remove':
          edit(app, op.ruleId, () => undefined);
          return undefined;
        case 'enable':
          // A rule that used itself up starts over.
          edit(app, op.ruleId, ({ used: _, ...rule }) => ({ ...rule, enabled: true, at: Date.now() }));
          return undefined;
        case 'disable':
          edit(app, op.ruleId, (rule) => ({ ...rule, enabled: false }));
          return undefined;
        case 'clear':
          save(app, { rules: [] });
          return undefined;
        case 'off':
        case 'on': {
          const { off: _, ...book } = of(app);
          save(app, op.op === 'off' ? { ...book, off: true } : book);
          return undefined;
        }
        default:
          throw new Error(`Unknown operation ${String((op as { op?: unknown }).op)}`);
      }
    },

    seed(app, name) {
      if (seeds.length === 0 || seeded.has(app)) return;
      seeded.add(app);
      const rules = seeds.filter((one) => one.app === undefined || one.app === name).flatMap((one) => one.rules);
      if (rules.length === 0) return;
      save(app, { rules: rules.slice(0, MAX_MOCK_RULES).map((draft) => made(draft)) });
    },

    seeded: () => [...seeded],

    used(app, ruleId) {
      const rule = of(app).rules.find((one) => one.id === ruleId);
      if (!rule?.times) return;
      const used = (rule.used ?? 0) + 1;
      edit(app, ruleId, () => ({ ...rule, used, enabled: rule.enabled && used < rule.times! }));
    },
  };
}
