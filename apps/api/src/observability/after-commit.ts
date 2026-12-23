/**
 * Telemetry after a committed decision. The person's action has already
 * succeeded, so nothing thrown here may turn it into an error response.
 */
export function afterCommitTelemetry(send: () => void): void {
  try { send(); } catch { /* advisory */ }
}
