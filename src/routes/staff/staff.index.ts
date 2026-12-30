import { createTenantRouter } from "@/lib/create-app";

import * as handlers from "./staff.handlers";
import * as routes from "./staff.routes";

const router = createTenantRouter()
  .openapi(routes.list, handlers.list)
  .openapi(routes.add, handlers.add)
  .openapi(routes.update, handlers.update);

export default router;
