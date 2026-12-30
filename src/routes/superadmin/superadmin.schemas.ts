import { z } from "@hono/zod-openapi";

import { HOST_STATUSES, MEMBERSHIP_ROLES } from "@/db/schema";
import { addressSchema } from "@/lib/host-sites";

/** A host as the operator sees them. The M-Pesa keys and token are not in it. */
export const hostSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  subdomain: z.string(),
  phone: z.string().nullable(),
  email: z.string().nullable(),
  status: z.enum(HOST_STATUSES),
  /** The last day they have paid for. Null means they are not charged. */
  paidUntil: z.iso.date().nullable(),
  takesMpesa: z.boolean(),
  createdAt: z.date(),
});

export const listHostsResponseSchema = z.object({
  data: z.array(hostSchema),
});

export const createHostSchema = z.object({
  name: z.string().trim().min(2).max(200),
  subdomain: addressSchema,
  phone: z.string().trim().min(7).max(30).optional(),
  email: z.email().optional(),
  status: z.enum(["trial", "active"]).default("trial"),
});

export const setHostStatusSchema = z.object({
  status: z.enum(HOST_STATUSES),
});

export const setHostAddressSchema = z.object({
  subdomain: addressSchema,
});

export const setPaidUntilSchema = z.object({
  paidUntil: z.iso.date().nullable().openapi({ example: "2027-01-31" }),
});

export const grantAccessSchema = z.object({
  email: z.email().toLowerCase(),
  role: z.enum(MEMBERSHIP_ROLES).default("admin"),
});

export const grantedAccessSchema = z.object({
  id: z.uuid(),
  hostId: z.uuid(),
  userId: z.string(),
  role: z.enum(MEMBERSHIP_ROLES),
  isActive: z.boolean(),
});
