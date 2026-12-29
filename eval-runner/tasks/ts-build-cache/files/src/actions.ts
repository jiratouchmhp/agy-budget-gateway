import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface ActionContext {
  /** The project folder. */
  root: string;
  settings: Record<string, any>;
  env: Record<string, string | undefined>;
  /** Aborted if the build is cancelled via `BuildOptions.signal`. */
  signal?: AbortSignal;
}

export interface Action {
  /** Goes up whenever the action starts to write something else. */
  version: number;
  run(context: ActionContext): void | Promise<void>;
}

const read = (root: string, file: string) => fs.readFileSync(path.join(root, file), 'utf8');

function write(root: string, file: string, text: string): void {
  const full = path.join(root, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
}

const namesIn = (root: string, folder: string, ending: string) =>
  fs
    .readdirSync(path.join(root, folder))
    .filter((name) => name.endsWith(ending) && !name.startsWith('.'))
    .sort();

/** The pages of the handbook. The first line of a file is the title. */
const readPages = (root: string) =>
  namesIn(root, 'content', '.md').map((name) => {
    const [title, ...lines] = read(root, `content/${name}`).split('\n');
    return { id: name.slice(0, -3), title: title.replace('# ', ''), text: lines.join('\n').trim() };
  });

const menu: Action = {
  version: 2,
  run({ root, settings }) {
    const links = readPages(root).map((page) => `<li><a href="${page.id}.html">${page.title}</a></li>\n`);
    write(root, 'gen/menu.html', `<h2>${settings.heading}</h2>\n<ul>\n${links.join('')}</ul>\n`);
  },
};

const pages: Action = {
  version: 4,
  run({ root, settings, env }) {
    const template = read(root, settings.template);
    // Search engines want the full address of a page.
    const site = env.SITE_URL ?? 'http://localhost:8080';
    for (const { id, title, text } of readPages(root)) {
      const file = `pages/${id}.html`;
      const values: Record<string, string> = { title, text, menu: read(root, 'gen/menu.html'), address: `${site}/${file}` };
      write(root, `dist/${file}`, template.replace(/\{(\w+)\}/g, (all, name) => values[name] ?? all));
    }
  },
};

const styles: Action = {
  version: 1,
  run({ root, settings }) {
    let css = namesIn(root, 'theme', '.css').map((name) => read(root, `theme/${name}`)).join('\n');
    // Safari only knows this property with a prefix.
    if (/^safari/m.test(read(root, 'theme/.browserslistrc'))) {
      css = css.replace(/^( *)user-select:(.*)$/gm, '$1-webkit-user-select:$2\n$1user-select:$2');
    }
    write(root, 'dist/styles.css', css.replaceAll('$accent', settings.accent));
  },
};

/** Checksums, so that the upload script can check what has arrived. */
const manifest: Action = {
  version: 1,
  run({ root, settings }) {
    const files = (settings.files as string[]).flatMap((file) =>
      file.endsWith('/') ? namesIn(root, file, '').map((name) => file + name) : [file],
    );
    const sums = files.map((file) => [file, createHash('sha256').update(read(root, file)).digest('hex')]);
    write(root, 'dist/manifest.json', `${JSON.stringify(Object.fromEntries(sums), null, 2)}\n`);
  },
};

export const actions: Record<string, Action> = { menu, pages, styles, manifest };
