import { z } from "@hono/zod-openapi";

import { HOST_STATUSES } from "@/db/schema";
import { addressSchema } from "@/lib/host-sites";

/** Both null when hosts are not charged. */
export const offerSchema = z.object({
  monthlyPriceCents: z.number().int().nullable().openapi({ example: 150_000 }),
  trialDays: z.number().int().nullable().openapi({ example: 30 }),
});

export const openSiteSchema = z.object({
  name: z.string().trim().min(2).max(200).openapi({ example: "Serenity Homes" }),
  subdomain: addressSchema,
});

export const openedSiteSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  subdomain: z.string(),
});

export const mySitesSchema = z.object({
  data: z.array(z.object({
    name: z.string(),
    subdomain: z.string(),
    status: z.enum(HOST_STATUSES),
  })),
});
