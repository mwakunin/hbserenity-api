import type { AppOpenAPI } from "@/lib/types";

import configureOpenAPI from "@/lib/configure-open-api";
import createApp from "@/lib/create-app";
import admin, { adminInSteps } from "@/routes/admin/admin.index";
import amenities from "@/routes/amenities/amenities.index";
import bookings from "@/routes/bookings/bookings.index";
import health from "@/routes/health.route";
import host, { hostInSteps } from "@/routes/host/host.index";
import hosting from "@/routes/hosting/hosting.index";
import images, { imagesInSteps } from "@/routes/images/images.index";
import index from "@/routes/index.route";
import payments, { paymentCallback, paymentsInSteps } from "@/routes/payments/payments.index";
import properties from "@/routes/properties/properties.index";
import rates from "@/routes/rates/rates.index";
import reviews from "@/routes/reviews/reviews.index";
import staff from "@/routes/staff/staff.index";
import superadmin from "@/routes/superadmin/superadmin.index";

const app = createApp();

configureOpenAPI(app);

/** Routes that act for no host, or find one by other means than the address. */
const unscopedRoutes = [
  index,
  health,
  superadmin,
  hosting,
  paymentCallback,
] as const;

/** Routes that act for the host the request is addressed to. */
const hostRoutes = [
  host,
  hostInSteps,
  staff,
  properties,
  bookings,
  payments,
  paymentsInSteps,
  reviews,
  rates,
  images,
  imagesInSteps,
  amenities,
  admin,
  adminInSteps,
] as const;

/*
 * The cast is a limit of Hono's types: `app.route()` wants a sub-app whose
 * variables are no more than the parent's, and having more is the point of the
 * host's. Inside each router, and in `AppType`, the strict types still hold.
 */
[...unscopedRoutes, ...hostRoutes as unknown as readonly AppOpenAPI[]].forEach((route) => {
  app.route("/", route);
});

export type AppType = typeof unscopedRoutes[number] | typeof hostRoutes[number];

export default app;
