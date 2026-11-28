# Part 1 — Shopify storefront

## Setup

Use Dawn 16.2.0 or another Shopify Online Store 2.0 theme with JSON templates. Copy the following files into the corresponding theme directories.

- `sections/content-listing.liquid`
- `snippets/content-listing-card.liquid`
- `assets/content-listing.css`
- `assets/content-listing.js`

In the theme editor, add **Content listing** to a template. Set the content type and choose products, collections, or published articles. For Pages, add one Page block per page. The editor saves the section's type, settings, blocks, and position in the template JSON. The listing preset makes the section available for repeated use.

## Metafields and dynamic sources

| Resource | Definition | Type | Test record |
| --- | --- | --- | --- |
| Product | `custom.highlight` | Single line text | The Complete Snowboard |
| Collection | `custom.card_note` | Single line text | Automated Collection |
| Page | `custom.card_image` | Image-only file reference, optional | Contact was tested without an image |

In Shopify Admin, create definitions under **Settings → Metafields and metaobjects**, then enter values on the product or collection. The listing reads these values in Liquid. The Dawn draft also demonstrates the Theme Editor's **Connect dynamic source** option on a Text block in the default product template. The block uses the current product's Highlight value.

## Rendering and checks

The section skips empty resource selections. An empty section shows setup guidance in the theme editor. Cards use a placeholder surface when no image is available. Shopify delivers responsive image variants with lazy loading. The slider uses native horizontal scrolling and scroll snap. The custom element binds controls within each instance and releases its listeners when Shopify removes the section.

Chrome verification covered all four homepage listings, six snowboards in one slider, four cards across on desktop, desktop arrow navigation and boundary states, the partial next card at mobile width, and horizontal scrolling in Chrome's mobile preview. It also covered the sale price and compare-at price, image fallback, and both populated metafield values. The sample article has no featured image. The mobile check was performed in Chrome's preview without a physical touchscreen.

The five captures are in `demos/part-1/`. Theme Check reported no findings against the custom files. The downloaded Dawn base reported existing lint findings, including missing translations.
