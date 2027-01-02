import { memo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

// Each button makes one kind of slowness the Performance tab explains, as the web example's do.

/** Blocks the JavaScript thread, standing in for work that takes long. */
function busy(ms: number) {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    // spin
  }
}

/** Formats a price the slow way. It repeats the work instead of watching the clock, so it costs the same everywhere. */
function slowFormat(price: number): string {
  let text = price.toFixed(2);
  for (let round = 0; round < 400; round++) text = Number(text).toFixed(2);
  return text;
}

const products = Array.from({ length: 300 }, (_, i) => ({ id: i, name: `Tea ${i}`, price: ((i * 7.3) % 40) + 2 }));

function ProductRow({ name, price, color }: { name: string; price: number; color: string }) {
  return (
    <Text style={{ color }}>
      {name} · ${slowFormat(price)}
    </Text>
  );
}

const ProductList = memo(function ProductList({ version, color }: { version: number; color: string }) {
  return (
    <View testID={`products-${version}`}>
      {products.map((product) => (
        <ProductRow key={product.id} name={product.name} price={product.price} color={color} />
      ))}
    </View>
  );
});

/** Rows the leak button makes and nothing ever lets go of, for two heap snapshots to find. */
class LeakedRow {
  readonly cells: string[];
  constructor(readonly id: number) {
    this.cells = Array.from({ length: 5 }, (_, i) => `cell ${id}:${i}`);
  }
}
const leaked: LeakedRow[] = [];

interface Colors {
  card: string;
  border: string;
  text: string;
  muted: string;
}

export function Performance({ colors }: { colors: Colors }) {
  const [version, setVersion] = useState(0);
  const [note, setNote] = useState('');

  function onSlowPress() {
    busy(300);
    setVersion((value) => value + 1);
    setNote('300 ms in the handler, then 300 rows.');
  }
  function onSlowTimer() {
    setTimeout(function crunchNumbers() {
      busy(120);
    }, 0);
    setNote('A timer ran 120 ms of work.');
  }
  function onMeasure() {
    performance.mark('example:checkout-start');
    busy(30);
    performance.measure('example:checkout', 'example:checkout-start');
    setNote('Marked and measured example:checkout.');
  }

  function onLeak() {
    for (let i = 0; i < 1_000; i++) leaked.push(new LeakedRow(leaked.length));
    setNote(`${leaked.length.toLocaleString('en-US')} rows kept that nothing shows.`);
  }

  const button = (label: string, onPress: () => void) => (
    <Pressable key={label} onPress={onPress} style={[styles.button, { backgroundColor: colors.card, borderColor: colors.border }]}>
      <Text style={{ color: colors.text, fontSize: 16 }}>{label}</Text>
    </Pressable>
  );
  return (
    <View style={styles.group}>
      <Text style={[styles.title, { color: colors.muted }]}>PERFORMANCE</Text>
      {button('Slow press (300 ms)', onSlowPress)}
      {button('Slow timer (120 ms)', onSlowTimer)}
      {button('Mark and measure', onMeasure)}
      {button('Leak 1,000 rows', onLeak)}
      {note ? <Text style={{ color: colors.muted }}>{note}</Text> : null}
      {version > 0 && <ProductList version={version} color={colors.muted} />}
    </View>
  );
}

const styles = StyleSheet.create({
  group: { marginTop: 24, gap: 8 },
  title: { fontSize: 12, fontWeight: '600', letterSpacing: 0.5 },
  button: { paddingVertical: 12, paddingHorizontal: 14, borderWidth: 1, borderRadius: 10 },
});
