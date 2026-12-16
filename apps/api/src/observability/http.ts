import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, INestApplication, Logger } from "@nestjs/common";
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

/** Request ID middleware and the error filter, in the order main.ts needs. */
export function configureObservability(app: INestApplication) {
  app.use(requestContextMiddleware);
  app.useGlobalFilters(new AppExceptionFilter());
}
