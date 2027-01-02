import { and, asc, eq, ne } from "drizzle-orm";
import * as HttpStatusCodes from "stoker/http-status-codes";
import * as HttpStatusPhrases from "stoker/http-status-phrases";

import type { AppDb } from "@/db";
import type { HostRouteHandler, TenantRouteHandler } from "@/lib/types";

import { properties, propertyImages } from "@/db/schema";
import { isUniqueViolation } from "@/lib/db-errors";
import { requireStillAdmin } from "@/lib/host-admins";
import {
  deleteFile,
  getFile,
  imagekitEnabled,
  isInHostFolder,
  isInLogoFolder,
  isOwnCdnUrl,
  uploadAuth,
} from "@/lib/imagekit";

import type {
  AttachRoute,
  CreateUploadAuthRoute,
  ListForPropertyRoute,
  PatchRoute,
  RemoveRoute,
} from "./images.routes";

const NOT_CONFIGURED = {
  message: "Image hosting is not configured on this deployment",
} as const;

async function propertyExists(db: AppDb, id: string): Promise<boolean> {
  const [row] = await db.select({ id: properties.id })
    .from(properties)
    .where(eq(properties.id, id));

  return Boolean(row);
}

export const createUploadAuth: TenantRouteHandler<CreateUploadAuthRoute> = async (c) => {
  const { db, host } = c.var;
  const { id } = c.req.valid("param");
  const { fileName } = c.req.valid("json");

  if (!imagekitEnabled)
    return c.json(NOT_CONFIGURED, HttpStatusCodes.CONFLICT);

  // Checked before signing, so a signature is never handed out for a listing
  // that does not exist.
  if (!await propertyExists(db, id)) {
    return c.json(
      { message: HttpStatusPhrases.NOT_FOUND },
      HttpStatusCodes.NOT_FOUND,
    );
  }

  return c.json(
    uploadAuth({ hostId: host.id, folder: id, fileName }),
    HttpStatusCodes.OK,
  );
};

/** The 422 shape Zod produces, so a client sees one error format. */
function invalidUrl(
  c: Parameters<HostRouteHandler<AttachRoute>>[0],
  message: string,
  path = "url",
) {
  return c.json(
    {
      success: false,
      error: {
        issues: [{ code: "custom", path: [path], message }],
        name: "ZodError",
      },
    },
    HttpStatusCodes.UNPROCESSABLE_ENTITY,
  );
}

/** Path only: a query string or transformation is not a different file. */
function pathOf(url: string): string | null {
  try {
    return new URL(url).pathname;
  }
  catch {
    return null;
  }
}

export const attach: HostRouteHandler<AttachRoute> = async (c) => {
  const { asHost, host } = c.var;
  const { id } = c.req.valid("param");
  const { url, fileId, order, isCover } = c.req.valid("json");

  if (!imagekitEnabled)
    return c.json(NOT_CONFIGURED, HttpStatusCodes.CONFLICT);

  if (!await asHost(tx => propertyExists(tx, id))) {
    return c.json(
      { message: HttpStatusPhrases.NOT_FOUND },
      HttpStatusCodes.NOT_FOUND,
    );
  }

  // The client reports where the file landed. Unchecked, that lets a listing
  // be pointed at any host on the internet — including one that serves
  // something else later.
  if (!isOwnCdnUrl(url))
    return invalidUrl(c, "The url must point at this deployment's ImageKit endpoint");

  // Resolve the id with ImageKit rather than trusting that it belongs with the
  // url beside it. A mismatched pair stores one file's address against
  // another's handle, and deleting that record later would remove the
  // unrelated file while leaving the displayed one orphaned on the CDN.
  let remote;
  try {
    remote = await getFile(fileId);
  }
  catch (err) {
    c.var.logger.error({ err, fileId }, "Could not ask ImageKit about the uploaded file");

    return c.json(
      { message: "ImageKit could not be reached to verify the upload" },
      HttpStatusCodes.BAD_GATEWAY,
    );
  }

  if (!remote)
    return invalidUrl(c, "ImageKit has no file with that fileId", "fileId");

  // Defence in depth: what ImageKit reports gets stored and served, so it is
  // held to the same endpoint rule as what the client claimed.
  if (!isOwnCdnUrl(remote.url))
    return invalidUrl(c, "That file is not on this deployment's ImageKit endpoint", "fileId");

  // Every host's photos are in the one ImageKit account, and removing a photo
  // here deletes its file. So a file from outside this host's folder is
  // refused, or attaching somebody else's would be a way to destroy it. The
  // answer is the same as for an id that does not exist.
  //
  // Nor is this host's own logo a photo: replacing the logo deletes its file,
  // and would take it from the listing.
  if (!isInHostFolder(remote, host.id) || isInLogoFolder(remote, host.id))
    return invalidUrl(c, "ImageKit has no file with that fileId", "fileId");

  // Compared by path: ImageKit's own url is the authority, and a query string
  // or transformation on the submitted one is not a mismatch.
  if (pathOf(remote.url) !== pathOf(url))
    return invalidUrl(c, "The url does not belong to that fileId");

  try {
    const created = await asHost(async (tx) => {
      await requireStillAdmin(tx, host.id, c.var.user!.id);

      // One cover per property. Cleared first so the partial unique index sees
      // a single candidate; two concurrent requests still cannot both win,
      // which is what the index is for.
      if (isCover) {
        await tx.update(propertyImages)
          .set({ isCover: false })
          .where(eq(propertyImages.propertyId, id));
      }

      const [row] = await tx.insert(propertyImages).values({
        hostId: host.id,
        propertyId: id,
        // ImageKit's own url, so the stored address and the stored handle are
        // guaranteed to describe the same file.
        url: remote.url,
        fileId,
        order: order ?? 0,
        isCover: isCover ?? false,
      }).returning();

      return row;
    });

    return c.json(created, HttpStatusCodes.CREATED);
  }
  catch (err) {
    // property_images_file_id_idx: the same upload submitted twice is a
    // duplicate, not a second photo.
    if (isUniqueViolation(err)) {
      return c.json(
        { message: "That file is already attached to a listing" },
        HttpStatusCodes.CONFLICT,
      );
    }
    throw err;
  }
};

export const listForProperty: TenantRouteHandler<ListForPropertyRoute> = async (c) => {
  const { db } = c.var;
  const { id } = c.req.valid("param");

  if (!await propertyExists(db, id)) {
    return c.json(
      { message: HttpStatusPhrases.NOT_FOUND },
      HttpStatusCodes.NOT_FOUND,
    );
  }

  const data = await db.select()
    .from(propertyImages)
    .where(eq(propertyImages.propertyId, id))
    .orderBy(asc(propertyImages.order), asc(propertyImages.createdAt));

  return c.json({ data }, HttpStatusCodes.OK);
};

export const patch: TenantRouteHandler<PatchRoute> = async (c) => {
  const { db, host } = c.var;
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");

  await requireStillAdmin(db, host.id, c.var.user!.id);

  try {
    return await setImage(c, id, body);
  }
  catch (err) {
    // property_images_one_cover_idx, if two promotions interleave past the
    // clear-then-set above.
    if (isUniqueViolation(err)) {
      return c.json(
        { message: "Another photo was made the cover at the same time" },
        HttpStatusCodes.CONFLICT,
      );
    }
    throw err;
  }
};

async function setImage(
  c: Parameters<TenantRouteHandler<PatchRoute>>[0],
  id: string,
  body: { order?: number; isCover?: boolean },
) {
  const updated = await c.var.db.transaction(async (tx) => {
    const [existing] = await tx.select({ propertyId: propertyImages.propertyId })
      .from(propertyImages)
      .where(eq(propertyImages.id, id));

    if (!existing)
      return null;

    // Demote the current cover before promoting this one, or the partial
    // unique index rejects the update.
    if (body.isCover) {
      await tx.update(propertyImages)
        .set({ isCover: false })
        .where(and(
          eq(propertyImages.propertyId, existing.propertyId),
          ne(propertyImages.id, id),
        ));
    }

    const [row] = await tx.update(propertyImages)
      .set(body)
      .where(eq(propertyImages.id, id))
      .returning();

    return row ?? null;
  });

  if (!updated) {
    return c.json(
      { message: HttpStatusPhrases.NOT_FOUND },
      HttpStatusCodes.NOT_FOUND,
    );
  }

  return c.json(updated, HttpStatusCodes.OK);
};

export const remove: HostRouteHandler<RemoveRoute> = async (c) => {
  const { asHost, host } = c.var;
  const { id } = c.req.valid("param");

  const [image] = await asHost(async (tx) => {
    // Here and not with the record below: by then the file is gone for good.
    await requireStillAdmin(tx, host.id, c.var.user!.id);

    return tx.select().from(propertyImages).where(eq(propertyImages.id, id));
  });

  if (!image) {
    return c.json(
      { message: HttpStatusPhrases.NOT_FOUND },
      HttpStatusCodes.NOT_FOUND,
    );
  }

  // The CDN copy goes first. Dropping the row on a failed delete would leave a
  // file nothing references and no id to find it by — billed forever. A 404
  // from ImageKit counts as success, so a retry after a partial failure works.
  try {
    await deleteFile(image.fileId);
  }
  catch (err) {
    c.var.logger.error(
      { err, imageId: id, fileId: image.fileId },
      "ImageKit would not delete the file; keeping the record",
    );

    return c.json(
      { message: "The image could not be deleted from the CDN, so it was kept" },
      HttpStatusCodes.BAD_GATEWAY,
    );
  }

  await asHost(tx => tx.delete(propertyImages).where(eq(propertyImages.id, id)));

  return c.body(null, HttpStatusCodes.NO_CONTENT);
};
