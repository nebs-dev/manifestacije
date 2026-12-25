import { Controller, Get, Param, Query } from "@nestjs/common";
import { PublicFeedService } from "./public-feed.service";

@Controller("public")
export class PublicFeedController {
  constructor(private readonly feed: PublicFeedService) {}

  @Get("events")
  events(@Query() query: Record<string, string | undefined>) {
    return this.feed.events(query);
  }

  @Get("past-events")
  pastEvents(@Query() query: Record<string, string | undefined>) {
    return this.feed.pastEvents(query);
  }

  /** Former addresses of public events, for the web's redirects. */
  @Get("event-redirects")
  eventRedirects() {
    return this.feed.eventRedirects();
  }

  @Get("events/:slug")
  event(@Param("slug") slug: string, @Query("preview") preview?: string) {
    return this.feed.event(slug, preview);
  }

  @Get("organizers/:slug")
  organizer(@Param("slug") slug: string) {
    return this.feed.organizerBySlug(slug);
  }

  @Get("regions")
  regions() {
    return this.feed.regions();
  }

  @Get("cities")
  cities() {
    return this.feed.cities();
  }

  @Get("regions/:slug/events")
  regionEvents(@Param("slug") slug: string) {
    return this.feed.byRegion(slug);
  }

  @Get("cities/:slug/events")
  cityEvents(@Param("slug") slug: string) {
    return this.feed.byCity(slug);
  }

  @Get("categories")
  categories(@Query("counts") counts?: string) {
    return this.feed.categories(counts === "true");
  }

  @Get("partners")
  partners() {
    return this.feed.partners();
  }

  @Get("categories/:slug/events")
  categoryEvents(@Param("slug") slug: string) {
    return this.feed.byCategory(slug);
  }

  @Get("map/events")
  mapEvents() {
    return this.feed.mapEvents();
  }

  @Get("seo/weekend-scopes")
  weekendScopes() {
    return this.feed.weekendScopes();
  }

  @Get("seo/sitemap-data")
  sitemapData() {
    return this.feed.sitemapData();
  }
}
