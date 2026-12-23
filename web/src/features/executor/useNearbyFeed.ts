import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ordersApi } from '../../api/endpoints';
import { useNow } from '../../components/ui';
import type { Point } from '../../geo/presets';
import { queryKeys } from '../../lib/query-keys';

// Скасування і тайм-аут пошуку не мають подій (ADR_011), тому стрічка перечитується
const REFRESH_MS = 30_000;

/** Спільна для списку та мапи: однаковий ключ кешу, тож запит не дублюється. null — не шукати. */
export function useNearbyFeed(position: Point | null) {
  const now = useNow();
  // ~100 м: тремтіння GPS не повинно перезапитувати стрічку
  const lat = Number(position?.lat.toFixed(3));
  const lng = Number(position?.lng.toFixed(3));

  const feed = useQuery({
    queryKey: [...queryKeys.feed, lat, lng],
    queryFn: () => ordersApi.nearby(lat, lng),
    enabled: !!position,
    refetchInterval: REFRESH_MS,
    placeholderData: keepPreviousData,
  });

  const items = (position ? (feed.data?.items ?? []) : []).filter(
    (item) => !item.search_expires_at || Date.parse(item.search_expires_at) > now,
  );

  return { feed, items, now };
}
