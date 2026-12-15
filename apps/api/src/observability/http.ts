import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, INestApplication, Logger } from "@nestjs/common";
import { reportError } from "./report";
import { requestContextMiddleware, requestIdOf } from "./request-context";

export const UNEXPECTED_ERROR_MESSAGE = "Dogodila se neočekivana greška. Uneseni podaci nisu izgubljeni — pokušajte ponovno. Ako se ponovi, javite referentni broj";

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
    const req = host.switchToHttp().getRequest<{ method: string; path: string; baseUrl?: string; route?: { path?: string }; user?: { id?: number } }>();
    const res = host.switchToHttp().getResponse<{ headersSent: boolean; status(code: number): { json(body: unknown): unknown } }>();
    const requestId = requestIdOf(req);
    const status = exception instanceof HttpException ? exception.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR;
    const route = `${req.method} ${req.route?.path ? `${req.baseUrl ?? ""}${req.route.path}` : req.path}`;

    if (status >= 500) {
      reportError(exception, { route, httpStatus: status, requestId, userId: req.user?.id, operation: route });
      const detail = exception instanceof Error ? exception.stack ?? exception.message : String(exception);
      this.logger.error(`[request ${requestId}] ${route} → ${status}`, detail);
    }
    if (res.headersSent) return;

    let body: Record<string, unknown>;
    if (exception instanceof HttpException) {
      const response = exception.getResponse();
      body = typeof response === "string" ? { statusCode: status, message: response } : { ...(response as object) };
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
