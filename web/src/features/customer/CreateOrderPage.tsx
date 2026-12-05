import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { geoApi, meApi, ordersApi } from '../../api/endpoints';
import { ApiError, errorMessage, isRetryable } from '../../api/errors';
import type { OrderCategory, Profile } from '../../api/types';
import { LocationPicker } from '../../components/LocationPicker';
import { ErrorBanner } from '../../components/ui';
import { currentPosition, type Point } from '../../geo/presets';
import { checkout } from '../../lib/checkout';
import { CATEGORY_LABELS } from '../../lib/labels';
import { formatMoney, parseHryvnia } from '../../lib/money';
import { queryKeys } from '../../lib/query-keys';
import { uuidv4 } from '../../lib/uuid';

const STEPS = ['Завдання', 'Винагорода', 'Адреса', 'Перевірка'];

/** Чотири кроки (nfr.md §3). Не ставиться в офлайн-чергу: точна адреса — PII. */
export function CreateOrderPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [step, setStep] = useState(0);
  const [category, setCategory] = useState<OrderCategory>('DELIVERY');
  const [description, setDescription] = useState('');
  const [price, setPrice] = useState('');
  const [address, setAddress] = useState('');
  const [point, setPoint] = useState<Point | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Ключ живе, поки не змінився запит і сервер не дав остаточної відповіді
  const attempt = useRef<{ body: string; key: string } | null>(null);
  // Власна підписка на /me: свіжий прапорець при відкритті форми та надійний стан помилки
  const profile = useQuery({ queryKey: queryKeys.me, queryFn: meApi.get });
  const phoneVerified = profile.data?.phone_verified;
  const [locating, setLocating] = useState(false);
  // Номер останнього пошуку адреси: відповіді на попередні точки відкидаються
  const lookup = useRef(0);
  const autofilled = useRef('');

  const reward = parseHryvnia(price);
  const complete = [!!description.trim(), reward !== null, !!address.trim() && !!point, true];

  /** Адреса — лише підказка: власний текст користувача не затирається, збій форму не блокує. */
  async function selectPoint(next: Point) {
    setPoint(next);
    setError(null);
    const current = ++lookup.current;
    setLocating(true);
    const found = await geoApi.reverse(next.lat, next.lng).then(
      (result) => result.address,
      () => null,
    );
    if (current !== lookup.current) return;
    setLocating(false);
    if (!found) return;
    const previous = autofilled.current;
    autofilled.current = found;
    setAddress((typed) => (!typed.trim() || typed === previous ? found : typed));
  }

  function goToStep(next: number) {
    // Після виходу з кроку адреса не повинна змінитися «за спиною»
    lookup.current += 1;
    setLocating(false);
    setStep(next);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!complete[step]) return;
    if (step < 3) return goToStep(step + 1);
    if (phoneVerified !== true) return;

    const input = {
      category,
      description: description.trim(),
      reward_amount: reward!,
      exact_address: address.trim(),
      approx_lat: point!.lat,
      approx_lng: point!.lng,
    };
    const body = JSON.stringify(input);
    if (attempt.current?.body !== body) attempt.current = { body, key: uuidv4() };

    setBusy(true);
    setError(null);
    try {
      const order = await ordersApi.create(input, attempt.current.key);
      void queryClient.invalidateQueries({ queryKey: queryKeys.orders });
      // Холд на сторінці шлюзу; після оплати Checkout повертає на картку замовлення
      if (order.status === 'PENDING_PAYMENT' && checkout.redirect(order.payment?.checkout_url)) return;
      navigate(`/customer/orders/${order.id}`, { replace: true });
    } catch (err) {
      if (isRetryable(err)) {
        setError(`${errorMessage(err)}. Натисніть ще раз — дубліката не буде.`);
      } else {
        attempt.current = null;
        if (err instanceof ApiError && err.code === 'PHONE_NOT_VERIFIED') {
          // Профіль у кеші застарів (номер змінено деінде): показуємо те саме попередження
          queryClient.setQueryData<Profile>(queryKeys.me, (me) => me && { ...me, phone_verified: false });
          return;
        }
        setError(
          err instanceof ApiError && err.code === 'PAYMENT_HOLD_FAILED'
            ? 'Банк відхилив блокування коштів. Доручення не опубліковано.'
            : errorMessage(err),
        );
      }
    } finally {
      setBusy(false);
    }
  }

  if (phoneVerified === false) {
    return (
      <section className="stack">
        <h1>Нове доручення</h1>
        <div className="card" role="alert">
          <p>Щоб створити доручення, спочатку підтвердіть номер телефону в профілі, щоб виконавець міг зв'язатися з вами</p>
          <Link to="/profile" className="button">
            Перейти в «Профіль»
          </Link>
        </div>
      </section>
    );
  }

  return (
    <form className="stack" onSubmit={(event) => void submit(event)}>
      <h1>Нове доручення</h1>
      <p className="muted">
        Крок {step + 1} з 4 · {STEPS[step]}
      </p>

      {step === 0 && (
        <>
          <label>
            Категорія
            <select value={category} onChange={(e) => setCategory(e.target.value as OrderCategory)}>
              {Object.entries(CATEGORY_LABELS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label>
            Опис
            <textarea rows={4} maxLength={1000} value={description} onChange={(e) => setDescription(e.target.value)} />
          </label>
          <p className="muted">Не вказуйте тут адресу чи телефон: опис бачать усі виконавці поблизу.</p>
        </>
      )}
      {step === 1 && (
        <label>
          Винагорода, грн
          <input inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} placeholder="150" />
          {price && reward === null && <span className="text-error">Сума: додатне число, не більше двох знаків після коми</span>}
        </label>
      )}
      {step === 2 && (
        <>
          <LocationPicker
            value={point}
            onSelect={(next) => void selectPoint(next)}
            onGps={() => {
              setError(null);
              void currentPosition().then(selectPoint, (err) => setError(errorMessage(err)));
            }}
          />
          <label>
            Точна адреса
            <input maxLength={255} autoComplete="street-address" value={address} onChange={(e) => setAddress(e.target.value)} />
          </label>
          <p className="muted" aria-live="polite">
            {locating ? 'Шукаємо адресу…' : ''}
          </p>
          <p className="muted">
            Перевірте адресу й додайте під'їзд, поверх, квартиру чи орієнтир. Її побачить лише виконавець, який прийме
            доручення.
          </p>
        </>
      )}
      {step === 3 && (
        <dl className="card">
          <dt>Категорія</dt>
          <dd>{CATEGORY_LABELS[category]}</dd>
          <dt>Опис</dt>
          <dd>{description}</dd>
          <dt>Адреса</dt>
          <dd>{address}</dd>
          <dt>Буде заблоковано</dt>
          <dd className="price">{formatMoney(reward!)}</dd>
        </dl>
      )}

      <ErrorBanner error={error} />
      {step === 3 && phoneVerified === undefined && (
        <div className="stack" role="status">
          <p className="muted">
            {profile.isError ? 'Не вдалося перевірити, чи підтверджено телефон.' : 'Перевіряємо підтвердження телефону…'}
          </p>
          {profile.isError && (
            <button type="button" className="button button-secondary" onClick={() => void profile.refetch()}>
              Спробувати ще раз
            </button>
          )}
        </div>
      )}
      <div className="row">
        <button
          type="button"
          className="button button-secondary"
          onClick={() => (step ? goToStep(step - 1) : navigate('/customer'))}
        >
          Назад
        </button>
        <button type="submit" className="button" disabled={!complete[step] || busy || (step === 3 && phoneVerified !== true)}>
          {step < 3 ? 'Далі' : busy ? 'Публікуємо…' : 'Опублікувати'}
        </button>
      </div>
    </form>
  );
}
