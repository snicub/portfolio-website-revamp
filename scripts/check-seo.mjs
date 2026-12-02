// Structural checks on the metadata and JSON-LD actually emitted into the
// exported HTML — not on the source that was meant to produce it.
//
// Checks each page for: exactly one JSON-LD block that parses; a @graph whose
// nodes all declare a type; unique @ids; no reference to an @id the page
// never defines; the Person / WebSite / BreadcrumbList nodes; a page node
// whose url is the page's own canonical; and the head tags that social
// previews and snippets are built from.
//
// Then, across the site: the identity signals an answer engine leans on (the
// Person's handle, GitHub identifier, employer @id and role start date; crawlable
// links from the root page; the About page's visible text) and that no résumé
// PDF has crept back into the deploy.
//
// Run: npm run build && npm run check:seo
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(root, "out");

if (!existsSync(OUT)) {
  console.error("No out/ directory — run `npm run build` first.");
  process.exit(1);
}

function walk(dir) {
  return readdirSync(dir).flatMap((f) => {
    const full = path.join(dir, f);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
}

const files = walk(OUT);
const pages = files.filter((f) => f.endsWith(".html"));
let fail = 0;
const problem = (page, msg) => {
  console.log(`  ✗ ${path.relative(OUT, page)}: ${msg}`);
  fail++;
};

for (const page of pages) {
  const html = readFileSync(page, "utf8");
  const blocks = [
    ...html.matchAll(
      /<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g,
    ),
  ].map((m) => m[1]);

  const rel = path.relative(OUT, page);
  // Not pages: the 404 shell and the Search Console token file.
  if (rel === "404.html" || rel.startsWith("google")) continue;

  if (blocks.length !== 1) {
    problem(page, `expected exactly 1 JSON-LD block, found ${blocks.length}`);
    continue;
  }

  let data;
  try {
    data = JSON.parse(blocks[0].replace(/\\u003c/g, "<"));
  } catch (e) {
    problem(page, `JSON parse failed: ${e.message}`);
    continue;
  }

  if (data["@context"] !== "https://schema.org")
    problem(page, "missing @context");
  const graph = data["@graph"];
  if (!Array.isArray(graph)) {
    problem(page, "missing @graph");
    continue;
  }

  // Every node must declare a type.
  for (const node of graph)
    if (!node["@type"]) problem(page, `node without @type: ${JSON.stringify(node).slice(0, 80)}`);

  // @ids must be unique within the graph.
  const ids = graph.map((n) => n["@id"]).filter(Boolean);
  const dupes = ids.filter((id, i) => ids.indexOf(id) !== i);
  if (dupes.length) problem(page, `duplicate @id: ${[...new Set(dupes)].join(", ")}`);

  // Every internal { "@id": ... } reference must resolve to a defined node.
  const defined = new Set(ids);
  const refs = new Set();
  (function scan(v) {
    if (Array.isArray(v)) return v.forEach(scan);
    if (v && typeof v === "object") {
      const keys = Object.keys(v);
      if (keys.length === 1 && keys[0] === "@id") refs.add(v["@id"]);
      else Object.values(v).forEach(scan);
    }
  })(graph);
  for (const r of refs)
    if (!defined.has(r)) problem(page, `dangling @id reference: ${r}`);

  // The things that must be on every page.
  for (const type of ["Person", "WebSite", "BreadcrumbList"])
    if (!graph.some((n) => n["@type"] === type))
      problem(page, `no ${type} node`);

  // What lets a crawler tell this Daniel Han from the others. Guarded on the
  // node existing — its absence is already reported above.
  const person = graph.find((n) => n["@type"] === "Person");
  if (person) {
    if (![person.alternateName].flat().includes("snicub"))
      problem(page, 'Person.alternateName does not include "snicub"');

    const handle = person.identifier;
    if (handle?.propertyID !== "GitHub" || handle?.value !== "snicub")
      problem(page, 'Person.identifier is not the GitHub PropertyValue "snicub"');

    if (!person.worksFor?.["@id"]) problem(page, "Person.worksFor has no @id");

    // Dates sit on a Role wrapping the Occupation, not on worksFor.
    const dated = [person.hasOccupation]
      .flat()
      .some((r) => r?.["@type"] === "Role" && /^\d{4}-\d{2}$/.test(r.startDate ?? ""));
    if (!dated)
      problem(page, "Person.hasOccupation has no Role with a YYYY-MM startDate");
  }

  // Head-level metadata.
  const canonical = html.match(/<link rel="canonical" href="([^"]+)"/)?.[1];
  if (!canonical) problem(page, "no canonical link");

  // The page node for *this* URL — a graph may also carry stubs describing
  // other pages it links to, so match on the canonical rather than on type.
  const pageTypes = ["WebPage", "CollectionPage", "ProfilePage", "ImageGallery"];
  const webpage = graph.find(
    (n) => pageTypes.includes(n["@type"]) && n.url === canonical,
  );
  if (!webpage)
    problem(page, `no page node whose url is the canonical ${canonical}`);
  else {
    if (!webpage.breadcrumb) problem(page, "page node has no breadcrumb");
    if (!webpage.description) problem(page, "page node has no description");
    if (!webpage.isPartOf) problem(page, "page node has no isPartOf");
  }

  if (!/<meta name="description"/.test(html)) problem(page, "no meta description");
  if (!/<meta property="og:image"/.test(html)) problem(page, "no og:image");
  if (!/<meta property="og:title"/.test(html)) problem(page, "no og:title");

  const h1 = [...html.matchAll(/<h1[^>]*>/g)].length;
  if (h1 !== 1) problem(page, `expected 1 <h1>, found ${h1}`);
}

/* ---- site-wide identity checks ------------------------------------------ */

// The root page is where a crawler lands first. If the only way onward is a
// click handler, the gallery and About page are undiscoverable from it.
const indexPage = path.join(OUT, "index.html");
if (!existsSync(indexPage)) {
  problem(indexPage, "missing");
} else {
  const html = readFileSync(indexPage, "utf8");
  for (const href of ["/home", "/about"])
    if (!new RegExp(`<a\\b[^>]*\\shref="${href}"`).test(html))
      problem(indexPage, `no crawlable <a href="${href}">`);
}

// What a reader — or a model fed the rendered page — actually sees. The head
// and every script/style block go, since JSON-LD and the RSC payload would
// satisfy a naive substring check on their own.
const visibleText = (html) =>
  html
    .replace(/<head[\s\S]*?<\/head>/g, " ")
    .replace(/<(script|style|noscript)\b[\s\S]*?<\/\1>/g, " ")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");

// cleanUrls on Firebase serves /about from about.html; fall back to a folder
// index in case trailingSlash is ever switched on.
const aboutPage = [
  path.join(OUT, "about.html"),
  path.join(OUT, "about", "index.html"),
].find(existsSync);
if (!aboutPage) {
  problem(path.join(OUT, "about.html"), "missing");
} else {
  // The At-a-glance paragraph itself, not the page around it: the lede already
  // says "The New York Times" and the GitHub link label says "snicub", so a
  // page-wide substring check passes with the paragraph gone.
  const html = readFileSync(aboutPage, "utf8");
  const glance = html.match(
    /<(\w+)\b[^>]*\sclass="[^"]*\babout__glance\b[^"]*"[^>]*>([\s\S]*?)<\/\1>/,
  )?.[2];
  if (glance === undefined) {
    problem(aboutPage, 'no server-rendered element with class "about__glance"');
  } else {
    const text = visibleText(glance);
    for (const needle of [
      "The New York Times",
      "snicub",
      "September 2026",
      "New York City",
    ])
      if (!text.includes(needle))
        problem(aboutPage, `At-a-glance paragraph lacks "${needle}"`);
  }
}

// llms.txt is hand-assembled from Markdown, so a refactor can quietly turn
// the contact links back into bare URLs.
const llms = path.join(OUT, "llms.txt");
if (!existsSync(llms)) {
  problem(llms, "missing");
} else if (!readFileSync(llms, "utf8").includes("[GitHub](https://github.com/snicub)")) {
  problem(llms, "no Markdown GitHub link to github.com/snicub");
}

// The old résumé listed a past employer as current and carried a personal
// phone number. Neither the file nor a link to it should ship.
for (const f of files)
  if (/^resume\.pdf$/i.test(path.basename(f))) problem(f, "résumé PDF is in the build output");
for (const page of pages)
  if (/Resume\.pdf/i.test(readFileSync(page, "utf8")))
    problem(page, 'references "Resume.pdf"');

if (fail === 0) {
  console.log(`✓ ${pages.length} pages, no structured-data or identity problems`);
} else {
  console.log(`\n${fail} problem(s) across ${pages.length} pages`);
  process.exit(1);
}
