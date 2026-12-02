"use client";

import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { animate, createTimeline, spring, stagger, utils } from "animejs";
import { imageManifest } from "@/lib/imageManifest";
import { DUR, EASE, SPRING, motionEnabled, useAnimeScope } from "@/lib/motion";

interface LightboxProps {
  images: { src: string }[];
  initialIndex: number;
  /** What these photographs are of; numbered per image for the alt text. */
  imageAlt: string;
  onClose: () => void;
}

/**
 * Tracks `.lightbox__figure` in globals.css: the photo is never wider than the
 * width cap, nor taller than the height cap, so its width is the smaller of the
 * two (`--fit-w`, and `--fit-h` times the aspect ratio). Ignoring the height
 * cap handed a portrait photo on a 2x desktop the 2048px original for a box
 * about 570 CSS px wide.
 *
 * Browsers skip a `sizes` entry they cannot parse and try the next, so each
 * precise entry is followed by the plain width-only one it degrades to.
 * `vh`, not the figure's `svh`: older browsers do not know the small-viewport
 * unit, and the difference is a few px that cannot change which file wins.
 */
function photoSizes(aspect: number): string {
  const ar = aspect.toFixed(4);
  return [
    `(max-width: 720px) min(calc(100vw - 32px), calc((100vh - 112px) * ${ar}))`,
    "(max-width: 720px) calc(100vw - 32px)",
    `min(1200px, calc(100vw - 140px), calc((100vh - 140px) * ${ar}))`,
    "min(1200px, calc(100vw - 140px))",
    "calc(100vw - 140px)",
  ].join(", ");
}

/** A click this soon after a swipe ended is the swipe's own, not a tap. A
 *  phone may deliver the synthesized click well after the pointer events. */
const SWIPE_CLICK_GUARD = 350;
/** Outlasts the dismiss timeline (DUR.fast plus its 80ms offset). */
const CLOSE_BACKSTOP = DUR.base;

/** The longest a navigation holds the outgoing photo for the next to decode. */
const DECODE_WAIT = 600;
/** How many photos either side of the current one are fetched ahead of time. */
const PRELOAD_REACH = 2;

/** Touch gesture thresholds, in CSS px. */
const AXIS_LOCK = 10;
const SWIPE_NAV = 50;
const SWIPE_DISMISS = 90;

/**
 * What an <img> needs to show a photo — and what a preloading `Image` needs to
 * fetch the very same file. The two must agree: a preload that picks the
 * 2048px original while the visible <img> picks the 1200px variant warms the
 * wrong URL and the swap waits on a second download anyway.
 */
interface PhotoSources {
  src: string;
  srcSet?: string;
  sizes?: string;
}

function photoSources(src: string): PhotoSources {
  const m = imageManifest[src];
  // The mid variant can be the original itself (a narrow source is not
  // re-encoded), and duplicate width descriptors are invalid in a srcset.
  if (!m || m.midW >= m.w) return { src };
  return {
    src: m.mid,
    srcSet: `${m.mid} ${m.midW}w, ${src} ${m.w}w`,
    sizes: photoSizes(m.w / m.h),
  };
}

/**
 * Lock the page behind the viewer.
 *
 * It has to be <html>, not <body>: `html { overflow-y: auto }` makes the root
 * the viewport's scroller, so <body>'s overflow never propagates and
 * PageDown kept scrolling the page underneath. Taking the scrollbar away
 * widens the layout by its own width, so the gap is handed back as padding.
 */
function lockScroll(): () => void {
  const html = document.documentElement;
  const { overflow, paddingRight } = html.style;
  // Measured first: once overflow is hidden the scrollbar is gone and this is 0.
  const scrollbar = window.innerWidth - html.clientWidth;
  html.style.overflow = "hidden";
  if (scrollbar > 0) html.style.paddingRight = `${scrollbar}px`;
  // Lets the CSS stand the page chrome down while a viewer is open.
  html.dataset.modal = "open";
  return () => {
    html.style.overflow = overflow;
    html.style.paddingRight = paddingRight;
    delete html.dataset.modal;
  };
}

/**
 * A modal dialog lives in the top layer, which paints above every z-index —
 * including the custom pointer, whose system cursor is already hidden. Left
 * alone it would vanish under the photo. Promoting the pointer into the top
 * layer after the dialog opens keeps it above.
 */
function liftCursor(): () => void {
  const html = document.documentElement;
  if (!html.classList.contains("has-custom-cursor")) {
    return () => {};
  }
  const pointers = Array.from(
    document.querySelectorAll<HTMLElement>(".cursor-dot, .cursor-ring"),
  );
  const lifted: HTMLElement[] = [];
  pointers.forEach((el) => {
    try {
      el.setAttribute("popover", "manual");
      el.showPopover();
      lifted.push(el);
    } catch {
      el.removeAttribute("popover");
    }
  });

  // Without the Popover API the custom pointer stays under the dialog while
  // the stylesheet still hides the system one, leaving no pointer at all.
  const handedBack = lifted.length < pointers.length;
  if (handedBack) html.classList.remove("has-custom-cursor");

  return () => {
    for (const el of lifted) {
      try {
        el.hidePopover();
      } catch {
        // Already gone with the dialog; nothing to undo.
      }
      el.removeAttribute("popover");
    }
    // Only if the cursor is still mounted: its own teardown removes the class,
    // and putting it back would hide the system pointer with nothing to show.
    if (handedBack && pointers.some((el) => el.isConnected)) {
      html.classList.add("has-custom-cursor");
    }
  };
}

function fadeIn(img: HTMLImageElement) {
  if (motionEnabled()) {
    animate(img, { opacity: [0, 1], duration: DUR.micro, ease: EASE.out });
  } else {
    img.style.opacity = "1";
  }
}

interface PhotoProps {
  src: string;
  alt: string;
  state: "in" | "out";
  /** Whether the full image had already been decoded when this photo mounted. */
  decoded: boolean;
}

/**
 * One photograph, laid out from the manifest's dimensions so its box exists
 * from the first frame — the grid thumbnail fills it immediately and the full
 * image fades in over the top once it lands.
 */
const Photo: React.FC<PhotoProps> = ({ src, alt, state, decoded }) => {
  const m = imageManifest[src];
  // Fixed at mount: a decode finishing later must not cut short the fade-in.
  const [startedDecoded] = useState(decoded);
  // `load` fires again whenever srcset re-selects a candidate (a resize, a
  // rotation). The photo is already showing then; fading it from 0 is a blink.
  const fadedRef = useRef(false);
  const style = m
    ? ({ "--ar": m.w / m.h, "--nw": m.w } as React.CSSProperties)
    : undefined;

  return (
    <figure
      className="lightbox__figure"
      data-state={state}
      aria-hidden={state === "out" || undefined}
      style={style}
    >
      {m && (
        <img
          className="lightbox__thumb"
          src={m.thumb}
          alt=""
          draggable={false}
        />
      )}
      <img
        className="lightbox__img"
        {...photoSources(src)}
        alt={alt}
        draggable={false}
        decoding="async"
        style={startedDecoded ? { opacity: 1 } : undefined}
        onLoad={
          startedDecoded
            ? undefined
            : (e) => {
                if (fadedRef.current) return;
                fadedRef.current = true;
                fadeIn(e.currentTarget);
              }
        }
      />
    </figure>
  );
};

interface Preloaded {
  /** Held so the browser keeps the decoded bitmap while it may be needed. */
  img: HTMLImageElement;
  done: Promise<void>;
  ok: boolean;
}

interface Gesture {
  id: number;
  x: number;
  y: number;
  dx: number;
  dy: number;
  axis: "x" | "y" | null;
}

const Lightbox: React.FC<LightboxProps> = ({
  images,
  initialIndex,
  imageAlt,
  onClose,
}) => {
  const total = images.length;
  const [index, setIndex] = useState(initialIndex);
  /** The photo being faded out while the next one arrives. */
  const [leaving, setLeaving] = useState<number | null>(null);

  const stageRef = useRef<HTMLDivElement>(null);
  /** What is on screen, and where the user is heading (they differ while a
   *  photo is still decoding and another arrow press lands). */
  const shownRef = useRef(initialIndex);
  const targetRef = useRef(initialIndex);
  const navTokenRef = useRef(0);
  const directionRef = useRef(1);
  const closingRef = useRef(false);
  const finishedRef = useRef(false);
  const unmountedRef = useRef(false);
  const gestureRef = useRef<Gesture | null>(null);
  /** When the last swipe let go, to tell its trailing click from a real tap. */
  const swipeEndedAtRef = useRef(-Infinity);
  /** Fires `finish` if the dismiss animation never gets to report back. */
  const closeBackstopRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** The entrance has played; a rebuilt scope must not play it again. */
  const openedRef = useRef(false);
  const cacheRef = useRef(new Map<string, Preloaded>());

  // Latest callback without making it a dependency of everything below.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const altFor = (i: number) => `${imageAlt} — photo ${i + 1} of ${total}`;

  const { root: dialogRef, scope } = useAnimeScope<HTMLDialogElement>((self) => {
    const overlay = self.root as HTMLElement;

    if (openedRef.current) {
      // A media query flipping (a phone rotating) rebuilds this scope, which
      // first undoes every animation in it, including the overlay's opacity,
      // which CSS starts at 0. The viewer is already open, so put it back
      // rather than replaying the entrance.
      if (closingRef.current) {
        // The undone dismiss timeline will never report back.
        finish();
      } else {
        utils.set(overlay, { opacity: 1 });
      }
      // An undone swap never ran its onComplete, which is what retires the
      // outgoing photo; left alone it would sit under the new one.
      setLeaving(null);
    } else {
      createTimeline({
        onComplete: () => {
          openedRef.current = true;
        },
      })
        .add(overlay, { opacity: [0, 1], duration: DUR.fast, ease: EASE.out }, 0)
        .add(
          ".lightbox__figure",
          { opacity: [0, 1], scale: [0.94, 1], ease: spring(SPRING.pop) },
          60,
        )
        .add(
          ".lightbox__chrome",
          { opacity: [0, 1], y: [10, 0], duration: DUR.fast, ease: EASE.out },
          stagger(50, { start: 140 }),
        );
    }

    // Called once the next photo is in the DOM: it enters from the side you
    // asked for while the previous one fades out underneath it.
    self.add("swap", (dir: number, from: number | null) => {
      animate('.lightbox__figure[data-state="in"]', {
        opacity: [0, 1],
        x: [dir * 44, 0],
        duration: DUR.base,
        ease: EASE.expo,
      });
      if (from === null) return;
      animate('.lightbox__figure[data-state="out"]', {
        opacity: 0,
        duration: DUR.micro,
        ease: EASE.out,
        // Only clear our own photo: a faster second swap may already have
        // handed the slot to a newer one.
        onComplete: () => setLeaving((cur) => (cur === from ? null : cur)),
      });
    });

    self.add("dismiss", (done: () => void) => {
      createTimeline({ defaults: { ease: EASE.out } })
        .add(".lightbox__figure", { opacity: 0, scale: 0.96, duration: DUR.fast }, 0)
        .add(".lightbox__chrome", { opacity: 0, duration: DUR.micro }, 0)
        .add(overlay, { opacity: 0, duration: DUR.fast, onComplete: done }, 80);
    });
  });

  // Everything that ends the viewer funnels through here, exactly once.
  const finish = useCallback(() => {
    if (finishedRef.current) return;
    finishedRef.current = true;
    clearTimeout(closeBackstopRef.current);
    // Closed before the owner hears about it: the page behind a modal dialog
    // is inert, so focus can only go back to the opener once it is not.
    dialogRef.current?.close();
    onCloseRef.current();
  }, [dialogRef]);

  const requestClose = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    const dismiss = scope.current?.methods.dismiss;
    if (!motionEnabled() || !dismiss) {
      finish();
      return;
    }
    // Once closing starts every other control is locked out, so if the dismiss
    // timeline is undone mid-flight (a rotation rebuilding the scope) and its
    // onComplete never fires, nothing else could ever end the viewer.
    closeBackstopRef.current = setTimeout(finish, CLOSE_BACKSTOP);
    dismiss(finish);
  }, [finish, scope]);

  /* ---- fetching ---------------------------------------------------------- */

  const load = useCallback((src: string) => {
    const cache = cacheRef.current;
    const hit = cache.get(src);
    if (hit) return hit.done;

    const { src: url, srcSet, sizes } = photoSources(src);
    const img = new Image();
    if (sizes) img.sizes = sizes;
    if (srcSet) img.srcset = srcSet;
    img.src = url;

    const entry: Preloaded = { img, ok: false, done: Promise.resolve() };
    // A failed decode still resolves: navigation must not hang on a bad file,
    // and the visible <img> is what reports the failure.
    entry.done = img.decode().then(
      () => {
        entry.ok = true;
      },
      () => {},
    );
    cache.set(src, entry);
    return entry.done;
  }, []);

  // The current photo gets the bandwidth first; the neighbours wait for it.
  useEffect(() => {
    let cancelled = false;
    const nearby = Array.from({ length: PRELOAD_REACH }, (_, k) => [k + 1, -(k + 1)])
      .flat()
      .map((d) => images[(((index + d) % total) + total) % total].src);
    const current = images[index].src;

    void load(current).then(() => {
      if (!cancelled) nearby.forEach(load);
    });

    // Bounded memory: only the window around the current photo stays held.
    const keep = new Set([current, ...nearby]);
    cacheRef.current.forEach((_, src) => {
      if (!keep.has(src)) cacheRef.current.delete(src);
    });

    return () => {
      cancelled = true;
    };
  }, [index, images, total, load]);

  const go = useCallback(
    (dir: 1 | -1) => {
      if (total < 2 || closingRef.current) return;
      targetRef.current = (targetRef.current + dir + total) % total;
      const target = targetRef.current;
      const token = ++navTokenRef.current;

      // Hold the outgoing photo until the incoming one can paint, but never
      // longer than DECODE_WAIT: after that the thumbnail has to do.
      const timeout = new Promise<void>((resolve) =>
        setTimeout(resolve, DECODE_WAIT),
      );
      void Promise.race([load(images[target].src), timeout]).then(() => {
        // A later press supersedes this one; only the last destination lands.
        if (token !== navTokenRef.current) return;
        if (unmountedRef.current || closingRef.current) return;
        if (target === shownRef.current) return;

        directionRef.current = dir;
        setLeaving(motionEnabled() ? shownRef.current : null);
        shownRef.current = target;
        setIndex(target);
      });
    },
    [images, total, load],
  );

  const goNext = useCallback(() => go(1), [go]);
  const goPrev = useCallback(() => go(-1), [go]);

  // Layout, not passive, effect: the animation must own the incoming photo
  // before the browser paints it, or it flashes at full opacity first.
  const animatedIndex = useRef(initialIndex);
  useLayoutEffect(() => {
    if (animatedIndex.current === index) return;
    animatedIndex.current = index;
    const swap = scope.current?.methods.swap;
    if (swap) swap(directionRef.current, leaving);
    else setLeaving(null);
  }, [index, leaving, scope]);

  /* ---- dialog lifecycle ---------------------------------------------------- */

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    unmountedRef.current = false;

    const unlock = lockScroll();
    // Guarded because Strict Mode replays effects against the same element.
    if (!dialog.open) dialog.showModal();
    const dropCursor = liftCursor();

    const cache = cacheRef.current;
    return () => {
      unmountedRef.current = true;
      clearTimeout(closeBackstopRef.current);
      dropCursor();
      unlock();
      cache.clear();
    };
  }, [dialogRef]);

  // A close the page did not ask for — a browser refusing to let `cancel` be
  // prevented twice without a user gesture, say — still has to unmount us.
  const handleNativeClose = useCallback(() => {
    if (dialogRef.current?.open) return;
    finish();
  }, [dialogRef, finish]);

  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      // Alt+Arrow is the browser's own back/forward.
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (e.key === "ArrowRight") goNext();
      else if (e.key === "ArrowLeft") goPrev();
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [goNext, goPrev]);

  /* ---- touch ------------------------------------------------------------- */

  const settleStage = () => {
    const stage = stageRef.current;
    if (!stage) return;
    const rest = { x: 0, y: 0, opacity: 1 };
    if (motionEnabled()) {
      animate(stage, { ...rest, duration: DUR.fast, ease: EASE.out });
    } else {
      utils.set(stage, rest);
    }
  };

  const handlePointerDown = (e: React.PointerEvent) => {
    // Mouse users have the arrows, the keyboard and a click on the backdrop;
    // dragging a photo with a mouse should not navigate.
    if (e.pointerType !== "touch" || !e.isPrimary || closingRef.current) return;
    if ((e.target as Element).closest("button")) return;
    // Pinch-zoom is allowed, and once zoomed in a drag is the user moving
    // around the photo, not asking to leave it or turn the page.
    if ((window.visualViewport?.scale ?? 1) > 1.01) return;
    gestureRef.current = {
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      dx: 0,
      dy: 0,
      axis: null,
    };
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    const g = gestureRef.current;
    if (!g || e.pointerId !== g.id) return;
    g.dx = e.clientX - g.x;
    g.dy = e.clientY - g.y;

    if (!g.axis) {
      if (Math.max(Math.abs(g.dx), Math.abs(g.dy)) < AXIS_LOCK) return;
      g.axis = Math.abs(g.dx) > Math.abs(g.dy) ? "x" : "y";
    }

    const stage = stageRef.current;
    if (!stage) return;
    if (g.axis === "x") {
      utils.set(stage, { x: g.dx, y: 0, opacity: 1 });
    } else {
      // Down follows the finger and dims as it goes; up barely moves, since
      // there is nothing up there to reach.
      const y = g.dy > 0 ? g.dy : g.dy * 0.2;
      utils.set(stage, { x: 0, y, opacity: 1 - Math.min(Math.max(g.dy, 0) / 400, 0.5) });
    }
  };

  const handlePointerEnd = (e: React.PointerEvent) => {
    const g = gestureRef.current;
    if (!g || e.pointerId !== g.id) return;
    gestureRef.current = null;

    // A drag that ends on the backdrop must not read as a tap on it.
    if (g.axis) swipeEndedAtRef.current = performance.now();

    // pointercancel is the browser taking the gesture (a pinch, say).
    const cancelled = e.type === "pointercancel";
    if (!cancelled && g.axis === "x" && Math.abs(g.dx) >= SWIPE_NAV) {
      go(g.dx < 0 ? 1 : -1);
    } else if (!cancelled && g.axis === "y" && g.dy >= SWIPE_DISMISS) {
      requestClose();
      return;
    }
    settleStage();
  };

  const handleScrimClick = () => {
    if (performance.now() - swipeEndedAtRef.current < SWIPE_CLICK_GUARD) return;
    requestClose();
  };

  // Rendered into <body> so the viewer never inherits a stacking or overflow
  // context from whatever page opened it.
  return createPortal(
    <dialog
      ref={dialogRef}
      className="lightbox"
      aria-label={altFor(index)}
      // Escape: run the animated close instead of the browser's instant one.
      onCancel={(e) => {
        e.preventDefault();
        requestClose();
      }}
      onClose={handleNativeClose}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerEnd}
      onPointerCancel={handlePointerEnd}
    >
      <button
        type="button"
        onClick={requestClose}
        className="lightbox__chrome lightbox__btn lightbox__close"
        aria-label="Close lightbox"
      >
        [ close ]
      </button>

      {total > 1 && (
        <button
          type="button"
          onClick={goPrev}
          className="lightbox__chrome lightbox__btn lightbox__arrow lightbox__arrow--prev"
          aria-label="Previous image"
        >
          &#8592;
        </button>
      )}

      {/* The click-to-close target is its own layer, behind the photo, rather
          than the whole dialog: the custom cursor labels whatever [data-cursor]
          is nearest, and the photo must not inherit "close" from its parent. */}
      <div
        className="lightbox__scrim"
        data-cursor="close"
        aria-hidden="true"
        onClick={handleScrimClick}
      />

      <div ref={stageRef} className="lightbox__stage">
        {leaving !== null && (
          <Photo
            key={images[leaving].src}
            src={images[leaving].src}
            alt={altFor(leaving)}
            state="out"
            decoded
          />
        )}
        <Photo
          key={images[index].src}
          src={images[index].src}
          alt={altFor(index)}
          state="in"
          decoded={cacheRef.current.get(images[index].src)?.ok === true}
        />
      </div>

      {total > 1 && (
        <button
          type="button"
          onClick={goNext}
          className="lightbox__chrome lightbox__btn lightbox__arrow lightbox__arrow--next"
          aria-label="Next image"
        >
          &#8594;
        </button>
      )}

      {total > 1 && (
        <p
          className="lightbox__chrome lightbox__counter mono"
          aria-hidden="true"
        >
          {String(index + 1).padStart(2, "0")} / {String(total).padStart(2, "0")}
        </p>
      )}

      <p role="status" aria-live="polite" className="sr-only">
        Photo {index + 1} of {total}
      </p>
    </dialog>,
    document.body,
  );
};

export default Lightbox;
