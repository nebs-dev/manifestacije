import "dotenv/config";
import { initLangfuse } from "./observability/langfuse";
import { initSentry } from "./observability/sentry";

initSentry();
initLangfuse();
