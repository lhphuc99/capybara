import { MAX_MOCK_RULES, validateRule, type MockBook, type MockOp, type MockRule } from '@capybara-devtools/protocol';

/** Apps whose rules are kept, the one changed longest ago forgotten first. */
const MAX_APPS = 50;

/** The mock rules of every app, by `perfAppKey`: a reload starts a new session, and its rules go on. */
export interface Mocks {
  /** Applies what a viewer asked and returns the rule it set; throws with why it cannot. */
  apply(app: string, op: MockOp): MockRule | undefined;
  /** A request the rule answered: one with `times` turns itself off after the last. */
  used(app: string, ruleId: string): void;
  of(app: string): MockBook;
  /** Those with rules, as `init` and a handover carry them. */
  all(): Record<string, MockBook>;
}

export function createMocks(onChange: (app: string, book: MockBook) => void, initial: Record<string, MockBook> = {}): Mocks {
  const books = new Map<string, MockBook>(Object.entries(initial));
  let counter = 0;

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
          const { id, enabled = true, by = 'ui', ...draft } = checked.rule;
          const book = of(app);
          const known = id !== undefined && book.rules.some((rule) => rule.id === id);
          if (!known && book.rules.length >= MAX_MOCK_RULES) throw new Error(`An app has at most ${MAX_MOCK_RULES} rules: remove one first`);
          const rule: MockRule = { ...draft, id: known ? id! : `m${Date.now().toString(36)}${++counter}`, enabled, by, at: Date.now() };
          // A new rule is for what the person wants now, so it wins over the older ones.
          save(app, { ...book, rules: known ? book.rules.map((one) => (one.id === id ? rule : one)) : [rule, ...book.rules] });
          return rule;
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

    used(app, ruleId) {
      const rule = of(app).rules.find((one) => one.id === ruleId);
      if (!rule?.times) return;
      const used = (rule.used ?? 0) + 1;
      edit(app, ruleId, () => ({ ...rule, used, enabled: rule.enabled && used < rule.times! }));
    },
  };
}
