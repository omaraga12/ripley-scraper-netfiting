import { Actor } from 'apify';
import { chromium } from 'playwright-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';

chromium.use(StealthPlugin());

await Actor.init();

const input     = await Actor.getInput() ?? {};
const startUrls = (input.startUrls ?? []).map((u) => (typeof u === 'string' ? u : u.url));
const maxItems  = Number(input.maxItems ?? 300);

if (!startUrls.length) {
  console.error('Input must include at least one URL in startUrls');
  await Actor.exit({ exitCode: 1 });
}

const dataset = await Actor.openDataset();
let collected  = 0;

// ── Helpers ───────────────────────────────────────────────────────────────────

function findProducts(obj, depth = 0) {
  if (depth > 6 || !obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  if (Array.isArray(obj.products) && obj.products.length > 0) return obj;
  for (const val of Object.values(obj)) {
    const found = findProducts(val, depth + 1);
    if (found) return found;
  }
  return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Browser ───────────────────────────────────────────────────────────────────

// Apify residential proxy — bypasses Cloudflare IP blocks
const proxyConfiguration = await Actor.createProxyConfiguration({
  groups: ['RESIDENTIAL'],
}).catch(() => null); // null if no proxy credits

const proxyUrl = proxyConfiguration ? await proxyConfiguration.newUrl() : null;
if (proxyUrl) {
  console.log('Using Apify residential proxy');
} else {
  console.warn('No proxy configured — may be blocked by Cloudflare');
}

const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
  proxy: proxyUrl ? { server: proxyUrl } : undefined,
});

const context = await browser.newContext({
  userAgent:  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  locale:     'es-PE',
  timezoneId: 'America/Lima',
  viewport:   { width: 1920, height: 1080 },
  extraHTTPHeaders: {
    'Accept-Language': 'es-PE,es;q=0.9,en;q=0.8',
  },
});

// ── Scrape one page URL ───────────────────────────────────────────────────────

async function scrapePage(url) {
  const page = await context.newPage();
  try {
    console.log(`  → ${url}`);
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });

    if (!response || response.status() === 403) {
      console.error(`  ✗ Blocked (${response?.status()}) at ${url}`);
      return null;
    }

    await page.waitForSelector('#__NEXT_DATA__', { timeout: 30_000 });

    const nextData = await page.evaluate(() => {
      try { return JSON.parse(document.getElementById('__NEXT_DATA__').textContent); }
      catch { return null; }
    });

    if (!nextData) {
      console.error(`  ✗ __NEXT_DATA__ not found at ${url}`);
      return null;
    }

    const pageProps = nextData?.props?.pageProps ?? {};
    const node      = findProducts(pageProps);

    if (!node) {
      console.warn(`  ✗ No products found. pageProps keys: ${Object.keys(pageProps).join(', ')}`);
      return null;
    }

    return { products: node.products, total: node.total ?? node.totalResults ?? node.products.length };
  } finally {
    await page.close();
  }
}

// ── Main loop ─────────────────────────────────────────────────────────────────

for (const startUrl of startUrls) {
  let currentPage = 1;
  let totalPages  = 1;

  while (currentPage <= totalPages && collected < maxItems) {
    const url    = currentPage === 1 ? startUrl : `${startUrl.split('?')[0]}?page=${currentPage}`;
    const result = await scrapePage(url);

    if (!result) break;

    const { products, total } = result;
    const perPage = products.length || 48;
    totalPages    = Math.ceil(total / perPage);

    console.log(`  Page ${currentPage}/${totalPages}: ${products.length} products (total: ${total})`);

    for (const p of products) {
      if (collected >= maxItems) break;
      await dataset.pushData(p);
      collected++;
    }

    currentPage++;
    if (currentPage <= totalPages && collected < maxItems) await sleep(1500);
  }
}

await browser.close();
console.log(`Done — ${collected} products saved`);
await Actor.exit();
