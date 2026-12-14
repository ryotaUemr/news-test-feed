#!/usr/bin/env node
// Dummy Atom feed generator / checker for feed-reader testing.
// Node.js 22 standard library only. All articles are fictional dummy data.
//
//   node tools/feedgen.mjs build --stage U0 [--now <ISO 8601>] [--reissue <ID>]
//   node tools/feedgen.mjs verify --base <https://<account>.github.io/news-test-feed> --rev <rev>
//
// build:  adds the articles that first appear in the stage to tools/items.json (id, link and
//         published are fixed there and never recalculated), then writes docs/feed-a..d.xml and
//         docs/items/<ID>.html for every article up to the stage. Prints the revision marker.
// verify: fetches the 4 published feeds over HTTPS and checks status 200, an XML Content-Type,
//         the revision marker and the articles (id, link, published, title) against
//         tools/items.json. Retries every 30 s, gives up after 15 min. Exit code 0 = OK, 1 = NG.
//         This is a lightweight structural check (no full XML validation, no feed-reader logic).

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ITEMS_FILE = path.join(ROOT, 'tools', 'items.json');
const DOCS = path.join(ROOT, 'docs');

const STAGES = ['U0', 'U1', 'U2', 'U3'];
const FEEDS = ['a', 'b', 'c', 'd'];
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

const T4_TITLE =
  '[TEST] [偽のリンク](https://example.com) **太字** _斜体_ ~~取消~~ `コード` \\ @everyone @here ' +
  '<@000000000000000001> <@&000000000000000002> <#000000000000000003> A&B <b>';

/**
 * Article definitions per stage. offset: published time relative to the build time of the stage
 * in which the article first appears. linkOf: the article links to another article's URL (+ suffix)
 * instead of its own page (cross-feed duplicate tests).
 */
const DEFINITIONS = {
  U0: [
    { def: 'S-A', feed: 'a', offset: -2 * HOUR },
    { def: 'S-B', feed: 'b', offset: -2 * HOUR },
    { def: 'S-C', feed: 'c', offset: -2 * HOUR },
    { def: 'S-D', feed: 'd', offset: -2 * HOUR },
  ],
  U1: [
    { def: 'T1', feed: 'a', offset: -10 * MINUTE },
    { def: 'T2', feed: 'a', offset: -26 * HOUR },
    { def: 'T3', feed: 'a', offset: -22 * HOUR },
    { def: 'T4', feed: 'a', offset: -5 * MINUTE, title: T4_TITLE },
  ],
  U2: [
    { def: 'T5', feed: 'a', offset: -30 * MINUTE },
    { def: 'B-T1', feed: 'b', offset: -10 * MINUTE, linkOf: 'T1', suffix: '?utm_source=test#b' },
    { def: 'B-SA', feed: 'b', offset: -10 * MINUTE, linkOf: 'S-A', suffix: '#b' },
    { def: 'X1', feed: 'c', offset: -5 * MINUTE },
    { def: 'X2', feed: 'c', offset: -5 * MINUTE },
    { def: 'Y1', feed: 'd', offset: -5 * MINUTE },
  ],
  U3: [
    { def: 'P1', feed: 'a', offset: -2 * MINUTE },
    { def: 'P2', feed: 'a', offset: -1 * MINUTE },
    { def: 'P0', feed: 'a', offset: -26 * HOUR },
    { def: 'X3', feed: 'c', offset: -3 * MINUTE },
  ],
};

const ALL_DEFS = new Map(
  Object.entries(DEFINITIONS).flatMap(([stage, defs]) => defs.map((d) => [d.def, { ...d, stage }])),
);

class UsageError extends Error {}

function fail(message) {
  throw new UsageError(message);
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = {};
  for (let i = 0; i < rest.length; i += 1) {
    const key = rest[i];
    if (!key.startsWith('--')) fail(`unexpected argument: ${key}`);
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--')) fail(`missing value for ${key}`);
    const name = key.slice(2);
    if (name === 'reissue') (options.reissue ??= []).push(value);
    else if (name in options) fail(`duplicate option: ${key}`);
    else options[name] = value;
    i += 1;
  }
  return { command, options };
}

function stageIndex(stage) {
  const index = STAGES.indexOf(stage);
  if (index < 0) fail(`unknown stage: ${String(stage)} (expected one of ${STAGES.join(', ')})`);
  return index;
}

function parseNow(value) {
  if (value === undefined) return new Date(Math.floor(Date.now() / 1000) * 1000);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(value)) {
    fail(`--now must be ISO 8601 with a time zone (e.g. 2026-12-14T12:00:00Z): ${value}`);
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) fail(`invalid --now: ${value}`);
  return new Date(Math.floor(date.getTime() / 1000) * 1000);
}

function isoUtc(date) {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function revStamp(date) {
  return isoUtc(date).replace(/[-:]/g, '');
}

/** Escapes & < > " ' exactly once (input is plain text, never pre-escaped). */
function escapeMarkup(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function validateBase(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    fail(`invalid base URL: ${value}`);
  }
  if (
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    url.port !== '' ||
    url.search !== '' ||
    url.hash !== '' ||
    !/^[a-z0-9-]+\.github\.io$/.test(url.hostname) ||
    !/^\/[A-Za-z0-9._-]+$/.test(url.pathname) ||
    url.href !== value
  ) {
    fail(`base must be https://<account>.github.io/<repository> (lowercase, no slash): ${value}`);
  }
  return value;
}

function loadState() {
  let state;
  try {
    state = JSON.parse(readFileSync(ITEMS_FILE, 'utf8'));
  } catch (error) {
    fail(`cannot read tools/items.json: ${error.message}`);
  }
  validateBase(state.base);
  if (typeof state.tagAuthority !== 'string' || !/^[a-z0-9.-]+,\d{4}$/.test(state.tagAuthority)) {
    fail('items.json: invalid tagAuthority');
  }
  if (typeof state.stages !== 'object' || state.stages === null) fail('items.json: invalid stages');
  if (!Array.isArray(state.items)) fail('items.json: items must be an array');
  const ids = new Set();
  for (const item of state.items) {
    const where = `items.json: item ${JSON.stringify(item?.id)}`;
    if (typeof item.id !== 'string' || !/^[A-Z][A-Z0-9]*(-[A-Za-z0-9]+)*$/.test(item.id)) {
      fail(`${where}: invalid id`);
    }
    if (ids.has(item.id)) fail(`${where}: duplicate id`);
    ids.add(item.id);
    if (!ALL_DEFS.has(item.def)) fail(`${where}: unknown def`);
    if (!FEEDS.includes(item.feed)) fail(`${where}: invalid feed`);
    stageIndex(item.stage);
    if (!(item.stage in state.stages)) fail(`${where}: stage was never built`);
    if (typeof item.title !== 'string' || !item.title.startsWith('[TEST] ')) {
      fail(`${where}: title must start with "[TEST] "`);
    }
    if (typeof item.link !== 'string' || !item.link.startsWith(`${state.base}/items/`)) {
      fail(`${where}: link must be under ${state.base}/items/`);
    }
    if (typeof item.published !== 'string' || isoUtc(new Date(item.published)) !== item.published) {
      fail(`${where}: published must be UTC ISO 8601 without milliseconds`);
    }
    if (typeof item.ownPage !== 'boolean') fail(`${where}: invalid ownPage`);
  }
  for (const [stage, info] of Object.entries(state.stages)) {
    stageIndex(stage);
    if (typeof info?.rev !== 'string' || !info.rev.startsWith(`${stage}-`)) {
      fail(`items.json: invalid rev for ${stage}`);
    }
  }
  return state;
}

function saveState(state) {
  const tmp = `${ITEMS_FILE}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(tmp, ITEMS_FILE);
}

function pageUrl(base, id) {
  return `${base}/items/${id}.html`;
}

/** The newest article (latest reissue) created from a definition. */
function latestOf(state, def) {
  const found = state.items.filter((i) => i.def === def).at(-1);
  if (found === undefined) fail(`article ${def} must exist before it can be referenced`);
  return found;
}

function newItem(state, definition, id, stage, now) {
  const own = definition.linkOf === undefined;
  return {
    id,
    def: definition.def,
    feed: definition.feed,
    stage,
    title: definition.title ?? `[TEST] 架空のテスト記事 ${id}`,
    link: own
      ? pageUrl(state.base, id)
      : `${latestOf(state, definition.linkOf).link}${definition.suffix}`,
    ownPage: own,
    published: isoUtc(new Date(now.getTime() + definition.offset)),
  };
}

/** Fails (before any file is written) if the articles to publish are inconsistent. */
function checkConsistency(state, target) {
  const ids = new Set();
  const pages = new Set();
  for (const item of state.items) {
    if (ids.has(item.id)) fail(`internal error: duplicate article id ${item.id}`);
    ids.add(item.id);
    if (stageIndex(item.stage) > target) fail(`internal error: ${item.id} is beyond the stage`);
    if (item.ownPage) {
      if (item.link !== pageUrl(state.base, item.id)) fail(`internal error: ${item.id} link`);
      if (pages.has(item.link)) fail(`internal error: duplicate page URL for ${item.id}`);
      pages.add(item.link);
    }
  }
  for (const definition of ALL_DEFS.values()) {
    if (definition.linkOf === undefined || !state.items.some((i) => i.def === definition.def)) continue;
    const expected = `${latestOf(state, definition.linkOf).link}${definition.suffix}`;
    if (latestOf(state, definition.def).link !== expected) {
      fail(`${definition.def} would not link to the newest ${definition.linkOf}; reissue ${definition.linkOf}`);
    }
  }
}

function itemsUpTo(state, stage) {
  const max = stageIndex(stage);
  return state.items.filter((i) => stageIndex(i.stage) <= max);
}

/** Newest first; ties keep the later-added article first. */
function sortNewestFirst(items, order) {
  return [...items].sort(
    (x, y) =>
      Date.parse(y.published) - Date.parse(x.published) || order.get(y.id) - order.get(x.id),
  );
}

function feedXml(state, feed, items, rev, now) {
  const feedUrl = `${state.base}/feed-${feed}.xml`;
  const entries = items
    .map(
      (i) => `  <entry>
    <id>${escapeMarkup(`tag:${state.tagAuthority}:news-test-feed:item:${i.id}`)}</id>
    <title type="text">${escapeMarkup(i.title)}</title>
    <link rel="alternate" type="text/html" href="${escapeMarkup(i.link)}"/>
    <published>${i.published}</published>
    <updated>${i.published}</updated>
  </entry>
`,
    )
    .join('');
  return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>${escapeMarkup(`tag:${state.tagAuthority}:news-test-feed:feed-${feed}`)}</id>
  <title type="text">[TEST] Dummy feed ${feed.toUpperCase()} (fictional articles only)</title>
  <subtitle type="text">rev=${escapeMarkup(rev)}</subtitle>
  <updated>${isoUtc(now)}</updated>
  <author><name>news-test-feed</name></author>
  <link rel="self" type="application/atom+xml" href="${escapeMarkup(feedUrl)}"/>
  <link rel="alternate" type="text/html" href="${escapeMarkup(`${state.base}/`)}"/>
${entries}</feed>
`;
}

function itemHtml(item) {
  return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="robots" content="noindex">
<title>${escapeMarkup(item.title)}</title>
</head>
<body>
<h1>${escapeMarkup(item.title)}</h1>
<p>架空のダミー記事です（テスト用。実在のニュースではありません）。This is a fictional dummy article for testing.</p>
<dl>
<dt>ID</dt><dd id="article-id">${escapeMarkup(item.id)}</dd>
<dt>Feed</dt><dd>feed-${escapeMarkup(item.feed)}.xml</dd>
<dt>Published</dt><dd><time datetime="${item.published}">${item.published}</time></dd>
</dl>
</body>
</html>
`;
}

function build(options) {
  for (const key of Object.keys(options)) {
    if (!['stage', 'now', 'reissue'].includes(key)) fail(`unknown option for build: --${key}`);
  }
  const stage = options.stage ?? fail('build requires --stage');
  const target = stageIndex(stage);
  const now = parseNow(options.now);
  const state = loadState();

  const built = Object.keys(state.stages).map(stageIndex);
  const latest = built.length === 0 ? -1 : Math.max(...built);
  if (target > latest + 1) fail(`build ${STAGES[latest + 1] ?? 'U0'} first (stages go in order)`);
  if (target < latest) fail(`${STAGES[latest]} is already built; earlier stages cannot be rebuilt`);
  const previous = latest >= 0 ? Date.parse(state.stages[STAGES[latest]].builtAt) : -Infinity;
  if (now.getTime() < previous) fail('--now is earlier than the previous build');

  // Reissue (3.2 of the test plan): a new article with a new id/URL; existing articles never change.
  // Reissuing a referenced article (T1, S-A) also reissues its existing duplicate-test articles
  // (B-T1, B-SA), so their links follow the newest referenced article. The processing order is
  // fixed (referenced -> new articles of the stage -> duplicate-test), independent of argument order.
  const existed = new Set(state.items.map((i) => i.def));
  const reissue = new Set();
  for (const def of options.reissue ?? []) {
    const definition = ALL_DEFS.get(def) ?? fail(`unknown article to reissue: ${def}`);
    if (stageIndex(definition.stage) > target) fail(`${def} does not exist up to ${stage}`);
    if (!existed.has(def)) fail(`${def} has not been built yet (build its stage first)`);
    reissue.add(def);
  }
  for (const def of [...reissue]) {
    for (const dependent of ALL_DEFS.values()) {
      if (dependent.linkOf === def && existed.has(dependent.def)) reissue.add(dependent.def);
    }
  }
  const added = [];
  const addItem = (definition, id) => {
    const item = newItem(state, definition, id, stage, now);
    state.items.push(item);
    added.push(item.id);
  };
  const reissueOf = (definition) =>
    addItem(definition, `${definition.def}-r${state.items.filter((i) => i.def === definition.def).length}`);
  const ordered = [...ALL_DEFS.values()].filter((d) => reissue.has(d.def));
  for (const definition of ordered.filter((d) => d.linkOf === undefined)) reissueOf(definition);
  for (const definition of DEFINITIONS[stage]) {
    if (!existed.has(definition.def)) addItem(definition, definition.def);
  }
  for (const definition of ordered.filter((d) => d.linkOf !== undefined)) reissueOf(definition);
  checkConsistency(state, target); // before writing any file

  const rev = `${stage}-${revStamp(now)}`;
  state.stages[stage] = { rev, builtAt: isoUtc(now) };
  const included = itemsUpTo(state, stage);
  const order = new Map(state.items.map((i, index) => [i.id, index]));

  mkdirSync(path.join(DOCS, 'items'), { recursive: true });
  const counts = {};
  for (const feed of FEEDS) {
    const items = sortNewestFirst(
      included.filter((i) => i.feed === feed),
      order,
    );
    counts[feed] = items.length;
    writeFileSync(path.join(DOCS, `feed-${feed}.xml`), feedXml(state, feed, items, rev, now), 'utf8');
  }
  for (const item of included.filter((i) => i.ownPage)) {
    writeFileSync(path.join(DOCS, 'items', `${item.id}.html`), itemHtml(item), 'utf8');
  }
  saveState(state);
  process.stdout.write(
    `${JSON.stringify({ result: 'built', stage, rev, builtAt: isoUtc(now), added, articles: counts })}\n`,
  );
  process.stdout.write(`${rev}\n`);
}

// ---------- verify ----------

const XML_TYPES = new Set([
  'application/atom+xml',
  'application/rss+xml',
  'application/rdf+xml',
  'application/xml',
  'text/xml',
  'application/x-rss+xml',
]);
const MAX_BODY = 1024 * 1024;
const RETRY_MS = 30 * 1000;
const TIMEOUT_MS = 15 * MINUTE;
const FETCH_TIMEOUT_MS = 20 * 1000;
const SAME_HOST_GAP_MS = 3000;

function decodeXmlText(text) {
  return text.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (_, entity) => {
    if (entity === 'amp') return '&';
    if (entity === 'lt') return '<';
    if (entity === 'gt') return '>';
    if (entity === 'quot') return '"';
    if (entity === 'apos') return "'";
    const code = entity.startsWith('#x')
      ? Number.parseInt(entity.slice(2), 16)
      : Number.parseInt(entity.slice(1), 10);
    return String.fromCodePoint(code);
  });
}

function single(block, pattern, label, problems) {
  const matches = [...block.matchAll(pattern)];
  if (matches.length !== 1) {
    problems.push(`${label}: expected 1, found ${matches.length}`);
    return undefined;
  }
  return matches[0][1];
}

/** Lightweight structural check of the Atom documents this script generates. */
function inspectFeed(body, expectedRev, expectedItems, problems) {
  if (!/^<\?xml version="1\.0" encoding="utf-8"\?>\s*<feed xmlns="http:\/\/www\.w3\.org\/2005\/Atom">/.test(body)) {
    problems.push('not an Atom 1.0 document (root element / namespace)');
    return {};
  }
  if (!/<\/feed>\s*$/.test(body)) problems.push('document is truncated');
  const head = body.split('<entry>')[0];
  const rev = single(head, /<subtitle type="text">rev=([^<]*)<\/subtitle>/g, 'subtitle', problems);
  if (rev !== undefined && decodeXmlText(rev) !== expectedRev) {
    problems.push(`rev mismatch: published ${decodeXmlText(rev)}`);
  }
  const entries = [...body.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map((m) => m[1]);
  const found = entries.map((entry, index) => {
    const label = `entry ${index + 1}`;
    const id = single(entry, /<id>([^<]*)<\/id>/g, `${label} id`, problems);
    const title = single(entry, /<title type="text">([^<]*)<\/title>/g, `${label} title`, problems);
    const link = single(entry, /<link rel="alternate" type="text\/html" href="([^"]*)"\/>/g, `${label} link`, problems);
    const published = single(entry, /<published>([^<]*)<\/published>/g, `${label} published`, problems);
    return {
      id: id === undefined ? undefined : decodeXmlText(id),
      title: title === undefined ? undefined : decodeXmlText(title),
      link: link === undefined ? undefined : decodeXmlText(link),
      published,
    };
  });
  const expected = expectedItems;
  const expectedIds = expected.map((i) => i.atomId);
  const foundIds = found.map((i) => i.id);
  if (JSON.stringify(foundIds) !== JSON.stringify(expectedIds)) {
    problems.push(
      `articles differ: expected [${expected.map((i) => i.id).join(', ')}] in this order, ` +
        `found ${foundIds.length} entr${foundIds.length === 1 ? 'y' : 'ies'}`,
    );
  }
  for (const item of expected) {
    const got = found.find((f) => f.id === item.atomId);
    if (got === undefined) continue;
    if (got.link !== item.link) problems.push(`${item.id}: link mismatch`);
    if (got.published !== item.published) problems.push(`${item.id}: published mismatch`);
    if (got.title !== item.title) problems.push(`${item.id}: title mismatch`);
  }
  return {
    rev: rev === undefined ? undefined : decodeXmlText(rev),
    articles: found.map((f) => {
      const item = expected.find((i) => i.atomId === f.id);
      return { id: item?.id ?? '(unexpected)', published: f.published, link: f.link };
    }),
  };
}

class DeadlineError extends Error {}

/** Fetches one feed. The timeout is the shorter of 20 s and the time left before the deadline. */
async function fetchFeed(url, deadline) {
  const timeout = Math.min(FETCH_TIMEOUT_MS, deadline - Date.now());
  if (timeout <= 0) throw new DeadlineError('deadline reached before the request');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(url, {
      redirect: 'manual',
      credentials: 'omit',
      signal: controller.signal,
      headers: { 'User-Agent': 'news-test-feed-verify', Accept: 'application/atom+xml, application/xml;q=0.9' },
    });
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > MAX_BODY) throw new Error('response too large');
    return {
      status: response.status,
      contentType: response.headers.get('content-type'),
      cacheControl: response.headers.get('cache-control'),
      etag: response.headers.get('etag') !== null,
      lastModified: response.headers.get('last-modified') !== null,
      body: buffer.toString('utf8'),
    };
  } catch (error) {
    if (controller.signal.aborted && Date.now() >= deadline) {
      throw new DeadlineError('deadline reached during the request');
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Checks the 4 feeds once. Stops (timedOut) instead of starting a request or a wait past the deadline. */
async function checkOnce(state, base, rev, stage, deadline) {
  const included = itemsUpTo(state, stage);
  const order = new Map(state.items.map((i, index) => [i.id, index]));
  const results = [];
  for (const [index, feed] of FEEDS.entries()) {
    if (index > 0) {
      if (deadline - Date.now() < SAME_HOST_GAP_MS) {
        return { results, timedOut: 'deadline reached (no time left for the 3 s interval)' };
      }
      await sleep(SAME_HOST_GAP_MS);
    }
    const url = `${base}/feed-${feed}.xml`;
    const expected = sortNewestFirst(
      included.filter((i) => i.feed === feed),
      order,
    ).map((i) => ({ ...i, atomId: `tag:${state.tagAuthority}:news-test-feed:item:${i.id}` }));
    const problems = [];
    let summary = { url };
    try {
      const res = await fetchFeed(url, deadline);
      summary = {
        url,
        status: res.status,
        contentType: res.contentType,
        cacheControl: res.cacheControl,
        etag: res.etag,
        lastModified: res.lastModified,
      };
      if (res.status !== 200) problems.push(`HTTP ${res.status}`);
      const mediaType = (res.contentType ?? '').split(';')[0].trim().toLowerCase();
      if (!(XML_TYPES.has(mediaType) || mediaType.endsWith('+xml'))) {
        problems.push(`Content-Type is not XML: ${String(res.contentType)}`);
      }
      if (res.status === 200) Object.assign(summary, inspectFeed(res.body, rev, expected, problems));
    } catch (error) {
      if (error instanceof DeadlineError) {
        results.push({ feed: `feed-${feed}.xml`, ok: false, problems: [error.message], url });
        return { results, timedOut: error.message };
      }
      problems.push(`fetch failed: ${error.name}`);
    }
    results.push({ feed: `feed-${feed}.xml`, ok: problems.length === 0, problems, ...summary });
  }
  return { results, timedOut: Date.now() > deadline ? 'deadline passed during the check' : null };
}

async function verify(options) {
  for (const key of Object.keys(options)) {
    if (!['base', 'rev'].includes(key)) fail(`unknown option for verify: --${key}`);
  }
  const state = loadState();
  const base = validateBase(options.base ?? fail('verify requires --base'));
  if (base !== state.base) fail(`--base must be the published site of this repository: ${state.base}`);
  const rev = options.rev ?? fail('verify requires --rev');
  const stage = rev.split('-')[0];
  stageIndex(stage);
  if (state.stages[stage]?.rev !== rev) {
    fail(`--rev does not match the last build of ${stage} in items.json`);
  }

  const deadline = Date.now() + TIMEOUT_MS; // fixed for the whole verify
  const timeout = (attempt, reason) => {
    process.stdout.write(
      `${JSON.stringify({ result: 'failed', rev, attempt, reason: `timeout (15 min): ${reason}` })}\n`,
    );
    process.exitCode = 1;
  };
  for (let attempt = 1; ; attempt += 1) {
    const { results, timedOut } = await checkOnce(state, base, rev, stage, deadline);
    for (const r of results) process.stdout.write(`${JSON.stringify({ attempt, ...r })}\n`);
    if (timedOut !== null) return timeout(attempt, timedOut); // never OK after the deadline
    if (results.every((r) => r.ok)) {
      process.stdout.write(`${JSON.stringify({ result: 'ok', rev, attempt })}\n`);
      return;
    }
    if (deadline - Date.now() < RETRY_MS) {
      return timeout(attempt, 'no time left for the next attempt (30 s wait)');
    }
    await sleep(RETRY_MS);
  }
}

async function main() {
  const { command, options } = parseArgs(process.argv.slice(2));
  if (command === 'build') build(options);
  else if (command === 'verify') await verify(options);
  else fail('usage: feedgen.mjs build --stage <U0..U3> [--now <ISO>] [--reissue <ID>] | verify --base <url> --rev <rev>');
}

main().catch((error) => {
  process.stderr.write(`${error instanceof UsageError ? error.message : error.stack}\n`);
  process.exitCode = 1;
});
