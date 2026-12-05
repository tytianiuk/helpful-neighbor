import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { isRetryable, NetworkError } from './api/errors';
import { AuthProvider, useAuth } from './auth/AuthProvider';
import { LoginPage } from './auth/LoginPage';
import { Layout } from './components/Layout';
import { UpdatePrompt } from './components/UpdatePrompt';
import { CreateOrderPage } from './features/customer/CreateOrderPage';
import { CustomerOrderPage } from './features/customer/CustomerOrderPage';
import { MyOrdersPage } from './features/customer/MyOrdersPage';
import { ExecutorOrderPage } from './features/executor/ExecutorOrderPage';
import { ExecutorPage } from './features/executor/ExecutorPage';
import { PresenceProvider } from './features/executor/PresenceProvider';
import { DisputePage } from './features/moderator/DisputePage';
import { DisputesPage } from './features/moderator/DisputesPage';
import { ProfilePage } from './features/profile/ProfilePage';
import { RealtimeProvider } from './realtime/RealtimeProvider';

function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        // 'always': без мережі запит має впасти, щоб показати збережений стан
        networkMode: 'always',
        retry: (count, error) => count < 1 && isRetryable(error) && !(error instanceof NetworkError),
        staleTime: 5_000,
      },
      mutations: { networkMode: 'always' },
    },
  });
}

function AppRoutes() {
  const { user } = useAuth();
  if (!user) return <LoginPage />;

  return (
    <Routes>
      <Route element={<Layout />}>
        <Route path="/customer" element={<MyOrdersPage />} />
        <Route path="/customer/new" element={<CreateOrderPage />} />
        <Route path="/customer/orders/:id" element={<CustomerOrderPage />} />
        <Route path="/executor" element={<ExecutorPage />} />
        <Route path="/executor/orders/:id" element={<ExecutorOrderPage />} />
        <Route path="/profile" element={<ProfilePage />} />
        {user.is_moderator && (
          <>
            <Route path="/moderator" element={<DisputesPage />} />
            <Route path="/moderator/disputes/:id" element={<DisputePage />} />
          </>
        )}
        <Route path="*" element={<Navigate to="/customer" replace />} />
      </Route>
    </Routes>
  );
}

export function App() {
  const [queryClient] = useState(createQueryClient);
  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <AuthProvider>
          <RealtimeProvider>
            <PresenceProvider>
              <AppRoutes />
            </PresenceProvider>
          </RealtimeProvider>
        </AuthProvider>
      </BrowserRouter>
      <UpdatePrompt />
    </QueryClientProvider>
  );
}
