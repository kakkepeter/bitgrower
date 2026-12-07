# Bitgrower — project 002

Open-access calculator and guides. Open public/index.html locally; all calculations run in the browser. No external dependencies or API calls. The initial data are illustrative inputs, not live market values. Hardware specifications are linked per variant.

## Cloudflare Workers deployment
The connected Cloudflare Worker deploys the static site from `public/` using `npx wrangler deploy`. No build command is required. The primary domain is `https://bitgrower.com`. It serves indexable calculator and guide pages with canonical URLs and a sitemap. The Worker URL and alternate hosts send `noindex, nofollow`. The legal page remains available via the site navigation.

## Verify a deployment
Run `node --test tests/calculator.test.cjs` to check the calculator formulas.
After Cloudflare deploys, run `bash scripts/check-preview.sh` from the exact checkout expected to be live. It compares all four served assets with the checkout and verifies the preview's indexing header. Pass a different preview base URL as the first argument when needed.

## Next
- Confirm commercial-use and redistribution rights for market data; implement cached server-side data with freshness status and manual fallback.
- Expand sourced hardware variants and add genuinely useful indexable model pages.
- Confirm retailer affiliate terms, credentials and product-feed permissions. Never fabricate price or affiliate links.
- Implement consent-based interest signup and alert delivery only after privacy requirements; add subscriptions only after demand and processor approval.
- Verify domain, trademark, legal disclosures, mobile and browser tests before public release.
