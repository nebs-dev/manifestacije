import { readFileSync, writeFileSync } from "fs";
import { RevalidateService } from "../admin/revalidate.service";
import { BudgetedGeocoder, LocationsBackfill, type Plan } from "../locations/backfill";
import { PrismaService } from "../prisma/prisma.service";

/**
 * Places the current events that have an address or a venue but no
 * coordinates (src/locations/backfill.ts).
 *
 *   node dist/scripts/locations-backfill.js plan --out plan.json --max-requests 10 [--replay answers.json]
 *   node dist/scripts/locations-backfill.js apply --plan plan.json
 *   node dist/scripts/locations-backfill.js rollback --job 12
 *
 * `plan` is the dry run: it changes nothing. `--max-requests` is a hard limit
 * on paid lookups; `--replay` reuses answers already paid for.
 */
const LIST_PRICE_USD = 0.032;

function option(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : undefined;
}
function required(name: string): string {
  const value = option(name);
  if (!value) throw new Error(`--${name} is required`);
  return value;
}

async function main() {
  // Checked before anything is asked: a limit that is not a number would be no limit.
  const budget = Number(option("max-requests") ?? 0);
  if (!Number.isInteger(budget) || budget < 0) throw new Error("--max-requests must be a whole number");
  const prisma = new PrismaService();
  const replay = option("replay");
  const geocoder = new BudgetedGeocoder(budget, replay ? JSON.parse(readFileSync(replay, "utf8")) : {});
  const backfill = new LocationsBackfill(prisma, geocoder, new RevalidateService());
  try {
    const command = process.argv[2];
    if (command === "plan") {
      const out = required("out");
      const plan = await backfill.plan();
      writeFileSync(out, JSON.stringify(plan));
      for (const { place, eventIds, result } of plan.entries) {
        const detail = result.status === "RESOLVED" ? `${result.point.lat},${result.point.lng}` : result.reason;
        console.log([result.status, detail, [place.venueName, place.address, place.cityName].filter(Boolean).join(" / "), eventIds.join(",")].join("\t"));
      }
      console.log(JSON.stringify({ places: plan.entries.length, insufficient: plan.insufficient, requests: plan.requests, listPriceUsd: Number((plan.requests * LIST_PRICE_USD).toFixed(3)) }));
    } else if (command === "apply") {
      console.log(JSON.stringify(await backfill.apply(JSON.parse(readFileSync(required("plan"), "utf8")) as Plan)));
    } else if (command === "rollback") {
      console.log(JSON.stringify(await backfill.rollback(Number(required("job")))));
    } else {
      throw new Error("Use: plan, apply or rollback");
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error("locations-backfill failed:", error instanceof Error ? error.message : error);
  process.exit(1);
});
