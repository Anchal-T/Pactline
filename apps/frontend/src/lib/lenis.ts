import type Lenis from "lenis";

let instance: Lenis | null = null;
let locked = false;

export const setLenis = (l: Lenis | null) => {
  instance = l;
  if (locked) l?.stop();
};

export const getLenis = () => instance;

/** Pause smooth scrolling while an overlay owns the scroll. */
export function lockScroll(lockedState: boolean) {
  locked = lockedState;
  if (lockedState) instance?.stop();
  else instance?.start();
}
