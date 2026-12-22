// The map is client-only, so also surface missing configuration during builds.
if (!process.env.NEXT_PUBLIC_CARTO_BASEMAP_KEY?.trim()) {
  console.warn("[mapa] NEXT_PUBLIC_CARTO_BASEMAP_KEY is missing; CARTO tiles will be disabled. Set it before building the web app.");
}

// Long API region slugs -> the canonical short slug used in every public URL.
// Mirrors regionSlugAliases in src/lib/seo-taxonomy.ts; keep both in sync.
const REGION_SLUG_ALIASES = {
  "slavonija-i-baranja": "slavonija",
  "zagreb-i-okolica": "zagreb",
  "istra-i-kvarner": "istra",
  "sredisnja-hrvatska": "sredisnja",
  "lika-i-gorski-kotar": "lika",
  "medimurje-i-zagorje": "medimurje",
};

// Both slugs used to render 200 with their own canonical, so Search Console
// indexed each region twice (SEO-11). The short slug carries the traffic, so
// the long one redirects to it, including region/category and weekend subpaths.
// statusCode 301 rather than `permanent: true`, which emits 308: these are
// consolidating two indexed URLs, and 301 is the signal Search Console reports
// on without ambiguity.
const regionAliasRedirects = Object.entries(REGION_SLUG_ALIASES).flatMap(([alias, canonical]) => [
  { source: `/regije/${alias}`, destination: `/regije/${canonical}`, statusCode: 301 },
  { source: `/regije/${alias}/:path*`, destination: `/regije/${canonical}/:path*`, statusCode: 301 },
  { source: `/kamo-za-vikend/regije/${alias}`, destination: `/kamo-za-vikend/regije/${canonical}`, statusCode: 301 },
]);

const { withSentryConfig } = require("@sentry/nextjs/config");

// PostHog goes through the site's own origin (/ingest), as PostHog
// recommends: editors' ad blockers would otherwise drop exactly the sessions
// being diagnosed. Only the browser SDK uses it, and only after consent.
const POSTHOG_INGEST_HOST = process.env.POSTHOG_PROXY_INGEST_HOST || "https://eu.i.posthog.com";
const POSTHOG_ASSETS_HOST = process.env.POSTHOG_PROXY_ASSETS_HOST || "https://eu-assets.i.posthog.com";

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Next 14 only runs instrumentation.ts (Sentry's server/edge init) behind this flag.
  experimental: { instrumentationHook: true },
  // The E2E suite builds with its own NEXT_PUBLIC_API_URL, so it needs a build
  // directory of its own; otherwise each run would invalidate the developer's
  // `.next` and the next `pnpm dev` would rebuild from scratch. Unset
  // everywhere else, which keeps the default.
  distDir: process.env.NEXT_DIST_DIR || ".next",
  // PostHog's API paths end in a slash, which Next would otherwise redirect
  // away and break the proxy. The flag is global, so the usual 308 from
  // "/path/" to "/path" is restored below for everything but /ingest:
  // without it every page would answer on two URLs.
  skipTrailingSlashRedirect: true,
  async rewrites() {
    return [
      { source: "/ingest/static/:path*", destination: `${POSTHOG_ASSETS_HOST}/static/:path*` },
      { source: "/ingest/array/:path*", destination: `${POSTHOG_ASSETS_HOST}/array/:path*` },
      { source: "/ingest/:path*", destination: `${POSTHOG_INGEST_HOST}/:path*` },
    ];
  },
  images: {
    remotePatterns: [
      { protocol: "https", hostname: "res.cloudinary.com" },
    ],
  },
  async headers() {
    return [{ source: "/reset-password", headers: [
      { key: "Referrer-Policy", value: "no-referrer" },
      { key: "Cache-Control", value: "no-store" },
    ] }];
  },
  async redirects() {
    // Config-level redirect, not a page-level permanentRedirect() call — the
    // latter gets statically prerendered and served from CDN cache without a
    // Location header (Googlebot sees a bare 308 with an HTML body, flagged
    // as "Redirect error" in Search Console). Config redirects run in the
    // routing layer before static generation, so Location is always sent.
    return [
      // Compatibility redirects for literal URL requests, before rendering.
      // `/index` can also be an internal name for the `/` homepage; these
      // redirects do not eliminate CPU used to regenerate that homepage.
      { source: "/index", destination: "/", permanent: true },
      { source: "/index.html", destination: "/", permanent: true },
      { source: "/kamo-za-vikend", destination: "/ovaj-vikend", permanent: true },
      { source: "/:path((?!ingest/).+)/", destination: "/:path", permanent: true },
      // There are no index pages for categories or organizers, only
      // /kategorije/[slug] and /organizatori/[slug]. A page-level redirect()
      // would be prerendered without a Location header (see above), so these
      // are config redirects. 307 (temporary) on purpose: an index page may
      // be added later and clients must not cache this as permanent.
      { source: "/kategorije", destination: "/eventi", statusCode: 307 },
      { source: "/organizatori", destination: "/eventi", statusCode: 307 },
      ...regionAliasRedirects,
    ];
  },
};
// Source maps are uploaded only when SENTRY_AUTH_TOKEN is set (Vercel
// production), and the client maps are deleted from the build afterwards, so
// they are never served publicly. Without the token the build is unchanged.
const uploadSourceMaps = Boolean(process.env.SENTRY_AUTH_TOKEN);
module.exports = withSentryConfig(nextConfig, {
  org: process.env.SENTRY_ORG,
  project: process.env.SENTRY_PROJECT,
  authToken: process.env.SENTRY_AUTH_TOKEN,
  silent: !process.env.CI,
  telemetry: false,
  sourcemaps: { upload: uploadSourceMaps, delete: true },
  release: { create: uploadSourceMaps, name: process.env.SENTRY_RELEASE || process.env.VERCEL_GIT_COMMIT_SHA || undefined },
  widenClientFileUpload: true,
  // On Vercel, withSentryConfig otherwise writes app/sentry-tunnel/route.js
  // (a managed tunnel this app does not use), and that JS file fails the
  // typecheck because allowJs is off. Events go straight to the DSN.
  tunnelRoute: false,
});
