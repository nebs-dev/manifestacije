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
  // Noon in Zagreb (winter offset; the reference days are in December):
  // far from midnight, so no time zone puts it on another day.
  const offset = new RealDate(`${referenceDate}T12:00:00+01:00`).getTime() - RealDate.now();
  class ReferenceDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(RealDate.now() + offset);
      else super(...(args as [string | number | Date]));
    }
    static now() { return RealDate.now() + offset; }
  }
  globalThis.Date = ReferenceDate as DateConstructor;
  return () => { globalThis.Date = RealDate; };
}
