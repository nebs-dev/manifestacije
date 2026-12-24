import { eventTimeLabel } from "@/lib/event-end"
import { RichText } from "@/components/rich-text";
import { richTextSummary } from "@/lib/rich-text";
import type { Metadata } from "next";
import { cookies, draftMode } from "next/headers";
import { notFound } from "next/navigation";
import Link from "next/link";
import { ArrowLeft, Baby, Building2, CalendarDays, Clock, MapPin, Tags, Ticket, Trees } from "lucide-react";
import { SiteHeader } from "@/components/public/site-header";
import { SiteFooter } from "@/components/public/site-footer";
import { EventHeroMedia } from "@/components/public/event-hero-media";
import { RelatedEventsSection } from "@/components/public/related-events-section";
import { CategoryBadge, PriceBadge } from "@/components/public/badges";
import { ShareButton } from "@/components/public/share-button";
import { AddToCalendarButton } from "@/components/public/add-to-calendar-button";
import { EventDetailTracking } from "@/components/public/event-detail-tracking";
import { EventBackLink } from "@/components/public/event-back-link";
import { TicketLink, MapLink, SourceLink } from "@/components/public/tracked-links";
import { formatDateRange, priceLabel, regionName } from "@/lib/data";
import { EVENT_DETAIL_REVALIDATE, fetchEvent, fetchEventDiscovery, WEB_URL } from "@/lib/public-api";
import { PREVIEW_SLUG_COOKIE, PREVIEW_TOKEN_COOKIE } from "@/lib/event-preview";
import { eventToJsonLd, breadcrumbsToJsonLd, safeJsonLdString } from "@/lib/event-jsonld";
import { citySlugForEvent } from "@/lib/seo-taxonomy";
import { publicAddressLine } from "@/lib/location-display";
import { effectiveOccurrences, eventHasEnded, formatOccurrenceLabel } from "@/lib/event-schedule";
import { Breadcrumb, BreadcrumbList, BreadcrumbItem, BreadcrumbLink, BreadcrumbPage, BreadcrumbSeparator } from "@/components/ui/breadcrumb";
import { DEFAULT_OG_IMAGE, DEFAULT_OG_IMAGE_META } from "@/lib/seo-images";

// Cached for 5 minutes instead of rendered on every request (PERF-02). A
// dynamic segment is only cached once generateStaticParams exists, so an empty
// one turns the route into ISR without prerendering any slug at build time;
// fetchEvent and fetchEventDiscovery ask for the same 300s, because a route's
// revalidate is the lowest of the fetches it made. Event mutations still
// refresh these pages through the existing `events` tag webhook.
export const revalidate = EVENT_DETAIL_REVALIDATE;
export const dynamicParams = true;
export async function generateStaticParams() {
  return [] as { eventSlug: string }[];
}

/**
 * An admin preview link carries a signed token for one event. It used to
 * arrive as `?preview=<token>`, which is unusable on a cached route: Vercel
 * ignores the query string in a prerendered route's cache key, and reading
 * searchParams at all opts the route out of static rendering. /api/preview
 * now validates the token against the API, turns on Draft Mode — which makes
 * the CDN bypass the cache for that browser alone — and leaves the token in
 * an httpOnly cookie for this page to forward.
 *
 * `draftMode().isEnabled` is a plain read and does not opt the route out of
 * static rendering; `cookies()` would, so it is reached only once draft mode
 * is already on and the render is dynamic anyway.
 *
 * The session is for one event. Draft Mode's cookie is per-browser and says
 * nothing about which, so the token is used only on the page it was issued
 * for: otherwise every event an editor opened during the session rendered
 * with the editorial banner, a "Pregled:" title and robots noindex, and sent
 * one event's token on requests for another. Draft content was never at risk
 * — the API refuses a token issued for a different slug — but the page said
 * it was previewing when it was not.
 */
function previewToken(eventSlug: string) {
  if (!draftMode().isEnabled) return undefined;
  const jar = cookies();
  const issuedFor = jar.get(PREVIEW_SLUG_COOKIE)?.value;
  if (!issuedFor || safeDecode(issuedFor) !== eventSlug) return undefined;
  return jar.get(PREVIEW_TOKEN_COOKIE)?.value || undefined;
}

function safeDecode(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

export async function generateMetadata({ params }: {
  params: { eventSlug: string };
}): Promise<Metadata> {
  const preview = previewToken(params.eventSlug);
  const event = await fetchEvent(params.eventSlug, preview, { revalidate: EVENT_DETAIL_REVALIDATE });
  if (!event) return { title: "Događanje nije pronađeno" };
  // A preview may show an unpublished draft; keep it out of search entirely.
  if (preview) return { title: `Pregled: ${event.title}`, robots: { index: false, follow: false } };
  return {
    title: event.title,
    description: richTextSummary(event.description),
    openGraph: {
      type: "article",
      title: event.title,
      description: richTextSummary(event.description),
      images: event.image ? [{ url: event.image, alt: event.title }] : [DEFAULT_OG_IMAGE_META],
      url: `${WEB_URL}/eventi/${event.slug}`,
    },
    twitter: {
      card: event.image ? "summary_large_image" : "summary",
      title: event.title,
      description: richTextSummary(event.description),
      images: event.image ? [event.image] : [DEFAULT_OG_IMAGE],
    },
    alternates: { canonical: `${WEB_URL}/eventi/${event.slug}` }
  };
}

export default async function EventDetailPage({
  params,
}: {
  params: { eventSlug: string };
}) {
  const preview = previewToken(params.eventSlug);
  const event = await fetchEvent(params.eventSlug, preview, { revalidate: EVENT_DETAIL_REVALIDATE });
  if (!event) notFound();
  const discovery = await fetchEventDiscovery(event, { revalidate: EVENT_DETAIL_REVALIDATE });
  const eventCategories = event.categories.length > 0 ? event.categories : [{ slug: event.category, name: event.category }];
  const citySlug = event.city ? citySlugForEvent(event) : undefined;
  const addressLine = publicAddressLine(event.address, event.city, event.venue);
  const imageUrl = event.image?.startsWith("http") ? event.image : event.image ? `${WEB_URL}${event.image}` : undefined;
  const jsonLd = eventToJsonLd({ ...event, image: imageUrl }, WEB_URL);
  const schedule = effectiveOccurrences(event);
  const hasExplicitSchedule = (event.occurrences?.length ?? 0) > 1;
  const hasEnded = eventHasEnded(event);
  const locationLabel = event.venue && event.venue !== event.city
    ? `${event.venue} · ${event.city}, ${regionName(event.region)}`
    : addressLine
      ? `${addressLine} · ${event.city}, ${regionName(event.region)}`
      : `${event.city} · ${regionName(event.region)}`;
  const mapHref = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(event.address ?? `${event.venue}, ${event.city}`)}`;
  const breadcrumbCrumbs = [
    { name: "Početna", path: "/" },
    { name: "Događanja", path: "/eventi" },
    ...(citySlug && event.city ? [{ name: event.city, path: `/gradovi/${citySlug}` }] : []),
    { name: event.title, path: `/eventi/${event.slug}` },
  ];
  const breadcrumbJsonLd = breadcrumbsToJsonLd(
    breadcrumbCrumbs,
    WEB_URL
  );

  return (
    <>
      <SiteHeader />
      {preview && (
        <p role="status" className="border-b border-warning/40 bg-warning/10 px-4 py-2 text-center text-sm">
          Pregled za uredništvo — ovako će stranica izgledati. Poveznica vrijedi kratko i nije vidljiva posjetiteljima ni tražilicama.
        </p>
      )}
      <main>
        <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: safeJsonLdString(jsonLd) }} />
        <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: safeJsonLdString(breadcrumbJsonLd) }} />
        <EventDetailTracking slug={event.slug} title={event.title} dimensions={{ event_city: citySlug ?? "", event_region: event.region ?? "", event_category: event.category ?? "" }} />
        <section className="bg-ink text-ink-foreground">
          <div className="mx-auto grid max-w-7xl grid-cols-1 gap-6 px-4 py-6 sm:px-6 sm:py-8 lg:grid-cols-[minmax(0,11fr)_minmax(0,9fr)] lg:grid-rows-[1fr_auto] lg:gap-x-10 lg:gap-y-6 lg:px-8 lg:py-10">
            <div className="order-1 flex min-w-0 flex-col justify-end lg:col-start-2 lg:row-start-1 lg:pt-4">
              <EventBackLink className="mb-6 inline-flex w-fit items-center gap-1.5 rounded-full bg-ink-foreground/10 px-3 py-1.5 text-sm text-ink-foreground transition-colors hover:bg-ink-foreground/15 lg:hidden" />
              <div className="flex flex-wrap items-center gap-2">
                {eventCategories.map((category) => (
                  <CategoryBadge key={category.slug} category={category.slug} label={category.name} className="border-transparent bg-ink-foreground/15 text-ink-foreground" />
                ))}
                <PriceBadge free={event.free} price={event.price} />
                {hasEnded && (
                  <span className="rounded-full border border-ink-foreground/25 bg-ink-foreground/10 px-3 py-1 text-xs font-medium text-ink-foreground/85">
                    Događanje završeno
                  </span>
                )}
              </div>
              <h1 className="mt-4 max-w-xl text-balance font-heading text-3xl font-semibold leading-[1.08] sm:text-4xl xl:text-5xl">{event.title}</h1>

              <div className="mt-6 space-y-4 text-sm text-ink-foreground/80 sm:text-base">
                <div className="flex items-start gap-3">
                  <CalendarDays className="mt-0.5 size-5 shrink-0 text-accent" aria-hidden />
                  {hasExplicitSchedule ? (
                    <div>
                      <span className="mb-1 block text-xs font-semibold uppercase tracking-wider text-ink-foreground/50">Raspored</span>
                      <ul className="space-y-1">
                        {schedule.slice(0, 3).map((occurrence) => <li key={occurrence.id}>{formatOccurrenceLabel(occurrence, true)}</li>)}
                      </ul>
                      {schedule.length > 3 && <span className="mt-1 block text-xs text-ink-foreground/55">+ još {schedule.length - 3} termina</span>}
                    </div>
                  ) : (
                    <div>
                      <span className="mb-1 block text-xs font-semibold uppercase tracking-wider text-ink-foreground/50">Datum i vrijeme</span>
                      <span>{formatDateRange(event.date, event.endDate)}{!event.allDay ? ` · ${eventTimeLabel(event)}` : " · Cijeli dan"}</span>
                    </div>
                  )}
                </div>
                <div className="flex items-start gap-3">
                  <MapPin className="mt-0.5 size-5 shrink-0 text-accent" aria-hidden />
                  <div>
                    <span className="block leading-relaxed">{locationLabel}</span>
                    <MapLink href={mapHref} slug={event.slug} title={event.title} inverse />
                  </div>
                </div>
              </div>
            </div>

            <div className="relative order-2 min-w-0 lg:col-start-1 lg:row-span-2 lg:row-start-1">
              <EventHeroMedia
                previewImage={event.image}
                detailImage={event.heroImage}
                title={event.title}
                category={event.category}
              />
              <EventBackLink className="absolute left-5 top-5 z-20 hidden items-center gap-1.5 rounded-full bg-ink/70 px-3 py-1.5 text-sm text-ink-foreground shadow-poster backdrop-blur transition-colors hover:bg-ink/90 lg:inline-flex" />
            </div>

            <div className="order-3 flex flex-wrap items-center gap-3 lg:col-start-2 lg:row-start-2 lg:pb-4">
              {hasEnded ? (
                <span className="rounded-full bg-ink-foreground/10 px-5 py-3 text-sm font-medium text-ink-foreground/70">Ovo događanje je završilo</span>
              ) : (
                <>
                  {event.ticketUrl && <TicketLink href={event.ticketUrl} slug={event.slug} title={event.title} free={event.free} />}
                  <AddToCalendarButton event={event} />
                </>
              )}
              <ShareButton title={event.title} slug={event.slug} />
            </div>
          </div>
        </section>

        <div className="mx-auto max-w-5xl px-4 py-10 md:py-14">
          <Breadcrumb className="mb-6">
            <BreadcrumbList>
              <BreadcrumbItem>
                <BreadcrumbLink render={<Link href="/" />}>Početna</BreadcrumbLink>
              </BreadcrumbItem>
              <BreadcrumbSeparator />
              <BreadcrumbItem>
                <BreadcrumbLink render={<Link href="/eventi" />}>Događanja</BreadcrumbLink>
              </BreadcrumbItem>
              <BreadcrumbSeparator />
              {citySlug && event.city && (
                <>
                  <BreadcrumbItem>
                    <BreadcrumbLink render={<Link href={`/gradovi/${citySlug}`} />}>{event.city}</BreadcrumbLink>
                  </BreadcrumbItem>
                  <BreadcrumbSeparator />
                </>
              )}
              <BreadcrumbItem>
                <BreadcrumbPage className="line-clamp-1">{event.title}</BreadcrumbPage>
              </BreadcrumbItem>
            </BreadcrumbList>
          </Breadcrumb>
          <div className="grid grid-cols-1 gap-10 lg:grid-cols-[1fr_320px]">
            <article>
              <div className="space-y-4 text-pretty text-lg leading-relaxed text-foreground/90">
                <RichText source={event.description} />
              </div>
              {event.longDescription !== event.description && (
                <div className="mt-6 space-y-4 text-pretty leading-relaxed text-muted-foreground">
                  <RichText source={event.longDescription} />
                </div>
              )}

              {(event.forKids || event.outdoor) && (
                <div className="mt-8 flex flex-wrap gap-3">
                  {event.forKids && <span className="inline-flex items-center gap-2 rounded-full bg-secondary px-4 py-2 text-sm font-medium text-secondary-foreground"><Baby className="size-4" aria-hidden /> Pogodno za djecu</span>}
                  {event.outdoor && <span className="inline-flex items-center gap-2 rounded-full bg-secondary px-4 py-2 text-sm font-medium text-secondary-foreground"><Trees className="size-4" aria-hidden /> Na otvorenom</span>}
                </div>
              )}

              {event.source && event.source !== "Manifestacije.hr" && (
                <p className="mt-12 text-xs text-muted-foreground">
                  Izvor: <SourceLink href={event.source} slug={event.slug} title={event.title} />
                </p>
              )}
            </article>

            <aside>
              <div className="sticky top-24 rounded-2xl border border-border bg-card p-6 shadow-poster">
                <dl className="space-y-5">
                  {hasExplicitSchedule ? (
                    <InfoRow icon={<CalendarDays className="size-5" aria-hidden />} label="Raspored">
                      <ul className="space-y-1.5">
                        {schedule.map((occurrence) => <li key={occurrence.id}>{formatOccurrenceLabel(occurrence, true)}</li>)}
                      </ul>
                    </InfoRow>
                  ) : (
                    <>
                      <InfoRow icon={<CalendarDays className="size-5" aria-hidden />} label="Datum">
                        {formatDateRange(event.date, event.endDate)}
                      </InfoRow>
                      {!event.allDay && <InfoRow icon={<Clock className="size-5" aria-hidden />} label="Vrijeme">{eventTimeLabel(event)}</InfoRow>}
                    </>
                  )}
                  <InfoRow icon={<MapPin className="size-5" aria-hidden />} label="Lokacija">
                    {event.venue && event.venue !== event.city && (
                      <span className="block font-medium">{event.venue}</span>
                    )}
                    {addressLine && (
                      <span className="block text-sm text-muted-foreground">{addressLine}</span>
                    )}
                    <span className="block text-muted-foreground">{event.city}, {regionName(event.region)}</span>
                    <MapLink href={mapHref} slug={event.slug} title={event.title} />
                  </InfoRow>
                  <InfoRow icon={<Building2 className="size-5" aria-hidden />} label="Organizator">
                    {event.organizer}
                    {event.organizerClaimable && event.organizerSlug && (
                      <Link
                        href={`/organizatori/${event.organizerSlug}/preuzmi`}
                        className="ml-2 text-xs font-medium text-muted-foreground hover:text-primary hover:underline"
                      >
                        Vi organizirate ovaj događaj? Preuzmite profil
                      </Link>
                    )}
                  </InfoRow>
                  <InfoRow icon={<Tags className="size-5" aria-hidden />} label="Kategorije">
                    <span className="flex flex-wrap gap-1.5">
                      {/* Each category's listing: the page's only link into category discovery. */}
                      {eventCategories.map((category) => (
                        <Link key={category.slug} href={`/kategorije/${category.slug}`} className="rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                          <CategoryBadge category={category.slug} label={category.name} className="hover:border-primary/40 hover:text-primary" />
                        </Link>
                      ))}
                    </span>
                  </InfoRow>
                  {!event.free && <InfoRow icon={<Ticket className="size-5" aria-hidden />} label="Ulaznica">{priceLabel(event)}</InfoRow>}
                </dl>
              </div>
            </aside>
          </div>

          <RelatedEventsSection eventSlug={event.slug} sections={discovery} />
        </div>
      </main>
      <SiteFooter />
    </>
  );
}

function InfoRow({ icon, label, children }: { icon: React.ReactNode; label: string; children: React.ReactNode }) {
  return (
    // A <dl> may only contain <dt>/<dd> groups (optionally wrapped in a <div>),
    // so the icon lives inside the <dt> and is positioned into the left gutter.
    <div className="relative pl-8 text-sm">
      <dt className="text-[0.7rem] font-semibold uppercase tracking-wide text-muted-foreground">
        <span className="absolute left-0 top-0.5 text-primary" aria-hidden>{icon}</span>
        {label}
      </dt>
      <dd className="mt-0.5 font-medium text-foreground">{children}</dd>
    </div>
  );
}
