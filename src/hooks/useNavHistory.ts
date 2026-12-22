import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { EMPTY_NAV, landed, placeKey, stepTarget, visit, type NavPlace, type NavStack } from "../navHistory";

/** Opening a conversation from another project passes through a few states (the
 *  project, the canvas, then the panel's binding). Only the one that holds this
 *  long is a place. */
const SETTLE_MS = 250;

export type NavHistory = {
  canBack: boolean;
  canForward: boolean;
  back: () => void;
  forward: () => void;
};

/** Watches where the app is and offers the way back. `restore` performs the
 *  move; every way of navigating is recorded because the place is derived from
 *  state rather than reported by each caller. */
export function useNavHistory(opts: {
  place: NavPlace | null;
  exists: (place: NavPlace) => boolean;
  restore: (place: NavPlace) => void;
}): NavHistory {
  const [stack, setStack] = useState<NavStack>(EMPTY_NAV);
  // `exists` and `restore` close over the whole app, so they change every
  // render; the ref keeps the two buttons' callbacks stable.
  const latest = useRef({ ...opts, stack });
  latest.current = { ...opts, stack };

  const key = opts.place ? placeKey(opts.place) : null;
  const stepping = useRef(false);
  // Counted so a step that changes nothing on screen still settles.
  const [steps, setSteps] = useState(0);
  useEffect(() => {
    const timer = setTimeout(() => {
      const settle = stepping.current ? landed : visit;
      stepping.current = false;
      setStack((current) => settle(current, latest.current.place));
    }, SETTLE_MS);
    return () => clearTimeout(timer);
  }, [key, steps]);

  const step = useCallback((direction: -1 | 1) => {
    const { stack: current, exists, restore } = latest.current;
    const index = stepTarget(current, direction, exists);
    if (index === null) return;
    stepping.current = true;
    setSteps((n) => n + 1);
    setStack({ ...current, index, away: false });
    restore(current.places[index]);
  }, []);

  // `exists` reads the conversation index, too much for every render of App; a
  // step asks it again, so a stale answer here only costs a click.
  const { canBack, canForward } = useMemo(
    () => ({
      canBack: stepTarget(stack, -1, latest.current.exists) !== null,
      canForward: stepTarget(stack, 1, latest.current.exists) !== null,
    }),
    [stack],
  );

  return {
    canBack,
    canForward,
    back: useCallback(() => step(-1), [step]),
    forward: useCallback(() => step(1), [step]),
  };
}
