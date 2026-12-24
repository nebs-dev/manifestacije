import { Prisma } from "@prisma/client";

/**
 * One lock per event, taken in id order, held for the transaction: every
 * decision on a duplicate pair (the content-quality screen and the duplicate
 * queue alike) takes it, so a later decision waits for an earlier one and
 * then sees it. Pairs that share an event never interleave.
 */
export async function lockDuplicateDecision(tx: Prisma.TransactionClient, first: number, second: number) {
  for (const id of [Math.min(first, second), Math.max(first, second)]) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`content-quality:event:${id}`}, 0))`;
  }
}
