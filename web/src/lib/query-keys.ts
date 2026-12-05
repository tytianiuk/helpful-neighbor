export const queryKeys = {
  me: ['me'] as const,
  orders: ['orders'] as const,
  orderList: (role: string, status: string) => ['orders', role, status] as const,
  order: (id: string) => ['order', id] as const,
  feed: ['feed'] as const,
  disputes: ['disputes'] as const,
  dispute: (id: string) => ['disputes', id] as const,
};
