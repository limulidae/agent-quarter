import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CATALOG_PAGE_SIZE,
  SERVICES,
  filterCatalog,
  popularSuggestions,
  type CatalogEntry,
  type ServiceCategory,
} from '../shared/services.js';

/** 100 dummy connectors — scale proof, never shipped as real services. */
function dummyCatalog(): CatalogEntry[] {
  const categories: ServiceCategory[] = ['subscription', 'api', 'own', 'demo'];
  return Array.from({ length: 100 }, (_, i) => ({
    id: `dummy-${i}`,
    name: `Connector ${String(i).padStart(3, '0')}`,
    nameZh: `連接器 ${i}`,
    aliases: i % 10 === 0 ? ['claude-like', '克勞德'] : i % 7 === 0 ? ['ollama-local'] : [`alias-${i}`],
    category: categories[i % 4],
    popularRank: 100 - i,
  }));
}

test('catalog search scales to 100 entries: alias, zh, multi-word, category', () => {
  const catalog = dummyCatalog();
  assert.equal(filterCatalog(catalog, '', 'all').length, 100);
  assert.equal(filterCatalog(catalog, 'claude-like', 'all').length, 10);
  assert.equal(filterCatalog(catalog, '克勞德', 'all').length, 10);
  assert.equal(filterCatalog(catalog, 'connector 042', 'all').length, 1);
  assert.equal(filterCatalog(catalog, '', 'api').length, 25);
  assert.equal(filterCatalog(catalog, 'ollama', 'own').length, 3);
  assert.equal(filterCatalog(catalog, 'no-such-thing', 'all').length, 0);
  // Popular first: highest rank number = least popular here, rank 1 wins.
  assert.equal(filterCatalog(catalog, '', 'all')[0].id, 'dummy-99');
  // Pagination contract: first page is bounded regardless of catalog size.
  assert.ok(CATALOG_PAGE_SIZE <= 30);
  assert.equal(filterCatalog(catalog, '', 'all').slice(0, CATALOG_PAGE_SIZE).length, CATALOG_PAGE_SIZE);
});

test('real catalog: popular first, aliases find services, 3 suggestions', () => {
  assert.equal(filterCatalog(SERVICES, '', 'all')[0].id, 'claude-code');
  assert.deepEqual(
    filterCatalog(SERVICES, 'gpt', 'all').map((s) => s.id),
    ['openai-api'],
  );
  assert.ok(filterCatalog(SERVICES, 'ollama', 'all').some((s) => s.id === 'custom'));
  assert.ok(filterCatalog(SERVICES, '公司', 'own').some((s) => s.id === 'custom'));
  assert.equal(filterCatalog(SERVICES, '', 'subscription').length, 5);
  assert.equal(filterCatalog(SERVICES, '', 'api').length, 4);
  const suggestions = popularSuggestions(SERVICES);
  assert.equal(suggestions.length, 3);
  assert.ok(suggestions.every((s) => s.category !== 'demo'));
});
