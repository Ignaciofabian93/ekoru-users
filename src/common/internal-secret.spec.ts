import type { ExecutionContext } from '@nestjs/common';
import { assertInternal, isInternalSecret } from './internal-secret';
import { GqlThrottlerGuard } from './guards/gql-throttler.guard';

describe('internal secret', () => {
  const original = process.env.INTERNAL_SERVICE_SECRET;
  afterEach(() => {
    process.env.INTERNAL_SERVICE_SECRET = original;
  });

  it('accepts only the configured secret', () => {
    process.env.INTERNAL_SERVICE_SECRET = 'right-secret';
    expect(isInternalSecret('right-secret')).toBe(true);
    expect(isInternalSecret('wrong-secret')).toBe(false);
    expect(isInternalSecret('right')).toBe(false);
    expect(isInternalSecret(undefined)).toBe(false);
    expect(isInternalSecret(['right-secret'])).toBe(false);
    expect(() => assertInternal('right-secret')).not.toThrow();
    expect(() => assertInternal('wrong-secret')).toThrow('Unauthorized');
    expect(() => assertInternal(undefined)).toThrow('Unauthorized');
  });

  it('accepts nothing when no secret is configured', () => {
    delete process.env.INTERNAL_SERVICE_SECRET;
    expect(isInternalSecret('')).toBe(false);
    expect(() => assertInternal('')).toThrow('no configurado');
  });

  it('lets internal calls past the rate limit, and nobody else (WEB-20)', async () => {
    process.env.INTERNAL_SERVICE_SECRET = 'right-secret';
    const guard = Object.create(
      GqlThrottlerGuard.prototype,
    ) as GqlThrottlerGuard & {
      shouldSkip(context: ExecutionContext): Promise<boolean>;
    };
    const contextWith = (headers: Record<string, string>) =>
      ({
        getType: () => 'http',
        getHandler: () => undefined,
        getClass: () => undefined,
        switchToHttp: () => ({
          getRequest: () => ({ headers }),
          getResponse: () => ({}),
        }),
        getArgs: () => [{ headers }, {}, {}, {}],
        getArgByIndex: (i: number) => [{ headers }, {}, {}, {}][i],
      }) as unknown as ExecutionContext;
    // The base class consults its options and reflector; none skip here.
    Object.assign(guard, {
      options: {},
      reflector: { getAllAndOverride: () => false },
      commonOptions: {},
    });

    await expect(
      guard.shouldSkip(contextWith({ 'x-internal-secret': 'right-secret' })),
    ).resolves.toBe(true);
    await expect(
      guard.shouldSkip(contextWith({ 'x-internal-secret': 'guess' })),
    ).resolves.toBe(false);
    await expect(guard.shouldSkip(contextWith({}))).resolves.toBe(false);
  });
});
