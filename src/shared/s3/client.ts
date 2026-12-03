import { S3Client } from '@aws-sdk/client-s3';
import { env } from '../../config/env.js';

export const s3 = new S3Client({
  region: env.S3_REGION,
  endpoint: env.S3_ENDPOINT,
  forcePathStyle: env.S3_FORCE_PATH_STYLE, // true для LocalStack (path-style: http://localhost:9000/<bucket>/<key>)
  // Інакше SDK додає в Presigned PUT контрольну суму порожнього тіла, і завантаження з клієнта відхиляється
  requestChecksumCalculation: 'WHEN_REQUIRED',
  credentials: {
    accessKeyId: env.S3_ACCESS_KEY,
    secretAccessKey: env.S3_SECRET_KEY,
  },
});

export const S3_BUCKET: string = env.S3_BUCKET;

export function closeS3(): void {
  s3.destroy();
}
