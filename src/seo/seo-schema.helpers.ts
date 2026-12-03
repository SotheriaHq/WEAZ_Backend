import {
  getDefaultSeoImageUrl,
  getDefaultSiteTitle,
  getSeoSiteBaseUrl,
} from './seo.config';
import { buildAbsoluteWebPath } from './seo-url.builder';

export function buildOrganizationJsonLd(): Record<string, unknown> {
  const baseUrl = getSeoSiteBaseUrl();
  return {
    '@type': 'Organization',
    name: getDefaultSiteTitle(),
    url: baseUrl,
    logo: getDefaultSeoImageUrl(),
  };
}

export function buildWebSiteJsonLd(): Record<string, unknown> {
  const baseUrl = getSeoSiteBaseUrl();
  return {
    '@type': 'WebSite',
    name: getDefaultSiteTitle(),
    url: baseUrl,
    potentialAction: {
      '@type': 'SearchAction',
      target: {
        '@type': 'EntryPoint',
        urlTemplate: `${baseUrl}/search?q={search_term_string}`,
      },
      'query-input': 'required name=search_term_string',
    },
  };
}

export function buildHomeJsonLd(): Record<string, unknown> {
  return {
    '@context': 'https://schema.org',
    '@graph': [buildOrganizationJsonLd(), buildWebSiteJsonLd()],
  };
}

export function buildBreadcrumbJsonLd(
  items: Array<{ name: string; path: string }>,
): Record<string, unknown> {
  return {
    '@type': 'BreadcrumbList',
    itemListElement: items.map((item, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      name: item.name,
      item: buildAbsoluteWebPath(item.path),
    })),
  };
}

export function mergeJsonLdGraph(
  ...nodes: Array<Record<string, unknown> | undefined>
): Record<string, unknown> {
  const graph = nodes.filter(
    (node): node is Record<string, unknown> => Boolean(node),
  );
  if (graph.length === 1) {
    return { '@context': 'https://schema.org', ...graph[0] };
  }
  return {
    '@context': 'https://schema.org',
    '@graph': graph,
  };
}

export function humanizeMarketSectionKey(sectionKey: string): string {
  return sectionKey
    .split(/[-_]/g)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(' ');
}

/**
 * JSON-LD goes inside a `<script>` element of the bot HTML, and brands write
 * the names, descriptions and links in it. `JSON.stringify` leaves `<`, `>`
 * and `&` as they are, so a brand description containing `</script>` would
 * close the element and run whatever followed on the API origin. Encode those
 * characters (and the two JavaScript line separators) as JSON unicode
 * escapes: the parsed JSON is unchanged, the HTML parser never sees a tag.
 */
export function serializeJsonLdForHtml(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * A brand social value as a public link, or null. Only absolute http(s) URLs
 * qualify: store setup also stores bare handles, and no other scheme belongs
 * in `sameAs`.
 */
export function toPublicHttpUrl(
  value: string | null | undefined,
): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    return url.protocol === 'http:' || url.protocol === 'https:'
      ? url.toString()
      : null;
  } catch {
    return null;
  }
}
