/* ==========================================================================
   Enter-page intro state
   Deliberately not a "use client" module: the server component for `/` needs
   the boot script string, and a constant imported from a client module
   arrives on the server as an opaque reference, not its value.
   ========================================================================== */

const SEEN_KEY = "enter:seen";

/** How long the opening veil takes to lift on a repeat visit in one session. */
export const ENTER_RETURN_VEIL_MS = 300;

/** The hero photo is allowed this long to arrive before the page stops
 *  waiting for it and shows the interface over the ink ground anyway. */
export const ENTER_READY_TIMEOUT_MS = 1500;

/** True once this tab has watched the full intro. Storage is blocked in some
 *  private modes, in which case the intro simply replays every time. */
export function wasEnterSeen(): boolean {
  try {
    return sessionStorage.getItem(SEEN_KEY) === "1";
  } catch {
    return false;
  }
}

export function markEnterSeen(): void {
  try {
    sessionStorage.setItem(SEEN_KEY, "1");
  } catch {
    // Storage unavailable: the intro replays next visit, nothing breaks.
  }
}

/**
 * Runs while the document is still being parsed, straight after the hero
 * <img>, so the veil can lift on a CSS keyframe without waiting for React to
 * hydrate. It only ever adds two classes to <html>:
 *
 *   enter-seen    this session already watched the intro (shorter veil)
 *   enter-loaded  the hero photo has arrived, or the timeout ran out
 *
 * `enter-loaded` is what releases the veil in globals.css. The component sets
 * the same classes itself on a client-side navigation back to `/`, where this
 * script does not run again.
 */
export const ENTER_BOOT_SCRIPT = `(function(){var h=document.documentElement;try{if(sessionStorage.getItem(${JSON.stringify(
  SEEN_KEY,
)})==="1")h.classList.add("enter-seen")}catch(e){}var i=document.querySelector(".enter__slide"),t;function go(){clearTimeout(t);h.classList.add("enter-loaded")}if(!i||i.complete){go();return}i.addEventListener("load",go,{once:true});i.addEventListener("error",go,{once:true});t=setTimeout(go,${ENTER_READY_TIMEOUT_MS})})()`;
