import { Buffer } from "node:buffer";
import { createHmac, randomBytes } from "node:crypto";

import env from "@/env";

/**
 * ImageKit, used for property photos and hosts' logos.
 *
 * Files are uploaded **by the client, straight to ImageKit** — this API only
 * signs the request and records the result. Proxying the bytes would mean
 * holding multi-megabyte uploads in the request path of an API whose other
 * endpoints are small and transactional, for no benefit: ImageKit is the one
 * storing the file either way.
 *
 * That means the upload token is a credential. It is admin-only, expires
 * quickly, and is good for one folder only — see `uploadAuth`.
 *
 * Every host's photos live in this one account, so ImageKit itself does not
 * keep them apart. Each host has a folder (`hostFolder`), and both ends of an
 * upload are held to it.
 */

const UPLOAD_AUTH_TTL_SECONDS = 5 * 60;
const API_BASE = "https://api.imagekit.io/v1";
const UPLOAD_URL = "https://upload.imagekit.io/api/v2/files/upload";

/** All three are required together, so one check covers the feature. */
export const imagekitEnabled = Boolean(
  env.IMAGEKIT_PUBLIC_KEY && env.IMAGEKIT_PRIVATE_KEY && env.IMAGEKIT_URL_ENDPOINT,
);

export class ImageKitError extends Error {
  constructor(message: string, readonly status?: number, readonly cause?: unknown) {
    super(message);
    this.name = "ImageKitError";
  }
}

function privateKey(): string {
  if (!env.IMAGEKIT_PRIVATE_KEY)
    throw new ImageKitError("ImageKit is not configured (IMAGEKIT_PRIVATE_KEY)");

  return env.IMAGEKIT_PRIVATE_KEY;
}

/** Where one host's photos are kept, as ImageKit reports it in `filePath`. */
export function hostFolder(hostId: string): string {
  return `/hosts/${hostId}`;
}

/** Whether a file ImageKit described is one of this host's own uploads. */
export function isInHostFolder(file: RemoteFile, hostId: string): boolean {
  return file.filePath.startsWith(`${hostFolder(hostId)}/`);
}

/** Where a host's logo goes. Never a listing's: those folders are uuids. */
export const LOGO_FOLDER = "site";

/** Whether a file was uploaded as this host's logo, and not as a photo of a home. */
export function isInLogoFolder(file: RemoteFile, hostId: string): boolean {
  return file.filePath.startsWith(`${hostFolder(hostId)}/${LOGO_FOLDER}/`);
}

/**
 * The characters ImageKit keeps in a file name. It would replace the rest with
 * `_` itself; doing it here means the name that was signed is the name used.
 */
function safeFileName(name: string): string {
  return name.replace(/[^\w.-]/g, "_").replace(/^\.+/, "") || "photo";
}

export interface UploadAuth {
  uploadUrl: string;
  /** Sent with the file exactly as given: ImageKit refuses any difference. */
  fields: {
    fileName: string;
    folder: string;
    useUniqueFileName: string;
    overwriteFile: string;
    token: string;
  };
  expire: number;
}

function base64url(value: object): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

/**
 * Credentials for one client-side upload, into one folder of one host: a
 * listing's, named by its id, or `LOGO_FOLDER`.
 *
 * This is ImageKit's **V2** upload, whose token is a JWT over every parameter
 * of the upload. The V1 signature covers only a random token and an expiry, so
 * whoever holds one picks the folder and the name — and with every host in the
 * same account, one host's admin could have replaced another host's photo by
 * uploading over its path. Here the folder, the unique name and the refusal to
 * overwrite are all part of what is signed.
 *
 * ImageKit takes each token once, and a token may hold nothing that is not also
 * a field of the upload. So what sets two apart goes in the name: phones call
 * every photo `image.jpg`, and two signed within a second were the same token.
 *
 * `exp` is deliberately short: a leaked token should stop working in minutes
 * rather than the hour ImageKit permits.
 */
export function uploadAuth(upload: {
  hostId: string;
  folder: string;
  fileName: string;
}): UploadAuth {
  if (!env.IMAGEKIT_PUBLIC_KEY)
    throw new ImageKitError("ImageKit is not configured");

  const parameters = {
    fileName: `${randomBytes(4).toString("hex")}-${safeFileName(upload.fileName)}`,
    folder: `${hostFolder(upload.hostId)}/${upload.folder}`,
    // Strings, not booleans: the token has to match the form fields.
    useUniqueFileName: "true",
    overwriteFile: "false",
  };

  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + UPLOAD_AUTH_TTL_SECONDS;

  const header = base64url({ alg: "HS256", typ: "JWT", kid: env.IMAGEKIT_PUBLIC_KEY });
  const payload = base64url({ ...parameters, iat, exp });
  const signature = createHmac("sha256", privateKey())
    .update(`${header}.${payload}`)
    .digest("base64url");

  return {
    uploadUrl: UPLOAD_URL,
    fields: { ...parameters, token: `${header}.${payload}.${signature}` },
    expire: exp,
  };
}

/**
 * Whether a URL actually points at this account's ImageKit endpoint.
 *
 * The client tells us where the file landed, and an unchecked value means the
 * listing can be pointed at any host on the internet — a tracking pixel, or
 * something that later serves different content. Constraining it to the
 * configured endpoint keeps a stored URL to something this account controls.
 */
export function isOwnCdnUrl(url: string): boolean {
  if (!env.IMAGEKIT_URL_ENDPOINT)
    return false;

  try {
    const endpoint = new URL(env.IMAGEKIT_URL_ENDPOINT);
    const candidate = new URL(url);

    // Host and path prefix both: an ImageKit endpoint includes the account's
    // id in its path, so the host alone does not identify it.
    //
    // The prefix has to end at a segment boundary. A bare startsWith on an
    // endpoint of `/account` also matches `/account-other/evil.jpg`, which is
    // a different account on the same host — so a foreign URL would pass the
    // ownership guard and be served as a listing photo.
    const endpointPath = endpoint.pathname.replace(/\/$/, "");

    return candidate.origin === endpoint.origin
      && (candidate.pathname === endpointPath
        || candidate.pathname.startsWith(`${endpointPath}/`));
  }
  catch {
    return false;
  }
}

function authHeader(): string {
  // ImageKit uses HTTP Basic with the private key as the username and an empty
  // password, so the colon is required.
  return `Basic ${Buffer.from(`${privateKey()}:`).toString("base64")}`;
}

export interface RemoteFile {
  fileId: string;
  url: string;
  filePath: string;
}

/**
 * Ask ImageKit what it holds under a file id.
 *
 * The client reports the id and the url separately, and nothing about the two
 * has to agree — a mismatched pair (easy enough for a gallery uploading
 * several files at once to produce) stores one file's address against another
 * file's handle. Deleting that record would then remove the unrelated file and
 * leave the displayed one orphaned on the CDN, billed and unreferenced.
 *
 * So the id is resolved here and the answer is what gets stored.
 *
 * @returns the file, or null if ImageKit has no such id.
 */
export async function getFile(fileId: string): Promise<RemoteFile | null> {
  const res = await fetch(`${API_BASE}/files/${encodeURIComponent(fileId)}/details`, {
    headers: { authorization: authHeader() },
    signal: AbortSignal.timeout(10_000),
  });

  if (res.status === 404)
    return null;

  if (!res.ok) {
    throw new ImageKitError(
      `ImageKit would not describe ${fileId}: ${res.status}`,
      res.status,
    );
  }

  const body = await res.json() as { fileId?: string; url?: string; filePath?: string };

  if (!body.url || !body.filePath) {
    throw new ImageKitError(
      `ImageKit described ${fileId} without a url`,
      res.status,
    );
  }

  return { fileId: body.fileId ?? fileId, url: body.url, filePath: body.filePath };
}

/**
 * Delete a stored file.
 *
 * A 404 counts as success: the goal is "this file is not on the CDN", and it
 * already isn't. Anything else throws, so the caller can decline to remove the
 * database row — dropping the row on a failed delete is what orphans a file
 * that nothing references and nobody will ever find again.
 */
export async function deleteFile(fileId: string): Promise<void> {
  const res = await fetch(`${API_BASE}/files/${encodeURIComponent(fileId)}`, {
    method: "DELETE",
    headers: { authorization: authHeader() },
    signal: AbortSignal.timeout(10_000),
  });

  if (res.ok || res.status === 404)
    return;

  throw new ImageKitError(
    `ImageKit refused to delete ${fileId}: ${res.status}`,
    res.status,
  );
}
