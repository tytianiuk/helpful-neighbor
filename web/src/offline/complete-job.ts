import { ordersApi, uploadToStorage } from '../api/endpoints';
import { ApiError, RetryableError } from '../api/errors';
import type { QueuedMutation } from './db';

const MAX_REUPLOADS = 2;

/**
 * Фотозвіт: upload-url → PUT у S3 → complete.
 * Поки complete не відправлявся, після збою береться нове посилання. Після першої спроби complete
 * s3_key незмінний: той самий Idempotency-Key з іншими параметрами дав би 400, а після загубленої
 * відповіді сервер має повернути збережену (ADR_010).
 */
export async function runCompleteJob(item: QueuedMutation, save: () => Promise<void>): Promise<unknown> {
  if (!item.s3Key) {
    const photo = item.photo!;
    const target = await ordersApi.uploadUrl(item.orderId, photo.type);
    await uploadToStorage(target.upload_url, photo.buffer, photo.type);
    item.s3Key = target.s3_key;
    await save();
  }

  if (!item.completeAttempted) {
    item.completeAttempted = true;
    await save();
  }

  try {
    return await ordersApi.complete(item.orderId, item.s3Key, item.idempotencyKey);
  } catch (error) {
    // Файла в S3 немає — сервер нічого не зберіг, тож можна завантажити заново з тим самим ключем
    const missing = error instanceof ApiError && error.details.reason === 'FILE_NOT_FOUND';
    if (!missing || (item.reuploads ?? 0) >= MAX_REUPLOADS) throw error;
    item.reuploads = (item.reuploads ?? 0) + 1;
    item.s3Key = undefined;
    item.completeAttempted = false;
    await save();
    throw new RetryableError('Фото не знайдено у сховищі, завантажуємо повторно');
  }
}
