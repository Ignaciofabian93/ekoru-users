import type { Prisma, PrismaClient } from '@prisma/client';

/**
 * Forgets every phone a seller trusted for biometric sign-in (WEB-20): when
 * two-step verification is turned off, and when the account is deleted.
 * `TrustedDevice` is the gateway's table, so raw SQL, as for RefreshToken;
 * prisma/db-roles.json grants ekoru_users the delete.
 */
export function forgetTrustedDevices(
  db: Pick<PrismaClient, '$executeRaw'> | Prisma.TransactionClient,
  sellerId: string,
) {
  return db.$executeRaw`
    DELETE FROM "TrustedDevice" WHERE "sellerId" = ${sellerId}`;
}
