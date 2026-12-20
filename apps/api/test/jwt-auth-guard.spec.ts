import { ExecutionContext, UnauthorizedException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { JwtService } from "@nestjs/jwt";
import { JwtAuthGuard } from "../src/auth/jwt-auth.guard";
import { currentRequestContext, runWithRequestContext } from "../src/observability/request-context";

/**
 * The guard records who is signed in on the request context, from the user
 * row it just loaded. AI tracing reads it to decide whether an operator's
 * parsing may be captured, so it must be the verified user, recorded only
 * once the role check has passed.
 */
describe("JwtAuthGuard: the signed-in user on the request context", () => {
  const user = { id: 7, email: "urednica@example.test", role: "ADMIN", organizerId: null, authVersion: 0 };
  const guard = (requiredRoles: string[] | undefined, row: typeof user | null = user) => new JwtAuthGuard(
    { verify: () => ({ id: 7, email: user.email, role: "ADMIN", authVersion: 0 }) } as unknown as JwtService,
    { getAllAndOverride: () => requiredRoles } as unknown as Reflector,
    { user: { findUnique: jest.fn().mockResolvedValue(row) } } as never,
  );
  const ctx = (): ExecutionContext => {
    const req = { headers: { authorization: "Bearer token" } };
    return { switchToHttp: () => ({ getRequest: () => req }), getHandler: () => undefined, getClass: () => undefined } as unknown as ExecutionContext;
  };

  it("records the user's ID and current role once the request is allowed", async () => {
    const actor = await runWithRequestContext("req-1", async () => {
      await guard(["ADMIN"]).canActivate(ctx());
      return currentRequestContext()?.actor;
    });
    expect(actor).toEqual({ userId: 7, role: "ADMIN" });
  });

  it("records the role from the database, not the token's claim", async () => {
    const actor = await runWithRequestContext("req-2", async () => {
      await guard(undefined, { ...user, role: "ORGANIZER", organizerId: 3 } as never).canActivate(ctx());
      return currentRequestContext()?.actor;
    });
    expect(actor).toEqual({ userId: 7, role: "ORGANIZER" });
  });

  it("records no one when the role check refuses the request", async () => {
    const actor = await runWithRequestContext("req-3", async () => {
      await expect(guard(["ADMIN"], { ...user, role: "ORGANIZER", organizerId: 3 } as never).canActivate(ctx())).rejects.toBeInstanceOf(UnauthorizedException);
      return currentRequestContext()?.actor;
    });
    expect(actor).toBeUndefined();
  });
});
