import { useSyncExternalStore } from "react";

const noSubscription = () => () => {};

// false during server rendering and hydration, true once running in the
// browser - so browser-only state (e.g. localStorage) can be read without a
// hydration mismatch and without setting state inside an effect.
export function useHydrated(): boolean {
  return useSyncExternalStore(noSubscription, () => true, () => false);
}
