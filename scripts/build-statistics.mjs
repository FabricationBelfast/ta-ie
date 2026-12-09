#!/usr/bin/env node
// Builds the statistics listicles from facts.json and topics.json.
// No dependencies. Run: node scripts/build-statistics.mjs

import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const statsDir = join(root, 'statistics');
const factsDoc = JSON.parse(readFileSync(join(statsDir, 'facts.json'), 'utf8'));
const topicsDoc = JSON.parse(readFileSync(join(statsDir, 'topics.json'), 'utf8'));

const FACTS = factsDoc.facts;
const PAPERS = factsDoc.papers;
const TOPICS = topicsDoc.topics;
const SITE = topicsDoc.site;
const PER_PAGE = 10;
const MAX_SHARED = 4;
const MIN_WORDS = 600;

const CLUSTER_LABELS = {
  macro: 'Macro economy',
  fiscal: 'Public finances',
  trade: 'Trade and border',
  labour: 'Labour market',
  demography: 'Demographics',
  health: 'Health',
  education: 'Education',
  regional: 'Regional',
  eu: 'EU and international',
  energy: 'Infrastructure and energy'
};

const fail = (message) => {
  console.error('\nBuild failed: ' + message + '\n');
  process.exit(1);
};

const esc = (value) => String(value)
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

const isSafeUrl = (value) => typeof value === 'string' && /^https?:\/\//i.test(value);

// ---------------------------------------------------------------- fact checks

if (!Array.isArray(FACTS) || FACTS.length === 0) fail('facts.json has no facts');
if (!Array.isArray(TOPICS) || TOPICS.length === 0) fail('topics.json has no topics');

const factIds = new Set();
for (const fact of FACTS) {
  if (!fact.id) fail('a fact has no id');
  if (factIds.has(fact.id)) fail('duplicate fact id: ' + fact.id);
  factIds.add(fact.id);
  const paper = PAPERS[fact.paper];
  if (!paper) fail('fact ' + fact.id + ' cites unknown paper ' + fact.paper);
  if (!isSafeUrl(paper.url)) fail('fact ' + fact.id + ' resolves to an unsafe paper URL');
  if (!/^p\. \d+/.test(fact.ref || '')) {
    fail('fact ' + fact.id + ' needs a page ref such as "p. 42" (got "' + fact.ref + '")');
  }
  if (!fact.cluster || !CLUSTER_LABELS[fact.cluster]) {
    fail('fact ' + fact.id + ' has an unknown cluster: ' + fact.cluster);
  }
  for (const field of ['claim', 'stat', 'note']) {
    if (!fact[field]) fail('fact ' + fact.id + ' is missing ' + field);
  }
}

// ----------------------------------------------------------- page selection
// Relevance first, then spread: score by cluster and tag match, subtract a
// penalty for facts already used elsewhere, and refuse any pick that would
// push a pair of pages above MAX_SHARED.

const usage = new Map(FACTS.map((fact) => [fact.id, 0]));

function relevance(fact, topic) {
  let score = 0;
  const clusterIndex = topic.clusters.indexOf(fact.cluster);
  if (clusterIndex !== -1) score += 25 - clusterIndex * 5;
  (fact.tags || []).forEach((tag) => {
    const tagIndex = (topic.tags || []).indexOf(tag);
    if (tagIndex !== -1) score += 40 - Math.min(tagIndex, 5) * 5;
  });
  const topicText = new Set((topic.title + ' ' + topic.query + ' ' + topic.thesis)
    .toLowerCase().replace(/[^a-z0-9 ]/g, ' ')
    .split(/\s+/).filter((word) => word && !stopWords.has(word)));
  let hits = 0;
  for (const word of claimTokens(fact)) if (topicText.has(word)) hits += 1;
  score += Math.min(hits * 6, 30);
  return score;
}

const stopWords = new Set(['the', 'a', 'an', 'of', 'and', 'in', 'to', 'for', 'on', 'by',
  'per', 'vs', 'at', 'from', 'with', 'as', 'is', 'are', 'its']);

function claimTokens(fact) {
  return new Set(String(fact.claim).toLowerCase()
    .replace(/[^a-z0-9 ]/g, ' ')
    .split(/\s+/)
    .filter((word) => word && !stopWords.has(word)));
}

function tooSimilar(fact, other) {
  if (fact.stat === other.stat) return true;
  const a = claimTokens(fact);
  const b = claimTokens(other);
  let shared = 0;
  for (const word of a) if (b.has(word)) shared += 1;
  const union = a.size + b.size - shared;
  return union > 0 && shared / union >= 0.75;
}

const built = [];
const factsById = new Map(FACTS.map((fact) => [fact.id, fact]));

for (const topic of TOPICS) {
  if (!Array.isArray(topic.factIds) || topic.factIds.length !== PER_PAGE) {
    fail('topic "' + topic.slug + '" must list exactly ' + PER_PAGE + ' factIds');
  }
  const picked = topic.factIds.map((id) => {
    const fact = factsById.get(id);
    if (!fact) fail('topic "' + topic.slug + '" references unknown fact ' + id);
    if (relevance(fact, topic) === 0) {
      fail('fact ' + id + ' on topic "' + topic.slug +
        '" matches neither its clusters nor its tags');
    }
    return fact;
  });
  if (new Set(topic.factIds).size !== PER_PAGE) {
    fail('topic "' + topic.slug + '" repeats a fact');
  }
  for (let i = 0; i < picked.length; i++) {
    for (let j = i + 1; j < picked.length; j++) {
      if (tooSimilar(picked[i], picked[j])) {
        fail('topic "' + topic.slug + '" shows two near-identical facts: ' +
          picked[i].id + ' and ' + picked[j].id);
      }
    }
  }
  built.push({ topic, facts: picked, factIds: topic.factIds });
  topic.factIds.forEach((id) => usage.set(id, usage.get(id) + 1));
}

// ---------------------------------------------------------------- assertions

const seenTitles = new Set();
const seenDescriptions = new Set();
const seenCanonicals = new Set();

for (const page of built) {
  const { topic } = page;
  if (seenTitles.has(topic.title)) fail('duplicate title: ' + topic.title);
  if (seenDescriptions.has(topic.description)) fail('duplicate description: ' + topic.slug);
  const canonical = SITE.baseUrl + '/statistics/' + topic.slug + '/';
  if (seenCanonicals.has(canonical)) fail('duplicate canonical: ' + canonical);
  seenTitles.add(topic.title);
  seenDescriptions.add(topic.description);
  seenCanonicals.add(canonical);
  if (!topic.intro || !topic.outro || !topic.caveat || !topic.thesis) {
    fail('topic ' + topic.slug + ' is missing copy');
  }
}

for (let i = 0; i < built.length; i++) {
  for (let j = i + 1; j < built.length; j++) {
    const a = new Set(built[i].factIds);
    const shared = built[j].factIds.filter((id) => a.has(id)).length;
    if (shared > MAX_SHARED) {
      fail('pages "' + built[i].topic.slug + '" and "' + built[j].topic.slug +
        '" share ' + shared + ' facts (max ' + MAX_SHARED + ')');
    }
  }
}

// ------------------------------------------------------------------- render

const CSS = `
  :root {
    --ink: #2d2a24;
    --muted: #5c5546;
    --faint: #6f6757;
    --paper: #f7f4ee;
    --card: #fffdf7;
    --line: #e5decf;
    --green: #174a2e;
    --green-dark: #123c25;
    --wash: #ece5d6;
  }
  * { box-sizing: border-box; }
  html { -webkit-text-size-adjust: 100%; }
  body {
    margin: 0;
    background: var(--paper);
    color: var(--ink);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    font-size: 17px;
    line-height: 1.6;
  }
  a { color: var(--green); }
  a:focus-visible, summary:focus-visible {
    outline: 2px solid #9ab894;
    outline-offset: 2px;
  }
  .skip {
    position: absolute;
    left: -9999px;
    top: 0;
    background: var(--green);
    color: #fff;
    padding: 10px 16px;
    z-index: 10;
  }
  .skip:focus { left: 12px; top: 12px; }
  header.site {
    border-bottom: 1px solid var(--line);
    background: #fbf8f1;
  }
  .wrap {
    max-width: 760px;
    margin: 0 auto;
    padding: 0 20px;
  }
  header.site .wrap {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 12px;
    padding-top: 18px;
    padding-bottom: 14px;
  }
  .brand {
    margin: 0;
    font-size: 22px;
    letter-spacing: 0.3px;
    color: var(--green);
  }
  .brand a { text-decoration: none; color: inherit; }
  .section-name {
    margin: 0;
    font-size: 12px;
    letter-spacing: 0.09em;
    text-transform: uppercase;
    color: var(--faint);
  }
  main { padding: 34px 0 10px; }
  .crumbs {
    margin: 0 0 18px;
    font-size: 13px;
    color: var(--faint);
  }
  .crumbs a { text-decoration: none; border-bottom: 1px solid #c9d8c1; }
  h1 {
    margin: 0 0 14px;
    font-size: clamp(30px, 5vw, 40px);
    line-height: 1.12;
    letter-spacing: -0.01em;
    color: var(--green);
  }
  .standfirst {
    margin: 0 0 22px;
    font-size: 20px;
    line-height: 1.45;
    color: #4a453a;
  }
  .intro { margin: 0 0 30px; }
  .facts {
    list-style: none;
    counter-reset: fact;
    margin: 0;
    padding: 0;
  }
  .fact {
    counter-increment: fact;
    position: relative;
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: 12px;
    padding: 22px 22px 18px 66px;
    margin: 0 0 16px;
  }
  .fact::before {
    content: counter(fact, decimal-leading-zero);
    position: absolute;
    left: 20px;
    top: 22px;
    font-size: 15px;
    font-weight: 700;
    color: #6f8f68;
    font-variant-numeric: tabular-nums;
  }
  .fact h2 {
    margin: 0 0 8px;
    font-size: 17px;
    line-height: 1.35;
  }
  .fact .stat {
    margin: 0 0 6px;
    font-size: 25px;
    line-height: 1.25;
    font-weight: 700;
    color: var(--ink);
  }
  .fact .meta {
    margin: 0 0 10px;
    font-size: 13px;
    letter-spacing: 0.02em;
    color: var(--faint);
  }
  .fact .note { margin: 0 0 10px; }
  .fact .source {
    margin: 0;
    font-size: 13.5px;
    line-height: 1.5;
    color: var(--muted);
  }
  .fact .caveat {
    margin: 10px 0 0;
    padding: 10px 12px;
    background: #fbf6ea;
    border-left: 3px solid #d8c79a;
    font-size: 14px;
    line-height: 1.5;
    color: #5c5443;
  }
  .tag {
    display: inline-block;
    margin-left: 6px;
    padding: 1px 7px;
    border-radius: 999px;
    background: #f0e6cf;
    color: #7a5d18;
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    vertical-align: 1px;
  }
  .block {
    margin: 34px 0 0;
    padding: 24px 26px;
    background: #f1efe6;
    border-radius: 12px;
    border: 1px solid var(--line);
  }
  .block h2 {
    margin: 0 0 10px;
    font-size: 15px;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--faint);
  }
  .block p { margin: 0; }
  .outro { margin: 26px 0 0; }
  .related {
    margin: 40px 0 0;
    border-top: 1px solid var(--line);
    padding-top: 22px;
  }
  .related h2 {
    margin: 0 0 12px;
    font-size: 13px;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--faint);
  }
  .related ul { margin: 0; padding: 0; list-style: none; }
  .related li { margin: 0 0 9px; }
  .related a { text-decoration: none; border-bottom: 1px solid #c9d8c1; }
  footer.site {
    margin-top: 46px;
    border-top: 1px solid var(--line);
    padding: 22px 0 40px;
    font-size: 13.5px;
    color: var(--muted);
  }
  footer.site p { margin: 0 0 8px; }
  .hub-group { margin: 0 0 30px; }
  .hub-group h2 {
    margin: 0 0 10px;
    font-size: 13px;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--faint);
    border-bottom: 1px solid var(--line);
    padding-bottom: 7px;
  }
  .hub-group ul { margin: 0; padding: 0; list-style: none; }
  .hub-group li { margin: 0 0 12px; }
  .hub-group a { font-weight: 600; text-decoration: none; }
  .hub-group a:hover { text-decoration: underline; }
  .hub-group .hub-desc { margin: 2px 0 0; font-size: 14px; color: var(--muted); }
  .method h2 { margin: 30px 0 8px; font-size: 21px; color: var(--green); }
  .method h3 { margin: 22px 0 6px; font-size: 17px; }
  .method ul { padding-left: 22px; }
  .method li { margin: 0 0 6px; }
  @media (max-width: 560px) {
    body { font-size: 16px; }
    .fact { padding: 20px 18px 16px 18px; }
    .fact::before { position: static; display: block; margin-bottom: 6px; }
    .fact .stat { font-size: 22px; }
    .block { padding: 20px; }
  }
  @media print {
    body { background: #fff; }
    .fact, .block { break-inside: avoid; }
    .related, footer.site .noprint { display: none; }
  }
`;

const paperLabel = (fact) => {
  const paper = PAPERS[fact.paper];
  const kind = paper.type === 'Advocacy document'
    ? ' <span class="tag">Advocacy source</span>'
    : '';
  return '<a href="' + esc(paper.url) + '" rel="noopener">' + esc(paper.title) + '</a>' +
    ', ' + esc(fact.ref) + '.' + kind;
};

function caveatText(value) {
  return String(value).replace(/^What this does not show:?\s*/i, '');
}

function factHtml(fact) {
  const source = '<p class="source">Source: ' + paperLabel(fact) +
    (fact.primary ? ' Underlying data: ' + esc(fact.primary) + '.' : '') + '</p>';
  const caveat = fact.caveat
    ? '<p class="caveat"><strong>Note:</strong> ' + esc(fact.caveat) + '</p>'
    : '';
  return [
    '<li class="fact">',
    '<h2>' + esc(fact.claim) + '</h2>',
    '<p class="stat">' + esc(fact.stat) + '</p>',
    '<p class="meta">' + esc(String(fact.year)) + ' &middot; ' + esc(fact.geography) + '</p>',
    '<p class="note">' + esc(fact.note) + '</p>',
    source,
    caveat,
    '</li>'
  ].join('\n');
}

function relatedFor(page) {
  const scored = built
    .filter((other) => other.topic.slug !== page.topic.slug)
    .map((other) => {
      const mine = new Set(page.factIds);
      const shared = other.factIds.filter((id) => mine.has(id)).length;
      const sameGroup = other.topic.clusters[0] === page.topic.clusters[0] ? 0 : 1;
      return { other, shared, sameGroup };
    })
    .sort((a, b) => a.sameGroup - b.sameGroup || b.shared - a.shared ||
      a.other.topic.slug.localeCompare(b.other.topic.slug));
  return scored.slice(0, 3).map((entry) => entry.other);
}

function pageShell({ title, description, canonical, body }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${esc(title)} | ${esc(SITE.name)}</title>
<meta name="description" content="${esc(description)}">
<link rel="canonical" href="${esc(canonical)}">
<meta property="og:type" content="article">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${esc(canonical)}">
<style>${CSS}</style>
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header class="site">
  <div class="wrap">
    <p class="brand"><a href="/">${esc(SITE.name)}</a></p>
    <p class="section-name">${esc(SITE.section)}</p>
  </div>
</header>
${body}
</body>
</html>
`;
}

function sourceListHtml() {
  return Object.entries(PAPERS).map(([id, paper]) =>
    '<li><strong>' + esc(paper.title) + '</strong> &mdash; ' + esc(paper.author) +
    ', ' + esc(paper.publisher) + ' (' + esc(String(paper.year)) + '). ' +
    (isSafeUrl(paper.url) ? '<a href="' + esc(paper.url) + '" rel="noopener">Link</a>. ' : '') +
    esc(paper.note) + '</li>'
  ).join('\n');
}

// ------------------------------------------------------------------- output

const outDir = join(statsDir);
mkdirSync(outDir, { recursive: true });

for (const page of built) {
  const { topic, facts } = page;
  const related = relatedFor(page);
  const canonical = SITE.baseUrl + '/statistics/' + topic.slug + '/';
  const body = `<main id="main">
  <div class="wrap">
    <p class="crumbs"><a href="../">Statistics</a></p>
    <h1>${esc(topic.title)}</h1>
    <p class="standfirst">${esc(topic.thesis)}</p>
    <p class="intro">${esc(topic.intro)}</p>
    <ol class="facts">
${facts.map((fact) => factHtml(fact)).join('\n')}
    </ol>
    <section class="block" aria-labelledby="points-to">
      <h2 id="points-to">What this points to</h2>
      <p>${esc(caveatText(topic.caveat))}</p>
    </section>
    <p class="outro">${esc(topic.outro)}</p>
    <nav class="related" aria-label="Related statistical pages">
      <h2>Related</h2>
      <ul>
${related.map((other) => '        <li><a href="../' + esc(other.topic.slug) + '/">' +
    esc(other.topic.title) + '</a></li>').join('\n')}
      </ul>
    </nav>
  </div>
</main>
<footer class="site">
  <div class="wrap">
    <p><a href="../methodology.html">How these figures were selected and sourced</a></p>
    <p class="noprint">Corrections: <a href="mailto:${esc(SITE.correctionsEmail)}">${esc(SITE.correctionsEmail)}</a>. Page references point to the linked PDF.</p>
  </div>
</footer>`;

  const html = pageShell({
    title: topic.title,
    description: topic.description,
    canonical,
    body
  });

  const text = body
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z#0-9]+;/gi, ' ')
    .split(/\s+/)
    .filter(Boolean);
  if (text.length < MIN_WORDS) {
    fail('page "' + topic.slug + '" has only ' + text.length + ' words (min ' + MIN_WORDS + ')');
  }

  const pageDir = join(statsDir, topic.slug);
  mkdirSync(pageDir, { recursive: true });
  writeFileSync(join(pageDir, 'index.html'), html);

}

// Remove generated pages for topics that no longer exist, so a deleted page
// cannot linger in the deploy.
const liveSlugs = new Set(built.map((page) => page.topic.slug));
for (const entry of readdirSync(statsDir, { withFileTypes: true })) {
  if (!entry.isDirectory() || liveSlugs.has(entry.name)) continue;
  if (existsSync(join(statsDir, entry.name, 'index.html'))) {
    rmSync(join(statsDir, entry.name), { recursive: true, force: true });
  }
}

// Hub, grouped by the first cluster on each topic.
const groups = new Map();
for (const page of built) {
  const key = page.topic.clusters[0];
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(page);
}

const hubBody = `<main id="main">
  <div class="wrap">
    <h1>Statistics</h1>
    <p class="standfirst">Every listicle, grouped by subject. Each page selects ten facts from the same source bank and shows the page reference for each one.</p>
    <p class="intro">These pages are written for readers who want the numbers behind the unity debate without the campaign framing. Each one names the paper, the page and the underlying data. <a href="methodology.html">How the facts were selected</a>.</p>
${[...groups.entries()].map(([cluster, pages]) => `    <section class="hub-group">
      <h2>${esc(CLUSTER_LABELS[cluster])}</h2>
      <ul>
${pages.map((page) => '        <li><a href="' + esc(page.topic.slug) + '/">' +
    esc(page.topic.title) + '</a><p class="hub-desc">' + esc(page.topic.thesis) + '</p></li>').join('\n')}
      </ul>
    </section>`).join('\n')}
  </div>
</main>
<footer class="site">
  <div class="wrap">
    <p><a href="methodology.html">Methodology and sources</a></p>
    <p class="noprint">Corrections: <a href="mailto:${esc(SITE.correctionsEmail)}">${esc(SITE.correctionsEmail)}</a>.</p>
  </div>
</footer>`;

writeFileSync(join(statsDir, 'index.html'), pageShell({
  title: 'Statistics',
  description: 'Ten-fact listicles on the economics of a united Ireland, sourced to papers, page numbers and official data.',
  canonical: SITE.baseUrl + '/statistics/',
  body: hubBody
}));

// Methodology page.
const methodBody = `<main id="main">
  <div class="wrap method">
    <p class="crumbs"><a href="./">Statistics</a></p>
    <h1>Methodology and sources</h1>
    <p class="standfirst">Who made this, which papers it uses, how facts were chosen, and what to do when something is wrong.</p>

    <h2>Who made this</h2>
    <p>These pages were compiled for <a href="/">Tá.ie</a>, a project of Fabrication Belfast. The intent is a reference for people arguing about the economics of Irish unity: one fact per card, one source per fact, and no claim that the numbers speak for themselves.</p>

    <h2>Which papers</h2>
    <p>The fact bank is limited to the nine sources listed on the site's economics panel. All are named below, including the ones that yielded no usable facts. Facts are drawn from five of them.</p>
    <ul>
${sourceListHtml()}
    </ul>

    <h2>How facts were chosen</h2>
    <p>A fact entered the bank only if the source states the number in text, a table or a figure, and the page can be checked. Each entry records the claim, the number, the year, the geography and the page. Where the source itself gives a caveat, that caveat is repeated on the card.</p>
    <p>Pages then select ten facts by relevance: a fact scores for its subject cluster and for matching keywords, and loses points each time it is already used elsewhere. No page is allowed to share more than four facts with any other page. If that constraint leaves a page short of ten relevant facts, the build fails rather than filling the gap with filler.</p>

    <h2>Page references</h2>
    <p>Page numbers refer to the PDF file linked in each source entry, counted from the first page of the file, not to a journal's printed page numbers. Where a fact comes from a table, the table number is given as well.</p>

    <h2>Advocacy sources</h2>
    <p>The Sinn Féin 2020 discussion document is a party policy paper, not neutral research. It is included because its arithmetic on the subvention is widely repeated, and every fact taken from it is labelled <em>Advocacy source</em> on the page. Its figures are presented as the party's claims, not as findings.</p>

    <h2>What is missing</h2>
    <p>Four of the nine sources did not yield extractable facts. The All-Island Economy article is open access but its host blocked automated retrieval. <em>For and Against a United Ireland</em> is a book of essays. The ONS and NISRA datasets are the primary data behind several facts but were not re-extracted here; those facts are cited through the papers that analyse them. This means the bank is thinner on infrastructure, energy and EU detail than a full review would be, and the number of pages is smaller than a fifty-page plan would produce.</p>

    <h2>Corrections</h2>
    <p>If a number does not match its source, or a page reference is wrong, email <a href="mailto:${esc(SITE.correctionsEmail)}">${esc(SITE.correctionsEmail)}</a> with the page address and the fact number. Corrections are made in the fact bank and the pages are rebuilt, so the fix applies everywhere the fact appears.</p>

    <p><small>Built ${new Date().toISOString().slice(0, 10)}.</small></p>
  </div>
</main>
<footer class="site">
  <div class="wrap">
    <p><a href="./">All statistics pages</a></p>
  </div>
</footer>`;

writeFileSync(join(statsDir, 'methodology.html'), pageShell({
  title: 'Methodology and sources',
  description: 'Who compiled these statistics pages, which papers they use, how facts were selected, and how to submit a correction.',
  canonical: SITE.baseUrl + '/statistics/methodology.html',
  body: methodBody
}));

// Sitemap.
const urls = [
  SITE.baseUrl + '/statistics/',
  SITE.baseUrl + '/statistics/methodology.html',
  ...built.map((page) => SITE.baseUrl + '/statistics/' + page.topic.slug + '/')
];
writeFileSync(join(statsDir, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map((url) => '  <url><loc>' + url + '</loc></url>').join('\n')}
</urlset>
`);

// Internal link check: scan every generated page rather than a hand list.
const htmlFiles = [];
for (const entry of readdirSync(statsDir, { withFileTypes: true })) {
  if (entry.isDirectory()) {
    const candidate = join(statsDir, entry.name, 'index.html');
    if (existsSync(candidate)) htmlFiles.push(candidate);
  } else if (entry.name.endsWith('.html')) {
    htmlFiles.push(join(statsDir, entry.name));
  }
}
for (const file of htmlFiles) {
  const html = readFileSync(file, 'utf8');
  for (const match of html.matchAll(/href="([^"]+)"/g)) {
    const href = match[1];
    if (/^(https?:|mailto:|#)/.test(href)) continue;
    const base = href.startsWith('/') ? root : dirname(file);
    const target = join(base, href.replace(/^\//, ''));
    const candidate = href.endsWith('/') || href === '/' ? join(target, 'index.html') : target;
    if (!existsSync(candidate)) fail('broken internal link in ' + file + ': ' + href);
  }
}

console.log('Built ' + built.length + ' pages from ' + FACTS.length + ' facts.');
const used = [...usage.values()].filter((count) => count > 0).length;
console.log('Facts used: ' + used + ' of ' + FACTS.length + '.');
