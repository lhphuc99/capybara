import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { readMockFile, writeMockFile, type MockDraft, type MockRule } from '@capybara-devtools/protocol';

/** A body can be 128 KB, and an app has 50 rules. */
const MAX_FILE = 16 * 1024 * 1024;

/** The rules of a file of Capybara mocks; throws with its name and what is wrong with it. */
export function readMockSeed(file: string): { app?: string; rules: MockDraft[] } {
  const text = read(file);
  const found = readMockFile(text);
  if (!found.ok) throw new Error(`${file}: ${found.error}`);
  return { ...(found.app && { app: found.app }), rules: found.rules };
}

/** Writes the rules to a file an assistant named, never over one that holds something else. Returns where. */
export function writeMocks(file: string, rules: readonly MockRule[], app: string): string {
  const path = resolve(file);
  if (!path.endsWith('.json')) throw new Error('A file of mocks ends in .json');
  if (existsSync(path) && !readMockFile(read(path)).ok) throw new Error(`${path} is there and holds something else: give another name`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, writeMockFile(rules, app));
  return path;
}

function read(file: string): string {
  try {
    if (statSync(file).size > MAX_FILE) throw new Error('it is larger than a file of mocks can be');
    return readFileSync(file, 'utf8');
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    throw new Error(`${file}: ${code === 'ENOENT' ? 'there is no such file' : message}`);
  }
}
