import { useEffect, useState } from 'react';
import { ErrorBanner } from '../../components/ui';
import { prepareReportPhoto } from './image';

export function PhotoReport(props: { busy: boolean; onSubmit(photo: { buffer: ArrayBuffer; type: string }): void }) {
  const [photo, setPhoto] = useState<Blob | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    if (!photo) return setPreview(null);
    const url = URL.createObjectURL(photo);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [photo]);

  async function pick(file: File | undefined) {
    if (!file) return;
    setError(null);
    try {
      setPhoto(await prepareReportPhoto(file));
    } catch (err) {
      setPhoto(null);
      setError(err);
    }
  }

  return (
    <fieldset className="stack">
      <legend>Фотозвіт</legend>
      <label className="button button-secondary">
        Зробити фото
        <input className="visually-hidden" type="file" accept="image/*" capture="environment" onChange={(e) => void pick(e.target.files?.[0])} />
      </label>
      <label className="button button-secondary">
        Обрати з галереї
        <input className="visually-hidden" type="file" accept="image/*" onChange={(e) => void pick(e.target.files?.[0])} />
      </label>
      <ErrorBanner error={error} />
      {preview && <img className="photo" src={preview} alt="Обране фото для звіту" />}
      <button
        type="button"
        className="button"
        disabled={!photo || props.busy}
        onClick={() => void photo!.arrayBuffer().then((buffer) => props.onSubmit({ buffer, type: photo!.type }))}
      >
        {props.busy ? 'Відправляємо…' : 'Здати роботу'}
      </button>
    </fieldset>
  );
}
