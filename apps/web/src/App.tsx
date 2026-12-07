import React, { useState, useEffect, useCallback, Suspense, lazy } from 'react';
import { BrowserRouter as Router, Routes, Route, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { App as CapApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { StatusBar, Style } from '@capacitor/status-bar';
import { SplashScreen } from '@capacitor/splash-screen';
import { Sidebar } from './components/layout/Sidebar';
import { Navbar } from './components/layout/Navbar';
import { MobileBottomDock } from './components/layout/MobileBottomDock';
import { CommandPalette } from './components/common/CommandPalette';
import { AIChatDrawer } from './components/common/AIChatDrawer';
import { DraggableFAB } from './components/common/DraggableFAB';
import { NotificationDrawer } from './components/common/NotificationDrawer';
import { RealtimeNotificationProvider, useRealtimeNotifications } from './contexts/RealtimeNotificationContext';

// Modals
import { AddExpenseModal } from './components/common/AddExpenseModal';
import { AddBillModal } from './components/common/AddBillModal';
import { AddGroceryModal } from './components/common/AddGroceryModal';
import { AddTaskModal } from './components/common/AddTaskModal';
import { AddApplianceModal } from './components/common/AddApplianceModal';
import { AddMedicineModal } from './components/common/AddMedicineModal';
import { PermissionsOnboardingModal } from './components/common/PermissionsOnboardingModal';

// Eager core pages (needed immediately on boot)
import { Dashboard } from './pages/Dashboard';
import { Login } from './pages/Auth/Login';

// Route-level code splitting (cuts initial 1.76MB monolith bundle dramatically)
const Income = lazy(() => import('./pages/Income').then((m) => ({ default: m.Income })));
const Expenses = lazy(() => import('./pages/Expenses').then((m) => ({ default: m.Expenses })));
const Bills = lazy(() => import('./pages/Bills').then((m) => ({ default: m.Bills })));
const Inventory = lazy(() => import('./pages/Inventory').then((m) => ({ default: m.Inventory })));
const Groceries = lazy(() => import('./pages/Groceries').then((m) => ({ default: m.Groceries })));
const PantryVision = lazy(() => import('./pages/PantryVision').then((m) => ({ default: m.PantryVision })));
const Appliances = lazy(() => import('./pages/Appliances').then((m) => ({ default: m.Appliances })));
const Medicines = lazy(() => import('./pages/Medicines').then((m) => ({ default: m.Medicines })));
const Tasks = lazy(() => import('./pages/Tasks').then((m) => ({ default: m.Tasks })));
const FamilyWorkspace = lazy(() => import('./pages/FamilyWorkspace').then((m) => ({ default: m.FamilyWorkspace })));
const Analytics = lazy(() => import('./pages/Analytics').then((m) => ({ default: m.Analytics })));
const Reports = lazy(() => import('./pages/Reports').then((m) => ({ default: m.Reports })));
const Settings = lazy(() => import('./pages/Settings').then((m) => ({ default: m.Settings })));
const UserManual = lazy(() => import('./pages/UserManual').then((m) => ({ default: m.UserManual })));
const PrivacyPolicy = lazy(() => import('./pages/PrivacyPolicy').then((m) => ({ default: m.PrivacyPolicy })));
const TermsOfService = lazy(() => import('./pages/TermsOfService').then((m) => ({ default: m.TermsOfService })));

const RouteFallback: React.FC = () => (
  <div className="min-h-[55vh] flex items-center justify-center">
    <div className="w-7 h-7 border-2 border-blue-500 border-t-transparent rounded-full animate-spin" />
  </div>
);
import { useAuthStore } from './stores/useAuthStore';
import { useSettingStore } from './stores/useSettingStore';
import { useCallStore } from './stores/useCallStore';
import { FamilyCallModal } from './components/family/FamilyCallModal';
import { socketService } from './services/socketService';
import { SmsSyncManager } from './services/sms/smsSyncManager';
import { nativePushService } from './services/nativePushService';
import apiClient from './services/apiClient';
import { prewarmPrimaryWorkspaces } from './utils/routePrefetch';

// ─── Protected Route ─────────────────────────────────────────────────────────
const ProtectedRoute: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { authStatus, isAuthenticated } = useAuthStore();
  const location = useLocation();

  if (authStatus === 'AUTH_LOADING') {
    return (
      <div className="min-h-[100dvh] flex flex-col items-center justify-center bg-background gap-3">
        <div className="w-9 h-9 border-2 border-blue-500 border-t-transparent rounded-full animate-spin" />
        <p className="text-xs text-muted font-medium tracking-wide">Securing session…</p>
      </div>
    );
  }

  if (authStatus === 'UNAUTHENTICATED' || !isAuthenticated) {
    const currentPath = location.pathname + location.search;
    const isSafe = currentPath.startsWith('/') && !currentPath.startsWith('//') && !currentPath.includes(':') && currentPath !== '/login';
    const redirectParam = isSafe ? `?redirect=${encodeURIComponent(currentPath)}` : '';
    return <Navigate to={`/login${redirectParam}`} replace />;
  }

  return <>{children}</>;
};

// ─── App Shell ───────────────────────────────────────────────────────────────
function AppShell() {
  const [isAIChatOpen, setIsAIChatOpen] = useState(false);
  const [isNotificationsOpen, setIsNotificationsOpen] = useState(false);
  const [isMobileSidebarOpen, setIsMobileSidebarOpen] = useState(false);
  const [isCommandPaletteOpen, setIsCommandPaletteOpen] = useState(false);
  const [isFABVisible, setIsFABVisible] = useState(true);

  // Global Quick Action Modals
  const [isExpenseModalOpen, setIsExpenseModalOpen] = useState(false);
  const [isBillModalOpen, setIsBillModalOpen] = useState(false);
  const [isGroceryModalOpen, setIsGroceryModalOpen] = useState(false);
  const [isTaskModalOpen, setIsTaskModalOpen] = useState(false);
  const [isApplianceModalOpen, setIsApplianceModalOpen] = useState(false);
  const [isMedicineModalOpen, setIsMedicineModalOpen] = useState(false);
  const [isPermissionsModalOpen, setIsPermissionsModalOpen] = useState(() => {
    // Android/iOS native permissions only; never show on desktop browser
    if (!Capacitor.isNativePlatform()) return false;
    return localStorage.getItem('homemind_permissions_prompted') !== 'true';
  });

  const location = useLocation();
  const navigate = useNavigate();

  const { fetchSettings, theme, sidebarCollapsed } = useSettingStore();
  const { isAuthenticated, household, user } = useAuthStore();
  const { totalUnread } = useRealtimeNotifications();

  // Global WebRTC Call Manager & Incoming Listener
  const {
    isOpen: isCallOpen,
    targetUser: callTargetUser,
    callType,
    isIncoming: isIncomingCall,
    incomingSignal,
    callId: activeCallId,
    receiveCall,
    closeCall,
  } = useCallStore();

  useEffect(() => {
    if (!isAuthenticated) return;
    const socket = socketService.getSocket();
    if (!socket) return;

    const handleIncomingCall = (data: any) => {
      console.log('[App] Incoming call received:', data);
      receiveCall(data);
    };

    socket.on('webrtc_incoming_call', handleIncomingCall);
    return () => {
      socket.off('webrtc_incoming_call', handleIncomingCall);
    };
  }, [receiveCall, isAuthenticated]);

  useEffect(() => {
    if (isAuthenticated) {
      fetchSettings();
      socketService.connect();

      if (Capacitor.isNativePlatform()) {
        SmsSyncManager.initRealtimeListener();
        SmsSyncManager.drainNativeQueue().catch(() => {});
        nativePushService.init().catch(() => {});
      }
    }
  }, [isAuthenticated]);

  useEffect(() => {
    if (isAuthenticated && household?.id) {
      prewarmPrimaryWorkspaces(household.id, user?.id, user?.role);
    }
  }, [isAuthenticated, household?.id, user?.id, user?.role]);

  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    const handleResume = () => {
      SmsSyncManager.drainNativeQueue().catch(() => {});
    };
    window.addEventListener('focus', handleResume);
    return () => window.removeEventListener('focus', handleResume);
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');

    const applyTheme = () => {
      let isDark = false;
      if (theme === 'dark' || theme === 'glass') {
        isDark = true;
      } else if (theme === 'light') {
        isDark = false;
      } else if (theme === 'system') {
        isDark = mediaQuery.matches;
      }

      if (isDark) {
        root.classList.add('dark');
        root.style.colorScheme = 'dark';
      } else {
        root.classList.remove('dark');
        root.style.colorScheme = 'light';
      }
    };

    applyTheme();

    const handler = (e: MediaQueryListEvent) => {
      if (theme === 'system') {
        if (e.matches) {
          root.classList.add('dark');
          root.style.colorScheme = 'dark';
        } else {
          root.classList.remove('dark');
          root.style.colorScheme = 'light';
        }
      }
    };

    mediaQuery.addEventListener('change', handler);

    if (localStorage.getItem('hm_reducedMotion') === 'true') {
      root.classList.add('reduce-motion');
    } else {
      root.classList.remove('reduce-motion');
    }

    if (localStorage.getItem('hm_compactMode') === 'true') {
      root.classList.add('compact-mode');
    } else {
      root.classList.remove('compact-mode');
    }

    const handleOpenNotifications = () => setIsNotificationsOpen(true);
    const handleToggleMobileSidebar = () => setIsMobileSidebarOpen((p) => !p);
    const handleOpenMobileSidebar = () => setIsMobileSidebarOpen(true);

    window.addEventListener('open_notifications', handleOpenNotifications);
    window.addEventListener('toggle_mobile_sidebar', handleToggleMobileSidebar);
    window.addEventListener('open_mobile_sidebar', handleOpenMobileSidebar);

    return () => {
      mediaQuery.removeEventListener('change', handler);
      window.removeEventListener('open_notifications', handleOpenNotifications);
      window.removeEventListener('toggle_mobile_sidebar', handleToggleMobileSidebar);
      window.removeEventListener('open_mobile_sidebar', handleOpenMobileSidebar);
    };
  }, [theme]);

  // Global Keyboard Listener for Cmd+K / Ctrl+K
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
        e.preventDefault();
        setIsCommandPaletteOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // Android Native Back Navigation: dismiss modals/drawers first, then history back, then exit
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;

    const backListenerPromise = CapApp.addListener('backButton', () => {
      // 1. Close overlay drawers & command palette
      if (isCommandPaletteOpen) {
        setIsCommandPaletteOpen(false);
        return;
      }
      if (isAIChatOpen) {
        setIsAIChatOpen(false);
        return;
      }
      if (isNotificationsOpen) {
        setIsNotificationsOpen(false);
        return;
      }
      if (isMobileSidebarOpen) {
        setIsMobileSidebarOpen(false);
        return;
      }

      // 2. Close quick action modals
      if (isExpenseModalOpen) {
        setIsExpenseModalOpen(false);
        return;
      }
      if (isBillModalOpen) {
        setIsBillModalOpen(false);
        return;
      }
      if (isGroceryModalOpen) {
        setIsGroceryModalOpen(false);
        return;
      }
      if (isTaskModalOpen) {
        setIsTaskModalOpen(false);
        return;
      }
      if (isApplianceModalOpen) {
        setIsApplianceModalOpen(false);
        return;
      }
      if (isMedicineModalOpen) {
        setIsMedicineModalOpen(false);
        return;
      }

      // 3. React Router navigation
      if (location.pathname !== '/' && location.pathname !== '/login') {
        navigate(-1);
      } else {
        CapApp.exitApp();
      }
    });

    return () => {
      backListenerPromise.then((handle) => handle.remove()).catch(() => {});
    };
  }, [
    isCommandPaletteOpen,
    isAIChatOpen,
    isNotificationsOpen,
    isMobileSidebarOpen,
    isExpenseModalOpen,
    isBillModalOpen,
    isGroceryModalOpen,
    isTaskModalOpen,
    isApplianceModalOpen,
    isMedicineModalOpen,
    location.pathname,
    navigate,
  ]);

  const themeClass =
    theme === 'glass'
      ? 'min-h-[100dvh] bg-background text-primary flex bg-gradient-to-br from-slate-950 via-slate-900 to-indigo-950'
      : 'min-h-[100dvh] bg-background text-primary flex';

  // Route-aware module atmosphere (purely visual)
  const p = location.pathname;
  const ambientClass = p === '/'
    ? 'amb-dashboard'
    : p.startsWith('/expenses') || p.startsWith('/transactions')
    ? 'amb-finance'
    : p.startsWith('/income')
    ? 'amb-income'
    : p.startsWith('/bills')
    ? 'amb-bills'
    : p.startsWith('/groceries') || p.startsWith('/inventory')
    ? 'amb-groceries'
    : p.startsWith('/tasks')
    ? 'amb-tasks'
    : p.startsWith('/family')
    ? 'amb-family'
    : p.startsWith('/analytics') || p.startsWith('/reports')
    ? 'amb-analytics'
    : p.startsWith('/pantry-vision')
    ? 'amb-vision'
    : p.startsWith('/appliances') || p.startsWith('/medicines')
    ? 'amb-home'
    : 'amb-settings';

  return (
    <div className={`${themeClass} relative isolate`}>
      <div aria-hidden="true" className={`hm-ambient ${ambientClass}`} />
      <Sidebar
        isOpen={isMobileSidebarOpen}
        onClose={() => setIsMobileSidebarOpen(false)}
        unreadCount={totalUnread}
      />

      <div className="flex-1 flex flex-col min-w-0">
        <Navbar
          onOpenAIChat={() => setIsAIChatOpen(true)}
          onOpenNotifications={() => setIsNotificationsOpen(true)}
          onToggleMobileSidebar={() => setIsMobileSidebarOpen((p) => !p)}
          onOpenSearch={() => setIsCommandPaletteOpen(true)}
          unreadCount={totalUnread}
        />


        {/* Main content: offset for 72px default / 220px expanded sidebar on desktop */}
        <main
          className={`flex-1 ${
            p === '/' ? 'p-0 md:p-6 sm:p-4' : 'p-2 sm:p-4 md:p-6'
          } overflow-y-auto ${
            sidebarCollapsed ? 'lg:ml-[72px]' : 'lg:ml-[220px]'
          } ml-0 transition-all duration-200 ${
            p === '/'
              ? 'pb-[calc(4.25rem+env(safe-area-inset-bottom,0px))] md:pb-8'
              : 'pb-[calc(4.75rem+env(safe-area-inset-bottom,0px))] lg:pb-8'
          }`}
        >
          <Suspense fallback={<RouteFallback />}>
            <Routes>
              <Route path="/" element={<Dashboard />} />
              <Route path="/income" element={<Income />} />
              <Route path="/finance" element={<Navigate to="/income" replace />} />
              <Route path="/expenses" element={<Expenses />} />
              <Route path="/transactions" element={<Expenses />} />
              <Route path="/bills" element={<Bills />} />
              <Route path="/groceries" element={<Groceries />} />
              <Route path="/inventory" element={<Inventory />} />
              <Route path="/pantry-vision" element={<PantryVision />} />
              <Route path="/appliances" element={<Appliances />} />
              <Route path="/medicines" element={<Medicines />} />
              <Route path="/tasks" element={<Tasks />} />
              <Route path="/family" element={<FamilyWorkspace />} />
              <Route path="/sustainability" element={<Navigate to="/" replace />} />
              <Route path="/analytics" element={<Analytics />} />
              <Route path="/reports" element={<Reports />} />
              <Route path="/profile" element={<Navigate to="/settings?tab=profile" replace />} />
              <Route path="/settings" element={<Settings />} />
              <Route path="/manual" element={<UserManual />} />
              <Route path="/privacy" element={<PrivacyPolicy />} />
              <Route path="/terms" element={<TermsOfService />} />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </Suspense>
        </main>
      </div>

      {/* AI FAB */}
      {isFABVisible && (
        <div className="hidden lg:block">
          <DraggableFAB onClick={() => setIsAIChatOpen(true)} onDismiss={() => setIsFABVisible(false)} />
        </div>
      )}

      {/* Mobile Bottom Dock */}
      <MobileBottomDock
        onOpenExpenseModal={() => setIsExpenseModalOpen(true)}
        onOpenBillModal={() => setIsBillModalOpen(true)}
        onOpenGroceryModal={() => setIsGroceryModalOpen(true)}
        onOpenTaskModal={() => setIsTaskModalOpen(true)}
        onOpenAIChat={() => setIsAIChatOpen(true)}
      />

      {/* Cmd + K Command Palette */}
      <CommandPalette
        isOpen={isCommandPaletteOpen}
        onClose={() => setIsCommandPaletteOpen(false)}
        onOpenExpenseModal={() => setIsExpenseModalOpen(true)}
        onOpenBillModal={() => setIsBillModalOpen(true)}
        onOpenGroceryModal={() => setIsGroceryModalOpen(true)}
        onOpenTaskModal={() => setIsTaskModalOpen(true)}
        onOpenApplianceModal={() => setIsApplianceModalOpen(true)}
        onOpenMedicineModal={() => setIsMedicineModalOpen(true)}
        onOpenAIChat={() => setIsAIChatOpen(true)}
        onOpenNotifications={() => setIsNotificationsOpen(true)}
      />

      {/* Global Modals & Drawers — mounted only when opened to avoid background hook overhead */}
      {isExpenseModalOpen && (
        <AddExpenseModal isOpen={isExpenseModalOpen} onClose={() => setIsExpenseModalOpen(false)} />
      )}
      {isBillModalOpen && (
        <AddBillModal isOpen={isBillModalOpen} onClose={() => setIsBillModalOpen(false)} />
      )}
      {isGroceryModalOpen && (
        <AddGroceryModal isOpen={isGroceryModalOpen} onClose={() => setIsGroceryModalOpen(false)} />
      )}
      {isTaskModalOpen && (
        <AddTaskModal isOpen={isTaskModalOpen} onClose={() => setIsTaskModalOpen(false)} />
      )}
      {isApplianceModalOpen && (
        <AddApplianceModal isOpen={isApplianceModalOpen} onClose={() => setIsApplianceModalOpen(false)} />
      )}
      {isMedicineModalOpen && (
        <AddMedicineModal isOpen={isMedicineModalOpen} onClose={() => setIsMedicineModalOpen(false)} />
      )}
      {isPermissionsModalOpen && (
        <PermissionsOnboardingModal isOpen={isPermissionsModalOpen} onClose={() => setIsPermissionsModalOpen(false)} />
      )}

      {isAIChatOpen && (
        <AIChatDrawer isOpen={isAIChatOpen} onClose={() => setIsAIChatOpen(false)} />
      )}
      {isNotificationsOpen && (
        <NotificationDrawer isOpen={isNotificationsOpen} onClose={() => setIsNotificationsOpen(false)} />
      )}

      {/* Global WebRTC Audio / Video Call Modal */}
      {isCallOpen && callTargetUser && (
        <FamilyCallModal
          isOpen={isCallOpen}
          onClose={closeCall}
          targetUser={callTargetUser}
          callType={callType}
          isIncoming={isIncomingCall}
          incomingSignal={incomingSignal}
          callId={activeCallId}
        />
      )}
    </div>
  );
}

// ─── Native App Bridge (Status Bar, Splash Screen, Login Back Button) ────────
function NativeAppBridge() {
  const location = useLocation();

  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;

    StatusBar.setStyle({ style: Style.Dark }).catch(() => {});
    SplashScreen.hide().catch(() => {});

    // On login screen, pressing Android back exits the app
    if (location.pathname === '/login') {
      const listenerPromise = CapApp.addListener('backButton', () => {
        CapApp.exitApp();
      });
      return () => {
        listenerPromise.then((handle) => handle.remove()).catch(() => {});
      };
    }
  }, [location.pathname]);

  return null;
}

// ─── Root ─────────────────────────────────────────────────────────────────────
export function App() {
  return (
    <Router>
      <NativeAppBridge />
      <Suspense fallback={<RouteFallback />}>
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route path="/privacy" element={<PrivacyPolicy />} />
          <Route path="/terms" element={<TermsOfService />} />
          <Route
            path="/*"
            element={
              <ProtectedRoute>
                <RealtimeNotificationProvider>
                  <AppShell />
                </RealtimeNotificationProvider>
              </ProtectedRoute>
            }
          />
        </Routes>
      </Suspense>
    </Router>
  );
}

export default App;
