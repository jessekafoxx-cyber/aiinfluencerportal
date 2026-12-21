import { Storage, File } from "@google-cloud/storage";
import { Readable } from "stream";
import { randomUUID } from "crypto";
import {
  ObjectAclPolicy,
  ObjectPermission,
  canAccessObject,
  getObjectAclPolicy,
  setObjectAclPolicy,
} from "./objectAcl";

// ---------------------------------------------------------------------------
// Storage credentials.
//
// Replit: the local sidecar (127.0.0.1:1106) supplies credentials. Used only
// when no GCS_* credentials are configured.
// Anywhere else (Railway, etc.): plain Google Cloud Storage with a service
// account, configured through env vars:
//   GCS_BUCKET_NAME     bucket name
//   GCS_PROJECT_ID      Google Cloud project id
//   GCS_CLIENT_EMAIL    service account email
//   GCS_PRIVATE_KEY     service account private key (\n escapes are fine)
// ---------------------------------------------------------------------------
const REPLIT_SIDECAR_ENDPOINT = "http://127.0.0.1:1106";

const GCS_BUCKET_NAME = process.env.GCS_BUCKET_NAME?.trim() || "";
const GCS_CLIENT_EMAIL = process.env.GCS_CLIENT_EMAIL?.trim() || "";
const GCS_PRIVATE_KEY = (process.env.GCS_PRIVATE_KEY || "").replace(/\\n/g, "\n");
const USE_PLAIN_GCS = Boolean(GCS_CLIENT_EMAIL && GCS_PRIVATE_KEY);

// Default the path env vars the rest of the app reads from the bucket name, so
// a Railway deploy only needs GCS_BUCKET_NAME. Explicit values always win.
if (GCS_BUCKET_NAME) {
  process.env.DEFAULT_OBJECT_STORAGE_BUCKET_ID ||= GCS_BUCKET_NAME;
  process.env.PRIVATE_OBJECT_DIR ||= `/${GCS_BUCKET_NAME}/.private`;
  process.env.PUBLIC_OBJECT_SEARCH_PATHS ||= `/${GCS_BUCKET_NAME}/public`;
}

export const objectStorageClient = USE_PLAIN_GCS
  ? new Storage({
      projectId: process.env.GCS_PROJECT_ID,
      credentials: {
        client_email: GCS_CLIENT_EMAIL,
        private_key: GCS_PRIVATE_KEY,
      },
    })
  : new Storage({
      credentials: {
        audience: "replit",
        subject_token_type: "access_token",
        token_url: `${REPLIT_SIDECAR_ENDPOINT}/token`,
        type: "external_account",
        credential_source: {
          url: `${REPLIT_SIDECAR_ENDPOINT}/credential`,
          format: {
            type: "json",
            subject_token_field_name: "access_token",
          },
        },
        universe_domain: "googleapis.com",
      },
      projectId: "",
    });

export class ObjectNotFoundError extends Error {
  constructor() {
    super("Object not found");
    this.name = "ObjectNotFoundError";
    Object.setPrototypeOf(this, ObjectNotFoundError.prototype);
  }
}

export class ObjectStorageService {
  constructor() {}

  getPublicObjectSearchPaths(): Array<string> {
    const pathsStr = process.env.PUBLIC_OBJECT_SEARCH_PATHS || "";
    const paths = Array.from(
      new Set(
        pathsStr
          .split(",")
          .map((path) => path.trim())
          .filter((path) => path.length > 0)
      )
    );
    if (paths.length === 0) {
      throw new Error(
        "PUBLIC_OBJECT_SEARCH_PATHS not set. Create a bucket in 'Object Storage' " +
          "tool and set PUBLIC_OBJECT_SEARCH_PATHS env var (comma-separated paths)."
      );
    }
    return paths;
  }

  getPrivateObjectDir(): string {
    const dir = process.env.PRIVATE_OBJECT_DIR || "";
    if (!dir) {
      throw new Error(
        "PRIVATE_OBJECT_DIR not set. Create a bucket in 'Object Storage' " +
          "tool and set PRIVATE_OBJECT_DIR env var."
      );
    }
    return dir;
  }

  async searchPublicObject(filePath: string): Promise<File | null> {
    for (const searchPath of this.getPublicObjectSearchPaths()) {
      const fullPath = `${searchPath}/${filePath}`;

      const { bucketName, objectName } = parseObjectPath(fullPath);
      const bucket = objectStorageClient.bucket(bucketName);
      const file = bucket.file(objectName);

      const [exists] = await file.exists();
      if (exists) {
        return file;
      }
    }

    return null;
  }

  async downloadObject(file: File, cacheTtlSec: number = 3600): Promise<Response> {
    const [metadata] = await file.getMetadata();
    const aclPolicy = await getObjectAclPolicy(file);
    const isPublic = aclPolicy?.visibility === "public";

    const nodeStream = file.createReadStream();
    const webStream = Readable.toWeb(nodeStream) as ReadableStream;

    const headers: Record<string, string> = {
      "Content-Type": (metadata.contentType as string) || "application/octet-stream",
      "Cache-Control": `${isPublic ? "public" : "private"}, max-age=${cacheTtlSec}`,
    };
    if (metadata.size) {
      headers["Content-Length"] = String(metadata.size);
    }

    return new Response(webStream, { headers });
  }

  async getObjectEntityUploadURL(opts?: { userId?: string | number }): Promise<string> {
    const privateObjectDir = this.getPrivateObjectDir();
    if (!privateObjectDir) {
      throw new Error(
        "PRIVATE_OBJECT_DIR not set. Create a bucket in 'Object Storage' " +
          "tool and set PRIVATE_OBJECT_DIR env var."
      );
    }

    const objectId = randomUUID();
    const userSegment = opts?.userId !== undefined && opts?.userId !== null
      ? `users/${String(opts.userId).replace(/[^a-zA-Z0-9_-]/g, "_")}/`
      : "";
    const fullPath = `${privateObjectDir}/uploads/${userSegment}${objectId}`;

    const { bucketName, objectName } = parseObjectPath(fullPath);

    return signObjectURL({
      bucketName,
      objectName,
      method: "PUT",
      ttlSec: 900,
    });
  }

  async getObjectEntityFile(objectPath: string): Promise<File> {
    if (!objectPath.startsWith("/objects/")) {
      throw new ObjectNotFoundError();
    }

    const parts = objectPath.slice(1).split("/");
    if (parts.length < 2) {
      throw new ObjectNotFoundError();
    }

    const entityId = parts.slice(1).join("/");
    let entityDir = this.getPrivateObjectDir();
    if (!entityDir.endsWith("/")) {
      entityDir = `${entityDir}/`;
    }
    const objectEntityPath = `${entityDir}${entityId}`;
    const { bucketName, objectName } = parseObjectPath(objectEntityPath);
    const bucket = objectStorageClient.bucket(bucketName);
    const objectFile = bucket.file(objectName);
    const [exists] = await objectFile.exists();
    if (!exists) {
      throw new ObjectNotFoundError();
    }
    return objectFile;
  }

  normalizeObjectEntityPath(rawPath: string): string {
    if (!rawPath.startsWith("https://storage.googleapis.com/")) {
      return rawPath;
    }

    const url = new URL(rawPath);
    const rawObjectPath = url.pathname;

    let objectEntityDir = this.getPrivateObjectDir();
    if (!objectEntityDir.endsWith("/")) {
      objectEntityDir = `${objectEntityDir}/`;
    }

    if (!rawObjectPath.startsWith(objectEntityDir)) {
      return rawObjectPath;
    }

    const entityId = rawObjectPath.slice(objectEntityDir.length);
    return `/objects/${entityId}`;
  }

  async trySetObjectEntityAclPolicy(
    rawPath: string,
    aclPolicy: ObjectAclPolicy
  ): Promise<string> {
    const normalizedPath = this.normalizeObjectEntityPath(rawPath);
    if (!normalizedPath.startsWith("/")) {
      return normalizedPath;
    }

    const objectFile = await this.getObjectEntityFile(normalizedPath);
    await setObjectAclPolicy(objectFile, aclPolicy);
    return normalizedPath;
  }

  async getSignedReadUrl(objectPath: string, ttlSec: number = 3600): Promise<string> {
    let normalized = objectPath;
    if (normalized.startsWith("/objects/")) {
      const entityDir = this.getPrivateObjectDir();
      const entityId = normalized.slice("/objects/".length);
      normalized = `${entityDir}${entityDir.endsWith("/") ? "" : "/"}${entityId}`;
    }
    if (!normalized.startsWith("/")) {
      throw new Error(`Invalid object path for signed URL: ${objectPath}`);
    }
    const trimmed = normalized.slice(1);
    const slashIdx = trimmed.indexOf("/");
    if (slashIdx < 0) {
      throw new Error(`Invalid object path for signed URL: ${objectPath}`);
    }
    const bucketName = trimmed.slice(0, slashIdx);
    const objectName = trimmed.slice(slashIdx + 1);
    return signObjectURL({ bucketName, objectName, method: "GET", ttlSec });
  }

  async deleteObjectByPath(objectPath: string): Promise<boolean> {
    try {
      let normalized = objectPath;
      if (normalized.startsWith("/objects/")) {
        const entityDir = this.getPrivateObjectDir();
        const entityId = normalized.slice("/objects/".length);
        normalized = `${entityDir}${entityDir.endsWith("/") ? "" : "/"}${entityId}`;
      }
      if (!normalized.startsWith("/")) return false;
      const trimmed = normalized.slice(1);
      const slashIdx = trimmed.indexOf("/");
      if (slashIdx < 0) return false;
      const bucketName = trimmed.slice(0, slashIdx);
      const objectName = trimmed.slice(slashIdx + 1);
      const bucket = objectStorageClient.bucket(bucketName);
      const file = bucket.file(objectName);
      await file.delete({ ignoreNotFound: true });
      return true;
    } catch {
      return false;
    }
  }

  async canAccessObjectEntity({
    userId,
    objectFile,
    requestedPermission,
  }: {
    userId?: string;
    objectFile: File;
    requestedPermission?: ObjectPermission;
  }): Promise<boolean> {
    return canAccessObject({
      userId,
      objectFile,
      requestedPermission: requestedPermission ?? ObjectPermission.READ,
    });
  }
}

function parseObjectPath(path: string): {
  bucketName: string;
  objectName: string;
} {
  if (!path.startsWith("/")) {
    path = `/${path}`;
  }
  const pathParts = path.split("/");
  if (pathParts.length < 3) {
    throw new Error("Invalid path: must contain at least a bucket name");
  }

  const bucketName = pathParts[1];
  const objectName = pathParts.slice(2).join("/");

  return {
    bucketName,
    objectName,
  };
}

async function signObjectURL({
  bucketName,
  objectName,
  method,
  ttlSec,
}: {
  bucketName: string;
  objectName: string;
  method: "GET" | "PUT" | "DELETE" | "HEAD";
  ttlSec: number;
}): Promise<string> {
  if (USE_PLAIN_GCS) {
    // Direct V4 signing with the service account key. HEAD requests are
    // signed as GET (GCS V4 signatures are method-specific).
    const action =
      method === "PUT" ? "write" : method === "DELETE" ? "delete" : "read";
    const [url] = await objectStorageClient
      .bucket(bucketName)
      .file(objectName)
      .getSignedUrl({
        version: "v4",
        action,
        expires: Date.now() + ttlSec * 1000,
      });
    return url;
  }

  const request = {
    bucket_name: bucketName,
    object_name: objectName,
    method,
    expires_at: new Date(Date.now() + ttlSec * 1000).toISOString(),
  };
  const response = await fetch(
    `${REPLIT_SIDECAR_ENDPOINT}/object-storage/signed-object-url`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(30_000),
    }
  );
  if (!response.ok) {
    throw new Error(
      `Failed to sign object URL, errorcode: ${response.status}, ` +
        `set GCS_CLIENT_EMAIL/GCS_PRIVATE_KEY/GCS_BUCKET_NAME when not running on Replit`
    );
  }

  const { signed_url: signedURL } = (await response.json()) as { signed_url: string };
  return signedURL;
}
