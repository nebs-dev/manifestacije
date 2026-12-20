/** The secret session tokens are signed with. One place, so the auth module
 *  and the trace sampler (which checks a token's signature) cannot disagree. */
export const DEV_JWT_SECRET = "dev-secret-change-me";

export function jwtSecret(): string {
  return process.env.JWT_SECRET || DEV_JWT_SECRET;
}
