import { createReadStream } from 'node:fs';
import { createGunzip } from 'node:zlib';

interface Meta {
  meta: { node_fields: string[]; node_types: [string[], ...unknown[]]; edge_fields: string[]; edge_types: [string[], ...unknown[]] };
  node_count: number;
  edge_count: number;
}

/** Longer strings are only ever content: names of classes and properties are short. */
const MAX_NAME_BYTES = 240;

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COMMA = 0x2c;
const OPEN = 0x5b;
const CLOSE = 0x5d;
const OPEN_BRACE = 0x7b;
const CLOSE_BRACE = 0x7d;

/**
 * V8's heap snapshot, read a part at a time into arrays of numbers: `JSON.parse` of one takes several times its size in
 * memory, and holds the whole server up while it does. Of the strings in it only the beginning is kept.
 */
export class HeapFile {
  nodes!: Uint32Array;
  edges!: Uint32Array;
  strings: string[] = [];
  /** Fields of a node and of an edge. */
  nodeFields = 0;
  edgeFields = 0;
  nodeTypes: string[] = [];
  edgeTypes: string[] = [];
  /** Where each field is, -1 for one this V8 does not write. */
  at = { type: 0, name: 1, id: 2, self: 3, edges: 4, detached: -1, edgeType: 0, edgeName: 1, edgeTo: 2 };
  /** The first edge of each node, and one past the last of all. */
  firstEdge!: Uint32Array;

  private byHermes: boolean | undefined;
  /** Written by Hermes, React Native's engine: V8's format, with names of its own. */
  get hermes(): boolean {
    return (this.byHermes ??= this.strings.includes('(RuntimeFields)'));
  }

  get count(): number {
    return this.nodes.length / this.nodeFields;
  }

  static async read(path: string): Promise<HeapFile> {
    const heap = new HeapFile();
    const parser = new Parser(heap);
    for await (const chunk of createReadStream(path).pipe(createGunzip({ chunkSize: 256 * 1024 }))) parser.push(chunk as Buffer);
    parser.end();
    return heap;
  }

  /** Called once its header is in. */
  begin({ meta, node_count, edge_count }: Meta): void {
    this.nodeFields = meta.node_fields.length;
    this.edgeFields = meta.edge_fields.length;
    this.nodeTypes = meta.node_types[0];
    this.edgeTypes = meta.edge_types[0];
    const node = (name: string) => meta.node_fields.indexOf(name);
    const edge = (name: string) => meta.edge_fields.indexOf(name);
    this.at = {
      type: node('type'),
      name: node('name'),
      id: node('id'),
      self: node('self_size'),
      edges: node('edge_count'),
      detached: node('detachedness'),
      edgeType: edge('type'),
      edgeName: edge('name_or_index'),
      edgeTo: edge('to_node'),
    };
    this.nodes = new Uint32Array(node_count * this.nodeFields);
    this.edges = new Uint32Array(edge_count * this.edgeFields);
  }

  /** Once all is in. */
  link(): void {
    const { count, nodes, nodeFields, at } = this;
    this.firstEdge = new Uint32Array(count + 1);
    let edge = 0;
    for (let i = 0; i < count; i++) {
      this.firstEdge[i] = edge;
      edge += nodes[i * nodeFields + at.edges]!;
    }
    this.firstEdge[count] = edge;
  }
}

/** What the value being read is for. */
type Into = 'key' | 'header' | 'nodes' | 'edges' | 'strings' | 'skip';

class Parser {
  private into: Into = 'key';
  private key = '';
  private inString = false;
  private escaped = false;
  /** Brackets open in a value that is kept as text or skipped. */
  private depth = 0;
  private number = 0;
  private digits = false;
  private filled = 0;
  private text: Buffer[] = [];
  private textBytes = 0;
  private opened = false;

  constructor(private readonly heap: HeapFile) {}

  push(chunk: Buffer): void {
    let i = 0;
    while (i < chunk.length) {
      switch (this.into) {
        case 'nodes':
        case 'edges':
          i = this.numbers(chunk, i, this.into === 'nodes' ? this.heap.nodes : this.heap.edges);
          break;
        case 'strings':
          i = this.stringList(chunk, i);
          break;
        case 'key':
          i = this.nextKey(chunk, i);
          break;
        default:
          i = this.value(chunk, i);
      }
    }
  }

  end(): void {
    if (!this.heap.nodes || this.heap.strings.length === 0 || this.into !== 'key') throw new Error('This heap snapshot is not whole');
    this.heap.link();
  }

  /** `"nodes":` of the file's own object. */
  private nextKey(chunk: Buffer, from: number): number {
    for (let i = from; i < chunk.length; i++) {
      const byte = chunk[i]!;
      if (this.inString) {
        if (byte === QUOTE) this.inString = false;
        else this.key += String.fromCharCode(byte);
      } else if (byte === QUOTE) {
        this.inString = true;
        this.key = '';
      } else if (byte === 0x3a) {
        const { key } = this;
        this.into = key === 'snapshot' ? 'header' : key === 'nodes' || key === 'edges' || key === 'strings' ? key : 'skip';
        this.depth = 0;
        this.filled = 0;
        this.opened = false;
        return i + 1;
      }
    }
    return chunk.length;
  }

  private numbers(chunk: Buffer, from: number, out: Uint32Array): number {
    let { number, digits, filled } = this;
    let i = from;
    for (; i < chunk.length; i++) {
      const byte = chunk[i]!;
      if (byte >= 0x30 && byte <= 0x39) {
        number = number * 10 + byte - 0x30;
        digits = true;
      } else if (byte === COMMA || byte === CLOSE) {
        if (digits) out[filled++] = number;
        number = 0;
        digits = false;
        if (byte === CLOSE) {
          this.into = 'key';
          i++;
          break;
        }
      }
    }
    Object.assign(this, { number, digits, filled });
    return i;
  }

  private stringList(chunk: Buffer, from: number): number {
    let start = this.inString ? from : -1;
    for (let i = from; i < chunk.length; i++) {
      const byte = chunk[i]!;
      if (this.inString) {
        if (this.escaped) this.escaped = false;
        else if (byte === BACKSLASH) this.escaped = true;
        else if (byte === QUOTE) {
          this.keep(chunk, start, i);
          this.heap.strings.push(this.takeText());
          this.inString = false;
        }
      } else if (byte === QUOTE) {
        this.inString = true;
        start = i + 1;
      } else if (byte === CLOSE) {
        this.into = 'key';
        return i + 1;
      }
    }
    if (this.inString) this.keep(chunk, start, chunk.length);
    return chunk.length;
  }

  private keep(chunk: Buffer, from: number, to: number): void {
    const room = MAX_NAME_BYTES - this.textBytes;
    if (room <= 0 || to <= from) return;
    const part = chunk.subarray(from, Math.min(to, from + room));
    this.text.push(Buffer.from(part));
    this.textBytes += part.length;
  }

  private takeText(): string {
    const raw = this.text.length === 1 ? this.text[0]!.toString('utf8') : Buffer.concat(this.text).toString('utf8');
    this.text = [];
    this.textBytes = 0;
    if (!raw.includes('\\')) return raw;
    // Cut in the middle of an escape, which is six characters at most, it is JSON again a little shorter.
    for (let end = raw.length; end >= Math.max(0, raw.length - 5); end--) {
      try {
        return JSON.parse(`"${raw.slice(0, end)}"`) as string;
      } catch {
        // one less
      }
    }
    return raw;
  }

  /** An object or array kept as text (the header) or passed over. */
  private value(chunk: Buffer, from: number): number {
    for (let i = from; i < chunk.length; i++) {
      const byte = chunk[i]!;
      if (this.inString) {
        if (this.escaped) this.escaped = false;
        else if (byte === BACKSLASH) this.escaped = true;
        else if (byte === QUOTE) this.inString = false;
      } else if (byte === QUOTE) this.inString = true;
      else if (byte === OPEN || byte === OPEN_BRACE) {
        this.depth++;
        this.opened = true;
      } else if (byte === CLOSE || byte === CLOSE_BRACE) {
        // The end of the file's own object, after a value that was neither.
        if (this.depth > 0) this.depth--;
      }
      if ((this.opened && this.depth === 0) || (!this.opened && byte === COMMA)) {
        if (this.into === 'header') {
          this.text.push(Buffer.from(chunk.subarray(from, i + 1)));
          this.heap.begin(JSON.parse(Buffer.concat(this.text).toString('utf8')) as Meta);
          this.text = [];
        }
        this.into = 'key';
        return i + 1;
      }
    }
    if (this.into === 'header') this.text.push(Buffer.from(chunk.subarray(from)));
    return chunk.length;
  }
}
