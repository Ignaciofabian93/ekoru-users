import { timingSafeEqual } from 'crypto';

/**
 * Accepts the secret only from the `x-internal-secret` header of a direct
 * service-to-service call. It was previously also accepted as a GraphQL
 * argument; since the gateway attached the header to every federated request,
 * that made the internal mutations reachable by anonymous callers.
 */
export function assertInternal(provided: string | undefined): void {
  if (!process.env.INTERNAL_SERVICE_SECRET) {
    throw new Error('INTERNAL_SERVICE_SECRET no configurado en users');
  }
  if (!isInternalSecret(provided)) throw new Error('Unauthorized');
}

/** Whether `provided` is the internal secret. False when none is configured. */
export function isInternalSecret(provided: unknown): boolean {
  const expected = process.env.INTERNAL_SERVICE_SECRET;
  if (!expected || typeof provided !== 'string') return false;
  const given = Buffer.from(provided);
  const wanted = Buffer.from(expected);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}
