import { cp, mkdir, rm } from 'node:fs/promises';

const asset = path => new URL(`../${path}`, import.meta.url);
await rm(asset('dist'), { recursive: true, force: true });
await mkdir(asset('dist'));
await Promise.all(['index.html', 'menu.html', 'admin.html', 'css', 'js'].map(path =>
  cp(asset(path), asset(`dist/${path}`), { recursive: true })));
