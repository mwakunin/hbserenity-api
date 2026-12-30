import { createTenantRouter } from "@/lib/create-app";

import * as handlers from "./properties.handlers";
import * as routes from "./properties.routes";

const router = createTenantRouter()
  .openapi(routes.list, handlers.list)
  .openapi(routes.create, handlers.create)
  .openapi(routes.getOne, handlers.getOne)
  .openapi(routes.patch, handlers.patch)
  .openapi(routes.remove, handlers.remove);

export default router;
