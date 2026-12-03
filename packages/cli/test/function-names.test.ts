import { describe, expect, it } from 'vitest';
import { functionNameAt } from '../src/function-names.js';

/** The name at the first place `marker` is found on a line of its own; `offset` moves the place along. */
function nameIn(code: string, marker: string, offset = 0) {
  const lines = code.split('\n');
  const line = lines.findIndex((text) => text.includes(marker));
  return functionNameAt(code, line + 1, lines[line]!.indexOf(marker) + offset);
}

describe('the name of a function, read from its source', () => {
  it('reads declarations, from the name or from where they start', () => {
    expect(nameIn('const a = 1;\nfunction slowFormat(price: number): string {', 'slowFormat')).toEqual({ name: 'slowFormat' });
    expect(nameIn('export async function load() {', 'function')).toEqual({ name: 'load' });
    expect(nameIn('function* rows<T>(list: T[]) {', '(')).toEqual({ name: 'rows' });
    expect(nameIn('const ProductList = memo(function ProductList({ items }) {', 'ProductList({')).toEqual({ name: 'ProductList' });
  });

  it('names an arrow function or a function expression after what it is assigned to', () => {
    expect(nameIn('export const onSave = async () => {', '(')).toEqual({ name: 'onSave' });
    expect(nameIn('const run: Handler = (event) => {', '(')).toEqual({ name: 'run' });
    expect(nameIn('  handleClick = () => {', 'handleClick')).toEqual({ name: 'handleClick' });
    expect(nameIn('const total = function (rows) {', '(')).toEqual({ name: 'total' });
    expect(nameIn('  format: (value) => value.toFixed(2),', '(')).toEqual({ name: 'format' });
    expect(nameIn('<button onClick={() => save()}>', '(')).toEqual({ name: 'onClick' });
  });

  it('reads methods, from the name or from their parameters', () => {
    expect(nameIn('  async handleClick(event) {', 'handleClick')).toEqual({ name: 'handleClick' });
    expect(nameIn('  static get value() {', '(')).toEqual({ name: 'value' });
    expect(nameIn('  render(\n    props,', 'render')).toEqual({ name: 'render' });
  });

  it('says when the place is a call: a minifier put the function into its caller', () => {
    expect(nameIn('      {name} · {slow ? slowFormat(price) : price.toFixed(2)}', 'slowFormat')).toEqual({ name: 'slowFormat', inlined: true });
    expect(nameIn('  busy(500);', 'busy')).toEqual({ name: 'busy', inlined: true });
    expect(nameIn('  return useState<string>("")', 'useState')).toEqual({ name: 'useState', inlined: true });
  });

  it('gives no name where the code does not tell one', () => {
    expect(nameIn('items.map((item) => item.id)', '((', 1)).toBeUndefined();
    expect(nameIn('const onSave = useCallback(() => busy(500), []);', '(()', 1)).toBeUndefined();
    expect(nameIn('  if (ready) {', '(')).toBeUndefined();
    expect(nameIn('  return (', '(')).toBeUndefined();
    // Where a source map puts a callback: at the method it is passed to.
    expect(nameIn('      {shown.map((product) => (', 'map')).toBeUndefined();
    expect(nameIn('const limit = 10;', 'limit')).toBeUndefined();
    expect(functionNameAt('function a() {}', 3, 0)).toBeUndefined();
    expect(functionNameAt('function a() {}', 1, 40)).toBeUndefined();
  });
});
