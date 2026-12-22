import { parseZagrebWallTime } from "../common/zagreb-time";

/**
 * Runs the process as if it were the eval set's reference day, so a live run
 * reads "5. siječnja" or "1. siječnja" exactly as the recorded replay does,
 * whatever the real date. The prompt's "Danas je …", the parser's yearless-date
 * rule and the date checks all read the clock through `Date`, so moving `Date`
 * moves all of them together: the model and the expected results see the same
 * day. Time keeps running from that point, so latencies stay real.
 *
 * Only for the eval script: it replaces the global `Date` and returns a
 * function that puts the real one back.
 */
export function pinClockTo(referenceDate: string): () => void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(referenceDate)) throw new Error(`referenceDate must be YYYY-MM-DD, got "${referenceDate}"`);
  const RealDate = Date;
  // Noon in Zagreb on that day, summer or winter: far from midnight, so no
  // time zone puts it on another day.
  const noon = parseZagrebWallTime(referenceDate, "12:00");
  if (!noon) throw new Error(`referenceDate is not a real day: "${referenceDate}"`);
  const offset = RealDate.parse(noon) - RealDate.now();
  const now = () => RealDate.now() + offset;
  // A Proxy rather than a subclass: \`Date()\` without \`new\` must still work
  // (it returns the current time as a string), and a class cannot be called.
  const ReferenceDate = new Proxy(RealDate, {
    construct: (target, args, newTarget) => Reflect.construct(target, args.length ? args : [now()], newTarget),
    apply: () => new RealDate(now()).toString(),
    get: (target, property, receiver) => property === "now" ? now : Reflect.get(target, property, receiver),
  });
  globalThis.Date = ReferenceDate;
  return () => { globalThis.Date = RealDate; };
}
