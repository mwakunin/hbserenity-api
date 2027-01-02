import { createHostRouter, createTenantRouter } from "@/lib/create-app";

import * as handlers from "./host.handlers";
import * as routes from "./host.routes";

const router = createTenantRouter()
  .openapi(routes.getOne, handlers.getOne)
  .openapi(routes.patch, handlers.patch)
  .openapi(routes.myMembership, handlers.myMembership)
  .openapi(routes.getMpesa, handlers.getMpesa)
  .openapi(routes.createLogoUpload, handlers.createLogoUpload)
  .openapi(routes.getPlan, handlers.getPlan);

/** Behind `withHost`: a transaction per step (middlewares/tenant.ts). */
export const hostInSteps = createHostRouter()
  .openapi(routes.saveMpesa, handlers.saveMpesa)
  .openapi(routes.saveLogo, handlers.saveLogo)
  .openapi(routes.removeLogo, handlers.removeLogo)
  .openapi(routes.moveSite, handlers.moveSite)
  .openapi(routes.payPlan, handlers.payPlan);

export default router;
