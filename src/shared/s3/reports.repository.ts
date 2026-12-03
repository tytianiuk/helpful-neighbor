import { randomUUID } from 'node:crypto';
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { S3_BUCKET, s3 } from './client.js';

export const PRESIGNED_TTL_SECONDS = 300;
export const MAX_REPORT_BYTES = 5 * 1024 * 1024;
export const REPORT_CONTENT_TYPES = ['image/jpeg', 'image/webp'] as const;
export type ReportContentType = (typeof REPORT_CONTENT_TYPES)[number];

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

export interface ReportHead {
  size: number;
  contentType: string | undefined;
}

export class ReportsRepository {
  /** Шаблон ключа: reports/{order_id}/{uuid}.jpg */
  newKey(orderId: string): string {
    return `reports/${orderId}/${randomUUID()}.jpg`;
  }

  isKeyOfOrder(key: string, orderId: string): boolean {
    return new RegExp(`^reports/${orderId}/${UUID}\\.jpg$`).test(key);
  }

  presignPut(key: string, contentType: ReportContentType): Promise<string> {
    return getSignedUrl(s3, new PutObjectCommand({ Bucket: S3_BUCKET, Key: key, ContentType: contentType }), {
      expiresIn: PRESIGNED_TTL_SECONDS,
      signableHeaders: new Set(['content-type']),
    });
  }

  presignGet(key: string): Promise<string> {
    return getSignedUrl(s3, new GetObjectCommand({ Bucket: S3_BUCKET, Key: key }), {
      expiresIn: PRESIGNED_TTL_SECONDS,
    });
  }

  /** HeadObject; null, якщо об'єкта немає. Інші збої S3 прокидаються далі. */
  async head(key: string): Promise<ReportHead | null> {
    try {
      const result = await s3.send(new HeadObjectCommand({ Bucket: S3_BUCKET, Key: key }));
      return { size: result.ContentLength ?? 0, contentType: result.ContentType };
    } catch (err) {
      const error = err as { name?: string; $metadata?: { httpStatusCode?: number } };
      if (error.name === 'NotFound' || error.$metadata?.httpStatusCode === 404) {
        return null;
      }
      throw err;
    }
  }
}

export const reportsRepository = new ReportsRepository();
