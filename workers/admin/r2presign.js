import { AwsV4Signer } from "aws4fetch";

// Presigned S3-compatible PUT URL for R2 (SigV4 in the query string), so the browser
// uploads straight to the bucket and big videos never pass through the Worker.
export async function presignPut({ accountId, accessKeyId, secretAccessKey, bucket, key, expires = 3600 }) {
  const url = new URL(`https://${accountId}.r2.cloudflarestorage.com/${bucket}/${key.split("/").map(encodeURIComponent).join("/")}`);
  url.searchParams.set("X-Amz-Expires", String(expires));
  const signer = new AwsV4Signer({
    url: url.href, method: "PUT", accessKeyId, secretAccessKey, service: "s3", region: "auto", signQuery: true,
  });
  const { url: signed } = await signer.sign();
  return signed.href;
}
