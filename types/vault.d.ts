/** Shapes read out of the Obsidian vault. The vault *is* the manifest:
 *  folder layout is the wiki tree, so nothing here is persisted to disk. */

export type Stat = 'Auto Translated' | 'Reviewed';

/** One note. `Foo/Foo.md` is the note for folder `Foo`; the rest of
 *  that folder are its children. */
export interface Entry {
  slug: string[];                          /* URL segments; [] is the root */
  title: string;                           /* en title — the note's filename */
  zhTitle?: string;                        /* aliases[0] */
  stat?: Stat;                             /* frontmatter `stat.en` */
  date?: string;                           /* frontmatter `date`, 'YYYY-MM-DD'; the blog's notes carry one */
  etymology: { en?: string; zh?: string };
  tentative: { en?: boolean; zh?: boolean }; /* frontmatter `name_tentative.*` */
  body: { en: string; zh: string };        /* raw markdown of each :::lang block */
  children: Entry[];
}
