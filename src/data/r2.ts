import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";

export function r2Bucket(): string {
  return process.env.R2_BUCKET_NAME || "tradzy-data";
}

export function optionsPrefix(underlying: string): string {
  return `market_data/delta/options/${underlying.toUpperCase()}`;
}

function normalizeEndpoint(url?: string): string | undefined {
  if (!url) return undefined;
  let value = url.trim().replace(/\s+/g, "");
  if (value.endsWith("cloudflarestorage.co")) value += "m";
  return value || undefined;
}

export function getR2Client(): S3Client {
  const endpoint = normalizeEndpoint(process.env.R2_ENDPOINT_URL);
  const accessKeyId = process.env.R2_ACCESS_KEY_ID || process.env.R2_Access_Key_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY || process.env.R2_Secret_Access_Key;
  if (!endpoint || !accessKeyId || !secretAccessKey) {
    throw new Error("R2 credentials missing. Set R2_ENDPOINT_URL, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY.");
  }
  return new S3Client({
    region: "auto",
    endpoint,
    credentials: { accessKeyId, secretAccessKey },
    forcePathStyle: true,
  });
}

export async function r2PutFile(key: string, filePath: string, contentType = "application/octet-stream"): Promise<void> {
  const body = createReadStream(filePath);
  await getR2Client().send(new PutObjectCommand({
    Bucket: r2Bucket(),
    Key: key,
    Body: body,
    ContentType: contentType,
  }));
}

export async function r2PutBytes(key: string, body: Buffer | string, contentType: string): Promise<void> {
  await getR2Client().send(new PutObjectCommand({
    Bucket: r2Bucket(),
    Key: key,
    Body: body,
    ContentType: contentType,
  }));
}

export async function r2GetToFile(key: string, filePath: string): Promise<boolean> {
  try {
    const out = await getR2Client().send(new GetObjectCommand({ Bucket: r2Bucket(), Key: key }));
    if (!out.Body) return false;
    await mkdir(dirname(filePath), { recursive: true });
    await pipeline(Readable.fromWeb(out.Body.transformToWebStream() as never), createWriteStream(filePath));
    return true;
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    if (name === "NoSuchKey" || name === "NotFound") return false;
    throw error;
  }
}

export async function r2Head(key: string): Promise<number | undefined> {
  try {
    const head = await getR2Client().send(new HeadObjectCommand({ Bucket: r2Bucket(), Key: key }));
    return Number(head.ContentLength || 0);
  } catch {
    return undefined;
  }
}

export async function r2List(prefix: string): Promise<Array<{ key: string; size: number }>> {
  const client = getR2Client();
  const out: Array<{ key: string; size: number }> = [];
  let token: string | undefined;
  do {
    const page = await client.send(new ListObjectsV2Command({
      Bucket: r2Bucket(),
      Prefix: prefix,
      ContinuationToken: token,
    }));
    for (const item of page.Contents || []) {
      if (item.Key) out.push({ key: item.Key, size: Number(item.Size || 0) });
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return out;
}

export async function r2Delete(key: string): Promise<void> {
  await getR2Client().send(new DeleteObjectCommand({ Bucket: r2Bucket(), Key: key }));
}

export async function fileSize(path: string): Promise<number> {
  return (await stat(path)).size;
}
