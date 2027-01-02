import { createRoute } from "@hono/zod-openapi";
import * as HttpStatusCodes from "stoker/http-status-codes";
import { jsonContent, jsonContentRequired } from "stoker/openapi/helpers";
import { createErrorSchema, createMessageObjectSchema } from "stoker/openapi/schemas";

import { forbiddenSchema, notFoundSchema, tooManyRequestsSchema, unauthorizedSchema } from "@/lib/constants";
import { requireAuth, requireMembershipRole } from "@/middlewares/auth";
import { rateLimits } from "@/middlewares/rate-limit";
import { withHost, withTenant } from "@/middlewares/tenant";
import { uploadAuthRequestSchema, uploadAuthResponseSchema } from "@/routes/images/images.schemas";

import {
  hostAddressSchema,
  moveSiteSchema,
  mpesaSettingsSchema,
  myMembershipSchema,
  payPlanSchema,
  planPaymentStartedSchema,
  planSchema,
  publicHostSchema,
  saveLogoSchema,
  saveMpesaSettingsSchema,
  updateHostSchema,
} from "./host.schemas";

const tags = ["Host"];

const tooManyRequests = jsonContent(tooManyRequestsSchema, "Rate limit exceeded");
const unauthorized = jsonContent(unauthorizedSchema, "Not signed in");
const forbidden = jsonContent(forbiddenSchema, "Not an admin of this host");
const noSuchHost = jsonContent(notFoundSchema, "No host at this address");

export const getOne = createRoute({
  path: "/host",
  method: "get",
  tags,
  summary: "Whose site this is",
  description:
    "Public. The host is found from the address the request was made to, so "
    + "the same path answers differently on each host's subdomain.",
  // No rate limit: the web app asks this for every page of every site, and it
  // costs one more row than finding the host, which any request already does.
  middleware: [withTenant],
  responses: {
    [HttpStatusCodes.OK]: jsonContent(publicHostSchema, "The host"),
    [HttpStatusCodes.NOT_FOUND]: noSuchHost,
    [HttpStatusCodes.FORBIDDEN]: jsonContent(forbiddenSchema, "The host is suspended"),
    // Every route here answers this at a former address. It is written down
    // once, on the one a site asks before anything else.
    [HttpStatusCodes.GONE]: jsonContent(
      createMessageObjectSchema("This site has moved to another address").extend(hostAddressSchema.shape),
      "The host used to be at this address, and is at `subdomain` now",
    ),
  },
});

export const patch = createRoute({
  path: "/host",
  method: "patch",
  tags,
  summary: "Change the business's name, contacts and colour",
  middleware: [requireAuth, rateLimits.write(), withTenant, requireMembershipRole("admin")],
  request: {
    body: jsonContentRequired(updateHostSchema, "The changes"),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(publicHostSchema, "The host"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(updateHostSchema),
      "The validation error(s)",
    ),
    [HttpStatusCodes.NOT_FOUND]: noSuchHost,
    [HttpStatusCodes.UNAUTHORIZED]: unauthorized,
    [HttpStatusCodes.FORBIDDEN]: forbidden,
    [HttpStatusCodes.TOO_MANY_REQUESTS]: tooManyRequests,
  },
});

export const myMembership = createRoute({
  path: "/host/membership",
  method: "get",
  tags,
  summary: "What the signed-in person may do here",
  description:
    "An empty list means a guest. One login works on every host's site, and "
    + "running one of them gives no rights at another.",
  middleware: [requireAuth, rateLimits.read(), withTenant],
  responses: {
    [HttpStatusCodes.OK]: jsonContent(myMembershipSchema, "Their roles at this host"),
    [HttpStatusCodes.NOT_FOUND]: noSuchHost,
    [HttpStatusCodes.UNAUTHORIZED]: unauthorized,
    [HttpStatusCodes.FORBIDDEN]: jsonContent(forbiddenSchema, "The host is suspended"),
    [HttpStatusCodes.TOO_MANY_REQUESTS]: tooManyRequests,
  },
});

export const getMpesa = createRoute({
  path: "/host/mpesa",
  method: "get",
  tags,
  summary: "Whether M-Pesa is set up",
  description: "Admin only. Returns the paybill or till number and never the keys.",
  middleware: [requireAuth, rateLimits.read(), withTenant, requireMembershipRole("admin")],
  responses: {
    [HttpStatusCodes.OK]: jsonContent(mpesaSettingsSchema, "The settings"),
    [HttpStatusCodes.NOT_FOUND]: noSuchHost,
    [HttpStatusCodes.UNAUTHORIZED]: unauthorized,
    [HttpStatusCodes.FORBIDDEN]: forbidden,
    [HttpStatusCodes.TOO_MANY_REQUESTS]: tooManyRequests,
  },
});

export const saveMpesa = createRoute({
  path: "/host/mpesa",
  method: "put",
  tags,
  summary: "Set the paybill or till guests pay, and its keys",
  description:
    "Admin only. For a till, `shortcode` is the number of its store, which the "
    + "keys were issued to. The keys come from the host's own Daraja account, so guests "
    + "pay the host directly. They are tried with Safaricom before they are "
    + "saved, stored encrypted, and never returned. The trial cannot check the "
    + "passkey, which Safaricom only looks at when a guest pays.",
  middleware: [requireAuth, rateLimits.write(), withHost, requireMembershipRole("admin")],
  request: {
    body: jsonContentRequired(saveMpesaSettingsSchema, "The number and its keys"),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(mpesaSettingsSchema, "The settings"),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      createMessageObjectSchema("A guest is paying right now"),
      "A payment is under way on the present number",
    ),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(saveMpesaSettingsSchema),
      "The validation error(s), or Safaricom refused the keys",
    ),
    [HttpStatusCodes.BAD_GATEWAY]: jsonContent(
      createMessageObjectSchema("Safaricom could not be reached"),
      "Safaricom could not be reached to try the keys, so nothing was saved",
    ),
    [HttpStatusCodes.NOT_FOUND]: noSuchHost,
    [HttpStatusCodes.UNAUTHORIZED]: unauthorized,
    [HttpStatusCodes.FORBIDDEN]: forbidden,
    [HttpStatusCodes.TOO_MANY_REQUESTS]: tooManyRequests,
  },
});

const cdnUnreachable = jsonContent(
  createMessageObjectSchema("ImageKit could not be reached"),
  "ImageKit could not be reached, so nothing was changed",
);
const cdnNotConfigured = jsonContent(
  createMessageObjectSchema("Image uploads are not configured"),
  "This server has no ImageKit account",
);

export const createLogoUpload = createRoute({
  path: "/host/logo/upload-auth",
  method: "post",
  tags,
  summary: "Sign an upload of a logo",
  description: "Admin only. As for a photo of a home, into the host's own folder for its logo.",
  middleware: [requireAuth, rateLimits.write(), withTenant, requireMembershipRole("admin")],
  request: {
    body: jsonContentRequired(uploadAuthRequestSchema, "The file about to be uploaded"),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(uploadAuthResponseSchema, "What to post to ImageKit"),
    [HttpStatusCodes.CONFLICT]: cdnNotConfigured,
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(uploadAuthRequestSchema),
      "The validation error(s)",
    ),
    [HttpStatusCodes.NOT_FOUND]: noSuchHost,
    [HttpStatusCodes.UNAUTHORIZED]: unauthorized,
    [HttpStatusCodes.FORBIDDEN]: forbidden,
    [HttpStatusCodes.TOO_MANY_REQUESTS]: tooManyRequests,
  },
});

export const saveLogo = createRoute({
  path: "/host/logo",
  method: "put",
  tags,
  summary: "Use an uploaded file as the logo",
  description: "Admin only. The logo it replaces is deleted from ImageKit.",
  middleware: [requireAuth, rateLimits.write(), withHost, requireMembershipRole("admin")],
  request: {
    body: jsonContentRequired(saveLogoSchema, "The uploaded file"),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(publicHostSchema, "The host"),
    [HttpStatusCodes.CONFLICT]: cdnNotConfigured,
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(saveLogoSchema),
      "The validation error(s), or ImageKit has no such logo of this host's",
    ),
    [HttpStatusCodes.BAD_GATEWAY]: cdnUnreachable,
    [HttpStatusCodes.NOT_FOUND]: noSuchHost,
    [HttpStatusCodes.UNAUTHORIZED]: unauthorized,
    [HttpStatusCodes.FORBIDDEN]: forbidden,
    [HttpStatusCodes.TOO_MANY_REQUESTS]: tooManyRequests,
  },
});

export const removeLogo = createRoute({
  path: "/host/logo",
  method: "delete",
  tags,
  summary: "Go back to the name without a logo",
  middleware: [requireAuth, rateLimits.write(), withHost, requireMembershipRole("admin")],
  responses: {
    [HttpStatusCodes.OK]: jsonContent(publicHostSchema, "The host"),
    [HttpStatusCodes.NOT_FOUND]: noSuchHost,
    [HttpStatusCodes.UNAUTHORIZED]: unauthorized,
    [HttpStatusCodes.FORBIDDEN]: forbidden,
    [HttpStatusCodes.TOO_MANY_REQUESTS]: tooManyRequests,
  },
});

export const moveSite = createRoute({
  path: "/host/address",
  method: "put",
  tags,
  summary: "Move the site to another address",
  description:
    "Admin only. The old address keeps leading to the new one and stays this "
    + "host's, so they can go back to it. Everybody, the caller too, signs in "
    + "again at the new one: a session belongs to one address.",
  middleware: [requireAuth, rateLimits.write(), withHost, requireMembershipRole("admin")],
  request: {
    body: jsonContentRequired(moveSiteSchema, "The new address"),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(hostAddressSchema, "Where the site is now"),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      createMessageObjectSchema("That address is already taken"),
      "Another host has or had that address, or this one has had as many as a host can",
    ),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(moveSiteSchema),
      "The validation error(s)",
    ),
    [HttpStatusCodes.NOT_FOUND]: noSuchHost,
    [HttpStatusCodes.UNAUTHORIZED]: unauthorized,
    [HttpStatusCodes.FORBIDDEN]: forbidden,
    [HttpStatusCodes.TOO_MANY_REQUESTS]: tooManyRequests,
  },
});

export const getPlan = createRoute({
  path: "/host/plan",
  method: "get",
  tags,
  summary: "What this host pays us, and until when they have",
  middleware: [requireAuth, rateLimits.read(), withTenant, requireMembershipRole("admin")],
  responses: {
    [HttpStatusCodes.OK]: jsonContent(planSchema, "The plan and its latest payments"),
    [HttpStatusCodes.NOT_FOUND]: noSuchHost,
    [HttpStatusCodes.UNAUTHORIZED]: unauthorized,
    [HttpStatusCodes.FORBIDDEN]: forbidden,
    [HttpStatusCodes.TOO_MANY_REQUESTS]: tooManyRequests,
  },
});

export const payPlan = createRoute({
  path: "/host/plan/payments",
  method: "post",
  tags,
  summary: "Pay for more months by M-Pesa",
  description:
    "Admin only. Sends a PIN prompt to the phone. The months are added once "
    + "Safaricom confirms it, which `GET /host/plan` then shows.",
  middleware: [requireAuth, rateLimits.payment(), withHost, requireMembershipRole("admin")],
  request: {
    body: jsonContentRequired(payPlanSchema, "Which phone, and how many months"),
  },
  responses: {
    [HttpStatusCodes.ACCEPTED]: jsonContent(planPaymentStartedSchema, "The prompt was sent"),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      createMessageObjectSchema("A payment request was already sent"),
      "A prompt is open, it is already paid, or this host cannot pay here",
    ),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(payPlanSchema),
      "The validation error(s)",
    ),
    [HttpStatusCodes.BAD_GATEWAY]: jsonContent(
      createMessageObjectSchema("Could not reach M-Pesa"),
      "Safaricom refused or could not be reached",
    ),
    [HttpStatusCodes.NOT_FOUND]: noSuchHost,
    [HttpStatusCodes.UNAUTHORIZED]: unauthorized,
    [HttpStatusCodes.FORBIDDEN]: forbidden,
    [HttpStatusCodes.TOO_MANY_REQUESTS]: tooManyRequests,
  },
});

export type GetOneRoute = typeof getOne;
export type PatchRoute = typeof patch;
export type MyMembershipRoute = typeof myMembership;
export type GetMpesaRoute = typeof getMpesa;
export type SaveMpesaRoute = typeof saveMpesa;
export type CreateLogoUploadRoute = typeof createLogoUpload;
export type SaveLogoRoute = typeof saveLogo;
export type RemoveLogoRoute = typeof removeLogo;
export type MoveSiteRoute = typeof moveSite;
export type GetPlanRoute = typeof getPlan;
export type PayPlanRoute = typeof payPlan;
