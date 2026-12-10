// Response bodies that arrive as a stream of messages: server-sent events, newline-delimited JSON, or plain text in
// parts. The parsers keep their state in plain objects, so the session model stays plain data and copies cheaply.

export type StreamFormat = 'sse' | 'ndjson' | 'text';

/** One message of a streamed body, dated by the part of the body that completed it. */
export interface StreamEvent {
  ts: number;
  /** Server-sent events: the event's name, when it has one (otherwise it is a `message`). */
  event?: string;
  /** The event's data, one line of NDJSON, or one part of a text body. */
  data: string;
  /** Server-sent events: the last event ID once one was set. */
  id?: string;
}

/** How a response's content type streams: events, a JSON value per line, or text. */
export function streamFormat(contentType: string | undefined): StreamFormat {
  const type = contentType?.split(';')[0]?.trim().toLowerCase() ?? '';
  if (type === 'text/event-stream') return 'sse';
  if (/^application\/(?:x-ndjson|ndjson|jsonl|x-jsonl|jsonlines|json-seq|stream\+json)$/.test(type)) return 'ndjson';
  return 'text';
}

export interface SseState {
  /** The start of a line still waiting for its end. */
  line: string;
  /** The last part ended with CR, whose LF may start the next part. */
  cr: boolean;
  started: boolean;
  event: string;
  data: string[];
  /** The last event ID buffer, which outlives each event. */
  id: string;
  hasId: boolean;
}

export const newSseState = (): SseState => ({ line: '', cr: false, started: false, event: '', data: [], id: '', hasId: false });

/**
 * Feeds one part of an event stream to the parser and returns the events it completed, as the HTML standard
 * interprets them: lines end with CRLF, LF or CR, even across parts; a comment starts with a colon; one space after a
 * field's colon is dropped; data lines join with LF; an id with NULL is ignored; a block without data dispatches
 * nothing but still sets the last event ID; an event the stream never finished is never dispatched.
 */
export function parseSse(state: SseState, text: string, ts: number): StreamEvent[] {
  const events: StreamEvent[] = [];
  let input = text;
  if (!state.started && input.length > 0) {
    state.started = true;
    if (input.charCodeAt(0) === 0xfeff) input = input.slice(1);
  }
  let start = 0;
  if (state.cr && input.charCodeAt(0) === 10) start = 1;
  state.cr = false;
  for (let i = start; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code !== 10 && code !== 13) continue;
    processLine(state, state.line + input.slice(start, i), ts, events);
    state.line = '';
    if (code === 13) {
      if (i + 1 < input.length) {
        if (input.charCodeAt(i + 1) === 10) i++;
      } else {
        state.cr = true;
      }
    }
    start = i + 1;
  }
  state.line += input.slice(start);
  return events;
}

function processLine(state: SseState, line: string, ts: number, events: StreamEvent[]): void {
  if (line === '') {
    dispatch(state, ts, events);
    return;
  }
  if (line.charCodeAt(0) === 58) return;
  const colon = line.indexOf(':');
  const field = colon < 0 ? line : line.slice(0, colon);
  let value = colon < 0 ? '' : line.slice(colon + 1);
  if (value.charCodeAt(0) === 32) value = value.slice(1);
  switch (field) {
    case 'event':
      state.event = value;
      break;
    case 'data':
      state.data.push(value);
      break;
    case 'id':
      if (!value.includes('\u0000')) {
        state.id = value;
        state.hasId = true;
      }
      break;
  }
}

function dispatch(state: SseState, ts: number, events: StreamEvent[]): void {
  if (state.data.length > 0) {
    events.push({
      ts,
      ...(state.event && { event: state.event }),
      data: state.data.join('\n'),
      ...(state.hasId && { id: state.id }),
    });
  }
  state.data = [];
  state.event = '';
}

/** The line a stream ended without a newline after, which NDJSON still counts. */
export function finishLines(state: { line: string }, ts: number): StreamEvent[] {
  const line = state.line.endsWith('\r') ? state.line.slice(0, -1) : state.line;
  state.line = '';
  return line.trim() === '' ? [] : [{ ts, data: line }];
}

/** Feeds one part of newline-delimited JSON; returns the lines it completed, blank ones left out. */
export function parseLines(state: { line: string }, text: string, ts: number): StreamEvent[] {
  const parts = (state.line + text).split('\n');
  state.line = parts.pop()!;
  const events: StreamEvent[] = [];
  for (const part of parts) {
    const line = part.endsWith('\r') ? part.slice(0, -1) : part;
    if (line.trim() !== '') events.push({ ts, data: line });
  }
  return events;
}

/** The `type` of a JSON object, or its `object` (as OpenAI's chunks say what they are); undefined for other data. */
function jsonKind(data: string): { value: Record<string, any>; kind?: string } | undefined {
  if (data.length > 65_536 || data.charCodeAt(0) !== 123) return undefined;
  try {
    const value = JSON.parse(data) as unknown;
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const { type, object } = value as { type?: unknown; object?: unknown };
    const kind = typeof type === 'string' ? type : typeof object === 'string' ? object : undefined;
    return { value: value as Record<string, any>, ...(kind && { kind }) };
  } catch {
    return undefined;
  }
}

/** What an event is called in a list: its event name, the type its JSON gives, or what kind of part it is. */
export function streamLabel(event: StreamEvent, format: StreamFormat): string {
  if (event.event) return event.event;
  const kind = jsonKind(event.data)?.kind;
  if (kind) return kind.slice(0, 80);
  if (format === 'sse') return event.data === '[DONE]' ? '[DONE]' : 'message';
  return format === 'ndjson' ? 'line' : 'text';
}

export type StreamProtocol = 'anthropic' | 'ai-sdk' | 'openai-chat' | 'openai-responses';

export const STREAM_PROTOCOL_TITLES: Record<StreamProtocol, string> = {
  anthropic: 'Anthropic Messages',
  'ai-sdk': 'AI SDK UI message stream',
  'openai-chat': 'OpenAI Chat Completions',
  'openai-responses': 'OpenAI Responses',
};

export interface AssembledText {
  protocol: StreamProtocol;
  text: string;
  /** Events were dropped or left out, so the text misses parts. */
  partial: boolean;
}

/**
 * The text an AI answer streamed, for the protocols whose text deltas are known: Anthropic's content_block_delta with
 * a text_delta, the AI SDK's text-delta, OpenAI's response.output_text.delta and chat.completion.chunk. Others give
 * undefined: their events are shown as they came.
 */
export function assembleText(stream: Pick<StreamInfoLike, 'format' | 'events' | 'dropped' | 'skippedBytes'>): AssembledText | undefined {
  if (stream.format !== 'sse') return undefined;
  let protocol: StreamProtocol | undefined;
  let text = '';
  for (const event of stream.events) {
    const parsed = jsonKind(event.data);
    if (!parsed) continue;
    const { value, kind } = parsed;
    if (kind === 'content_block_delta') {
      if (value.delta?.type === 'text_delta' && typeof value.delta.text === 'string') {
        protocol ??= 'anthropic';
        text += value.delta.text;
      }
    } else if (kind === 'text-delta' && typeof value.delta === 'string') {
      protocol ??= 'ai-sdk';
      text += value.delta;
    } else if (kind === 'response.output_text.delta' && typeof value.delta === 'string') {
      protocol ??= 'openai-responses';
      text += value.delta;
    } else if (kind === 'chat.completion.chunk') {
      protocol ??= 'openai-chat';
      const content = value.choices?.[0]?.delta?.content;
      if (typeof content === 'string') text += content;
    }
  }
  return protocol && { protocol, text, partial: stream.dropped > 0 || (stream.skippedBytes ?? 0) > 0 };
}

export interface StreamStats {
  /** Milliseconds from the start of the request to the first event. */
  firstAfter?: number;
  /** The longest silence between two events, in milliseconds. */
  longestGap?: number;
}

/** When the first event came and the longest wait between two, from the events kept. */
export function streamStats(stream: Pick<StreamInfoLike, 'events' | 'dropped'>, start: number): StreamStats {
  const [first] = stream.events;
  if (!first) return {};
  let longestGap = 0;
  for (let i = 1; i < stream.events.length; i++) longestGap = Math.max(longestGap, stream.events[i]!.ts - stream.events[i - 1]!.ts);
  return { ...(stream.dropped === 0 && { firstAfter: Math.max(0, first.ts - start) }), ...(stream.events.length > 1 && { longestGap }) };
}

/** The parts of a stream these helpers read, as the session model keeps it. */
interface StreamInfoLike {
  format: StreamFormat;
  events: StreamEvent[];
  dropped: number;
  skippedBytes?: number;
}
