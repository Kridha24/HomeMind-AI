// Route chunk & API data prefetch on sidebar hover for near-instant navigation
import apiClient from '../services/apiClient';
import { queryClient } from '../queryClient';

const prefetchedChunks = new Set<string>();

const CHUNK_LOADERS: Record<string, () => Promise<any>> = {
  '/expenses': () => import('../pages/Expenses'),
  '/income': () => import('../pages/Income'),
  '/bills': () => import('../pages/Bills'),
  '/groceries': () => import('../pages/Groceries'),
  '/tasks': () => import('../pages/Tasks'),
  '/family': () => import('../pages/FamilyWorkspace'),
  '/analytics': () => import('../pages/Analytics'),
  '/pantry-vision': () => import('../pages/PantryVision'),
  '/settings': () => import('../pages/Settings'),
};

export function prefetchRoute(path: string, householdId?: string, userId?: string, role?: string): void {
  // 1. Preload lazy JS chunk once per session
  const loader = CHUNK_LOADERS[path];
  if (loader && !prefetchedChunks.has(path)) {
    prefetchedChunks.add(path);
    loader().catch(() => {
      prefetchedChunks.delete(path);
    });
  }

  // 2. Warm backend & React Query cache quietly for primary workspaces
  if (!householdId) return;

  if (path === '/expenses') {
    queryClient.prefetchQuery({
      queryKey: ['expenses', householdId, userId, role],
      queryFn: async () => (await apiClient.get('/expenses')).data,
      staleTime: 60_000,
    }).catch(() => {});
  } else if (path === '/income') {
    queryClient.prefetchQuery({
      queryKey: ['incomes', householdId, userId, role],
      queryFn: async () => (await apiClient.get('/income')).data,
      staleTime: 60_000,
    }).catch(() => {});
  } else if (path === '/bills') {
    queryClient.prefetchQuery({
      queryKey: ['bills', householdId, userId, role],
      queryFn: async () => (await apiClient.get('/bills')).data,
      staleTime: 60_000,
    }).catch(() => {});
  } else if (path === '/groceries') {
    queryClient.prefetchQuery({
      queryKey: ['groceries', householdId],
      queryFn: async () => (await apiClient.get('/inventory')).data,
      staleTime: 60_000,
    }).catch(() => {});
  } else if (path === '/tasks') {
    queryClient.prefetchQuery({
      queryKey: ['tasks', householdId],
      queryFn: async () => (await apiClient.get('/tasks')).data,
      staleTime: 60_000,
    }).catch(() => {});
  }
}
