import { QueryClient } from '@tanstack/react-query';

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      staleTime: 60_000, // 60s — instant navigation between workspace tabs without redundant fetches
      gcTime: 10 * 60_000, // Keep warm cache for 10 minutes
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    },
  },
});
