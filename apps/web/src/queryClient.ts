import { QueryClient } from '@tanstack/react-query';

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      staleTime: 2 * 60_000, // 2m — instant navigation between workspace sections without redundant fetches
      gcTime: 15 * 60_000, // Keep warm cache for 15 minutes
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    },
  },
});
