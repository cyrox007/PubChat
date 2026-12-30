import { expect, test } from '@playwright/test';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dist = fileURLToPath(new URL('../../dist/', import.meta.url));
const mime = {
  '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.woff2': 'font/woff2',
};
// These faults live in the service-worker realm, not the page. A normal
// origin request is healthy; a rejected cache operation must not mask it.
const faults = {
  open: `const originalOpen = caches.open.bind(caches); caches.open = key => key === 'pubchat-runtime-v3' ? Promise.reject(new Error('fixture cache open')) : originalOpen(key);`,
  match: `Cache.prototype.match = () => Promise.reject(new Error('fixture cache match'));`,
  put: `const originalOpen = caches.open.bind(caches); caches.open = async key => { const cache = await originalOpen(key); if (key === 'pubchat-runtime-v3') cache.put = () => Promise.reject(new Error('fixture cache put')); return cache; };`,
  unavailable: `caches.open = () => Promise.reject(new Error('fixture storage unavailable')); caches.keys = () => Promise.reject(new Error('fixture storage enumeration'));`,
};

test.use({ serviceWorkers: 'allow' });

for (const [fault, injected] of Object.entries(faults)) {
  test(`a controlled page still loads real public assets when cache ${fault} fails`, async ({ page, context }) => {
    const worker = await readFile(join(dist, 'service-worker.js'), 'utf8');
    const requests = [];
    const server = createServer(async (req, res) => {
      const path = new URL(req.url, 'http://127.0.0.1').pathname;
      requests.push(path);
      if (path === '/service-worker.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript', 'Cache-Control': 'no-store' });
        res.end(`${injected}\n${worker}`);
        return;
      }
      if (path === '/api/csrf/get' || path === '/api/service/version') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(path.endsWith('/csrf/get') ? { csrf_token: 'fixture' } : { version: 'fixture' }));
        return;
      }
      // Only local build assets and normal SPA entries, never production.
      const file = ['/', '/login'].includes(path) ? 'index.html' : path.slice(1);
      try {
        const bytes = await readFile(join(dist, file));
        res.writeHead(200, {
          'Content-Type': mime[extname(file)] || 'application/octet-stream',
          // Force real network on recovery; the worker may cache public assets.
          'Cache-Control': file.startsWith('assets/') ? 'public, max-age=0, must-revalidate' : 'no-store',
        });
        res.end(bytes);
      } catch { res.writeHead(404); res.end(); }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const failures = [];
    page.on('requestfailed', request => {
      if (request.url().startsWith(`${origin}/assets/`)) failures.push(request.url());
    });
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    try {
      await page.goto(`${origin}/`);
      await expect(page.getByRole('heading', { name: 'С возвращением' })).toBeVisible();
      await page.waitForFunction(() => !!navigator.serviceWorker.controller);
      await page.evaluate(() => localStorage.setItem('test-device-key', 'preserve-me'));
      requests.length = 0;
      await page.reload();
      await expect(page.getByRole('heading', { name: 'С возвращением' })).toBeVisible();
      await expect(page.getByPlaceholder('Ваш пароль')).toBeVisible();
      await expect(page.getByRole('button', { name: 'Войти', exact: true })).toBeEnabled();
      expect(await page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
      expect(await page.evaluate(() => localStorage.getItem('test-device-key'))).toBe('preserve-me');
      expect(requests.some(path => /^\/assets\/index-[^/]+\.js$/.test(path))).toBe(true);
      expect(requests.some(path => /^\/assets\/index-[^/]+\.css$/.test(path))).toBe(true);
      expect(failures).toEqual([]);
    } finally {
      await page.close();
      await new Promise(resolve => server.close(resolve));
    }
  });
}
