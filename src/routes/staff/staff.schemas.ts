import { z } from "@hono/zod-openapi";

import { MEMBERSHIP_ROLES } from "@/db/schema";

export const staffMemberSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  email: z.string(),
  role: z.enum(MEMBERSHIP_ROLES),
  isActive: z.boolean(),
  createdAt: z.date(),
});

export const listStaffResponseSchema = z.object({
  data: z.array(staffMemberSchema),
});

/** By email, because that is what one person knows about another. */
export const addStaffSchema = z.object({
  email: z.email().toLowerCase(),
  role: z.enum(MEMBERSHIP_ROLES).default("admin"),
});

export const updateStaffSchema = z.object({
  isActive: z.boolean(),
});
