import type { OpenAPIHono, RouteConfig, RouteHandler } from "@hono/zod-openapi";
import type { Schema } from "hono";
import type { PinoLogger } from "hono-pino";

import type { AppDb } from "@/db";
import type { HostStatus, MembershipRole } from "@/db/schema";
import type { AsHost } from "@/db/tenant-transaction";

import type { Session } from "./auth";

/**
 * The *platform* role, on the global Better Auth user row.
 *
 * Not what somebody may do at a host: that is a membership, because one person
 * can run one host's homes and be a guest at another's. This only answers
 * whether a login may reach the operator's routes, which add hosts and suspend
 * them.
 */
export type UserRole = "user" | "superadmin";

/** The Better Auth user, narrowed with the `role` additional field. */
export type AuthUser = Session["user"] & { role: string };

/** The host a request is addressed to: the business, not a person. */
export interface CurrentHost {
  id: string;
  name: string;
  subdomain: string;
  status: HostStatus;
  phone: string | null;
  email: string | null;
}

/** What the signed-in person may do at this host. A guest has no roles here. */
export interface HostMembership {
  roles: MembershipRole[];
}

export interface AppBindings {
  Variables: {
    logger: PinoLogger;
    user: AuthUser | null;
    session: Session["session"] | null;
  };
};

/** What both kinds of host route know (middlewares/tenant.ts). */
export interface AtHostBindings {
  Variables: AppBindings["Variables"] & {
    host: CurrentHost;
    membership: HostMembership;
  };
};

/**
 * What a route gets behind `withTenant`: one transaction for the whole request.
 *
 * Separate from `AppBindings` so the type system knows where these exist. `db`
 * on the base bindings would look available on the operator's routes too, where
 * a connection scoped to one host is the wrong thing, and it would typecheck.
 */
export interface TenantBindings {
  Variables: AtHostBindings["Variables"] & {
    /**
     * The host's transaction, and the only database handle a host's route may
     * use. `db-access.test.ts` fails if a route imports a connection instead.
     */
    db: AppDb;
    /**
     * Leaves work for once the transaction has committed, before the answer is
     * sent: anything that calls another service. Such a call cannot be rolled
     * back, so it has to follow a record that already stands, and it can take
     * longer than a pooled connection should be held. By then `db` is closed,
     * so read and write through the `asHost` it is given.
     *
     * Never runs if the request was rolled back.
     */
    afterCommit: (work: (asHost: AsHost) => Promise<void>) => void;
  };
};

/**
 * What a route gets behind `withHost`: a transaction per step, not per request.
 *
 * For flows that call somebody else's server between writes. See `AsHost`.
 */
export interface HostBindings {
  Variables: AtHostBindings["Variables"] & {
    asHost: AsHost;
  };
};

// eslint-disable-next-line ts/no-empty-object-type
export type AppOpenAPI<S extends Schema = {}> = OpenAPIHono<AppBindings, S>;

export type AppRouteHandler<R extends RouteConfig> = RouteHandler<R, AppBindings>;

export type TenantRouteHandler<R extends RouteConfig> = RouteHandler<R, TenantBindings>;

export type HostRouteHandler<R extends RouteConfig> = RouteHandler<R, HostBindings>;
