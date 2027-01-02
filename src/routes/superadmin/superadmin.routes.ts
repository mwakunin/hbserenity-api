import { createRoute } from "@hono/zod-openapi";
import * as HttpStatusCodes from "stoker/http-status-codes";
import { jsonContent, jsonContentRequired } from "stoker/openapi/helpers";
import { createErrorSchema, createMessageObjectSchema, IdUUIDParamsSchema } from "stoker/openapi/schemas";

import { forbiddenSchema, notFoundSchema, unauthorizedSchema } from "@/lib/constants";
import { requireAuth, requireRole } from "@/middlewares/auth";

import {
  createHostSchema,
  grantAccessSchema,
  grantedAccessSchema,
  hostSchema,
  listHostsResponseSchema,
  setHostAddressSchema,
  setHostStatusSchema,
  setPaidUntilSchema,
} from "./superadmin.schemas";

/**
 * The operator's routes: adding hosts, moving them, suspending them, and
 * recording what they have paid.
 *
 * A separate part of the API, not a role inside a host. They never run
 * `withTenant`, so they use the owner connection and see every host, which is
 * why nothing else may.
 */
const tags = ["Operator"];
const operatorOnly = () => [requireAuth, requireRole("superadmin")];

const refusals = {
  [HttpStatusCodes.UNAUTHORIZED]: jsonContent(unauthorizedSchema, "Not signed in"),
  [HttpStatusCodes.FORBIDDEN]: jsonContent(forbiddenSchema, "Not an operator"),
};

export const list = createRoute({
  path: "/superadmin/hosts",
  method: "get",
  tags,
  summary: "Every host",
  middleware: operatorOnly(),
  responses: {
    [HttpStatusCodes.OK]: jsonContent(listHostsResponseSchema, "The hosts, by name"),
    ...refusals,
  },
});

export const create = createRoute({
  path: "/superadmin/hosts",
  method: "post",
  tags,
  summary: "Add a host",
  description:
    "Creates the host at their own address, with a starting list of amenities. "
    + "Nobody can manage it until somebody is given access.",
  middleware: operatorOnly(),
  request: {
    body: jsonContentRequired(createHostSchema, "The host"),
  },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(hostSchema, "The host"),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      createMessageObjectSchema("That address is already taken"),
      "Another host has or had that address",
    ),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(createHostSchema),
      "The validation error(s)",
    ),
    ...refusals,
  },
});

export const setStatus = createRoute({
  path: "/superadmin/hosts/{id}/status",
  method: "patch",
  tags,
  summary: "Activate or suspend a host",
  description:
    "Suspending takes the host's site down for guests and staff alike. Nothing "
    + "is deleted, and results of payments already under way are still recorded.",
  middleware: operatorOnly(),
  request: {
    params: IdUUIDParamsSchema,
    body: jsonContentRequired(setHostStatusSchema, "The new status"),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(hostSchema, "The host"),
    [HttpStatusCodes.NOT_FOUND]: jsonContent(notFoundSchema, "No such host"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(setHostStatusSchema).or(createErrorSchema(IdUUIDParamsSchema)),
      "The validation error(s)",
    ),
    ...refusals,
  },
});

export const setAddress = createRoute({
  path: "/superadmin/hosts/{id}/address",
  method: "patch",
  tags,
  summary: "Move a host to another address",
  description:
    "The old address keeps leading to the new one, and is never given to "
    + "another host. Everybody signed in there signs in again.",
  middleware: operatorOnly(),
  request: {
    params: IdUUIDParamsSchema,
    body: jsonContentRequired(setHostAddressSchema, "The new address"),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(hostSchema, "The host"),
    [HttpStatusCodes.NOT_FOUND]: jsonContent(notFoundSchema, "No such host"),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      createMessageObjectSchema("That address is already taken"),
      "Another host has or had that address",
    ),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(setHostAddressSchema).or(createErrorSchema(IdUUIDParamsSchema)),
      "The validation error(s)",
    ),
    ...refusals,
  },
});

export const setPaidUntil = createRoute({
  path: "/superadmin/hosts/{id}/paid-until",
  method: "patch",
  tags,
  summary: "Set the last day a host has paid for",
  description:
    "For what did not come through the app: cash, a longer trial, a favour. "
    + "Null means they are not charged at all.",
  middleware: operatorOnly(),
  request: {
    params: IdUUIDParamsSchema,
    body: jsonContentRequired(setPaidUntilSchema, "The date, or null"),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(hostSchema, "The host"),
    [HttpStatusCodes.NOT_FOUND]: jsonContent(notFoundSchema, "No such host"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(setPaidUntilSchema).or(createErrorSchema(IdUUIDParamsSchema)),
      "The validation error(s)",
    ),
    ...refusals,
  },
});

export const grantAccess = createRoute({
  path: "/superadmin/hosts/{id}/staff",
  method: "post",
  tags,
  summary: "Give somebody access to a host",
  description:
    "For a host's first admin, whom nobody at the host could add. After that "
    + "they add each other. The person must already have an account.",
  middleware: operatorOnly(),
  request: {
    params: IdUUIDParamsSchema,
    body: jsonContentRequired(grantAccessSchema, "Who"),
  },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(grantedAccessSchema, "Their access"),
    [HttpStatusCodes.NOT_FOUND]: jsonContent(notFoundSchema, "No such host"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(grantAccessSchema).or(createErrorSchema(IdUUIDParamsSchema)),
      "The validation error(s), or nobody has signed up with that address",
    ),
    ...refusals,
  },
});

export type ListRoute = typeof list;
export type CreateRoute = typeof create;
export type SetStatusRoute = typeof setStatus;
export type SetAddressRoute = typeof setAddress;
export type SetPaidUntilRoute = typeof setPaidUntil;
export type GrantAccessRoute = typeof grantAccess;
