import { createHostRouter, createTenantRouter } from "@/lib/create-app";

import * as handlers from "./admin.handlers";
import * as routes from "./admin.routes";

const router = createTenantRouter()
  .openapi(routes.recordRefund, handlers.recordRefund)
  .openapi(routes.listRefunds, handlers.listRefunds)
  .openapi(routes.attention, handlers.attention);

/** Behind `withHost`: a transaction per step (middlewares/tenant.ts). */
export const adminInSteps = createHostRouter()
  .openapi(routes.reconcile, handlers.reconcile)
  .openapi(routes.listPayments, handlers.listPayments);

export default router;
