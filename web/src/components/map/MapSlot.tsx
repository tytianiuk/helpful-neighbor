import { Component, Suspense, type ReactNode } from 'react';
import { Notice } from '../ui';

/** Чанк мапи міг не завантажитися (немає мережі, нова версія): решта сторінки має працювати. */
class MapErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return <Notice>Не вдалося завантажити мапу. Перевірте зв'язок і оновіть сторінку.</Notice>;
  }
}

/**
 * Обгортка для лінивих мап: Leaflet не потрапляє в головний бандл.
 * Тут не можна імпортувати leaflet, react-leaflet чи модулі, що їх тягнуть.
 */
export function MapSlot({ children }: { children: ReactNode }) {
  return (
    <MapErrorBoundary>
      <Suspense
        fallback={
          <div className="map map-placeholder muted" role="status">
            Завантаження мапи…
          </div>
        }
      >
        {children}
      </Suspense>
    </MapErrorBoundary>
  );
}
