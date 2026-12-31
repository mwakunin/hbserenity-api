import { createHostRouter, createTenantRouter } from "@/lib/create-app";

import * as handlers from "./images.handlers";
import * as routes from "./images.routes";

const router = createTenantRouter()
  .openapi(routes.createUploadAuth, handlers.createUploadAuth)
  .openapi(routes.listForProperty, handlers.listForProperty)
  .openapi(routes.patch, handlers.patch);

/** Behind `withHost`: a transaction per step (middlewares/tenant.ts). */
export const imagesInSteps = createHostRouter()
  .openapi(routes.attach, handlers.attach)
  .openapi(routes.remove, handlers.remove);

export default router;
