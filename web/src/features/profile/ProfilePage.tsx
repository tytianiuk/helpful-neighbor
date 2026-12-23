import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { meApi } from '../../api/endpoints';
import type { Profile, ProfilePatch } from '../../api/types';
import { useAuth } from '../../auth/AuthProvider';
import { ConfirmDialog, ErrorBanner, Notice } from '../../components/ui';
import { queryKeys } from '../../lib/query-keys';
import { useQueue } from '../../offline/useQueue';
import { PhoneVerification } from './PhoneVerification';

const FIELDS = [
  { name: 'full_name', label: "Ім'я та прізвище", type: 'text', autoComplete: 'name', maxLength: 120 },
  { name: 'phone', label: 'Телефон (+380…)', type: 'tel', autoComplete: 'tel', maxLength: 16 },
  { name: 'home_address', label: 'Домашня адреса', type: 'text', autoComplete: 'street-address', maxLength: 255 },
] as const;

/** У PATCH потрапляють лише змінені непорожні поля: інакше зміна телефону скинула б can_execute. */
export function profilePatch(profile: Profile, form: Record<string, string>): ProfilePatch {
  const patch: ProfilePatch = {};
  for (const { name } of FIELDS) {
    const value = form[name]?.trim();
    if (value && value !== (profile[name] ?? '')) patch[name] = value;
  }
  return patch;
}

function ProfileForm({ profile }: { profile: Profile }) {
  const queryClient = useQueryClient();
  const [form, setForm] = useState<Record<string, string>>({});
  const values = { full_name: profile.full_name, phone: profile.phone ?? '', home_address: profile.home_address ?? '', ...form };
  const patch = profilePatch(profile, values);
  const save = useMutation({
    mutationFn: meApi.update,
    onSuccess: (updated) => {
      queryClient.setQueryData(queryKeys.me, updated);
      setForm({});
    },
  });

  function submit(event: FormEvent) {
    event.preventDefault();
    save.mutate(patch);
  }

  return (
    <form className="stack" onSubmit={submit}>
      {FIELDS.map(({ name, label, ...input }) => (
        <label key={name}>
          {label}
          <input {...input} value={values[name]} onChange={(e) => setForm({ ...form, [name]: e.target.value })} />
        </label>
      ))}
      {patch.phone && profile.phone_verified && <Notice>Після зміни номера його треба підтвердити заново.</Notice>}
      <ErrorBanner error={save.error} />
      <Notice>{save.isSuccess && !Object.keys(patch).length && 'Збережено'}</Notice>
      <button type="submit" className="button" disabled={!Object.keys(patch).length || save.isPending}>
        Зберегти
      </button>
    </form>
  );
}

const EXPORT_FILE_NAME = 'neighbor-helper-export.json';

/** Віддає JSON файлом через тимчасовий Blob URL: ні IndexedDB, ні localStorage (ADR_007). */
function saveJsonFile(data: unknown, fileName: string): void {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.append(link);
  link.click();
  link.remove();
  // Відкладено: частина браузерів читає URL уже після click()
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

function DataExportButton() {
  const download = useMutation({
    // Нічого не повертає, щоб розшифровані дані не осіли в кеші мутацій
    mutationFn: async () => saveJsonFile(await meApi.export(), EXPORT_FILE_NAME),
    gcTime: 0,
  });

  return (
    <>
      <ErrorBanner error={download.error} />
      <button type="button" className="button button-secondary" disabled={download.isPending} onClick={() => download.mutate()}>
        Завантажити мої дані (JSON)
      </button>
    </>
  );
}

export function ProfilePage() {
  const { profile, logout, forget } = useAuth();
  const queue = useQueue();
  const [dialog, setDialog] = useState<'logout' | 'delete' | null>(null);
  const remove = useMutation({ mutationFn: meApi.remove, onSuccess: forget });

  return (
    <section className="stack">
      <h1>Профіль</h1>
      {profile.isLoading && <p>Завантаження…</p>}
      <ErrorBanner error={profile.error} />
      {profile.data && (
        <>
          <ProfileForm profile={profile.data} />
          <PhoneVerification profile={profile.data} />
        </>
      )}

      <DataExportButton />
      <button
        type="button"
        className="button button-secondary"
        onClick={() => (queue.length ? setDialog('logout') : void logout())}
      >
        Вийти
      </button>
      <ErrorBanner error={remove.error} />
      <button type="button" className="button button-danger" disabled={remove.isPending} onClick={() => setDialog('delete')}>
        Видалити акаунт
      </button>

      {dialog === 'logout' && (
        <ConfirmDialog title="Вийти з акаунта?" confirmLabel="Вийти" danger onCancel={() => setDialog(null)} onConfirm={() => void logout()}>
          У черзі є невідправлені дії ({queue.length}). Після виходу їх буде втрачено.
        </ConfirmDialog>
      )}
      {dialog === 'delete' && (
        <ConfirmDialog
          title="Видалити акаунт?"
          confirmLabel="Видалити назавжди"
          danger
          onCancel={() => setDialog(null)}
          onConfirm={() => {
            setDialog(null);
            remove.mutate();
          }}
        >
          Ім'я, телефон і адреси буде видалено без можливості відновлення.
        </ConfirmDialog>
      )}
    </section>
  );
}
