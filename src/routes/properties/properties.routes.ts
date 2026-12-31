import { createRoute } from "@hono/zod-openapi";
import * as HttpStatusCodes from "stoker/http-status-codes";
import { jsonContent, jsonContentRequired } from "stoker/openapi/helpers";
import { createErrorSchema, IdUUIDParamsSchema } from "stoker/openapi/schemas";

import { forbiddenSchema, notFoundSchema, tooManyRequestsSchema, unauthorizedSchema } from "@/lib/constants";
import { requireAuth, requireMembershipRole } from "@/middlewares/auth";
import { rateLimits } from "@/middlewares/rate-limit";
import { withTenant } from "@/middlewares/tenant";

import {
  insertPropertySchema,
  listPropertiesQuerySchema,
  listPropertiesResponseSchema,
  patchPropertySchema,
  propertyWithImagesSchema,
  selectPropertySchema,
} from "./properties.schemas";

const tags = ["Properties"];

/**
 * Admin-only mutation guard for every write route below. A function rather
 * than a shared array so each route gets its own mutable instance — Hono's
 * `middleware` field rejects a readonly tuple.
 */
const adminOnly = () => [requireAuth, rateLimits.write(), withTenant, requireMembershipRole("admin")];

export const list = createRoute({
  path: "/properties",
  method: "get",
  tags,
  summary: "Browse active listings",
  description:
    "Public. Returns properties with status 'active' — drafts and deactivated "
    + "listings are never exposed to a guest, and the `status` filter is "
    + "ignored for anyone who is not an admin.\n\n"
    + "An admin may pass `status` (including `all`) to see their own drafts; "
    + "the default is still 'active', so browsing as an admin shows what a "
    + "guest sees.\n\n"
    + "Each listing carries its `coverImage` so a grid can show photos without "
    + "a request per card. The full gallery stays on `GET /properties/{id}`.\n\n"
    + "Pass `checkIn` and `checkOut` together to return only listings free for "
    + "the whole stay — bookings that hold dates and host blackouts both count "
    + "as taken. Ranges are half-open, so a listing is free on the day a "
    + "previous stay checks out. One date without the other is a 422 rather "
    + "than a silently ignored filter.\n\n"
    + "`sort` takes `newest` (the default), `price_asc` or `price_desc`. The "
    + "price orderings use the base nightly rate, not what a particular stay "
    + "would cost — a seasonal override or a weekend rate can make a cheaper "
    + "listing dearer for given dates.",
  middleware: [rateLimits.read(), withTenant],
  request: {
    query: listPropertiesQuerySchema,
  },
  responses: {
    [HttpStatusCodes.TOO_MANY_REQUESTS]: jsonContent(
      tooManyRequestsSchema,
      "Rate limit exceeded",
    ),
    [HttpStatusCodes.OK]: jsonContent(
      listPropertiesResponseSchema,
      "A page of active properties",
    ),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(listPropertiesQuerySchema),
      "Invalid filter(s)",
    ),
  },
});

export const getOne = createRoute({
  path: "/properties/{id}",
  method: "get",
  tags,
  summary: "Get one listing with its images and amenities",
  middleware: [rateLimits.read(), withTenant],
  request: {
    params: IdUUIDParamsSchema,
  },
  responses: {
    [HttpStatusCodes.TOO_MANY_REQUESTS]: jsonContent(
      tooManyRequestsSchema,
      "Rate limit exceeded",
    ),
    [HttpStatusCodes.OK]: jsonContent(propertyWithImagesSchema, "The property"),
    [HttpStatusCodes.NOT_FOUND]: jsonContent(notFoundSchema, "Property not found"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(IdUUIDParamsSchema),
      "Invalid id",
    ),
  },
});

export const create = createRoute({
  path: "/properties",
  method: "post",
  tags,
  summary: "Create a listing",
  middleware: adminOnly(),
  request: {
    body: jsonContentRequired(insertPropertySchema, "The property to create"),
  },
  responses: {
    [HttpStatusCodes.TOO_MANY_REQUESTS]: jsonContent(
      tooManyRequestsSchema,
      "Rate limit exceeded",
    ),
    [HttpStatusCodes.CREATED]: jsonContent(selectPropertySchema, "The created property"),
    [HttpStatusCodes.UNAUTHORIZED]: jsonContent(unauthorizedSchema, "Not signed in"),
    [HttpStatusCodes.FORBIDDEN]: jsonContent(forbiddenSchema, "Not an admin"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(insertPropertySchema),
      "The validation error(s)",
    ),
  },
});

export const patch = createRoute({
  path: "/properties/{id}",
  method: "patch",
  tags,
  summary: "Update a listing",
  middleware: adminOnly(),
  request: {
    params: IdUUIDParamsSchema,
    body: jsonContentRequired(patchPropertySchema, "The updates"),
  },
  responses: {
    [HttpStatusCodes.TOO_MANY_REQUESTS]: jsonContent(
      tooManyRequestsSchema,
      "Rate limit exceeded",
    ),
    [HttpStatusCodes.OK]: jsonContent(selectPropertySchema, "The updated property"),
    [HttpStatusCodes.UNAUTHORIZED]: jsonContent(unauthorizedSchema, "Not signed in"),
    [HttpStatusCodes.FORBIDDEN]: jsonContent(forbiddenSchema, "Not an admin"),
    [HttpStatusCodes.NOT_FOUND]: jsonContent(notFoundSchema, "Property not found"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(patchPropertySchema).or(createErrorSchema(IdUUIDParamsSchema)),
      "The validation error(s)",
    ),
  },
});

export const remove = createRoute({
  path: "/properties/{id}",
  method: "delete",
  tags,
  summary: "Delete a listing",
  description:
    "Fails with 409 if the property has bookings — booking history must "
    + "survive. Deactivate the listing instead.",
  middleware: adminOnly(),
  request: {
    params: IdUUIDParamsSchema,
  },
  responses: {
    [HttpStatusCodes.TOO_MANY_REQUESTS]: jsonContent(
      tooManyRequestsSchema,
      "Rate limit exceeded",
    ),
    [HttpStatusCodes.NO_CONTENT]: { description: "Property deleted" },
    [HttpStatusCodes.UNAUTHORIZED]: jsonContent(unauthorizedSchema, "Not signed in"),
    [HttpStatusCodes.FORBIDDEN]: jsonContent(forbiddenSchema, "Not an admin"),
    [HttpStatusCodes.NOT_FOUND]: jsonContent(notFoundSchema, "Property not found"),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      notFoundSchema,
      "The property has bookings and cannot be deleted",
    ),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(IdUUIDParamsSchema),
      "Invalid id",
    ),
  },
});

export type ListRoute = typeof list;
export type GetOneRoute = typeof getOne;
export type CreateRoute = typeof create;
export type PatchRoute = typeof patch;
export type RemoveRoute = typeof remove;
