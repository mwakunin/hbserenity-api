import type { Schema } from "hono";

import { OpenAPIHono } from "@hono/zod-openapi";
import { requestId } from "hono/request-id";
import { notFound, serveEmojiFavicon } from "stoker/middlewares";
import { defaultHook } from "stoker/openapi";

import { withSession } from "@/middlewares/auth";
import { pinoLogger } from "@/middlewares/pino-logger";
import { rateLimits } from "@/middlewares/rate-limit";

import type { AppBindings, AppOpenAPI, HostBindings, TenantBindings } from "./types";

import { auth } from "./auth";
import { onError } from "./on-error";

export function createRouter() {
  return new OpenAPIHono<AppBindings>({
    strict: false,
    defaultHook,
  });
}

/**
 * A router for routes behind `withTenant`: one transaction for the request.
 *
 * Differs from `createRouter` only in its types, so `c.var.db` exists in these
 * handlers and nowhere else. Each route still carries `withTenant` itself,
 * which `tenant.test.ts` checks.
 */
export function createTenantRouter() {
  return new OpenAPIHono<TenantBindings>({
    strict: false,
    defaultHook,
  });
}

/** The same for routes behind `withHost`, which have `c.var.asHost` instead. */
export function createHostRouter() {
  return new OpenAPIHono<HostBindings>({
    strict: false,
    defaultHook,
  });
}

export default function createApp() {
  const app = createRouter();
  app.use(requestId())
    .use(serveEmojiFavicon("🏠"))
    .use(pinoLogger());

  // Better Auth owns everything under /api/auth — sign-in, OTP, sign-out.
  // Mounted before withSession so the handler manages its own cookies.
  //
  // Rate limited by IP: the caller is by definition not yet authenticated.
  // The POSTs are the brute-force and enumeration targets. The GETs are mostly
  // a page asking whether it is signed in, on every load, so they count apart:
  // together, ten page loads would lock a shared connection out of signing in.
  app.get("/api/auth/*", rateLimits.authRead(), c => auth.handler(c.req.raw));
  app.post("/api/auth/*", rateLimits.auth(), c => auth.handler(c.req.raw));

  // Resolves the session onto every request; routes opt into requiring it.
  app.use(withSession);

  app.notFound(notFound);
  app.onError(onError);
  return app;
}

export function createTestApp<S extends Schema>(router: AppOpenAPI<S>) {
  return createApp().route("/", router);
}
