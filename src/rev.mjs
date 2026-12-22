// Identità del codice che questo processo sta eseguendo: lo sha di HEAD, letto una volta all'avvio.
import { ROOT } from "./config.mjs";
import { git } from "./git.mjs";

const read = () => {
  try {
    return git(ROOT, "rev-parse", "HEAD") || null;
  } catch {
    return null; // installazione senza .git: non misurabile, non un guasto
  }
};

export const REV = read();
export const shortRev = (rev) => (rev ? String(rev).slice(0, 7) : "sconosciuta");
// null da una delle due parti = non misurabile = non un guasto.
export const sameRev = (a, b) => !a || !b || String(a).slice(0, 7) === String(b).slice(0, 7);
