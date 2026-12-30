import { createRoute, z } from "@hono/zod-openapi";
import * as HttpStatusCodes from "stoker/http-status-codes";
import { jsonContent, jsonContentRequired } from "stoker/openapi/helpers";
import { createErrorSchema, createMessageObjectSchema } from "stoker/openapi/schemas";

import { tooManyRequestsSchema, unauthorizedSchema } from "@/lib/constants";
import { requireAuth } from "@/middlewares/auth";
import { rateLimits } from "@/middlewares/rate-limit";
import { fromSafaricom } from "@/middlewares/safaricom";
import { mpesaAckSchema, mpesaCallbackSchema } from "@/routes/payments/payments.schemas";

import { mySitesSchema, offerSchema, openedSiteSchema, openSiteSchema } from "./hosting.schemas";

/**
 * The product's own side: becoming a host, and paying for it.
 *
 * None of these act for the host at an address, because there is none yet, or
 * because the caller is Safaricom.
 */
const tags = ["Hosting"];

const unauthorized = jsonContent(unauthorizedSchema, "Not signed in");
const tooManyRequests = jsonContent(tooManyRequestsSchema, "Rate limit exceeded");

export const getOffer = createRoute({
  path: "/offer",
  method: "get",
  tags,
  summary: "What a host pays",
  description: "Public. The same for everybody, and both values are null when hosts are not charged.",
  responses: {
    [HttpStatusCodes.OK]: jsonContent(offerSchema, "The price and the free days"),
  },
});

export const listMine = createRoute({
  path: "/hosts",
  method: "get",
  tags,
  summary: "The sites the signed-in person runs",
  middleware: [requireAuth, rateLimits.read()],
  responses: {
    [HttpStatusCodes.OK]: jsonContent(mySitesSchema, "The sites, by name"),
    [HttpStatusCodes.UNAUTHORIZED]: unauthorized,
    [HttpStatusCodes.TOO_MANY_REQUESTS]: tooManyRequests,
  },
});

export const open = createRoute({
  path: "/hosts",
  method: "post",
  tags,
  summary: "Open a site of one's own",
  description:
    "Creates a host at the address asked for and makes the caller its admin. "
    + "The site is up at once, on trial, with no homes in it. A session belongs "
    + "to one address, so the caller signs in again at the new one.",
  middleware: [requireAuth, rateLimits.openSite()],
  request: {
    body: jsonContentRequired(openSiteSchema, "The business and its address"),
  },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(openedSiteSchema, "The site"),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      createMessageObjectSchema("That address is already taken"),
      "Another host has or had that address, or the caller has opened as many sites as one person can",
    ),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(openSiteSchema),
      "The validation error(s)",
    ),
    [HttpStatusCodes.UNAUTHORIZED]: unauthorized,
    [HttpStatusCodes.TOO_MANY_REQUESTS]: tooManyRequests,
  },
});

export const planCallback = createRoute({
  path: "/mpesa/callback/plan/{token}",
  method: "post",
  tags,
  summary: "Safaricom's result for a host's own payment",
  description:
    "Public and unauthenticated, like the callback for guests' payments, and "
    + "believed as little: the token says which payment it is about, and "
    + "Safaricom is asked before anything changes. Always answers 200.",
  middleware: [fromSafaricom],
  request: {
    params: z.object({ token: z.string() }),
    body: jsonContentRequired(mpesaCallbackSchema, "Safaricom's callback envelope"),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(mpesaAckSchema, "Acknowledged"),
  },
});

export type GetOfferRoute = typeof getOffer;
export type ListMineRoute = typeof listMine;
export type OpenRoute = typeof open;
export type PlanCallbackRoute = typeof planCallback;
