export function randomId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

export const now: () => number =
  typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? () => performance.now()
    : () => Date.now();

let zero = 0;
/**
 * Where page time 0 is on `now()`'s clock. A browser's clock starts with the page; React Native's counts from when the
 * device did, and its SDK moves page time 0 to when the app started.
 */
export const setPageZero = (time: number): void => {
  zero = time;
};
export const pageTime = (time: number = now()): number => time - zero;

/** Counts by hand because TextEncoder is missing on some React Native engines. */
export function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

/** Sets a property of the SDK's own on an object of the app's, left out of its keys. */
export function defineOwn(target: object, name: string, value: unknown): void {
  Object.defineProperty(target, name, { value, configurable: true, writable: true, enumerable: false });
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  return String(error);
}
