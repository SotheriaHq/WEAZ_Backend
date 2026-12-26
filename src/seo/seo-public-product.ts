import { buildProductPath } from './seo-url.builder';

// A redirect must resolve through the same exact stored slug. Never redirect a
// valid UUID route to an alias whose trimmed/decoded spelling cannot match.
export function seoProductPath(product: { id: string; slug?: string | null }): string {
  const slug = product.slug;
  if (!slug || slug !== slug.trim() || slug === '.' || slug === '..' ||
    // eslint-disable-next-line no-control-regex
    /[\/\\?#%\x00-\x1f\x7f]/.test(slug)) {
    return buildProductPath({ id: product.id });
  }
  return buildProductPath(product);
}
