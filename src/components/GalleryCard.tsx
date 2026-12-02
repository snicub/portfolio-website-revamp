"use client";

import { memo, useEffect, useRef, useState } from "react";
import Link from "next/link";
import TextEffect from "./TextEffect";
import { responsive } from "@/lib/imageManifest";

// Tracks `.gallery-grid` in globals.css. With the 4vw page gutters taken out:
// one full-width column to 624px (92vw), two to 899px (~45vw), three after
// (~29vw), where the 1440px page cap pins a card at 424px. A tablet or a
// 2x desktop therefore lands on the mid variant instead of the 2048 original.
const GALLERY_SIZES =
  "(max-width: 624px) 92vw, (max-width: 899px) 45vw, (max-width: 1439px) 29vw, 424px";

interface GalleryCardProps {
  slug: string;
  imageSrc: string;
  altText: string;
  title: string;
  index?: number;
}

/**
 * Pure markup. Every card's motion is orchestrated from the Gallery scope so
 * there is one anime.js Scope for the whole grid instead of one per card.
 */
function GalleryCard({
  slug,
  imageSrc,
  altText,
  title,
  index = 0,
}: GalleryCardProps) {
  const [loaded, setLoaded] = useState(false);
  const imgRef = useRef<HTMLImageElement>(null);

  useEffect(() => {
    if (!loaded && imgRef.current?.complete) setLoaded(true);
  }, [loaded]);

  return (
    <Link href={`/gallery/${slug}`} className="gallery-card" data-cursor="view">
      <div
        className={`frame frame--parallax gallery-card__frame shimmer${loaded ? " is-loaded" : ""}`}
      >
        <img
          ref={imgRef}
          {...responsive(imageSrc, GALLERY_SIZES)}
          alt={altText}
          // Only the first card can be the page's LCP: on a phone the second
          // starts below the fold, and on desktop the first row's cards tie on
          // size so the first one wins. Eager-loading more just spends the
          // first bytes on images nobody is waiting for.
          loading={index === 0 ? "eager" : "lazy"}
          fetchPriority={index === 0 ? "high" : undefined}
          decoding="async"
          onLoad={() => setLoaded(true)}
          onError={() => setLoaded(true)}
        />
        <div className="frame__curtain" aria-hidden="true" />
      </div>
      <div className="gallery-card__meta">
        <span className="gallery-card__index mono" aria-hidden="true">
          {String(index + 1).padStart(2, "0")}
        </span>
        <TextEffect text={title} />
      </div>
    </Link>
  );
}

export default memo(GalleryCard);
