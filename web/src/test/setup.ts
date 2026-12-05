import 'fake-indexeddb/auto';
import { vi } from 'vitest';

vi.mock('react-leaflet', () => import('./leaflet.mock'));
