/* eslint-env node */
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

// Run `node tools/generate-sitemaps.mjs` after publishing new pages or changing the
// catalog, push the result, then regenerate /sitemap.xml in the AEM Sitemap Admin tool.

const baseUrl = 'https://main--eagle-team--corneliu-iancu.aem.live';
const pageSize = 100;

// Published pages that visitors should not land on from a search engine.
const excludedPages = [
  /^\/(nav|footer|mini-cart|empty-cart)$/,
  /^\/(enrichment|fragments|drafts)\//,
  /(^|\/)products\/default$/,
  /^\/apparel$/, // sample category that does not exist in this catalog
];

const query = `query SitemapProducts($page: Int!, $pageSize: Int!) {
  products(filter: {}, currentPage: $page, pageSize: $pageSize, sort: { name: ASC }) {
    total_count
    page_info { current_page total_pages }
    items {
      sku
      url_key
      custom_attributesV2 {
        items {
          code
          ... on AttributeSelectedOptions { selected_options { value } }
        }
      }
    }
  }
}`;

function escapeXml(value) {
  return value.replace(/[<>&"']/g, (character) => ({
    '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;',
  }[character]));
}

function renderSitemap(entries) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${entries.map(({ loc, lastmod }) => [
    '  <url>',
    `    <loc>${escapeXml(loc)}</loc>`,
    ...(lastmod ? [`    <lastmod>${lastmod}</lastmod>`] : []),
    '  </url>',
  ].join('\n')).join('\n')}
</urlset>
`;
}

export async function generateContentSitemap(request = fetch) {
  const response = await request(`${baseUrl}/sitemap.json?limit=50000`, {
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`Page index HTTP ${response.status}`);
  const { data } = await response.json();
  const entries = data
    .filter(({ path, robots }) => !/noindex/i.test(robots ?? '')
      && !excludedPages.some((pattern) => pattern.test(path)))
    .map(({ path, lastModified }) => ({
      loc: `${baseUrl}${path}`,
      lastmod: lastModified && new Date(lastModified * 1000).toISOString().slice(0, 10),
    }))
    .sort((a, b) => a.loc.localeCompare(b.loc));
  if (!entries.length) throw new Error('No published pages; sitemap left unchanged');
  return renderSitemap(entries);
}

export async function generateProductSitemap(config, request = fetch) {
  const products = [];
  const skus = new Set();
  let totalCount;
  let totalPages;

  async function loadPage(page) {
    const response = await request(config['commerce-core-endpoint'], {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...config.headers.all },
      body: JSON.stringify({ query, variables: { page, pageSize } }),
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw new Error(`GraphQL HTTP ${response.status} on page ${page}`);
    const result = await response.json();
    if (result.errors?.length) {
      throw new Error(result.errors.map((error) => error.message).join('; '));
    }
    const data = result.data?.products;
    if (!data || data.page_info.current_page !== page) {
      throw new Error(`Invalid catalog response on page ${page}`);
    }
    if (page === 1) {
      totalCount = data.total_count;
      totalPages = data.page_info.total_pages;
      if (!Number.isInteger(totalCount) || totalCount <= 0
        || totalPages !== Math.ceil(totalCount / pageSize)) {
        throw new Error('Empty catalog or invalid pagination; sitemap left unchanged');
      }
    }
    if (data.total_count !== totalCount || data.page_info.total_pages !== totalPages
      || data.items.length !== Math.min(pageSize, totalCount - (page - 1) * pageSize)) {
      throw new Error('Catalog pagination changed; sitemap left unchanged');
    }
    data.items.forEach((product) => {
      if (!product.sku || !product.url_key) throw new Error('Product missing SKU or URL key');
      if (skus.has(product.sku)) throw new Error(`Duplicate SKU: ${product.sku}`);
      skus.add(product.sku);
      const attributes = product.custom_attributesV2.items;
      const option = (code) => attributes.find((attribute) => attribute.code === code)
        ?.selected_options?.[0]?.value;
      const status = option('status');
      const visibility = option('visibility');
      if (!['1', '2'].includes(status) || !['1', '2', '3', '4'].includes(visibility)) {
        throw new Error(`Missing or invalid status/visibility for ${product.sku}`);
      }
      // Visibility 1 is "Not Visible Individually", including configurable child variants.
      if (status === '1' && visibility !== '1') products.push(product);
    });
    if (page < totalPages) await loadPage(page + 1);
  }

  await loadPage(1);
  if (!products.length) throw new Error('No visible, enabled products; sitemap left unchanged');
  const locations = products.map(({ sku, url_key: urlKey }) => (
    `${baseUrl}/products/${encodeURIComponent(urlKey)}/${encodeURIComponent(sku)}`
  )).sort();
  if (new Set(locations).size !== locations.length) throw new Error('Duplicate sitemap URL');
  return renderSitemap(locations.map((loc) => ({ loc })));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const config = JSON.parse(await readFile(new URL('../config.json', import.meta.url), 'utf8'));
    const sitemaps = {
      'content-sitemap.xml': await generateContentSitemap(),
      'product-sitemap.xml': await generateProductSitemap(config.public.default),
    };
    await Promise.all(Object.entries(sitemaps).map(async ([file, xml]) => {
      await writeFile(new URL(`../${file}`, import.meta.url), xml);
      console.info(`Wrote ${file} with ${xml.match(/<loc>/g).length} URLs`);
    }));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
