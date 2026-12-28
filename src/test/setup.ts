import '@testing-library/jest-dom/vitest';

// Mock IndexedDB for Dexie
import 'fake-indexeddb/auto';

// No test reaches the network (mw-b858s1f): a fetch that no test has replaced
// rejects at once, naming the address. A test that needs an answer stubs its
// own. Assigned outright, not through vi, so vi.restoreAllMocks() and
// vi.unstubAllGlobals() put this back and not the real one.
globalThis.fetch = (input) => {
  const address = input instanceof Request ? input.url : String(input);
  return Promise.reject(new TypeError(`No network in tests: unstubbed fetch of ${address}`));
};

// jsdom lacks matchMedia (used by useInstallPrompt) and ResizeObserver
// (used by recharts' ResponsiveContainer). Minimal stubs so full-app
// component tests can mount every route.
if (typeof window !== 'undefined') {
  if (!window.matchMedia) {
    window.matchMedia = (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList;
  }
  if (!('ResizeObserver' in window)) {
    class RO {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    (window as unknown as { ResizeObserver: typeof RO }).ResizeObserver = RO;
  }
}
