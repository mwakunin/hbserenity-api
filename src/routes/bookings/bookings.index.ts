import { createTenantRouter } from "@/lib/create-app";

import * as handlers from "./bookings.handlers";
import * as routes from "./bookings.routes";

const router = createTenantRouter()
  .openapi(routes.availability, handlers.availability)
  .openapi(routes.create, handlers.create)
  .openapi(routes.list, handlers.list)
  .openapi(routes.getOne, handlers.getOne)
  .openapi(routes.cancel, handlers.cancel)
  .openapi(routes.createBlackout, handlers.createBlackout)
  .openapi(routes.listBlackouts, handlers.listBlackouts)
  .openapi(routes.removeBlackout, handlers.removeBlackout);

export default router;
