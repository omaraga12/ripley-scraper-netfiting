import { Actor } from 'apify';
import { PlaywrightCrawler, RequestQueue } from 'crawlee';

await Actor.init();

const input    = await Actor.getInput() ?? {};
const startUrls = (input.startUrls ?? []).map((u) => (typeof u === 'string' ? u : u.url));
const maxItems  = Number(input.maxItems ?? 300);

if (!startUrls.length) {
  console.error('Input must include at least one URL in startUrls');
  await Actor.exit({ exitCode: 1 });
}

const dataset  = await Actor.openDataset();
let   collected = 0;

// ── Helpers ──────────────────────────────────────────────────────────────────

function findProducts(obj, depth = 0) {
  if (depth > 6 || !obj || typeof obj !== 'object') return null;
  if (Array.isArray(obj)) return null;

  // Direct hit: object has a "products" array with at least one item
  if (Array.isArray(obj.products) && obj.products.length > 0) return obj;

  for (const val of Object.values(obj)) {
    const found = findProducts(val, depth + 1);
    if (found) return found;
  }
  return null;
}

function extractTotal(node) {
  return (
    node.total        ??
    node.totalResults ??
    node.count        ??
    node.products?.length ??
    0
  );
}

// ── Crawler ───────────────────────────────────────────────────────────────────

const crawler = new PlaywrightCrawler({
  launchContext: {
    launchOptions: { headless: true },
  },

  // Mimic a real browser so Cloudflare lets us through
  browserPoolOptions: {
    useFingerprints: true,
  },

  maxConcurrency: 1, // sequential to avoid rate-limit
  navigationTimeoutSecs: 60,

  async requestHandler({ request, page, log }) {
    const url = request.url;
    log.info(`Scraping: ${url}`);

    // Wait for Next.js data to be injected
    await page.waitForSelector('#__NEXT_DATA__', { timeout: 30_000 });

    const nextData = await page.evaluate(() => {
      try {
        return JSON.parse(document.getElementById('__NEXT_DATA__').textContent);
      } catch {
        return null;
      }
    });

    if (!nextData) {
      log.error(`__NEXT_DATA__ not found or invalid JSON at ${url}`);
      return;
    }

    const pageProps = nextData?.props?.pageProps ?? {};
    const node      = findProducts(pageProps);

    if (!node) {
      // Log available keys to help diagnose structure changes
      log.warning(`No products array found. pageProps keys: ${Object.keys(pageProps).join(', ')}`);
      return;
    }

    const products    = node.products;
    const total       = extractTotal(node);
    const perPage     = products.length || 48;
    const currentPage = Number(new URL(url).searchParams.get('page') ?? 1);

    log.info(`Page ${currentPage}: ${products.length} products (total reported: ${total})`);

    // Push products
    for (const p of products) {
      if (collected >= maxItems) break;
      await dataset.pushData(p);
      collected++;
    }

    if (collected >= maxItems) {
      log.info(`Reached maxItems (${maxItems}), stopping`);
      return;
    }

    // Enqueue next page if there are more products
    const totalPages = Math.ceil(total / perPage);
    if (currentPage < totalPages) {
      const base   = url.split('?')[0];
      const params = new URL(url).searchParams;
      params.set('page', String(currentPage + 1));
      const nextUrl = `${base}?${params}`;
      log.info(`Enqueueing page ${currentPage + 1}: ${nextUrl}`);
      await crawler.addRequests([{ url: nextUrl, uniqueKey: nextUrl }]);
    }
  },

  failedRequestHandler({ request, log, error }) {
    log.error(`Failed: ${request.url} — ${error.message}`);
  },
});

await crawler.run(startUrls.map((url) => ({ url })));

console.log(`Done — ${collected} products saved`);
await Actor.exit();
