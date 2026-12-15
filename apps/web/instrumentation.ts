import * as Sentry from "@sentry/nextjs"

export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") await import("./sentry.server.config")
  if (process.env.NEXT_RUNTIME === "edge") await import("./sentry.edge.config")
}

// Next 15+ calls this for server component, route handler and middleware
// errors. Next 14 ignores it; there the SDK's build-time wrapping reports them.
export const onRequestError = Sentry.captureRequestError
