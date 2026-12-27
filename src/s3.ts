import { DeleteObjectCommand, GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

export const RECORDINGS = process.env.RECORDINGS_BUCKET ?? "patchup-recordings";

const client = new S3Client({
  endpoint: process.env.S3_ENDPOINT,
  region: "us-east-1",
  forcePathStyle: true,
  // only add checksums when an operation needs one (SeaweedFS rejects the default presigned CRC32)
  requestChecksumCalculation: "WHEN_REQUIRED",
  responseChecksumValidation: "WHEN_REQUIRED",
  credentials: { accessKeyId: process.env.S3_ACCESS_KEY ?? "", secretAccessKey: process.env.S3_SECRET_KEY ?? "" },
});

// signed for the internal store host and returned as a same-origin path; Caddy proxies
// /patchup-recordings/* (GET only) and puts Host back. Short-lived and played inline, never as a download
export async function playUrl(key: string): Promise<string> {
  const url = await getSignedUrl(client, new GetObjectCommand({ Bucket: RECORDINGS, Key: key, ResponseContentDisposition: "inline", ResponseContentType: "audio/ogg" }), { expiresIn: 600 });
  const u = new URL(url);
  return `${u.pathname}${u.search}`;
}

export async function deleteObject(key: string): Promise<void> {
  await client.send(new DeleteObjectCommand({ Bucket: RECORDINGS, Key: key }));
}

export async function readObject(key: string): Promise<Uint8Array> {
  const res = await client.send(new GetObjectCommand({ Bucket: RECORDINGS, Key: key }));
  if (!res.Body) throw new Error(`recording ${key} has no body`);
  return await res.Body.transformToByteArray();
}
