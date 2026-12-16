import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** One flat interface-language catalog, addressed the way the browser asks. */
const CATALOG = /^\/src\/i18n\/locales\/[A-Za-z0-9-]+\.json$/;

/**
 * Serve interface-language catalogs as JSON modules while the dev server runs.
 *
 * `src/i18n/index.js` loads a catalog with `{ with: { type: 'json' } }`: Node
 * requires that attribute for a JSON import, and the browser enforces what it
 * promises — a JSON module must arrive as `application/json`. Vite's transform
 * answers the same request with a JavaScript module (`text/javascript`), the
 * browser refuses it, and every non-English locale fails to switch (#1).
 * Answering these paths with the file itself satisfies both readers. The build
 * is untouched: bundling never asks the dev server for a file.
 */
export function jsonCatalogModulePlugin() {
  return {
    name: 'json-catalog-modules',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const path = (req.url ?? '').split('?')[0];
        if (!CATALOG.test(path)) return next();
        try {
          const body = await readFile(join(server.config.root, path), 'utf8');
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
          });
          res.end(body);
        } catch {
          next();
        }
      });
    },
  };
}
