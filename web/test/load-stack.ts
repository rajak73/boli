// Loads the in-process server stack (stack.ts) into a jsdom test.
//
// server/src/config.ts computes `fileURLToPath(new URL('..', import.meta.url))` when it is first
// evaluated. Under the jsdom environment Vite applies its browser transform to that pattern and
// emits `new URL("/", '' + self.location)`, which resolves to http://localhost:3000/ and makes
// fileURLToPath() throw. While the server modules load, `self.location` is pointed at a file URL in
// the server package so that expression stays a file path. Once config.ts avoids the
// `new URL(<literal>, import.meta.url)` pattern this shim changes nothing.
import type * as StackModule from './stack';

const SERVER_FILE_URL = new URL('../../server/src/config.ts', `file://${process.cwd()}/`).href;

export async function loadStack(): Promise<typeof StackModule> {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'self');
  Object.defineProperty(globalThis, 'self', { value: { location: SERVER_FILE_URL }, configurable: true, writable: true });
  try {
    return await import('./stack');
  } finally {
    if (saved) Object.defineProperty(globalThis, 'self', saved);
  }
}
