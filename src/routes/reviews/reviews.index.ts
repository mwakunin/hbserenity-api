import { createTenantRouter } from "@/lib/create-app";

import * as handlers from "./reviews.handlers";
import * as routes from "./reviews.routes";

const router = createTenantRouter()
  .openapi(routes.create, handlers.create)
  .openapi(routes.listForProperty, handlers.listForProperty);

export default router;
