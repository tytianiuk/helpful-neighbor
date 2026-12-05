import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { ordersApi } from '../../api/endpoints';
import { ApiError, errorMessage, isRetryable } from '../../api/errors';
import type { OrderCategory } from '../../api/types';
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

  const reward = parseHryvnia(price);
  const complete = [!!description.trim(), reward !== null, !!address.trim() && !!point, true];

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!complete[step]) return;
    if (step < 3) return setStep(step + 1);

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
          <label>
            Точна адреса
            <input maxLength={255} autoComplete="street-address" value={address} onChange={(e) => setAddress(e.target.value)} />
          </label>
          <p className="muted">Побачить лише виконавець, який прийме доручення.</p>
          <LocationPicker
            value={point}
            onSelect={setPoint}
            onGps={() => void currentPosition().then(setPoint, (err) => setError(errorMessage(err)))}
          />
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
      <div className="row">
        <button
          type="button"
          className="button button-secondary"
          onClick={() => (step ? setStep(step - 1) : navigate('/customer'))}
        >
          Назад
        </button>
        <button type="submit" className="button" disabled={!complete[step] || busy}>
          {step < 3 ? 'Далі' : busy ? 'Публікуємо…' : 'Опублікувати'}
        </button>
      </div>
    </form>
  );
}
