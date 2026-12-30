import { and, asc, eq, ne } from "drizzle-orm";
import * as HttpStatusCodes from "stoker/http-status-codes";
import * as HttpStatusPhrases from "stoker/http-status-phrases";

import type { AppDb } from "@/db";
import type { TenantRouteHandler } from "@/lib/types";

import { hosts, memberships, user } from "@/db/schema";
import { fieldError } from "@/lib/field-error";

import type { AddRoute, ListRoute, UpdateRoute } from "./staff.routes";

/**
 * The people with a membership at this host, with their names.
 *
 * `user` belongs to no host, but the join only reaches people a membership here
 * points at, and the policies hide every other host's memberships.
 */
function staffOf(db: AppDb) {
  return db.select({
    id: memberships.id,
    name: user.name,
    email: user.email,
    role: memberships.role,
    isActive: memberships.isActive,
    createdAt: memberships.createdAt,
  })
    .from(memberships)
    .innerJoin(user, eq(user.id, memberships.userId));
}

/**
 * Waits for any other change to who runs this host, then says whether the
 * person asking still does.
 *
 * Their membership was read when the request began. Without asking again,
 * somebody removed in the meantime could put themselves back, or let another
 * account in. It has to be a statement of its own: one that waited for the lock
 * would still see what was there before it.
 *
 * The lock is on the HOST row, not on the memberships: two admins removing each
 * other would each lock the row the other needs and deadlock.
 */
async function stillRunsHost(db: AppDb, hostId: string, userId: string) {
  await db.select({ id: hosts.id }).from(hosts).where(eq(hosts.id, hostId)).for("update");

  const [membership] = await db.select({ id: memberships.id })
    .from(memberships)
    .where(and(
      eq(memberships.userId, userId),
      eq(memberships.role, "admin"),
      eq(memberships.isActive, true),
    ))
    .limit(1);

  return membership !== undefined;
}

export const list: TenantRouteHandler<ListRoute> = async (c) => {
  const data = await staffOf(c.var.db).orderBy(asc(user.name), asc(memberships.id));

  return c.json({ data }, HttpStatusCodes.OK);
};

export const add: TenantRouteHandler<AddRoute> = async (c) => {
  const { db, host } = c.var;
  const { email, role } = c.req.valid("json");

  if (!await stillRunsHost(db, host.id, c.var.user!.id))
    return c.json({ message: HttpStatusPhrases.FORBIDDEN }, HttpStatusCodes.FORBIDDEN);

  const [person] = await db.select({ id: user.id }).from(user).where(eq(user.email, email));

  if (!person) {
    return c.json(
      fieldError("email", "Nobody has signed up with that address yet. Ask them to create an account first."),
      HttpStatusCodes.UNPROCESSABLE_ENTITY,
    );
  }

  // Restores access that was taken away, rather than answering "created" with a
  // membership that still does nothing.
  const [granted] = await db.insert(memberships)
    .values({ hostId: host.id, userId: person.id, role })
    .onConflictDoUpdate({
      target: [memberships.userId, memberships.hostId, memberships.role],
      set: { isActive: true },
    })
    .returning({ id: memberships.id });

  const [member] = await staffOf(db).where(eq(memberships.id, granted.id));

  return c.json(member, HttpStatusCodes.CREATED);
};

export const update: TenantRouteHandler<UpdateRoute> = async (c) => {
  const { db, host } = c.var;
  const { id } = c.req.valid("param");
  const { isActive } = c.req.valid("json");

  if (!await stillRunsHost(db, host.id, c.var.user!.id))
    return c.json({ message: HttpStatusPhrases.FORBIDDEN }, HttpStatusCodes.FORBIDDEN);

  // A host must not be able to lock themselves out, so the last admin stays.
  if (!isActive) {
    const [other] = await db.select({ id: memberships.id })
      .from(memberships)
      .where(and(
        eq(memberships.role, "admin"),
        eq(memberships.isActive, true),
        ne(memberships.id, id),
      ))
      .limit(1);

    if (!other) {
      return c.json(
        { message: "This is the last person with access. Give somebody else access before removing them." },
        HttpStatusCodes.CONFLICT,
      );
    }
  }

  const [changed] = await db.update(memberships)
    .set({ isActive })
    .where(eq(memberships.id, id))
    .returning({ id: memberships.id });

  if (!changed) {
    return c.json(
      { message: HttpStatusPhrases.NOT_FOUND },
      HttpStatusCodes.NOT_FOUND,
    );
  }

  const [member] = await staffOf(db).where(eq(memberships.id, id));

  return c.json(member, HttpStatusCodes.OK);
};
