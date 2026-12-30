import { z } from "@hono/zod-openapi";

import { MEMBERSHIP_ROLES } from "@/db/schema";
import { PLAN_STATES } from "@/lib/billing";
import { isReadableColour } from "@/lib/colour";
import { addressSchema } from "@/lib/host-sites";

/** What anybody visiting the site may know about the business behind it. */
export const publicHostSchema = z.object({
  name: z.string().openapi({ example: "Homes by Serenity" }),
  subdomain: z.string().openapi({ example: "serenity" }),
  phone: z.string().nullable(),
  email: z.string().nullable(),
  logoUrl: z.string().nullable(),
  brandColour: z.string().nullable().openapi({ example: "#7a2e1d" }),
  /**
   * Whether a guest can book online now. False until the host has entered their
   * M-Pesa keys, and while their plan has run out.
   */
  takesBookings: z.boolean(),
});

/** An empty box in a form means "none", which is stored as null. */
function optionalText<T extends z.ZodType<string>>(schema: T) {
  return z.union([schema, z.literal("").transform(() => null), z.null()]).optional();
}

export const updateHostSchema = z.object({
  name: z.string().trim().min(2).max(200).optional(),
  phone: optionalText(z.string().trim().min(7).max(30)),
  email: optionalText(z.email()),
  /** Buttons, links and the header of the site. Null goes back to ours. */
  brandColour: optionalText(
    z.string()
      .trim()
      .toLowerCase()
      .regex(/^#[0-9a-f]{6}$/, "Write the colour as # and six letters or digits, like #7a2e1d")
      .refine(isReadableColour, "This colour is too light: white text on it could not be read. Choose a darker one."),
  ),
}).refine(
  body => Object.values(body).some(value => value !== undefined),
  "No updates provided",
);

export const myMembershipSchema = z.object({
  roles: z.array(z.enum(MEMBERSHIP_ROLES)),
});

/** The number paid, and never the keys: nothing returns those once saved. */
export const mpesaSettingsSchema = z.object({
  /** The paybill or, when there is a till, the number of its store. */
  shortcode: z.string().nullable().openapi({ example: "174379" }),
  till: z.string().nullable(),
  isConfigured: z.boolean(),
  /** Whether this server talks to Safaricom's test system or the real one. */
  environment: z.enum(["sandbox", "production"]),
});

export const saveMpesaSettingsSchema = z.object({
  shortcode: z.string().trim().regex(/^\d{5,7}$/, "This number is 5 to 7 digits"),
  /** Leave out for a paybill. */
  till: optionalText(z.string().trim().regex(/^\d{5,8}$/, "A till number is 5 to 8 digits")),
  consumerKey: z.string().trim().min(1).max(500),
  consumerSecret: z.string().trim().min(1).max(500),
  passkey: z.string().trim().min(1).max(500),
});

export const saveLogoSchema = z.object({
  /** ImageKit's id for the file, from the upload `POST /host/logo/upload-auth` allowed. */
  fileId: z.string().trim().min(1).max(128),
});

export const moveSiteSchema = z.object({
  subdomain: addressSchema,
});

export const hostAddressSchema = z.object({
  subdomain: z.string(),
});

export const planSchema = z.object({
  state: z.enum(PLAN_STATES),
  /** The last day paid for, or of the trial. Null when they are not charged. */
  paidUntil: z.iso.date().nullable(),
  /** The last day new bookings are taken if nothing more is paid. */
  lastBookingDay: z.iso.date().nullable(),
  monthlyPriceCents: z.number().int().nullable(),
  /** Whether it can be paid here by M-Pesa. If not, they pay us another way. */
  paysByMpesa: z.boolean(),
  /** The latest ones, newest first. */
  payments: z.array(z.object({
    id: z.uuid(),
    months: z.number().int(),
    amountCents: z.number().int(),
    status: z.enum(["pending", "success", "failed", "timeout"]),
    resultDesc: z.string().nullable(),
    mpesaReceiptNumber: z.string().nullable(),
    createdAt: z.date(),
  })),
});

export const payPlanSchema = z.object({
  phoneNumber: z.string().trim().min(1).openapi({ example: "0712345678" }),
  months: z.number().int().min(1).max(12).default(1),
});

export const planPaymentStartedSchema = z.object({
  paymentId: z.uuid(),
  /** Safaricom's own wording, suitable for showing. */
  customerMessage: z.string(),
});
