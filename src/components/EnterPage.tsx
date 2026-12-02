"use client";

import Link from "next/link";
import Marquee from "react-fast-marquee";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
} from "react";
import { preload } from "react-dom";
import { useRouter } from "next/navigation";
import {
  animate,
  createTimeline,
  createTimer,
  createAnimatable,
  stagger,
  utils,
  type JSAnimation,
  type Timer,
} from "animejs";
import { DUR, EASE, MEDIA, motionEnabled, revealChars, useAnimeScope } from "@/lib/motion";
import {
  ENTER_READY_TIMEOUT_MS,
  ENTER_RETURN_VEIL_MS,
  markEnterSeen,
  wasEnterSeen,
} from "@/lib/enterIntro";
import type { ImageObject } from "@/lib/data";

interface EnterPageProps {
  images: ImageObject[] | undefined;
  /** ms each photo holds before crossfading to the next */
  duration?: number;
}

/** Anything 768px and up gets the desktop/tablet crop. The mobile query stops
 *  just short of it rather than at 767px: browser zoom yields fractional CSS
 *  widths (767.5px), which a 767px ceiling leaves matching neither query — the
 *  <picture> falls back to the mobile crop but no preload would match it. */
const MEDIA_DESKTOP = "(min-width: 768px)";
const MEDIA_MOBILE = "(max-width: 767.98px)";

/** The curtain wipe on the way out. The route push is timed against it. */
const CURTAIN_AT = 240;
const CURTAIN_MS = 720;
/** The wipe eases out hard (outExpo), so it is ~98% across at 60% of its
 *  duration — the new page can start loading there without a visible jump. */
const PUSH_AT = CURTAIN_AT + CURTAIN_MS * 0.6;

const pad = (n: number) => String(n).padStart(2, "0");

export default function EnterPage({ images, duration = 3800 }: EnterPageProps) {
  const router = useRouter();
  const [loaded, setLoaded] = useState(false);
  const [timedOut, setTimedOut] = useState(false);
  /** How many slides are in the DOM. Only the first is server-rendered. */
  const [mounted, setMounted] = useState(1);
  const [paused, setPaused] = useState(false);
  /** False under reduced motion, where nothing may move on its own. */
  const [motionOn, setMotionOn] = useState(true);

  const firstImgRef = useRef<HTMLImageElement | null>(null);
  const ctaRef = useRef<HTMLAnchorElement | null>(null);
  const leavingRef = useRef(false);
  /** Fires the route push if the exit timeline never gets to. */
  const leaveBackstopRef = useRef<number | undefined>(undefined);
  const pausedRef = useRef(false);
  const autoFocusedRef = useRef(false);
  /** The CTA's letters are still arriving; a hover ripple would fight them. */
  const settledRef = useRef(false);

  const safeImages = images ?? [];
  const total = safeImages.length;

  // The photo is what the visitor came for, but never worth a dead page:
  // after the timeout the interface appears over the ink ground regardless.
  const ready = loaded || timedOut;

  // The first frame is the LCP element. Preload only the variant this viewport
  // will actually show, so a phone never spends its first bytes on the desktop
  // crop. MEDIA_DESKTOP must agree with the <source> below.
  const first = safeImages[0];
  if (first) {
    if (first.desktopSrc) {
      preload(first.desktopSrc, { as: "image", fetchPriority: "high", media: MEDIA_DESKTOP });
      preload(first.mobileSrc, { as: "image", fetchPriority: "high", media: MEDIA_MOBILE });
    } else {
      preload(first.mobileSrc, { as: "image", fetchPriority: "high" });
    }
  }

  const goHome = useCallback(() => router.push("/home"), [router]);

  // Start the route request while the intro is still on screen. Link also
  // prefetches in production; this makes it unconditional for the hand-off.
  useEffect(() => {
    router.prefetch("/home");
  }, [router]);

  useEffect(() => {
    setMotionOn(motionEnabled());
  }, []);

  // Navigating away by some other route must not be followed by a late push.
  useEffect(() => () => window.clearTimeout(leaveBackstopRef.current), []);

  // Cached images fire `load` before React attaches the handler.
  useEffect(() => {
    if (firstImgRef.current?.complete) setLoaded(true);
  }, []);

  useEffect(() => {
    const id = window.setTimeout(() => setTimedOut(true), ENTER_READY_TIMEOUT_MS);
    return () => window.clearTimeout(id);
  }, []);

  // The boot script in page.tsx sets these on a hard load. A client-side
  // navigation back here (the navbar's Exit) never runs it, so mirror it.
  useEffect(() => {
    const html = document.documentElement;
    if (wasEnterSeen()) html.classList.add("enter-seen");
    return () => html.classList.remove("enter-seen", "enter-loaded");
  }, []);
  useEffect(() => {
    if (ready) document.documentElement.classList.add("enter-loaded");
  }, [ready]);

  // Slides 2..N are not in the HTML at all. Stacked in the viewport they would
  // all start downloading at once, however lazy, and fight the hero for
  // bandwidth. Bring in the second only once the hero is in and the browser
  // has nothing better to do; the slideshow pulls in the rest one ahead of
  // itself. Nothing rotates under reduced motion, so nothing else is fetched.
  useEffect(() => {
    if (!loaded || !motionEnabled()) return;
    const mountSecond = () => setMounted((n) => Math.max(n, 2));
    // Safari still has no requestIdleCallback.
    if (typeof window.requestIdleCallback === "function") {
      const id = window.requestIdleCallback(mountSecond, { timeout: 2000 });
      return () => window.cancelIdleCallback(id);
    }
    const id = window.setTimeout(mountSecond, 250);
    return () => window.clearTimeout(id);
  }, [loaded]);

  const focusCta = useCallback(() => {
    const el = ctaRef.current;
    if (!el || autoFocusedRef.current) return;
    // A phone has no key to press, and a scripted focus there only draws a
    // stray ring. Never take focus from something the visitor already chose.
    if (window.matchMedia(MEDIA.touch).matches) return;
    if (document.activeElement && document.activeElement !== document.body) return;
    autoFocusedRef.current = true;
    el.focus({ preventScroll: true });
  }, []);

  // With motion the CTA is focused as it appears (inside the scope below).
  // Without it, it is already on the page.
  useEffect(() => {
    if (!motionEnabled()) focusCta();
  }, [focusCta]);

  const { root, scope } = useAnimeScope<HTMLDivElement>(
    (self) => {
      if (!ready) return;

      const cleanups: Array<() => void> = [];
      const [stack] = utils.$(".enter__stack") as HTMLElement[];
      const [overlay] = utils.$(".enter__overlay") as HTMLElement[];
      const [counter] = utils.$(".enter__counter-index") as HTMLElement[];
      const [cta] = utils.$(".enter__cta") as HTMLElement[];
      const [curtain] = utils.$(".enter__curtain") as HTMLElement[];
      // Slides arrive one at a time, so the list is read fresh each time.
      const slides = () =>
        Array.from(
          (self.root as HTMLElement).querySelectorAll<HTMLImageElement>(".enter__slide"),
        );
      if (!slides().length || !cta) return;

      const seen = wasEnterSeen();

      /* ---- 1. intro: the interface settles in. The veil lifting and the
              first frame's drift are CSS keyframes (see globals.css), so the
              hero photo never waits on this scope to be built. ---- */
      createTimeline({ defaults: { ease: EASE.out }, onComplete: markEnterSeen }).add(
        ".enter__fade",
        { opacity: [0, 1], y: [14, 0], duration: seen ? DUR.fast : DUR.base },
        stagger(seen ? 40 : 90, { start: seen ? 0 : 520 }),
      );

      /* ---- the CTA reveals character by character. revealChars retires any
              previous split of this element first, so a re-run of this scope
              can never split an already-split node. ---- */
      const split = revealChars(cta, (chars) => {
        focusCta();
        return animate(chars, {
          opacity: [0, 1],
          y: ["110%", "0%"],
          duration: seen ? DUR.fast : DUR.slow,
          ease: EASE.out,
          delay: stagger(seen ? 16 : 34, { from: "center", start: seen ? 0 : 300 }),
          onComplete: () => {
            settledRef.current = true;
          },
        });
      });
      // The scrim behind the letters comes up with them.
      animate(cta, {
        "--scrim": [0, 1],
        duration: seen ? DUR.fast : DUR.slow,
        ease: EASE.out,
        delay: seen ? 0 : 300,
      });

      /* ---- 2. the slideshow, run by the engine rather than setInterval so
              it pauses with the tab and is torn down with the scope ---- */
      let index = 0;
      let timer: Timer | null = null;
      /** The Ken Burns drifts in flight — what Pause has to freeze. The
       *  crossfades are left to finish so Pause never strands a half-blend. */
      const drifts = new Set<JSAnimation>();

      const requestMount = (count: number) =>
        setMounted((n) => Math.min(total, Math.max(n, count)));

      const nextSlide = () => {
        const els = slides();
        for (let step = 1; step < total; step++) {
          const i = (index + step) % total;
          const el = els[i];
          if (!el) {
            // Not in the DOM yet: ask for it and hold this frame.
            requestMount(i + 1);
            return -1;
          }
          // Still downloading: hold rather than crossfade to black.
          if (!el.complete) return -1;
          if (el.naturalWidth > 0) return i;
          // Failed to load: skip it.
        }
        return -1;
      };

      if (total > 1) {
        timer = createTimer({
          duration,
          loop: true,
          onLoop: () => {
            if (leavingRef.current) return;
            const nextIndex = nextSlide();
            if (nextIndex < 0) return;

            const els = slides();
            const prev = els[index];
            const next = els[nextIndex];
            index = nextIndex;

            animate(prev, { opacity: 0, duration: 1200, ease: EASE.inOut });
            utils.set(next, { scale: 1.09 });
            animate(next, { opacity: 1, duration: 1200, ease: EASE.inOut });
            // Slow drift across the whole dwell — the frame is never still.
            const drift: JSAnimation = animate(next, {
              scale: 1,
              duration: duration + 1400,
              ease: EASE.scrub,
              onComplete: () => drifts.delete(drift),
            });
            drifts.add(drift);
            if (counter) counter.textContent = pad(index + 1);
            // One slide ahead, so it has a full dwell to download.
            requestMount(index + 2);
          },
        });
      }

      self.add("setPaused", (on: boolean) => {
        if (on) {
          timer?.pause();
          drifts.forEach((d) => d.pause());
        } else {
          timer?.resume();
          drifts.forEach((d) => d.resume());
        }
      });
      if (pausedRef.current) {
        timer?.pause();
      }

      /* ---- 3. pointer parallax: photo and overlay drift apart ---- */
      if (!self.matches.touch && stack && overlay) {
        const photo = createAnimatable(stack, {
          x: { duration: 1200, ease: EASE.out },
          y: { duration: 1200, ease: EASE.out },
        });
        const text = createAnimatable(overlay, {
          x: { duration: 1600, ease: EASE.out },
          y: { duration: 1600, ease: EASE.out },
        });

        const onMove = (e: globalThis.MouseEvent) => {
          const dx = e.clientX / window.innerWidth - 0.5;
          const dy = e.clientY / window.innerHeight - 0.5;
          photo.x(dx * -34);
          photo.y(dy * -34);
          text.x(dx * 14);
          text.y(dy * 14);
        };
        window.addEventListener("mousemove", onMove, { passive: true });
        cleanups.push(() => window.removeEventListener("mousemove", onMove));
      }

      /* ---- 4. hover: a ripple down the letters ---- */
      self.add("hoverCta", (on: boolean) => {
        // Read the characters at call time: a resize may have re-split them.
        animate(split.chars as HTMLElement[], {
          y: on ? ["0%", "-26%", "0%"] : "0%",
          duration: on ? 520 : 260,
          ease: EASE.out,
          delay: stagger(22, { from: "first" }),
        });
      });

      /* ---- 5. exit: the frame pushes in, letters scatter, paper wipes up ---- */
      self.add("leave", (go: () => void) => {
        const current = slides()[index];
        // The first frame's drift is a CSS animation, and a running animation
        // outranks anime's inline transform: the push-in below would be ignored
        // until it ended, then snap. Stop it where it stands and carry on from
        // the scale it had reached.
        const reached = new DOMMatrix(getComputedStyle(current).transform).a;
        current.style.animation = "none";
        utils.set(current, { scale: reached });

        createTimeline({ defaults: { ease: EASE.expo } })
          .add(split.chars as HTMLElement[], { opacity: 0, y: "-120%", duration: 460 }, stagger(18, { from: "center" }))
          .add(".enter__fade, .enter__controls", { opacity: 0, duration: 320 }, 0)
          .add(cta, { "--scrim": [1, 0], duration: 320 }, 0)
          .add(current, { scale: 1.22, duration: 900 }, 0)
          .add(curtain, { y: ["101%", "0%"], duration: CURTAIN_MS }, CURTAIN_AT)
          .call(go, PUSH_AT);
      });

      return () => cleanups.forEach((fn) => fn());
    },
    [ready, duration],
  );

  const handleEnter = useCallback(
    (e: MouseEvent<HTMLAnchorElement>) => {
      // Modified clicks belong to the browser: new tab, new window, download.
      if (e.defaultPrevented || e.button !== 0) return;
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      if (leavingRef.current) {
        e.preventDefault();
        return;
      }
      const leave = scope.current?.methods.leave;
      // Without the curtain there is nothing to wait for: let <Link> navigate.
      if (!motionEnabled() || !leave) return;
      e.preventDefault();
      leavingRef.current = true;
      markEnterSeen();

      // The timeline's `.call()` is the intended trigger, but a scope rebuild
      // (a phone rotating mid-exit) reverts the timeline without running it,
      // and leavingRef would then keep the CTA dead for good. Whichever fires
      // first navigates; the other is a no-op.
      let gone = false;
      const go = () => {
        if (gone) return;
        gone = true;
        window.clearTimeout(leaveBackstopRef.current);
        goHome();
      };
      leaveBackstopRef.current = window.setTimeout(go, CURTAIN_AT + CURTAIN_MS);
      leave(go);
    },
    [goHome, scope],
  );

  const setHover = (on: boolean) => {
    if (settledRef.current) scope.current?.methods.hoverCta?.(on);
  };

  const togglePaused = () => {
    const next = !paused;
    pausedRef.current = next;
    setPaused(next);
    scope.current?.methods.setPaused?.(next);
  };

  const rootStyle = {
    "--enter-veil": `${DUR.cinematic}ms`,
    "--enter-veil-return": `${ENTER_RETURN_VEIL_MS}ms`,
    "--enter-settle": `${duration + 1400}ms`,
  } as CSSProperties;

  return (
    <div className={paused ? "enter is-paused" : "enter"} ref={root} style={rootStyle}>
      <div className="enter__stack">
        {/* <picture> lets the browser pick the crop from the HTML alone. Choosing
            it in JS meant the server always shipped the desktop file, and phones
            downloaded it, then re-mounted every slide with the mobile one. */}
        {safeImages.slice(0, mounted).map((image, i) => (
          <picture key={image.mobileSrc}>
            {image.desktopSrc && (
              <source media={MEDIA_DESKTOP} srcSet={image.desktopSrc} />
            )}
            <img
              ref={i === 0 ? firstImgRef : undefined}
              className="enter__slide"
              src={image.mobileSrc}
              alt=""
              aria-hidden="true"
              decoding="async"
              fetchPriority={i === 0 ? "high" : "low"}
              onLoad={i === 0 ? () => setLoaded(true) : undefined}
              onError={i === 0 ? () => setLoaded(true) : undefined}
            />
          </picture>
        ))}
      </div>

      <div className="enter__vignette" aria-hidden="true" />
      <div className="enter__veil" aria-hidden="true" />

      <div className="enter__overlay">
        {/* One row element, not two grid items: two children both claiming
            `grid-row: 1` would auto-place into a second implicit column and
            shrink every row below them. */}
        <header className="enter__topbar">
          <div className="enter__meta">
            <p className="mono enter__fade">Daniel Han</p>
            <p className="mono enter__fade">Software Engineer — New Jersey</p>
          </div>
          <p className="mono enter__counter enter__fade" aria-hidden="true">
            <span className="enter__counter-index">01</span>
            <span> / {pad(safeImages.length)}</span>
          </p>
        </header>

        <Link
          ref={ctaRef}
          href="/home"
          className="enter__cta"
          data-split
          data-cursor="enter"
          onClick={handleEnter}
          onMouseEnter={() => setHover(true)}
          onMouseLeave={() => setHover(false)}
          onFocus={() => setHover(true)}
          onBlur={() => setHover(false)}
          aria-label="Enter site"
        >
          [ enter ]
        </Link>

        {/* Real links for crawlers and for anyone who cannot or will not use
            the CTA — visible, in the site's bracket style, not tucked away. */}
        <div className="enter__controls mono">
          <nav className="enter__nav" aria-label="Site">
            <Link href="/home" className="nav-link hover-highlight enter__link">
              [ gallery ]
            </Link>
            <Link href="/about" className="nav-link hover-highlight enter__link">
              [ about ]
            </Link>
          </nav>
          {/* Hidden by CSS unless motion is on: with nothing moving there is
              nothing to pause. The label is the state, so no aria-pressed. */}
          <button
            type="button"
            className="nav-link hover-highlight enter__link enter__pause"
            onClick={togglePaused}
          >
            {paused ? "[ play ]" : "[ pause ]"}
          </button>
        </div>

        {/* The ticker repeats the top bar word for word, and autoFill clones
            it; none of that is worth reading out. */}
        <div className="enter__ticker enter__fade" aria-hidden="true">
          <Marquee autoFill speed={38} play={motionOn && !paused}>
            <span>
              Software engineer&nbsp;&nbsp;·&nbsp;&nbsp;New Jersey&nbsp;&nbsp;·&nbsp;&nbsp;Crafting great user experiences&nbsp;&nbsp;·&nbsp;&nbsp;Gets it done with quality&nbsp;&nbsp;·&nbsp;&nbsp;
            </span>
          </Marquee>
        </div>
      </div>

      <div className="enter__curtain" aria-hidden="true" />
    </div>
  );
}
