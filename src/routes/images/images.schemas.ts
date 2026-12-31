import { z } from "@hono/zod-openapi";
import { createSelectSchema } from "drizzle-zod";

import { propertyImages } from "@/db/schema";
import { toZodV4SchemaTyped } from "@/lib/zod-utils";

export const selectImageSchema = toZodV4SchemaTyped(
  createSelectSchema(propertyImages),
);

/** The name of the file about to be uploaded, which becomes part of its url. */
export const uploadAuthRequestSchema = z.object({
  fileName: z.string().trim().min(1).max(200).openapi({ example: "sitting-room.jpg" }),
});

/**
 * What the client needs to upload straight to ImageKit.
 *
 * It posts a form to `uploadUrl` holding every one of `fields` plus the file.
 * The token signs those fields, so changing one — the folder above all — or
 * adding another makes ImageKit refuse the upload.
 */
export const uploadAuthResponseSchema = z.object({
  uploadUrl: z.string().openapi({ example: "https://upload.imagekit.io/api/v2/files/upload" }),
  fields: z.object({
    fileName: z.string().openapi({ example: "sitting-room.jpg" }),
    folder: z.string().openapi({ example: "/hosts/2f1c…/9b7e…" }),
    useUniqueFileName: z.string().openapi({ example: "true" }),
    overwriteFile: z.string().openapi({ example: "false" }),
    token: z.string().openapi({ example: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9…" }),
  }),
  expire: z.number().int().openapi({ example: 1_775_000_000 }),
});

/**
 * Recording a file the client has already uploaded.
 *
 * `fileId` is required rather than derived from the URL: it is ImageKit's
 * handle for the file and the only way to delete it later. Without it a
 * removed image stays on the CDN forever, billed and unreferenced.
 */
export const attachImageSchema = z.object({
  url: z.url().openapi({ example: "https://ik.imagekit.io/hbserenity/diani-1.jpg" }),
  fileId: z.string().trim().min(1).max(128).openapi({ example: "6a1f...c92" }),
  order: z.number().int().nonnegative().optional().openapi({ example: 0 }),
  isCover: z.boolean().optional().openapi({ example: true }),
});

/** Reordering a gallery, or moving the cover to a different photo. */
export const patchImageSchema = z.object({
  order: z.number().int().nonnegative().optional(),
  isCover: z.boolean().optional(),
}).refine(
  body => body.order !== undefined || body.isCover !== undefined,
  { message: "Provide at least one of order or isCover" },
);

export const listImagesResponseSchema = z.object({
  data: z.array(selectImageSchema),
});
