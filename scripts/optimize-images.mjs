/**
 * Build-time image optimizer.
 *
 * For every image referenced from `src/` it:
 *   1. auto-orients (bakes EXIF rotation into pixels), caps the long edge to
 *      MAX_EDGE, and re-encodes to webp in place (replacing JPG/PNG sources).
 *   2. for gallery/PLP grid images, also emits two smaller siblings:
 *        `<name>-thumb.webp`  long edge <= THUMB_EDGE  (half-width grid slots)
 *        `<name>-1200.webp`   width      <= MID_WIDTH  (full-width phone slots)
 *      The lightbox keeps the full image.
 *   3. writes a typed manifest to `src/lib/imageManifest.ts` (intrinsic
 *      dimensions + variant paths) consumed by the grid components.
 *
 * Idempotent: already-optimized webp files (<= MAX_EDGE) and existing variants
 * are skipped, so re-running it (e.g. via the `prebuild` hook) is cheap and lossless.
 * Variants are rebuilt only when their full image was re-encoded this run, or
 * is newer than the variant (a source photo was swapped for another webp).
 *
 * Run with:  npm run optimize:images
 */
import sharp from "sharp";
import {
  readdirSync,
  readFileSync,
  writeFileSync,
  statSync,
  existsSync,
  rmSync,
} from "fs";
import { join, dirname, basename, extname } from "path";

const ROOT = process.cwd();
const PUBLIC = join(ROOT, "public");
const SRC = join(ROOT, "src");

const MAX_EDGE = 2048; // full image cap (lightbox / full-bleed)
const THUMB_EDGE = 768; // grid thumbnail cap (long edge)
// The mid variant is capped by *width*, not long edge. `srcset` picks by width
// descriptor, and a full-width phone slot at 3x DPR needs ~1100 px across; a
// 1200 px long edge would leave portrait photos only 900 px wide, so the
// browser would skip it and fetch the 2048 original anyway.
const MID_WIDTH = 1200;
const FULL_QUALITY = 78;
const MID_QUALITY = 74;
const THUMB_QUALITY = 70;
const EFFORT = 5;

const THUMB_SUFFIX = "-thumb";
const MID_SUFFIX = `-${MID_WIDTH}`;
// Anything matching is generated output, never a source image.
const DERIVED_RE = new RegExp(`(?:${THUMB_SUFFIX}|${MID_SUFFIX})\\.[a-z0-9]+$`, "i");

const webToDisk = (web) => join(PUBLIC, web.replace(/^\//, ""));
const isGrid = (web) =>
  web.startsWith("/images/gallery/") || web.startsWith("/images/plp/");
const variantPath = (web, suffix) =>
  web.slice(0, -extname(web).length) + suffix + ".webp";
const longEdge = (m) => Math.max(m.width || 0, m.height || 0);

// 1. Collect every /images/... path referenced from source/config files.
// Skip the generated manifest itself — otherwise its own entries keep an image
// "referenced" forever and removals from data.ts never clean up.
const REF_RE = /\/images\/[A-Za-z0-9_\-./]+\.(?:webp|jpe?g|png|gif|avif)/gi;
const MANIFEST_FILE = join(SRC, "lib", "imageManifest.ts");
const referenced = new Set();
(function walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (/\.(tsx?|json)$/.test(e.name) && p !== MANIFEST_FILE) {
      const txt = readFileSync(p, "utf8");
      for (const m of txt.matchAll(REF_RE)) referenced.add(m[0]);
    }
  }
})(SRC);

// Resolve the source file backing a (final, .webp) reference: itself if present,
// otherwise a same-basename sibling with a raster extension (the pre-conversion original).
function findSource(web) {
  const target = webToDisk(web);
  if (existsSync(target)) return target;
  const dir = dirname(target);
  if (!existsSync(dir)) return null;
  const base = basename(target, extname(target));
  for (const f of readdirSync(dir)) {
    if (
      basename(f, extname(f)) === base &&
      /\.(webp|jpe?g|png)$/i.test(f) &&
      !DERIVED_RE.test(f)
    ) {
      return join(dir, f);
    }
  }
  return null;
}

// A variant is written right after its full image, so it is normally the newer
// file; one that is older was derived from a photo that has since been swapped
// out. A fresh clone is the exception to "normally": git checks files out in
// path order, and "-1200" / "-thumb" sort before ".webp", so the full image can
// land a few ms after its variants. The slack keeps that from rebuilding
// every variant on every CI run.
const MTIME_SLACK_MS = 2000;
const isStale = (variantDisk, fullDisk) =>
  statSync(fullDisk).mtimeMs - statSync(variantDisk).mtimeMs > MTIME_SLACK_MS;

// Write a resized sibling of `fullDisk` unless it already exists and is at
// least as new as the full image. Returns the variant's dimensions.
async function ensureVariant(fullDisk, web, resize, quality, rebuild) {
  const disk = webToDisk(web);
  if (!rebuild && existsSync(disk) && !isStale(disk, fullDisk)) {
    const { width, height } = await sharp(disk).metadata();
    return { w: width, h: height, generated: false };
  }
  const { data, info } = await sharp(fullDisk)
    .resize({ ...resize, withoutEnlargement: true })
    .webp({ quality, effort: EFFORT })
    .toBuffer({ resolveWithObject: true });
  writeFileSync(disk, data);
  return { w: info.width, h: info.height, generated: true };
}

const manifest = {};
let fullBefore = 0; // size of full-image sources before this run
let fullAfter = 0; // size of full images after this run
let thumbBytes = 0; // size of grid thumbnails (additive)
let midBytes = 0; // size of mid variants (additive)
const stats = {
  reencoded: 0,
  converted: 0,
  skipped: 0,
  thumbs: 0,
  mids: 0,
  midIsFull: 0,
  missing: [],
  derived: [],
};

for (const web of [...referenced].sort()) {
  if (DERIVED_RE.test(web)) {
    // Never processed: only the full image is a source, and the variants are
    // rebuilt from it. A reference to one is almost always a mistake.
    stats.derived.push(web);
    continue;
  }
  if (extname(web).toLowerCase() !== ".webp") {
    // After the data.ts migration every reference should already be .webp.
    stats.missing.push(`${web} (not webp — update its reference)`);
    continue;
  }

  const src = findSource(web);
  if (!src) {
    stats.missing.push(web);
    continue;
  }

  const target = webToDisk(web);
  const srcMeta = await sharp(src).metadata();
  fullBefore += statSync(src).size;

  let outW;
  let outH;
  const alreadyOptimal =
    src === target && srcMeta.format === "webp" && longEdge(srcMeta) <= MAX_EDGE;

  if (alreadyOptimal) {
    outW = srcMeta.width;
    outH = srcMeta.height;
    stats.skipped++;
  } else {
    const { data, info } = await sharp(src)
      .rotate() // bake EXIF orientation before stripping metadata
      .resize({
        width: MAX_EDGE,
        height: MAX_EDGE,
        fit: "inside",
        withoutEnlargement: true,
      })
      .webp({ quality: FULL_QUALITY, effort: EFFORT })
      .toBuffer({ resolveWithObject: true });
    writeFileSync(target, data);
    outW = info.width;
    outH = info.height;
    if (src !== target) {
      rmSync(src); // remove the original JPG/PNG now that the webp exists
      stats.converted++;
    } else {
      stats.reencoded++;
    }
  }
  fullAfter += statSync(target).size;

  if (!isGrid(web)) continue;

  // Variants are derived from the optimized full image, so a re-encoded full
  // image invalidates both.
  const rebuild = !alreadyOptimal;

  const tWeb = variantPath(web, THUMB_SUFFIX);
  const thumb = await ensureVariant(
    target,
    tWeb,
    { width: THUMB_EDGE, height: THUMB_EDGE, fit: "inside" },
    THUMB_QUALITY,
    rebuild
  );
  if (thumb.generated) stats.thumbs++;
  thumbBytes += statSync(webToDisk(tWeb)).size;

  // An image already no wider than MID_WIDTH has nothing to shrink: its mid
  // variant *is* the full image, so don't write a near-identical duplicate.
  let mWeb = web;
  let mid = { w: outW, h: outH };
  if (outW > MID_WIDTH) {
    mWeb = variantPath(web, MID_SUFFIX);
    mid = await ensureVariant(
      target,
      mWeb,
      { width: MID_WIDTH },
      MID_QUALITY,
      rebuild
    );
    if (mid.generated) stats.mids++;
    midBytes += statSync(webToDisk(mWeb)).size;
  } else {
    stats.midIsFull++;
  }

  manifest[web] = {
    w: outW,
    h: outH,
    thumb: tWeb,
    thumbW: thumb.w,
    thumbH: thumb.h,
    mid: mWeb,
    midW: mid.w,
    midH: mid.h,
  };
}

// 2. Emit the typed manifest consumed by the grid components.
const entries = Object.keys(manifest)
  .sort()
  .map((k) => `  ${JSON.stringify(k)}: ${JSON.stringify(manifest[k])},`)
  .join("\n");

const manifestTs = `// AUTO-GENERATED by scripts/optimize-images.mjs — do not edit by hand.
// Run \`npm run optimize:images\` to regenerate.

export interface ResponsiveImage {
  /** intrinsic width of the full (capped) image */
  w: number;
  /** intrinsic height of the full (capped) image */
  h: number;
  /** small grid thumbnail, long edge <= ${THUMB_EDGE} */
  thumb: string;
  thumbW: number;
  thumbH: number;
  /** mid-size variant, width <= ${MID_WIDTH}; the full image itself when that is already no wider */
  mid: string;
  midW: number;
  midH: number;
}

export const imageManifest: Record<string, ResponsiveImage> = {
${entries}
};

/**
 * Build responsive <img> props for a grid image. The srcSet offers thumbnail,
 * mid and full variants (ascending width) so each slot downloads the smallest
 * file that still covers its CSS width x DPR; \`sizes\` must therefore describe
 * the slot's real layout width, or the browser over- or under-fetches.
 *
 * \`fallback\` picks the plain \`src\` (used by crawlers and as the no-srcset
 * default): the thumbnail for grid tiles, \`"mid"\` for a lead image that should
 * never look soft. Falls back to the original src for any image not in the manifest.
 */
export function responsive(
  src: string,
  sizes: string,
  fallback: "thumb" | "mid" = "thumb",
) {
  const m = imageManifest[src];
  if (!m) return { src, sizes };

  // Skip any candidate no wider than the previous one — a narrow original makes
  // thumb, mid and full collapse onto the same width, and duplicate width
  // descriptors are invalid in srcset.
  const candidates: string[] = [];
  let widest = 0;
  for (const [url, width] of [
    [m.thumb, m.thumbW],
    [m.mid, m.midW],
    [src, m.w],
  ] as const) {
    if (width <= widest) continue;
    candidates.push(\`\${url} \${width}w\`);
    widest = width;
  }

  return { src: m[fallback], srcSet: candidates.join(", "), sizes };
}
`;
writeFileSync(MANIFEST_FILE, manifestTs);

// 3. Report.
const mb = (b) => (b / 1e6).toFixed(2);
console.log("image optimization complete");
console.log(
  `  referenced images processed: ${
    stats.reencoded + stats.converted + stats.skipped
  } (converted ${stats.converted}, re-encoded ${stats.reencoded}, skipped ${stats.skipped})`
);
console.log(`  thumbnails generated this run: ${stats.thumbs}`);
console.log(
  `  ${MID_WIDTH}w variants generated this run: ${stats.mids} ` +
    `(${stats.midIsFull} images already <= ${MID_WIDTH}w reuse the full file)`
);
console.log(`  manifest entries (grid images): ${Object.keys(manifest).length}`);
const savedFull = fullBefore - fullAfter;
if (savedFull > 1e5) {
  console.log(
    `  full images: ${mb(fullBefore)} MB → ${mb(fullAfter)} MB ` +
      `(−${mb(savedFull)} MB, ${((savedFull / fullBefore) * 100).toFixed(1)}% smaller)`
  );
} else {
  console.log(`  full images: ${mb(fullAfter)} MB (already optimized)`);
}
console.log(
  `  grid thumbnails: ${mb(thumbBytes)} MB across ${Object.keys(manifest).length} images`
);
console.log(`  ${MID_WIDTH}w variants: ${mb(midBytes)} MB`);
if (stats.missing.length) {
  console.log("  ⚠ unresolved references:");
  for (const m of stats.missing) console.log(`     - ${m}`);
}
if (stats.derived.length) {
  console.log(
    "  ⚠ references to generated variants (skipped — reference the full image; the variant is derived from it):"
  );
  for (const d of stats.derived) console.log(`     - ${d}`);
}
