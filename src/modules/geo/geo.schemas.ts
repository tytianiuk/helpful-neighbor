import { z } from 'zod';
import { latitude, longitude, queryNumber } from '../orders/orders.schemas.js';

export const reverseQuerySchema = z.object({ lat: queryNumber(latitude), lng: queryNumber(longitude) }).strict();

export type ReverseQuery = z.infer<typeof reverseQuerySchema>;
