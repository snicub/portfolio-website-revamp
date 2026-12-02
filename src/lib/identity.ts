/**
 * Who this site is about, and where else he can be found.
 *
 * Kept free of imports on purpose: `seo.ts` pulls in the image manifest, and
 * the About page is a client component — importing the facts from there would
 * ship the manifest to the browser just to print a name.
 */

export const IDENTITY = {
  fullName: "Daniel Han",
  /** "Dan Han" is how he is searched for; "Dan" is how he introduces himself. */
  nickname: "Dan",
  alternateName: "Dan Han",
  /** The one handle shared by the domain and the GitHub account. */
  handle: "snicub",
  domain: "snicub.com",
  /** The NYT team. The employer and dates live in `data.ts`. */
  team: "Games",
  workCity: "New York City",
  homeRegion: "New Jersey",
} as const;

/** Profiles that identify the same person elsewhere. */
export const PROFILES = {
  github: "https://github.com/snicub",
  linkedin: "https://www.linkedin.com/in/danielhan17/",
  instagram: "https://www.instagram.com/daniel.hannn/",
  youtube: "https://www.youtube.com/@danhantbell",
} as const;
