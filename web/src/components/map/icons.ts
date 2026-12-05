import L from 'leaflet';

/*
 * Inline SVG замість PNG Leaflet: стандартні шляхи до іконок ламаються у Vite-збірці.
 * Маркери різняться формою, а не лише кольором (WCAG).
 */
function icon(kind: string, shape: string, anchor: [number, number]) {
  return L.divIcon({
    className: `map-marker map-marker-${kind}`,
    html: `<svg viewBox="0 0 44 44" width="44" height="44" aria-hidden="true">${shape}</svg>`,
    iconSize: [44, 44],
    iconAnchor: anchor,
  });
}

/** «Виконавець»: кругла точка. */
export const executorIcon = icon(
  'executor',
  '<circle cx="22" cy="22" r="13" fill="#1d4ed8" stroke="#fff" stroke-width="4"/><circle cx="22" cy="22" r="4" fill="#fff"/>',
  [22, 22],
);

/** «Точка замовлення»: шпилька, вістрям у точку. */
export const orderPointIcon = icon(
  'order',
  '<path d="M22 42C22 42 8 27 8 17a14 14 0 1 1 28 0c0 10-14 25-14 25z" fill="#991b1b" stroke="#fff" stroke-width="3"/><circle cx="22" cy="17" r="5" fill="#fff"/>',
  [22, 42],
);

/** «Доступне замовлення»: квадрат зі знаком гривні. */
export const availableOrderIcon = icon(
  'available',
  '<rect x="8" y="8" width="28" height="28" rx="6" fill="#14532d" stroke="#fff" stroke-width="3"/><text x="22" y="29" text-anchor="middle" font-size="20" font-weight="700" fill="#fff">₴</text>',
  [22, 22],
);
