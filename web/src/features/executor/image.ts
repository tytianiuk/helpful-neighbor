export const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
const MAX_SIDE = 1600;

/**
 * Перекодовує фото в JPEG до 5 МБ (ADR_005). Перекодування заодно прибирає EXIF,
 * зокрема GPS-координати.
 */
export async function prepareReportPhoto(file: Blob): Promise<Blob> {
  const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => {
    throw new Error('Не вдалося прочитати зображення');
  });
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();

  for (const quality of [0.85, 0.7, 0.5]) {
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
    if (blob && blob.size <= MAX_PHOTO_BYTES) return blob;
  }
  throw new Error('Фото завелике: не вдалося стиснути до 5 МБ');
}
