import { ExecutionContext, Injectable } from '@nestjs/common';
import { GqlExecutionContext } from '@nestjs/graphql';
import { ThrottlerGuard } from '@nestjs/throttler';
import { isInternalSecret } from '../internal-secret';

/**
 * Rate limiting for GraphQL requests.
 *
 * Every request reaches this subgraph from the gateway, so `req.ip` is the
 * gateway container for all visitors. The gateway forwards the visitor's own
 * address in `x-client-ip` (always overwriting any client-supplied value), and
 * that is what we count against. Subgraph ports are not published, so the
 * header can only come from the gateway.
 */
@Injectable()
export class GqlThrottlerGuard extends ThrottlerGuard {
  getRequestResponse(context: ExecutionContext) {
    const gqlCtx = GqlExecutionContext.create(context);
    const ctx = gqlCtx.getContext<{
      req?: Record<string, any>;
      res?: Record<string, any>;
    }>();
    if (ctx?.req) {
      // Apollo Federation doesn't always populate ctx.res, but Express
      // attaches the response to the request as req.res.
      return { req: ctx.req, res: ctx.res ?? ctx.req.res };
    }
    const http = context.switchToHttp();
    return { req: http.getRequest(), res: http.getResponse() };
  }

  /**
   * Sibling services calling with the internal secret aren't visitors. Without
   * this, every gateway call (login alerts, sign-in codes, WEB-20) shared the
   * gateway container's one bucket of 100 a minute, and at a busy minute a
   * person would get no code. The gateway never forwards the secret on
   * federated requests, so no visitor can carry it here.
   */
  protected async shouldSkip(context: ExecutionContext): Promise<boolean> {
    const { req } = this.getRequestResponse(context);
    const headers = (req?.headers ?? {}) as Record<string, unknown>;
    return (
      isInternalSecret(headers['x-internal-secret']) ||
      super.shouldSkip(context)
    );
  }

  protected getTracker(req: Record<string, any>): Promise<string> {
    const headers = (req.headers ?? {}) as Record<string, unknown>;
    const forwarded = headers['x-client-ip'];
    const clientIp =
      typeof forwarded === 'string' && forwarded.trim() ? forwarded.trim() : '';
    return Promise.resolve(clientIp || (req.ip as string) || 'unknown');
  }
}
