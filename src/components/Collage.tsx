"use client";

import React, { memo, useCallback, useRef, useState } from "react";
import { animate, createTimeline, onScroll, utils } from "animejs";
import Lightbox from "./Lightbox";
import { responsive } from "@/lib/imageManifest";
import { DUR, EASE, drift, enterView, passThrough, useAnimeScope } from "@/lib/motion";

// Tracks `.collage` in globals.css: two columns to 720px (46vw - 4px is one
// column after the 4vw page gutters and the 8px gap), then auto-fill 230px+
// columns — still two (wide) ones to 777px, three or more beyond.
const COLLAGE_SIZES =
  "(max-width: 720px) calc(46vw - 4px), (max-width: 777px) 350px, 300px";

interface CollageProps {
  plpImages: { src: string }[] | undefined;
  /** What these photographs are of, numbered per image. Feeds both the alt
   *  text and the button label — "Collage 3" tells a search engine and a
   *  screen-reader user exactly nothing. */
  imageAlt: string;
}

const CollageImage: React.FC<{
  src: string;
  alt: string;
  onClick: (trigger: HTMLButtonElement) => void;
}> = memo(({ src, alt, onClick }) => {
  return (
    <button
      type="button"
      className="collage__item"
      onClick={(e) => onClick(e.currentTarget)}
      data-cursor="open"
      aria-haspopup="dialog"
      aria-label={`Open ${alt} full screen`}
    >
      {/* Curtain only — see the note on the hero in PLPContent. */}
      <div className="frame frame--parallax">
        <img
          {...responsive(src, COLLAGE_SIZES)}
          alt={alt}
          // Lazy, all of them: the hero above is the page's LCP, and eager
          // collage frames only competed with it for the first bytes. On a
          // phone the first rows sit inside the browser's lazy-load margin,
          // so they start fetching immediately anyway; low priority is what
          // keeps them behind the hero.
          loading="lazy"
          fetchPriority="low"
          decoding="async"
        />
        <div className="frame__curtain" aria-hidden="true" />
      </div>
    </button>
  );
});

CollageImage.displayName = "CollageImage";

const Collage: React.FC<CollageProps> = ({ plpImages, imageAlt }) => {
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  // The button that opened the viewer. Not document.activeElement: Safari does
  // not focus a button on click, so by then it would just be <body>.
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const closeLightbox = useCallback(() => {
    setSelectedIndex(null);
    // The viewer has already closed its dialog by now, so the page is no
    // longer inert and this lands. preventScroll: the page is where it was.
    triggerRef.current?.focus({ preventScroll: true });
    triggerRef.current = null;
  }, []);

  // Same two-observer pattern as the home grid, so the whole site reveals
  // photographs the same way: a curtain wipes, then the frame keeps drifting.
  const { root } = useAnimeScope<HTMLDivElement>(
    (self) => {
      const items = utils.$(".collage__item") as HTMLElement[];
      const motion = drift(!!self.matches.touch);

      items.forEach((item, i) => {
        const img = item.querySelector("img") as HTMLElement | null;
        const curtain = item.querySelector(".frame__curtain") as HTMLElement | null;
        if (!img || !curtain) return;

        // A per-column offset keeps rows from landing in lockstep.
        const lag = (i % 3) * 90;

        createTimeline({ autoplay: onScroll(enterView(item)) })
          .add(curtain, { y: ["0%", "-101%"], duration: DUR.base, ease: EASE.expo }, lag)
          .add(img, { scale: [1.2, 1], duration: 1200, ease: EASE.expo }, lag);

        animate(img, {
          y: motion.range,
          ease: EASE.scrub,
          autoplay: onScroll(passThrough(item, motion.sync)),
        });
      });
    },
    [plpImages],
  );

  if (!plpImages?.length) return null;

  return (
    <>
      <div className="collage" ref={root}>
        {plpImages.map((image, index) => (
          <CollageImage
            key={image.src}
            src={image.src}
            alt={`${imageAlt} — photo ${index + 1} of ${plpImages.length}`}
            onClick={(trigger) => {
              triggerRef.current = trigger;
              setSelectedIndex(index);
            }}
          />
        ))}
      </div>
      {selectedIndex !== null && (
        <Lightbox
          images={plpImages}
          initialIndex={selectedIndex}
          imageAlt={imageAlt}
          onClose={closeLightbox}
        />
      )}
    </>
  );
};

export default Collage;
