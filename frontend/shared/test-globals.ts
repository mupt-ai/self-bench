/**
 * Puts `globals` (a happy-dom window, its document, and what a component reads from them) on
 * `globalThis` for a test that renders React, and returns the function that restores what was
 * there before. Call it when the test is done, even when it fails.
 */
export function installGlobals(globals: Record<string, unknown>): () => void {
  const previous = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  for (const [name, value] of Object.entries(globals))
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  return () => {
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  };
}
