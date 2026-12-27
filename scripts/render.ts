/**
 * scripts/render.ts
 *
 * Turn the Obsidian vault into the static site, in dist/. The site *is* the
 * vault: a note's URL and its breadcrumb are its path, and nothing exists on
 * the site that is not a note.
 *
 *   shell.md                 ->  /                  (the root's own note: home)
 *   Lore/Lore.md             ->  /lore/
 *   Lore/Mana.md             ->  /lore/mana/
 *
 * There is no manifest: the folder layout *is* the tree, minus `_foo` and
 * `.foo`. `Foo/Foo.md` is the note for folder `Foo` and the rest of that
 * folder are its children; a note carries both languages in `:::lang en` /
 * `:::lang zh` blocks; `[[wikilinks]]` resolve through a filename + alias
 * index. A page lists its children only if its note links to them.
 *
 * VAULT is the folder to read: by default `SoD`, the copy of the vault that
 * publish.sh commits to this repo, which is what Vercel builds. It is never
 * the live vault: `npm run dev` (publish.sh --dry) mirrors that the way a
 * publish would and renders the mirror.
 *
 * Run:  npm run render
 */

import {
  cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { marked } from 'marked';
import subsetFont from 'subset-font';
import { parse as parseYaml } from 'yaml';
import type { Entry, Stat } from '../types/vault.js';

// === paths ===
const VAULT = process.env.VAULT ?? 'SoD';
/** The images the notes embed, gathered by publish.sh from wherever they
 *  live in the vault. Hidden, so it is not an entry. */
const ATTACH_SRC = join(VAULT, '_attachments');
/** Notes that published notes pull in by name (`![[note]]`, `{/random{note}}`)
 *  from outside the published tree, gathered by publish.sh too. */
const INCLUDE_SRC = join(VAULT, '_includes');

/** The note of the vault's root folder, which has no name of its own to follow. */
const ROOT_NOTE = 'shell.md';

const OUT = 'dist';
const IMG_OUT = '_images';       // underscored, so no entry's path can collide with it

/** The Song that Chinese is set in: Noto Serif SC, all 25 MB of it. The site
 *  ships a cut of it, with only the characters its pages use. */
const FONT_SRC = 'fonts/NotoSerifSC-VF.ttf';

const ENTRY_TEMPLATE = readFileSync('templates/entry.html', 'utf8');

// === helpers ===
function slugify(title: string): string {
  const out = title
    .toLowerCase()
    .replace(/[\s/\\:*?"<>|.]+/g, '-')
    .replace(/[[\]()]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  return out || 'untitled';
}

function ensureDir(path: string): void {
  if (!existsSync(path)) mkdirSync(path, { recursive: true });
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fillTemplate(template: string, vars: Record<string, string>): string {
  let out = template;
  for (const [key, val] of Object.entries(vars)) {
    out = out.replaceAll(`{{${key}}}`, val);
  }
  return out;
}

/** `_foo` is unpublished and `.obsidian` is Obsidian's own. publish.sh leaves
 *  both out of the copy, along with what `.shellignore` lists and every file
 *  that is not a note; this is for `_attachments`, which it puts in. */
const isHidden = (name: string): boolean => name.startsWith('_') || name.startsWith('.');

// === note parsing ===
interface Note {
  fm: Record<string, unknown>;
  en: string;
  zh: string;
}

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---[^\S\r\n]*\r?\n?/;

/** Split the body into its `:::lang` blocks. A note with no block at all (blog
 *  shape, or a stray hand-written note) counts as single-language content. */
function splitLangs(body: string): { en: string; zh: string } {
  const buf = { en: [] as string[], zh: [] as string[] };
  let cur: 'en' | 'zh' | null = null;
  let tagged = false;
  for (const line of body.split('\n')) {
    const open = /^:::lang\s+(en|zh)\s*$/.exec(line.trim());
    if (open) {
      cur = open[1] as 'en' | 'zh';
      tagged = true;
      continue;
    }
    if (line.trim() === ':::') {
      cur = null;
      continue;
    }
    if (cur) buf[cur].push(line);
  }
  if (!tagged) return { en: body.trim(), zh: '' };
  return { en: buf.en.join('\n').trim(), zh: buf.zh.join('\n').trim() };
}

function parseNote(path: string): Note {
  const raw = readFileSync(path, 'utf8');
  const m = FRONTMATTER.exec(raw);
  let fm: Record<string, unknown> = {};
  if (m) {
    try {
      fm = (parseYaml(m[1]!) ?? {}) as Record<string, unknown>;
    } catch (e) {
      console.warn(`  ! bad frontmatter in ${path}: ${e instanceof Error ? e.message : e}`);
    }
  }
  return { fm, ...splitLangs(m ? raw.slice(m[0].length) : raw) };
}

const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;

function firstAlias(v: unknown): string | undefined {
  if (typeof v === 'string') return str(v);
  return Array.isArray(v) ? str(v[0]) : undefined;
}

// === vault walk ===
function toEntry(path: string, title: string, slug: string[]): Entry {
  const { fm, en, zh } = parseNote(path);
  const stat = str(fm['stat.en']);
  return {
    slug,
    title,
    zhTitle: firstAlias(fm['aliases']),
    stat: stat === 'Auto Translated' || stat === 'Reviewed' ? (stat as Stat) : undefined,
    date: str(fm['date']),
    etymology: { en: str(fm['etymology.en']), zh: str(fm['etymology.zh']) },
    tentative: { en: fm['name_tentative.en'] === true, zh: fm['name_tentative.zh'] === true },
    body: { en, zh },
    children: [],
  };
}

/** `selfNote` is the folder note of `dir` — it is this level's own page, not a child. */
function readTree(dir: string, segs: string[], selfNote: string | null): Entry[] {
  const out: Entry[] = [];
  const items = readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const item of items) {
    if (isHidden(item.name) || item.name === selfNote) continue;
    const path = join(dir, item.name);

    if (item.isDirectory()) {
      const note = `${item.name}.md`;
      const slug = [...segs, slugify(item.name)];
      const entry = existsSync(join(path, note))
        ? toEntry(join(path, note), item.name, slug)
        : blankEntry(item.name, slug);
      entry.children = readTree(path, slug, note);
      out.push(entry);
    } else if (item.name.endsWith('.md')) {
      const title = item.name.slice(0, -3);
      out.push(toEntry(path, title, [...segs, slugify(title)]));
    }
  }
  return out;
}

/** A folder with no folder note still needs a page so its children have a parent. */
function blankEntry(title: string, slug: string[]): Entry {
  console.warn(`  ! no folder note for ${slug.join('/')} — rendering an empty page`);
  return {
    slug, title, etymology: {}, tentative: {}, body: { en: '', zh: '' }, children: [],
  };
}

// === links ===
/** filename and alias both address a note, the way Obsidian resolves them. */
function buildIndex(tree: Entry[]): Map<string, string> {
  const out = new Map<string, string>();
  const add = (key: string | undefined, url: string): void => {
    if (!key) return;
    if (out.has(key) && out.get(key) !== url) {
      console.warn(`  ! "${key}" addresses two notes — keeping ${out.get(key)}`);
      return;
    }
    out.set(key, url);
  };
  const walk = (entries: Entry[]): void => {
    for (const e of entries) {
      const url = urlOf(e);
      add(e.title, url);
      add(e.zhTitle, url);
      walk(e.children);
    }
  };
  walk(tree);
  return out;
}

const urlOf = (e: Entry): string => '/' + e.slug.map(seg => `${seg}/`).join('');

const WIKILINK = /(!?)\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g;

function resolveLinks(md: string, index: Map<string, string>, dangling: Set<string>): string {
  return md.replace(WIKILINK, (_, bang: string, target: string, alias?: string) => {
    const name = target.trim();
    const text = alias?.trim() ?? name;
    if (bang) return `![${text}](${encodeURI(`/${IMG_OUT}/${basename(name)}`)})`;
    const url = index.get(name);
    if (!url) {
      dangling.add(name);
      return text;                    // outside the wiki — plain text, as the old site did
    }
    return `[${text}](${url})`;
  });
}

/** `![alt](some/dir/pic.png)` with a vault-relative path → `/_images/pic.png`;
 *  web URLs are left alone. */
const MD_IMAGE = /!\[([^\]]*)\]\((?!https?:|data:|\/)(<[^>]+>|[^)\s]+)\)/g;

function resolveImages(md: string): string {
  return md.replace(MD_IMAGE, (_, alt: string, src: string) =>
    `![${alt}](${encodeURI(`/${IMG_OUT}/${basename(decodeURI(src.replace(/^<|>$/g, '')))}`)})`);
}

type Lang = 'en' | 'zh';

/** A post is a note that carries a `date` and is not a folder. Its page says
 *  the day, and `{/recent}` lists it; a folder of posts is a series. */
const isPost = (e: Entry): boolean => !!e.date && e.children.length === 0;
/** The day only: the time of day in a note's `date` sorts, and is not shown. */
const dayOf = (e: Entry): string => escapeHtml(e.date!.slice(0, 10));

/** What rendering a note needs to know about the rest of the vault. */
interface Vault {
  index: Map<string, string>;
  dangling: Set<string>;
  /** The posts, newest first. */
  dated: Entry[];
  /** Every published note by its URL. */
  at: Map<string, Entry>;
  /** Every note's text by name: the published ones and the included ones. */
  texts: Map<string, Entry['body']>;
  /** Every character past ASCII that some page shows: what the font is cut to. */
  used: Set<string>;
}

/** A note's text in `lang`, or in its other language when that side is empty. */
function textOf(name: string, lang: Lang, v: Vault): string | undefined {
  const t = v.texts.get(name);
  return t && (t[lang] || t.en || t.zh);
}

/** `![[Note]]` is that note's text, put in place. An image stays an image. */
function expandEmbeds(md: string, lang: Lang, v: Vault, depth = 0): string {
  return md.replace(WIKILINK, (whole, bang: string, target: string) => {
    const text = bang && depth < 5 ? textOf(target.trim(), lang, v) : undefined;   // 5: a note that embeds itself stops here
    return text === undefined ? whole : expandEmbeds(text, lang, v, depth + 1);
  });
}

/** Emphasis as it is written in Chinese. CommonMark pairs stars by the
 *  spaces and letters around them and Chinese has punctuation there instead
 *  ("**“你好”**然后" stays literal), so they are paired here, leniently and
 *  within a line, before Markdown sees them.
 *  shortcut: stars inside code are paired too, skip code once the vault has any. */
const emphasize = (md: string): string => md
  .replace(/(?<![\\*])\*\*\*(?=[^\s*])([^\n]*?[^\s*])\*\*\*(?!\*)/g, '<em><strong>$1</strong></em>')
  .replace(/(?<![\\*])\*\*(?=[^\s*])([^\n]*?[^\s*])\*\*(?!\*)/g, '<strong>$1</strong>')
  .replace(/(?<![\\*])\*(?=[^\s*])([^\n*]*?[^\s*])\*(?!\*)/g, '<em>$1</em>');

const toHtml = (md: string, v: Vault): string =>
  marked.parse(emphasize(resolveImages(resolveLinks(md, v.index, v.dangling))), { breaks: true, async: false }) as string;

/** Directives, after LaTeX: `{/name}` or `{/name{argument}}`.
 *
 *  `{/recent}`       the posts under the folder the note speaks for (its own
 *                    if it is a folder's note, else the one it sits in),
 *                    newest first, one contents line each: title, leader,
 *                    day. The loose ones come first, then each subfolder as
 *                    a series under a heading of its name. `{/recent{3}}` is
 *                    just the newest three, with no headings.
 *  `{/random{Lib}}`  one entry of the note Lib, drawn again on every visit.
 *                    Lib is an ordinary note in which each paragraph is an
 *                    entry; rules and headings are skipped. Every entry goes
 *                    into the page and one line of script shows one of them:
 *                    without script the first shows, and all of Lib is public. */
const DIRECTIVE = /\{\/(\w+)(?:\{([^{}]*)\})?\}/g;
const DRAW = '<script>(c=>{const i=Math.random()*c.length|0;[...c].forEach((e,k)=>e.hidden=k!==i)})' +
  '(document.currentScript.previousElementSibling.children)</script>';

function expandDirectives(md: string, lang: Lang, v: Vault, here: Entry): string {
  // blank lines around what a directive writes: it is its own block even when
  // the note has text on the line right above or below it
  const block = (html: string): string => `\n\n${html}\n\n`;
  return md.replace(DIRECTIVE, (whole, name: string, arg = '') => {
    if (name.toLowerCase() === 'recent') {
      const base = here.children.length ? urlOf(here) : urlOf(here).replace(/[^/]+\/$/, '');
      const posts = v.dated.filter(e => urlOf(e).startsWith(base) && e !== here);
      const name = (e: Entry): string => escapeHtml(lang === 'zh' && e.zhTitle ? e.zhTitle : e.title);
      const lines = (es: Entry[]): string => es
        .map(e => `<p><a href="${urlOf(e)}">${name(e)}</a><time datetime="${dayOf(e)}">${dayOf(e)}</time></p>`)
        .join('');
      // one line of HTML; the stylesheet keeps an empty line above it and above each series
      const list = (inner: string): string => block(`<div class="recent">${inner}</div>`);
      const count = parseInt(arg, 10);
      if (count) return list(lines(posts.slice(0, count)));

      // one segment below `base` is a loose post; more, and the first names its series
      const series = new Map<string, Entry[]>();
      for (const e of posts) {
        const rest = urlOf(e).slice(base.length).split('/');
        const key = rest.length > 2 ? `${base}${rest[0]}/` : '';
        series.set(key, [...(series.get(key) ?? []), e]);
      }
      const loose = series.get('') ?? [];
      series.delete('');
      return list(lines(loose) + [...series].map(([url, es]) => `<h2>${name(v.at.get(url)!)}</h2>${lines(es)}`).join(''));
    }
    if (name.toLowerCase() === 'random') {
      const lib = arg.replace(/^\s*\[\[|\]\]\s*$/g, '').split('|')[0]!.trim();
      const text = textOf(lib, lang, v);
      if (text === undefined) {
        console.warn(`  ! {/random{${lib}}}: there is no note of that name`);
        return whole;
      }
      const entries = expandEmbeds(text, lang, v)
        .split(/\n\s*\n/)
        .map(e => e.trim())
        .filter(e => e && !/^(-{3,}|\*{3,}|#{1,6}\s.*)$/.test(e));
      // kept on one line, so Markdown takes all of it as one block of HTML
      const divs = entries.map((e, i) => `<div${i ? ' hidden' : ''}>${toHtml(e, v).replace(/\n/g, ' ')}</div>`);
      return block(`<div class="random">${divs.join('')}</div>${DRAW}`);
    }
    return whole;
  });
}

function renderMd(md: string, lang: Lang, v: Vault, here: Entry): string {
  if (!md.trim()) return '';
  return toHtml(expandDirectives(expandEmbeds(md, lang, v), lang, v, here), v);
}

const THEME_BTN = `<button class="theme-toggle" aria-label="Toggle theme"></button>`;
const LANG_BTN =
  `<button class="lang-toggle" aria-label="Switch language">` +
  `<span data-show-lang="en">ZH</span><span data-show-lang="zh">EN</span></button>`;

// === breadcrumb ===
/** The note's real path. `ancestors` starts at the root, which is written `~`;
 *  home writes its own `~` too, so the trail line (and the language switch on
 *  it) sits the same on every page. */
function breadcrumb(ancestors: Entry[], leaf: Entry, hasZh: boolean): string {
  const parts: string[] = [];
  for (const a of leaf.slug.length ? ancestors : [leaf]) {
    const enT = a.slug.length ? escapeHtml(a.title) : '~';
    const zhT = a.slug.length && a.zhTitle ? escapeHtml(a.zhTitle) : enT;
    parts.push(hasZh && zhT !== enT
      ? `<a href="${urlOf(a)}"><span data-show-lang="en">${enT}</span><span data-show-lang="zh">${zhT}</span></a>`
      : `<a href="${urlOf(a)}">${enT}</a>`);
  }
  if (hasZh) parts.push(LANG_BTN);
  const enLeaf = escapeHtml(leaf.title);
  const leafInner = hasZh && leaf.zhTitle
    ? `<span data-show-lang="en">${enLeaf}</span><span data-show-lang="zh">${escapeHtml(leaf.zhTitle)}</span>`
    : enLeaf;
  parts.push(`<span class="leaf">${leafInner}${THEME_BTN}</span>`);
  return parts.join('\n                ');
}

// === entry content (notes above body + dual-lang body) ===
/** zh is the original, en is the translation, so every warning about the state
 *  of a text belongs to the side that reads it. */
function buildEntryContent(e: Entry, enHtml: string, zhHtml: string): string {
  const hasEn = enHtml !== '';
  const hasZh = zhHtml !== '';
  const enNotes: string[] = [];
  const zhNotes: string[] = [];
  const line = (s: string): string => `<p>${escapeHtml(s).replace(/\n/g, '<br>')}</p>`;

  if (e.etymology.en) enNotes.push(line(`Etymology: ${e.etymology.en}`));
  if (e.etymology.zh) zhNotes.push(line(`词源: ${e.etymology.zh}`));
  if (e.tentative.en) enNotes.push(line('The name of this entry is tentative.'));
  if (e.tentative.zh) zhNotes.push(line('此条目的名称尚为暂定。'));
  if (hasZh && e.stat === 'Auto Translated') {
    enNotes.push(line('This Entry is Machine-translated from the Chinese original and requires review.'));
  }
  if (hasZh && !hasEn) {
    enNotes.push(line('This entry is written in Chinese and is waiting for translation.'));
  }
  if (!hasZh && !hasEn) {
    enNotes.push(line('This entry is a stub — nothing has been written here yet.'));
  }

  const parts: string[] = isPost(e) ? [`<time class="date" datetime="${dayOf(e)}">${dayOf(e)}</time>`] : [];
  if (hasZh) {
    if (enNotes.length > 0) parts.push(`<blockquote class="notes" data-show-lang="en">${enNotes.join('')}</blockquote>`);
    if (zhNotes.length > 0) parts.push(`<blockquote class="notes" data-show-lang="zh">${zhNotes.join('')}</blockquote>`);
    parts.push(`<article data-show-lang="en">${enHtml}</article>`);
    parts.push(`<article data-show-lang="zh">${zhHtml}</article>`);
  } else {
    if (enNotes.length > 0) parts.push(`<blockquote class="notes">${enNotes.join('')}</blockquote>`);
    parts.push(enHtml);
  }
  return parts.join('\n');
}

// === per-entry render ===
async function renderEntry(
  e: Entry,
  ancestors: Entry[],
  v: Vault,
): Promise<void> {
  const enHtml = renderMd(e.body.en, 'en', v, e);
  const zhHtml = renderMd(e.body.zh, 'zh', v, e);

  const filled = fillTemplate(ENTRY_TEMPLATE, {
    title: escapeHtml(e.title),
    depth: String(e.slug.length),      // 0 is home; the stylesheet lays that page out differently
    kind: isPost(e) ? 'post' : 'page', // and a post reads differently from an archive page
    breadcrumb: breadcrumb(ancestors, e, zhHtml !== ''),
    content: buildEntryContent(e, enHtml, zhHtml),
  });

  for (const ch of filled) if (ch > '\x7f') v.used.add(ch);

  const outDir = join(OUT, ...e.slug);
  ensureDir(outDir);
  writeFileSync(join(outDir, 'index.html'), filled);
}

// === main ===
async function main(): Promise<void> {
  const rootNote = join(VAULT, ROOT_NOTE);
  if (!existsSync(rootNote)) {
    throw new Error(`No ${ROOT_NOTE} in ${VAULT}. Set VAULT to the vault root.`);
  }

  // renaming a note moves its page, so old output has to go or it lingers
  rmSync(OUT, { recursive: true, force: true });
  cpSync('static', OUT, { recursive: true });

  const root = toEntry(rootNote, ROOT_NOTE.slice(0, -3), []);
  root.children = readTree(VAULT, [], ROOT_NOTE);
  const dated: Entry[] = [];
  const texts = new Map<string, Entry['body']>();
  for (const f of existsSync(INCLUDE_SRC) ? readdirSync(INCLUDE_SRC) : []) {
    if (!f.endsWith('.md')) continue;
    const { en, zh } = parseNote(join(INCLUDE_SRC, f));
    texts.set(f.slice(0, -3), { en, zh });
  }
  const at = new Map<string, Entry>();
  const collect = (es: Entry[]): void => es.forEach(e => {
    texts.set(e.title, e.body);
    at.set(urlOf(e), e);
    if (isPost(e)) dated.push(e);
    collect(e.children);
  });
  collect([root]);
  dated.sort((a, b) => b.date!.localeCompare(a.date!));
  const v: Vault = { index: buildIndex([root]), dangling: new Set<string>(), dated, at, texts, used: new Set<string>() };

  if (existsSync(ATTACH_SRC)) cpSync(ATTACH_SRC, join(OUT, IMG_OUT), { recursive: true });

  let count = 0;
  async function walk(entries: Entry[], ancestors: Entry[]): Promise<void> {
    for (const e of entries) {
      await renderEntry(e, ancestors, v);
      count++;
      await walk(e.children, [...ancestors, e]);
    }
  }
  await walk([root], []);
  console.log(`${count} notes from ${VAULT} -> ${OUT}/`);

  // one font file for the whole site, in the two weights the stylesheet asks
  // for: 500 for text, where it has the colour of Georgia, and 700 for bold
  const song = await subsetFont(readFileSync(FONT_SRC), [...v.used].sort().join(''), {
    targetFormat: 'woff2',
    variationAxes: { wght: { min: 500, max: 700 } },
  });
  writeFileSync(join(OUT, 'song.woff2'), song);
  console.log(`Song: ${v.used.size} characters, ${Math.round(song.length / 1024)} KB`);

  if (v.dangling.size > 0) {
    console.log(`\n${v.dangling.size} dangling link(s), rendered as plain text:`);
    for (const name of [...v.dangling].sort()) console.log(`   [[${name}]]`);
  }
}

main().catch(e => {
  console.error('FAILED:', e instanceof Error ? e.message : e);
  process.exit(1);
});
