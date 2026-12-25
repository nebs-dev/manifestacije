import { BadRequestException } from "@nestjs/common";
import { AdminService } from "../src/admin/admin.service";

function makeService(prisma: object, events: object = {}) {
  return new AdminService(
    prisma as never,
    events as never,
    {} as never,
    {} as never,
    { revalidate: jest.fn() } as never,
    {} as never,
    {} as never,
  );
}

describe("admin occurrence operations", () => {
  it("bulk-shifts parent summaries and child rows by Zagreb calendar day", async () => {
    const prisma = {
      eventSlugRedirect: { upsert: jest.fn(), deleteMany: jest.fn() },
      event: { findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([{
          id: 7,
          startsAt: new Date("2026-03-28T17:30:00.000Z"),
          endsAt: new Date("2026-03-28T19:30:00.000Z"),
          occurrences: [{
            id: 10,
            startsAt: new Date("2026-03-28T17:30:00.000Z"),
            endsAt: new Date("2026-03-28T19:30:00.000Z"),
          }],
        }]),
        update: jest.fn().mockResolvedValue({}),
      },
      eventOccurrence: { update: jest.fn().mockResolvedValue({}) },
      $transaction: jest.fn().mockImplementation((operations: Promise<unknown>[]) => Promise.all(operations)),
    };

    await makeService(prisma).bulkShiftDates([7], 1);

    expect(prisma.event.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ startsAt: new Date("2026-03-29T16:30:00.000Z") }),
    }));
    expect(prisma.eventOccurrence.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 10 },
      data: expect.objectContaining({ startsAt: new Date("2026-03-29T16:30:00.000Z") }),
    }));
  });

  it("duplicates occurrence children without reusing their IDs", async () => {
    const current = {
      id: 7,
      title: "Festival",
      description: "Opis",
      organizerId: null,
      venueId: null,
      cityId: 1,
      countyId: 2,
      regionId: 3,
      categoryId: 4,
      startsAt: new Date("2026-08-14T06:00:00.000Z"),
      endsAt: new Date("2026-08-16T20:00:00.000Z"),
      isAllDay: false,
      isFree: true,
      priceText: null,
      ticketUrl: null,
      sourceUrl: null,
      imageUrl: null,
      address: null,
      lat: null,
      lng: null,
      sourceType: "MANUAL",
      extractionConfidence: null,
      categories: [{ categoryId: 4, source: "MANUAL", confidence: null }],
      occurrences: [{
        id: 10,
        eventId: 7,
        startsAt: new Date("2026-08-14T06:00:00.000Z"),
        endsAt: new Date("2026-08-14T20:00:00.000Z"),
        isAllDay: false,
      }],
    };
    const prisma = {
      eventSlugRedirect: { upsert: jest.fn(), deleteMany: jest.fn() },
      event: { findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockImplementation(({ where }: { where: { id?: number } }) => Promise.resolve(where.id ? current : null)),
        create: jest.fn().mockResolvedValue({ id: 8 }),
      },
      eventCategory: { create: jest.fn().mockResolvedValue({}) },
    };

    await makeService(prisma).duplicateEvent(7);

    expect(prisma.event.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        occurrences: {
          create: [{
            startsAt: current.occurrences[0].startsAt,
            endsAt: current.occurrences[0].endsAt,
            isAllDay: false,
          }],
        },
      }),
    }));
  });

  it("rejects combining weekly parent-event recurrence with occurrence rows", async () => {
    await expect(makeService({}).createEvent({
      startsAt: "2026-08-14T18:00:00+02:00",
      repeatWeeklyUntil: "2026-09-14",
      occurrences: [{ startsAt: "2026-08-14T18:00:00+02:00" }],
    })).rejects.toBeInstanceOf(BadRequestException);
  });

  describe("weekly series from the admin create form", () => {
    const createdStarts = async (dto: Record<string, unknown>) => {
      let id = 0;
      const createFromDto = jest.fn().mockImplementation(async (input: { startsAt: string }) => ({ id: ++id, organizerId: null, startsAt: input.startsAt }));
      await makeService({}, { createFromDto }).createEvent({ title: "Koncert", ...dto } as never);
      return createFromDto.mock.calls.map(([input]: [{ startsAt: string; endsAt?: string }]) => ({ startsAt: input.startsAt, endsAt: input.endsAt }));
    };

    it("includes the last day of \"Ponavlja se do (uključivo)\", as the form sends it (UTC midnight of the chosen date)", async () => {
      const starts = await createdStarts({ startsAt: "2027-01-08T19:00:00+01:00", repeatWeeklyUntil: new Date("2027-01-29").toISOString() });
      expect(starts.map((s) => s.startsAt)).toEqual([
        "2027-01-08T18:00:00.000Z", "2027-01-15T18:00:00.000Z", "2027-01-22T18:00:00.000Z", "2027-01-29T18:00:00.000Z",
      ]);
    });

    it("accepts a plain date, and an end date equal to the start day gives one occurrence", async () => {
      const starts = await createdStarts({ startsAt: "2027-01-08T19:00:00+01:00", repeatWeeklyUntil: "2027-01-08" });
      expect(starts.map((s) => s.startsAt)).toEqual(["2027-01-08T18:00:00.000Z"]);
    });

    it("keeps the Zagreb wall-clock time across the change to summer time", async () => {
      // Summer time starts on 28 March 2027: 19:00 is 18:00Z before, 17:00Z after.
      const starts = await createdStarts({ startsAt: "2027-03-19T19:00:00+01:00", endsAt: "2027-03-19T21:00:00+01:00", repeatWeeklyUntil: "2027-04-09" });
      expect(starts).toEqual([
        { startsAt: "2027-03-19T18:00:00.000Z", endsAt: "2027-03-19T20:00:00.000Z" },
        { startsAt: "2027-03-26T18:00:00.000Z", endsAt: "2027-03-26T20:00:00.000Z" },
        { startsAt: "2027-04-02T17:00:00.000Z", endsAt: "2027-04-02T19:00:00.000Z" },
        { startsAt: "2027-04-09T17:00:00.000Z", endsAt: "2027-04-09T19:00:00.000Z" },
      ]);
    });

    it("returns to the series' wall-clock time after an occurrence that falls in the spring DST gap", async () => {
      // 28 March 2027 has no 02:00–02:59 in Zagreb. That one occurrence moves to 03:30 CEST;
      // the weeks after it are 02:30 again, not 03:30.
      const starts = await createdStarts({ startsAt: "2027-03-21T02:30:00+01:00", repeatWeeklyUntil: "2027-04-11" });
      expect(starts.map((s) => s.startsAt)).toEqual([
        "2027-03-21T01:30:00.000Z", "2027-03-28T01:30:00.000Z", "2027-04-04T00:30:00.000Z", "2027-04-11T00:30:00.000Z",
      ]);
    });

    it("keeps the entered end time when the first occurrence spans the change to summer time", async () => {
      // 01:30 CET to 04:30 CEST is two elapsed hours on 28 March, three on every later night.
      const starts = await createdStarts({ startsAt: "2027-03-28T01:30:00+01:00", endsAt: "2027-03-28T04:30:00+02:00", repeatWeeklyUntil: "2027-04-04" });
      expect(starts).toEqual([
        { startsAt: "2027-03-28T00:30:00.000Z", endsAt: "2027-03-28T02:30:00.000Z" },
        { startsAt: "2027-04-03T23:30:00.000Z", endsAt: "2027-04-04T02:30:00.000Z" },
      ]);
    });

    it("still refuses an end date before the start day", async () => {
      await expect(createdStarts({ startsAt: "2027-01-08T19:00:00+01:00", repeatWeeklyUntil: "2027-01-07" })).rejects.toBeInstanceOf(BadRequestException);
    });
  });
});
