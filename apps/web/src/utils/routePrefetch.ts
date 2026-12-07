// Route chunk & API data prefetch on sidebar hover + idle prewarming for instant section switching
import apiClient from '../services/apiClient';
import { queryClient } from '../queryClient';

const prefetchedChunks = new Set<string>();
const prewarmedHouseholds = new Set<string>();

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

function getThisMonthBounds(): { startDate: string; endDate: string } {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0);
  const end = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);
  return { startDate: start.toISOString(), endDate: end.toISOString() };
}

function loadChunkOnce(path: string): void {
  const loader = CHUNK_LOADERS[path];
  if (loader && !prefetchedChunks.has(path)) {
    prefetchedChunks.add(path);
    loader().catch(() => {
      prefetchedChunks.delete(path);
    });
  }
}

export function prefetchRoute(path: string, householdId?: string, userId?: string, role?: string): void {
  // 1. Preload lazy JS chunk once per session
  loadChunkOnce(path);

  // 2. Warm backend & React Query cache with EXACT queryKeys + shapes matching each page hook
  if (!householdId) return;

  const STALE_2M = 2 * 60_000;

  if (path === '/expenses') {
    const { startDate, endDate } = getThisMonthBounds();
    queryClient
      .prefetchQuery({
        queryKey: ['transactions', householdId, 'this-month', 'ALL', 'ALL', 'ALL', 'ALL', ''],
        queryFn: async () =>
          (await apiClient.get('/transactions', { params: { limit: 100, startDate, endDate } })).data,
        staleTime: STALE_2M,
      })
      .catch(() => {});
    queryClient
      .prefetchQuery({
        queryKey: ['transactionStats', householdId],
        queryFn: async () => (await apiClient.get('/transactions/stats')).data || null,
        staleTime: STALE_2M,
      })
      .catch(() => {});
  } else if (path === '/income') {
    queryClient
      .prefetchQuery({
        queryKey: ['incomes', householdId],
        queryFn: async () => {
          const res = await apiClient.get('/income');
          return Array.isArray(res.data) ? res.data : res.data?.incomes || [];
        },
        staleTime: STALE_2M,
      })
      .catch(() => {});
  } else if (path === '/bills') {
    queryClient
      .prefetchQuery({
        queryKey: ['bills', householdId],
        queryFn: async () => {
          const res = await apiClient.get('/bills');
          return Array.isArray(res.data) ? res.data : res.data?.bills || [];
        },
        staleTime: STALE_2M,
      })
      .catch(() => {});
  } else if (path === '/groceries') {
    queryClient
      .prefetchQuery({
        queryKey: ['groceries', householdId],
        queryFn: async () => {
          const res = await apiClient.get('/inventory');
          return Array.isArray(res.data) ? res.data : res.data?.items || [];
        },
        staleTime: STALE_2M,
      })
      .catch(() => {});
  } else if (path === '/tasks') {
    queryClient
      .prefetchQuery({
        queryKey: ['tasks', householdId],
        queryFn: async () => {
          const res = await apiClient.get('/tasks');
          if (Array.isArray(res.data)) return res.data;
          if (Array.isArray(res.data?.tasks)) return res.data.tasks;
          return [];
        },
        staleTime: STALE_2M,
      })
      .catch(() => {});
    queryClient
      .prefetchQuery({
        queryKey: ['tasksHouseholdMembers', householdId],
        queryFn: async () => {
          const res = await apiClient.get('/family/members');
          if (Array.isArray(res.data?.household?.members)) return res.data.household.members;
          if (Array.isArray(res.data?.members)) return res.data.members;
          if (Array.isArray(res.data)) return res.data;
          return [];
        },
        staleTime: STALE_2M,
      })
      .catch(() => {});
  } else if (path === '/family') {
    queryClient
      .prefetchQuery({
        queryKey: ['householdMembers', householdId],
        queryFn: async () => {
          const res = await apiClient.get('/family/members');
          return {
            household: res.data?.household,
            members: res.data?.household?.members || res.data?.members || [],
          };
        },
        staleTime: STALE_2M,
      })
      .catch(() => {});
    queryClient
      .prefetchQuery({
        queryKey: ['householdActivity', householdId],
        queryFn: async () => {
          const res = await apiClient.get('/family/activity');
          return Array.isArray(res.data?.activities) ? res.data.activities : [];
        },
        staleTime: STALE_2M,
      })
      .catch(() => {});
  } else if (path === '/analytics') {
    const canViewAnalytics = role === 'OWNER' || role === 'CO-OWNER' || role === 'ADMIN';
    if (canViewAnalytics) {
      queryClient
        .prefetchQuery({
          queryKey: ['analytics', householdId, 'month', undefined, undefined],
          queryFn: async () =>
            (await apiClient.get('/analytics/household', { params: { period: 'month' } })).data,
          staleTime: STALE_2M,
        })
        .catch(() => {});
    }
  } else if (path === '/' && userId) {
    queryClient
      .prefetchQuery({
        queryKey: ['dashboardSummary', householdId, userId, role],
        queryFn: async () => (await apiClient.get('/dashboard/summary')).data,
        staleTime: STALE_2M,
      })
      .catch(() => {});
  }
}

/**
 * Quietly preloads all primary sidebar JS chunks and warms key workspace caches
 * after initial Dashboard boot so clicking between sections feels instantaneous.
 */
export function prewarmPrimaryWorkspaces(householdId?: string, userId?: string, role?: string): void {
  if (!householdId) return;
  const key = `${householdId}:${userId || ''}`;
  if (prewarmedHouseholds.has(key)) return;
  prewarmedHouseholds.add(key);

  const runChunkPreload = () => {
    Object.keys(CHUNK_LOADERS).forEach((p) => loadChunkOnce(p));
  };

  // Phase 1 (~700ms after mount): download lazy JS chunks from CDN in idle time
  if (typeof window !== 'undefined' && 'requestIdleCallback' in window) {
    (window as any).requestIdleCallback(runChunkPreload, { timeout: 1500 });
  } else {
    setTimeout(runChunkPreload, 700);
  }

  // Phase 2 (~1.1s): stagger primary finance & household API caches without saturating Render
  setTimeout(() => {
    prefetchRoute('/expenses', householdId, userId, role);
    prefetchRoute('/bills', householdId, userId, role);
    prefetchRoute('/tasks', householdId, userId, role);
  }, 1100);

  // Phase 3 (~2.2s): warm family & analytics caches
  setTimeout(() => {
    prefetchRoute('/family', householdId, userId, role);
    prefetchRoute('/analytics', householdId, userId, role);
    prefetchRoute('/groceries', householdId, userId, role);
  }, 2200);
}
