import { createRoute } from "@hono/zod-openapi";
import * as HttpStatusCodes from "stoker/http-status-codes";
import { jsonContent, jsonContentRequired } from "stoker/openapi/helpers";
import { createErrorSchema, createMessageObjectSchema, IdUUIDParamsSchema } from "stoker/openapi/schemas";

import { forbiddenSchema, notFoundSchema, tooManyRequestsSchema, unauthorizedSchema } from "@/lib/constants";
import { requireAuth, requireMembershipRole } from "@/middlewares/auth";
import { rateLimits } from "@/middlewares/rate-limit";
import { withTenant } from "@/middlewares/tenant";

import { addStaffSchema, listStaffResponseSchema, staffMemberSchema, updateStaffSchema } from "./staff.schemas";

const tags = ["Staff"];

const adminOnly = () => [requireAuth, rateLimits.write(), withTenant, requireMembershipRole("admin")];

const refusals = {
  [HttpStatusCodes.UNAUTHORIZED]: jsonContent(unauthorizedSchema, "Not signed in"),
  [HttpStatusCodes.FORBIDDEN]: jsonContent(forbiddenSchema, "Not an admin of this host"),
  [HttpStatusCodes.TOO_MANY_REQUESTS]: jsonContent(tooManyRequestsSchema, "Rate limit exceeded"),
};

export const list = createRoute({
  path: "/staff",
  method: "get",
  tags,
  summary: "Who runs this host's business",
  description: "Admin only. Includes people whose access has been taken away.",
  middleware: adminOnly(),
  responses: {
    [HttpStatusCodes.OK]: jsonContent(listStaffResponseSchema, "The people"),
    ...refusals,
  },
});

export const add = createRoute({
  path: "/staff",
  method: "post",
  tags,
  summary: "Give somebody access",
  description:
    "Admin only. The person must already have an account. Giving access to "
    + "somebody who had it restores it.",
  middleware: adminOnly(),
  request: {
    body: jsonContentRequired(addStaffSchema, "Who"),
  },
  responses: {
    [HttpStatusCodes.CREATED]: jsonContent(staffMemberSchema, "The person, now with access"),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(addStaffSchema),
      "The validation error(s), or nobody has signed up with that address",
    ),
    ...refusals,
  },
});

export const update = createRoute({
  path: "/staff/{id}",
  method: "patch",
  tags,
  summary: "Take somebody's access away, or give it back",
  description: "Admin only. The last person with access cannot be removed.",
  middleware: adminOnly(),
  request: {
    params: IdUUIDParamsSchema,
    body: jsonContentRequired(updateStaffSchema, "Whether they have access"),
  },
  responses: {
    [HttpStatusCodes.OK]: jsonContent(staffMemberSchema, "The person"),
    [HttpStatusCodes.NOT_FOUND]: jsonContent(notFoundSchema, "No such person at this host"),
    [HttpStatusCodes.CONFLICT]: jsonContent(
      createMessageObjectSchema("This is the last person with access"),
      "They are the last admin",
    ),
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      createErrorSchema(updateStaffSchema).or(createErrorSchema(IdUUIDParamsSchema)),
      "The validation error(s)",
    ),
    ...refusals,
  },
});

export type ListRoute = typeof list;
export type AddRoute = typeof add;
export type UpdateRoute = typeof update;
