import * as Sentry from "@sentry/nextjs"
import { sentryOptions } from "@/lib/sentry-options"

// Browser errors only. No replay, no tracing: neither is needed to find a
// failing request, and both would spend the free quota.
if (process.env.NEXT_PUBLIC_SENTRY_DSN) {
  Sentry.init(sentryOptions(process.env.NEXT_PUBLIC_SENTRY_DSN))
}

// The SDK asks for this export at build time ("ACTION REQUIRED ... onRouterTransitionStart").
// With tracing off in the browser it records nothing; it only stops the warning
// and keeps navigation spans ready should browser tracing ever be enabled.
export const onRouterTransitionStart = Sentry.captureRouterTransitionStart
