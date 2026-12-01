import { XMLBuilder, XMLParser, XMLValidator } from 'fast-xml-parser';

export const site = 'https://www.qcsstudio.com';
const namespace = 'http://www.sitemaps.org/schemas/sitemap/0.9';
const imageNamespace = 'http://www.google.com/schemas/sitemap-image/1.1';
const parser = new XMLParser({ ignoreAttributes: false, parseTagValue: false });
const builder = new XMLBuilder({ ignoreAttributes: false, format: true });
const excludedPaths = /^\/(?:admin|api|blog|portal|service|_next)(?:\/|$)/;

function canonicalUrl(value) {
  if (typeof value !== 'string') return;
  const url = URL.parse(value);
  if (!url || url.origin !== site || url.username || url.password || url.search || url.hash) return;
  return url;
}

function asArray(value) {
  return Array.isArray(value) ? value : value === undefined ? [] : [value];
}

export function readSitemap(xml) {
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml) || XMLValidator.validate(xml) !== true) {
    throw new Error('Invalid sitemap XML');
  }
  const { urlset } = parser.parse(xml);
  if (urlset?.['@_xmlns'] !== namespace) throw new Error('Invalid sitemap namespace');
  const items = asArray(urlset.url).flatMap((entry) => {
    const url = canonicalUrl(entry?.loc);
    if (!url || excludedPaths.test(url.pathname)) return [];
    const images = asArray(entry['image:image'])
      .map((image) => canonicalUrl(image?.['image:loc'])?.href)
      .filter(Boolean);
    const lastmod = entry.lastmod;
    return [{
      location: url.href,
      lastmod: typeof lastmod === 'string' && /^\d{4}-\d{2}-\d{2}(?:T|$)/.test(lastmod) && Number.isFinite(Date.parse(lastmod))
        ? lastmod
        : undefined,
      images,
    }];
  });
  if (!items.length || items.length > 50_000) throw new Error('Unexpected sitemap size');
  return items;
}

export function renderSitemap(inventories, excluded = []) {
  const entries = new Map();
  const omitted = new Set(excluded);
  for (const inventory of inventories) {
    for (const entry of inventory) {
      if (omitted.has(entry.location)) continue;
      const previous = entries.get(entry.location);
      const lastmod = Date.parse(previous?.lastmod) > Date.parse(entry.lastmod)
        ? previous.lastmod
        : entry.lastmod ?? previous?.lastmod;
      entries.set(entry.location, {
        loc: entry.location,
        lastmod,
        'image:image': [...new Set([...(previous?.['image:image'] ?? []).map((image) => image['image:loc']), ...(entry.images ?? [])])]
          .map((loc) => ({ 'image:loc': loc })),
      });
    }
  }
  return '<?xml version="1.0" encoding="UTF-8"?>\n' + builder.build({
    urlset: { '@_xmlns': namespace, '@_xmlns:image': imageNamespace, url: [...entries.values()] },
  });
}
