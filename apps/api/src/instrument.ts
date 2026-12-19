import "dotenv/config";
import { initLangfuse } from "./observability/langfuse";
import { initPosthog } from "./observability/posthog";
import { initSentry } from "./observability/sentry";

initSentry();
initLangfuse();
initPosthog();
