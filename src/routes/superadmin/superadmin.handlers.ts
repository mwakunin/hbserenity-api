import { asc, eq, sql } from "drizzle-orm";
import * as HttpStatusCodes from "stoker/http-status-codes";
import * as HttpStatusPhrases from "stoker/http-status-phrases";

import type { AppRouteHandler } from "@/lib/types";

import db from "@/db";
import { hosts, memberships, user } from "@/db/schema";
import { fieldError } from "@/lib/field-error";
import { moveHost, openHost } from "@/lib/host-sites";

import type {
  CreateRoute,
  GrantAccessRoute,
  ListRoute,
  SetAddressRoute,
  SetPaidUntilRoute,
  SetStatusRoute,
} from "./superadmin.routes";

/*
 * On the OWNER connection on purpose: these act across hosts, which no
 * `app.host_id` could express. `db-access.test.ts` lists the few files allowed.
 */

/** Named, so the M-Pesa keys and callback token cannot reach a response. */
const HOST_COLUMNS = {
  id: hosts.id,
  name: hosts.name,
  subdomain: hosts.subdomain,
  phone: hosts.phone,
  email: hosts.email,
  status: hosts.status,
  paidUntil: hosts.paidUntil,
  takesMpesa: sql<boolean>`${hosts.mpesaShortcode} IS NOT NULL`,
  createdAt: hosts.createdAt,
};

export const list: AppRouteHandler<ListRoute> = async (c) => {
  const data = await db.select(HOST_COLUMNS).from(hosts).orderBy(asc(hosts.name), asc(hosts.id));

  return c.json({ data }, HttpStatusCodes.OK);
};

export const create: AppRouteHandler<CreateRoute> = async (c) => {
  const opened = await openHost(c.req.valid("json"));

  // Only a person opening their own site is held to a number of them.
  if (typeof opened === "string")
    return c.json({ message: "That address is already taken" }, HttpStatusCodes.CONFLICT);

  const [host] = await db.select(HOST_COLUMNS).from(hosts).where(eq(hosts.id, opened.id));

  return c.json(host, HttpStatusCodes.CREATED);
};

export const setStatus: AppRouteHandler<SetStatusRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const { status } = c.req.valid("json");

  const [updated] = await db.update(hosts)
    .set({ status })
    .where(eq(hosts.id, id))
    .returning(HOST_COLUMNS);

  if (!updated)
    return c.json({ message: HttpStatusPhrases.NOT_FOUND }, HttpStatusCodes.NOT_FOUND);

  return c.json(updated, HttpStatusCodes.OK);
};

export const setAddress: AppRouteHandler<SetAddressRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const outcome = await moveHost(id, c.req.valid("json").subdomain);

  if (outcome === "no_such_host")
    return c.json({ message: HttpStatusPhrases.NOT_FOUND }, HttpStatusCodes.NOT_FOUND);
  if (outcome !== "moved")
    return c.json({ message: "That address is already taken" }, HttpStatusCodes.CONFLICT);

  const [host] = await db.select(HOST_COLUMNS).from(hosts).where(eq(hosts.id, id));

  return c.json(host, HttpStatusCodes.OK);
};

export const setPaidUntil: AppRouteHandler<SetPaidUntilRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const { paidUntil } = c.req.valid("json");

  const [updated] = await db.update(hosts)
    .set({ paidUntil })
    .where(eq(hosts.id, id))
    .returning(HOST_COLUMNS);

  if (!updated)
    return c.json({ message: HttpStatusPhrases.NOT_FOUND }, HttpStatusCodes.NOT_FOUND);

  return c.json(updated, HttpStatusCodes.OK);
};

export const grantAccess: AppRouteHandler<GrantAccessRoute> = async (c) => {
  const { id } = c.req.valid("param");
  const { email, role } = c.req.valid("json");

  const [host] = await db.select({ id: hosts.id }).from(hosts).where(eq(hosts.id, id));

  if (!host)
    return c.json({ message: HttpStatusPhrases.NOT_FOUND }, HttpStatusCodes.NOT_FOUND);

  const [person] = await db.select({ id: user.id }).from(user).where(eq(user.email, email));

  if (!person) {
    return c.json(
      fieldError("email", "Nobody has signed up with that address yet. Ask them to create an account first."),
      HttpStatusCodes.UNPROCESSABLE_ENTITY,
    );
  }

  const [granted] = await db.insert(memberships)
    .values({ hostId: id, userId: person.id, role })
    .onConflictDoUpdate({
      target: [memberships.userId, memberships.hostId, memberships.role],
      set: { isActive: true },
    })
    .returning();

  return c.json(granted, HttpStatusCodes.CREATED);
};
