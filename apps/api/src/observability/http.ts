import { ArgumentsHost, CallHandler, Catch, ExceptionFilter, ExecutionContext, HttpException, HttpStatus, INestApplication, Logger, NestInterceptor } from "@nestjs/common";
import * as Sentry from "@sentry/nestjs";
import type { Observable } from "rxjs";
import { reportError } from "./report";
import { randomUUID } from "node:crypto";
import { requestContextMiddleware, requestIdOf } from "./request-context";

export const UNEXPECTED_ERROR_MESSAGE = "Dogodila se neočekivana greška. Pokušajte ponovno. Ako se ponovi, javite referentni broj";

/** Errors from Express middleware (body-parser: 413, 400 on bad JSON) carry
 *  their HTTP status the http-errors way; Nest's default filter honours it. */
function httpErrorStatus(exception: unknown): number | undefined {
  const status = (exception as { status?: unknown; statusCode?: unknown } | null)?.statusCode ?? (exception as { status?: unknown } | null)?.status;
  return typeof status === "number" && status >= 400 && status <= 599 ? status : undefined;
}

/**
 * Single exit point for errors that reach HTTP. Reports 5xx and unknown
 * errors to Sentry exactly once, answers with the request ID, and never
 * returns internal messages or stack traces for unknown errors.
 */
@Catch()
export class AppExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger("ExceptionsHandler");

  catch(exception: unknown, host: ArgumentsHost) {
    if (host.getType() !== "http") {
      reportError(exception, { operation: host.getType() });
      throw exception;
    }
    const req = host.switchToHttp().getRequest<{ method: string; path: string; baseUrl?: string; route?: { path?: string }; params?: Record<string, string>; user?: { id?: number } }>();
    const res = host.switchToHttp().getResponse<{ headersSent: boolean; end(): void; status(code: number): { json(body: unknown): unknown } }>();
    const requestId = requestIdOf(req) ?? randomUUID();
    const middlewareStatus = exception instanceof HttpException ? undefined : httpErrorStatus(exception);
    const status = exception instanceof HttpException ? exception.getStatus() : middlewareStatus ?? HttpStatus.INTERNAL_SERVER_ERROR;
    const route = `${req.method} ${req.route?.path ? `${req.baseUrl ?? ""}${req.route.path}` : req.path}`;

    if (status >= 500) {
      // Route parameters are internal IDs (event, source, candidate): numeric only.
      const ids = Object.fromEntries(Object.entries(req.params ?? {}).filter(([, v]) => /^\d{1,12}$/.test(v)).map(([k, v]) => [`param_${k}`, v]));
      reportError(exception, { route, httpStatus: status, requestId, userId: req.user?.id, ids });
      const detail = exception instanceof Error ? exception.stack ?? exception.message : String(exception);
      this.logger.error(`[request ${requestId}] ${route} → ${status}`, detail);
    }
    if (res.headersSent) {
      res.end();
      return;
    }

    let body: Record<string, unknown>;
    if (exception instanceof HttpException) {
      const response = exception.getResponse();
      body = typeof response === "string" ? { statusCode: status, message: response } : { ...(response as object) };
    } else if (middlewareStatus && middlewareStatus < 500) {
      body = { statusCode: status, message: middlewareStatus === 413 ? "Sadržaj je prevelik." : "Neispravan zahtjev." };
    } else {
      body = { statusCode: status, message: `${UNEXPECTED_ERROR_MESSAGE}: ${requestId}.` };
    }
    res.status(status).json({ ...body, requestId });
  }
}

/**
 * Names the request's trace by its route template ("GET /api/public/events/:slug"),
 * recorded as `http.route`. The trace then needs no raw path, which can carry
 * a name in an event's slug; `scrubSpan` drops the raw path. A no-op when the
 * request is not traced, and never fails a request.
 */
export class RouteTemplateInterceptor implements NestInterceptor {
  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    try {
      const req = ctx.switchToHttp().getRequest<{ method?: string; baseUrl?: string; route?: { path?: unknown } } | undefined>();
      const span = Sentry.getActiveSpan();
      if (span && req && typeof req.route?.path === "string") {
        const template = `${req.baseUrl ?? ""}${req.route.path}`;
        const root = Sentry.getRootSpan(span);
        root.setAttribute("http.route", template);
        Sentry.updateSpanName(root, `${req.method ?? ""} ${template}`.trim());
      }
    } catch {
      /* naming a trace must never fail a request */
    }
    return next.handle();
  }
}

/** Request ID middleware, the error filter and the route naming, in the order main.ts needs. */
export function configureObservability(app: INestApplication) {
  app.use(requestContextMiddleware);
  app.useGlobalFilters(new AppExceptionFilter());
  app.useGlobalInterceptors(new RouteTemplateInterceptor());
}
