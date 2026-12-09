import { describe, expect, it } from 'vitest';
import { finishLines, newSseState, parseLines, parseSse, streamFormat } from '../src/index.js';

/** Parses `parts` one after another, each at the next millisecond. */
function sse(...parts: string[]) {
  const state = newSseState();
  return { events: parts.flatMap((part, index) => parseSse(state, part, index + 1)), state };
}

describe('parseSse', () => {
  it('reads events as the HTML standard does', () => {
    const { events } = sse('event: delta\ndata: {"a":1}\n\n: a comment\ndata:no space\ndata:  two spaces\n\nevent: ping\n\n');
    expect(events).toEqual([
      { ts: 1, event: 'delta', data: '{"a":1}' },
      { ts: 1, data: 'no space\n two spaces' },
    ]);
  });

  it('ends lines with CRLF, LF or CR, also when a part ends between CR and LF', () => {
    expect(sse('data: a\r\n\r\ndata: b\r\rdata: c\n\n').events.map((event) => event.data)).toEqual(['a', 'b', 'c']);
    // The CR ends the line; the LF that starts the next part belongs to it and is not a second, empty line.
    const split = sse('data: one\r', '\ndata: two\r\n', '\r\n');
    expect(split.events).toEqual([{ ts: 3, data: 'one\ntwo' }]);
    expect(sse('data: x\n', '\n').events).toEqual([{ ts: 2, data: 'x' }]);
  });

  it('keeps the last event ID through events, ignores one with NULL, and dispatches nothing for a block without data', () => {
    const { events, state } = sse('id: 1\ndata: a\n\ndata: b\n\nid: 2\n\nid: 3\u00004\ndata: c\n\n');
    expect(events).toEqual([
      { ts: 1, data: 'a', id: '1' },
      { ts: 1, data: 'b', id: '1' },
      { ts: 1, data: 'c', id: '2' },
    ]);
    expect(state.id).toBe('2');
  });

  it('drops a byte order mark at the start only, an empty data line still makes an event, and an unfinished event is not one', () => {
    // Only at the start: a BOM later on is part of the field name, so that line is no data line.
    expect(sse('\uFEFFdata: a\n\n', '\uFEFFdata: b\n\n').events.map((event) => event.data)).toEqual(['a']);
    expect(sse('data\n\n').events).toEqual([{ ts: 1, data: '' }]);
    expect(sse('data: done but never ended').events).toEqual([]);
    expect(sse('retry: 3000\nunknown: x\nevent\n\n').events).toEqual([]);
  });
});

describe('parseLines', () => {
  it('gives each line of NDJSON, joining lines cut between parts, and the last one at the end', () => {
    const state = { line: '' };
    expect(parseLines(state, '{"i":0}\n{"i"', 1)).toEqual([{ ts: 1, data: '{"i":0}' }]);
    expect(parseLines(state, ':1}\r\n\n{"i":2}', 2)).toEqual([{ ts: 2, data: '{"i":1}' }]);
    expect(finishLines(state, 3)).toEqual([{ ts: 3, data: '{"i":2}' }]);
    expect(finishLines(state, 4)).toEqual([]);
  });
});

describe('streamFormat', () => {
  it('tells event streams and NDJSON from other text', () => {
    expect(streamFormat('text/event-stream; charset=utf-8')).toBe('sse');
    expect(streamFormat('application/x-ndjson')).toBe('ndjson');
    expect(streamFormat('application/jsonl')).toBe('ndjson');
    expect(streamFormat('application/json')).toBe('text');
    expect(streamFormat(undefined)).toBe('text');
  });
});
