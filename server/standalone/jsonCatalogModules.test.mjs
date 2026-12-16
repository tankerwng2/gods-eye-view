import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

import { jsonCatalogModulePlugin } from './json-catalog-modules.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const catalogDir = `${root}src/i18n/locales`;

/** The shipped catalogs, plus how many there are: the browser loads them by
 *  code, so a test that hard-codes three of them passes while the rest stay
 *  broken. */
const codes = readdirSync(catalogDir)
  .filter((name) => name.endsWith('.json'))
  .map((name) => name.slice(0, -'.json'.length));

/**
 * Run `run` against a dev server built the way the app builds one, with this
 * plugin added. Port 0 so a running instance is never in the way.
 */
async function withDevServer(run) {
  const server = await createServer({
    configFile: false,
    root,
    plugins: [jsonCatalogModulePlugin()],
    server: { port: 0 },
    logLevel: 'silent',
  });
  try {
    await server.listen();
    return await run(server.resolvedUrls.local[0]);
  } finally {
    await server.close();
  }
}

test('every shipped catalog arrives as a JSON module, not as JavaScript', async () => {
  assert.ok(codes.length > 1, 'the catalog directory should hold translations');
  await withDevServer(async (base) => {
    for (const code of codes) {
      const response = await fetch(`${base}src/i18n/locales/${code}.json?import`);
      assert.equal(response.status, 200, `${code} should be served`);
      // The browser only accepts a `{ with: { type: 'json' } }` import when the
      // response says so; without this line it refuses the catalog (#1).
      assert.match(
        response.headers.get('content-type') ?? '',
        /^application\/json/,
        `${code} must arrive as application/json`,
      );
      const body = await response.json();
      assert.ok(Object.keys(body).length > 0, `${code} should hold entries`);
    }
  });
});

test('the plugin leaves everything that is not a catalog to Vite', async () => {
  await withDevServer(async (base) => {
    const script = await fetch(`${base}src/i18n/index.js`);
    assert.equal(script.status, 200);
    assert.match(script.headers.get('content-type') ?? '', /javascript/);

    const elsewhere = await fetch(`${base}server/standalone/api-not-found.js?import`);
    assert.doesNotMatch(
      elsewhere.headers.get('content-type') ?? '',
      /^application\/json/,
      'only the catalog directory is answered here',
    );
  });
});
