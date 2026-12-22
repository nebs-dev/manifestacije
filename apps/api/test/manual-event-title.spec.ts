import { BadRequestException } from "@nestjs/common";
import { AdminService } from "../src/admin/admin.service";
import { OrganizerService } from "../src/organizers/organizer.service";

/**
 * A person creating or editing an event by hand must name it. The API used to
 * accept an empty title: on create it invented "Novi događaj", on edit it
 * stored the empty string. Automated paths (AI candidates, imports, monitored
 * sources) still go through EventsService.createFromDto and keep its default,
 * because incomplete data is expected there and an editor reviews it.
 */

const created = { id: 1, organizerId: null, startsAt: new Date("2027-01-08T18:00:00Z"), status: "DRAFT" };

function admin(events: Record<string, jest.Mock>) {
  return new AdminService({} as never, events as never, {} as never, {} as never, { revalidate: jest.fn() } as never, {} as never, {} as never);
}

function organizer(prisma: object, events: Record<string, jest.Mock>, revisions?: object) {
  return new OrganizerService(prisma as never, events as never, {} as never, {} as never, {} as never, {} as never, {} as never, revisions as never);
}

describe("manual event title", () => {
  describe("admin create", () => {
    it.each(["", "   ", undefined, null, 42])("refuses a missing title (%p) and creates nothing", async (title) => {
      const createFromDto = jest.fn().mockResolvedValue(created);
      await expect(admin({ createFromDto }).createEvent({ title, startsAt: "2027-01-08T19:00:00+01:00" } as never))
        .rejects.toThrow(new BadRequestException("Unesite naziv događaja."));
      expect(createFromDto).not.toHaveBeenCalled();
    });

    it("refuses a missing title on a weekly series too", async () => {
      const createFromDto = jest.fn().mockResolvedValue(created);
      await expect(admin({ createFromDto }).createEvent({ title: " ", startsAt: "2027-01-08T19:00:00+01:00", repeatWeeklyUntil: "2027-01-29" } as never))
        .rejects.toBeInstanceOf(BadRequestException);
      expect(createFromDto).not.toHaveBeenCalled();
    });

    it("creates an event that has a title", async () => {
      const createFromDto = jest.fn().mockResolvedValue(created);
      await admin({ createFromDto }).createEvent({ title: "Koncert", startsAt: "2027-01-08T19:00:00+01:00" } as never);
      expect(createFromDto).toHaveBeenCalledTimes(1);
    });
  });

  describe("admin edit", () => {
    it("refuses emptying the title", async () => {
      const updateEvent = jest.fn();
      await expect(admin({ updateEvent }).updateEvent(5, { title: "  " } as never)).rejects.toThrow("Unesite naziv događaja.");
      expect(updateEvent).not.toHaveBeenCalled();
    });

    it("accepts an edit that does not touch the title (inline cell edits, status changes)", async () => {
      const updateEvent = jest.fn().mockResolvedValue({ id: 5 });
      await admin({ updateEvent }).updateEvent(5, { priceText: "10 EUR" } as never);
      expect(updateEvent).toHaveBeenCalledWith(5, { priceText: "10 EUR" });
    });
  });

  describe("organizer", () => {
    const prisma = {
      organizer: { findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 3, name: "Udruga", status: "ACTIVE" }) },
      event: { findFirst: jest.fn().mockResolvedValue({ id: 5, organizerId: 3, status: "PENDING_REVIEW", publishedAt: null }) },
    };

    it("refuses a new submission without a title", async () => {
      const createFromDto = jest.fn().mockResolvedValue(created);
      await expect(organizer(prisma, { createFromDto }).createEvent(3, { title: "", startsAt: "2027-01-08T19:00:00+01:00" } as never))
        .rejects.toThrow("Unesite naziv događaja.");
      expect(createFromDto).not.toHaveBeenCalled();
    });

    it("refuses an edit that empties the title, before it reaches the revision flow", async () => {
      const saveOrganizerEdit = jest.fn();
      await expect(organizer(prisma, {}, { saveOrganizerEdit }).updateEvent(3, 5, { title: " " } as never))
        .rejects.toThrow("Unesite naziv događaja.");
      expect(saveOrganizerEdit).not.toHaveBeenCalled();
    });

    it("passes an edit without a title field through unchanged", async () => {
      const saveOrganizerEdit = jest.fn().mockResolvedValue({ id: 5 });
      await organizer(prisma, {}, { saveOrganizerEdit }).updateEvent(3, 5, { priceText: "5 EUR" } as never);
      expect(saveOrganizerEdit).toHaveBeenCalledTimes(1);
    });
  });
});
