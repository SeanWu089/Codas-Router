import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('..', import.meta.url));
const retired = /(?:^|[\/])(?:dce(?:[-_.]|$)|cloudflare[-_]dce|cloudflare[-_]witness|(?:dce[-_])?recovery[-_]envelope|(?:dce[-_])?journal[-_]approval)/i;
const sourceExtension = /\.(?:[cm]?js|ts|dart|swift|jsonc?|ya?ml|ps1|sh)$/i;

async function walk(directory) {
  const entries = await readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const result = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.') || ['node_modules','build','dist','vendor'].includes(entry.name)) continue;
    const filename = path.join(directory, entry.name);
    result.push(filename);
    if (entry.isDirectory()) result.push(...await walk(filename));
  }
  return result;
}

test('retired DCE implementation cannot re-enter the active source or deployment entrypoints', async () => {
  for (const directory of ['src','deploy','scripts','clients/windows/lib','clients/windows/runtime','clients/shared/network_view/lib','.github/workflows']) {
    for (const filename of await walk(path.join(root,directory))) {
      const relative = path.relative(root, filename).split(path.sep).join('/');
      assert.equal(retired.test(relative), false, `Retired implementation path: ${relative}`);
      if (!sourceExtension.test(filename)) continue;
      const content = await readFile(filename,'utf8');
      // Detect actual retired module references, not historical explanations.
      for (const match of content.matchAll(/(?:from\s*|import\s*\(\s*|require\s*\(\s*)['"]([^'"\n]+)['"]/g)) {
        assert.equal(retired.test(match[1]),false,`Retired dependency in ${relative}`);
      }
    }
  }
});
