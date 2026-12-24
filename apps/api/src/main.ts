// Must stay first: Sentry has to initialise before the modules it instruments.
import "./instrument";
import { ValidationPipe } from "@nestjs/common";
import { NestExpressApplication } from "@nestjs/platform-express";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module";
import { configureTrustProxy } from "./common/trusted-proxy";
import { configureObservability } from "./observability/http";

function corsOrigin(origin: string | undefined, callback: (error: Error | null, allow?: boolean) => void) {
  if (!origin) return callback(null, true);
  const allowedOrigins = new Set([
    "http://localhost:3000",
    "https://manifestacije.hr",
    "https://www.manifestacije.hr",
    ...(process.env.CORS_ALLOWED_ORIGINS || "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean),
  ]);
  const isVercelPreview = /^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(origin);
  if (allowedOrigins.has(origin) || isVercelPreview) return callback(null, true);
  return callback(new Error(`CORS origin not allowed: ${origin}`), false);
}

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { rawBody: true });
  const proxyHops = configureTrustProxy(app);
  console.log(`[api] trust proxy hops: ${proxyHops}`);
  // First, so that a request rejected by the body parser still has an ID.
  configureObservability(app);
  // Nest preserves exact webhook bytes before parsing, with a bounded body size.
  app.useBodyParser("json", { limit: "10mb" });
  app.setGlobalPrefix("api");
  app.enableCors({ origin: corsOrigin, credentials: true, methods: ["GET", "HEAD", "PUT", "PATCH", "POST", "DELETE", "OPTIONS"], exposedHeaders: ["X-Request-Id"] });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  // SIGTERM on a deploy runs the shutdown hooks: AI intake marks the runs it
  // is still reading as interrupted, so they can be retried at once.
  app.enableShutdownHooks(["SIGTERM", "SIGINT"]);
  const port = process.env.PORT ? Number(process.env.PORT) : 3001;
  try {
    await app.listen(port);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") {
      console.error(`[api] Port ${port} is already in use. Stop the old API process or run with PORT=<free-port>.`);
      console.error(`[api] Check the process with: lsof -nP -iTCP:${port} -sTCP:LISTEN`);
      process.exit(1);
    }
    throw error;
  }
}

void bootstrap();
