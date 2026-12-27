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
 * VAULT points at the vault root (default `SoD`, the copy committed to this
 * repo). Point it at the live vault to preview unpublished edits:
 *   VAULT=~/Library/Mobile\ Documents/iCloud~md~obsidian/Documents/SoT npm run dev
 *
 * Run:  npm run render
 */

import {
  copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { marked } from 'marked';
import { parse as parseYaml } from 'yaml';
import type { Entry, Stat } from '../types/vault.js';

// === paths ===
/** The committed copy when there is one (that is what Vercel builds), else the
 *  live vault, so `npm run dev` previews what Obsidian has right now. */
const VAULT = process.env.VAULT
  ?? ['SoD', join(homedir(), 'Library', 'Mobile Documents', 'iCloud~md~obsidian', 'Documents', 'SoT')].find(existsSync)
  ?? 'SoD';
/** Images the published notes embed, gathered from the unpublished folders
 *  (`_image/` and the like) by publish.sh. Hidden, so it is not an entry. */
const ATTACH_SRC = join(VAULT, '_attachments');

/** The note of the vault's root folder, which has no name of its own to follow. */
const ROOT_NOTE = 'shell.md';

const OUT = 'dist';
const IMG_OUT = '_images';       // underscored, so no entry's path can collide with it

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

/** `.shellignore` in the vault's root: more paths to keep unpublished, one per
 *  line, relative to the root. publish.sh never copies them, so this only
 *  matters when VAULT is the live vault.
 *  shortcut: exact paths only, add a glob matcher when a pattern is needed. */
const IGNORE_FILE = join(VAULT, '.shellignore');
const IGNORED = new Set(
  (existsSync(IGNORE_FILE) ? readFileSync(IGNORE_FILE, 'utf8') : '')
    .split('\n')
    .map(l => l.trim().replace(/^\/+|\/+$/g, ''))
    .filter(l => l && !l.startsWith('#')),
);

/** `_foo` is unpublished, `.obsidian` is Obsidian's own, and `.shellignore` names the rest. */
const isHidden = (dir: string, name: string): boolean =>
  name.startsWith('_') || name.startsWith('.') || IGNORED.has(relative(VAULT, join(dir, name)));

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
    if (isHidden(dir, item.name) || item.name === selfNote) continue;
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

/** Attachments live beside the notes; flatten them into /_images/. */
function copyAttachments(dir: string, into: Set<string>): void {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    if (isHidden(dir, item.name)) continue;
    const path = join(dir, item.name);
    if (item.isDirectory()) copyAttachments(path, into);
    else if (!item.name.endsWith('.md')) {
      if (into.has(item.name)) {
        console.warn(`  ! two attachments named ${item.name} — the later one wins`);
      }
      ensureDir(join(OUT, IMG_OUT));
      copyFileSync(path, join(OUT, IMG_OUT, item.name));
      into.add(item.name);
    }
  }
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

/** `{{recent}}` in a note is every dated note in the vault (the blog's carry
 *  `date`), newest first, one contents line each: title, leader, date.
 *  `{{recent:3}}` stops after three. */
const RECENT = /\{\{\s*recent\s*(?::\s*(\d+)\s*)?\}\}/gi;

function expandRecent(md: string, dated: Entry[]): string {
  return md.replace(RECENT, (_, n?: string) => dated
    .slice(0, n ? Number(n) : undefined)
    .map(e => `<a href="${urlOf(e)}">${escapeHtml(e.title)}</a><time datetime="${escapeHtml(e.date!)}">${escapeHtml(e.date!)}</time>`)
    .join('\n\n'));
}

/** What rendering a note needs to know about the rest of the vault. */
interface Vault {
  index: Map<string, string>;
  dangling: Set<string>;
  dated: Entry[];
}

async function renderMd(md: string, v: Vault): Promise<string> {
  if (!md.trim()) return '';
  return marked.parse(resolveImages(resolveLinks(expandRecent(md, v.dated), v.index, v.dangling)), { breaks: true });
}

const THEME_BTN = `<button class="theme-toggle" aria-label="Toggle theme"></button>`;
const LANG_BTN =
  `<button class="lang-toggle" aria-label="Switch language">` +
  `<span data-show-lang="en">ZH</span><span data-show-lang="zh">EN</span></button>`;

// === breadcrumb ===
/** The note's real path. `ancestors` starts at the root, which is written `~`. */
function breadcrumb(ancestors: Entry[], leaf: Entry, hasZh: boolean): string {
  const parts: string[] = [];
  for (const a of ancestors) {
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

  const parts: string[] = [];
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
  const enHtml = await renderMd(e.body.en, v);
  const zhHtml = await renderMd(e.body.zh, v);

  const filled = fillTemplate(ENTRY_TEMPLATE, {
    title: escapeHtml(e.title),
    depth: String(e.slug.length),      // 0 is home; the stylesheet lays that page out differently
    breadcrumb: breadcrumb(ancestors, e, zhHtml !== ''),
    content: buildEntryContent(e, enHtml, zhHtml),
  });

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
  const collect = (es: Entry[]): void => es.forEach(e => { if (e.date) dated.push(e); collect(e.children); });
  collect([root]);
  dated.sort((a, b) => b.date!.localeCompare(a.date!));
  const v: Vault = { index: buildIndex([root]), dangling: new Set<string>(), dated };

  const attachments = new Set<string>();
  copyAttachments(VAULT, attachments);
  if (existsSync(ATTACH_SRC)) copyAttachments(ATTACH_SRC, attachments);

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
  if (attachments.size > 0) console.log(`Attachments: ${attachments.size} copied to ${OUT}/${IMG_OUT}/.`);

  if (v.dangling.size > 0) {
    console.log(`\n${v.dangling.size} dangling link(s), rendered as plain text:`);
    for (const name of [...v.dangling].sort()) console.log(`   [[${name}]]`);
  }
}

main().catch(e => {
  console.error('FAILED:', e instanceof Error ? e.message : e);
  process.exit(1);
});
