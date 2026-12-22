/* eslint-env node */
import assert from 'node:assert/strict';
import test from 'node:test';
// eslint-disable-next-line import/extensions
import { generateContentSitemap, generateProductSitemap } from './generate-sitemaps.mjs';

const config = {
  'commerce-core-endpoint': 'https://commerce.invalid/graphql',
  headers: { all: { Store: 'default' } },
};

function product(sku, status = '1', visibility = '4', urlKey = 'test-product') {
  return {
    sku,
    url_key: urlKey,
    custom_attributesV2: {
      items: [
        { code: 'status', selected_options: [{ value: status }] },
        { code: 'visibility', selected_options: [{ value: visibility }] },
      ],
    },
  };
}

function catalogRequest(items) {
  return async (endpoint, options) => {
    assert.equal(endpoint, config['commerce-core-endpoint']);
    assert.equal(options.headers.Store, 'default');
    const { query, variables: { page, pageSize } } = JSON.parse(options.body);
    assert.match(query, /^query /);
    return {
      ok: true,
      json: async () => ({
        data: {
          products: {
            total_count: items.length,
            page_info: { current_page: page, total_pages: Math.ceil(items.length / pageSize) },
            items: items.slice((page - 1) * pageSize, page * pageSize),
          },
        },
      }),
    };
  };
}

test('pages through all products, preserving casing and excluding disabled/hidden variants', async () => {
  const items = Array.from({ length: 100 }, (_, index) => product(`parent-${index}`));
  items.push(
    product('24-MB01', '1', '4', 'joust-duffle-bag'),
    product('child', '1', '1'),
    product('disabled', '2', '4'),
    product('catalog-only', '1', '2'),
    product('search-only', '1', '3'),
    product("A&B'1", '1', '4', 'special product'),
  );
  const sitemap = await generateProductSitemap(config, catalogRequest(items));
  assert.equal(sitemap.match(/<loc>/g).length, 104);
  assert.match(sitemap, /\/products\/joust-duffle-bag\/24-MB01<\/loc>/);
  assert.match(sitemap, /\/products\/special%20product\/A%26B&apos;1<\/loc>/);
  assert.doesNotMatch(sitemap, /\/(?:child|disabled)<\/loc>/);
  assert.match(sitemap, /\/catalog-only<\/loc>/);
  assert.match(sitemap, /\/search-only<\/loc>/);
});

test('rejects duplicates, missing URL keys, and missing visibility instead of writing partial output', async () => {
  await assert.rejects(generateProductSitemap(config, catalogRequest([product('same'), product('same')])), /Duplicate SKU/);
  await assert.rejects(generateProductSitemap(config, catalogRequest([product('missing', '1', '4', '')])), /missing SKU or URL key/);
  const missingVisibility = product('missing-visibility');
  missingVisibility.custom_attributesV2.items.pop();
  await assert.rejects(generateProductSitemap(config, catalogRequest([missingVisibility])), /status\/visibility/);
});

test('rejects GraphQL errors, empty catalogs, and incomplete pagination', async () => {
  await assert.rejects(generateProductSitemap(config, async () => ({
    ok: true, json: async () => ({ errors: [{ message: 'Backend unavailable' }] }),
  })), /Backend unavailable/);
  await assert.rejects(generateProductSitemap(config, catalogRequest([])), /Empty catalog/);
  const request = catalogRequest([product('one')]);
  await assert.rejects(generateProductSitemap(config, async (...args) => {
    const response = await request(...args);
    const result = await response.json();
    result.data.products.items = [];
    return { ok: true, json: async () => result };
  }), /pagination changed/);
});

test('lists published pages, leaving out internal and noindex ones', async () => {
  const paths = ['/', '/women/tops-women', '/nav', '/mini-cart', '/enrichment/banner', '/products/default', '/apparel'];
  const data = paths.map((path) => ({ path, lastModified: 1797938459 }));
  data.push({ path: '/hidden', robots: 'noindex, nofollow' });
  const sitemap = await generateContentSitemap(async () => ({
    ok: true,
    json: async () => ({ data }),
  }));
  assert.deepEqual(
    [...sitemap.matchAll(/<loc>https:\/\/[^/]+(.*)<\/loc>/g)].map(([, path]) => path),
    ['/', '/women/tops-women'],
  );
  assert.match(sitemap, /<lastmod>2026-12-22<\/lastmod>/);
});
