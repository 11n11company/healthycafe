import React, { useState, useEffect, Suspense } from 'react';
import { AuthProvider, useAuth } from './context/AuthContext';
import { LoginScreen } from './components/auth/LoginScreen';
import { Header } from './components/layout/Header';
import PwaNotificationBanner from './components/common/PwaNotificationBanner';
import { NetworkStatusBanner } from './components/common/NetworkStatusBanner';
import { PrintFailureBanner } from './components/common/PrintFailureBanner';
import { CashierQrAlertBanner } from './components/cashier/CashierQrAlertBanner';
import { useCashierQrOrders } from './hooks/useCashierQrOrders';
import { parsePublicRegistrationToken } from './utils/publicRegistration';
import { extractGroupCheckinTokenFromPath } from './utils/groupCheckin';
import { extractDigitalMenuTokenFromPath } from './utils/digitalMenu';
import { extractCustomerPortalTokenFromPath } from './utils/customerPortal';

const POSScreen = React.lazy(() =>
  import('./components/pos/POSScreen').then((m) => ({ default: m.POSScreen }))
);
const WaiterView = React.lazy(() =>
  import('./components/waiter/WaiterView').then((m) => ({ default: m.WaiterView }))
);
const CashierTableView = React.lazy(() =>
  import('./components/cashier/CashierTableView').then((m) => ({ default: m.CashierTableView }))
);
const CashierSwitchModal = React.lazy(() =>
  import('./components/pos/CashierSwitchModal').then((m) => ({ default: m.CashierSwitchModal }))
);
const InvoiceHistoryModal = React.lazy(() =>
  import('./components/pos/InvoiceHistoryModal').then((m) => ({ default: m.InvoiceHistoryModal }))
);
const ReceiptModal = React.lazy(() =>
  import('./components/pos/ReceiptModal').then((m) => ({ default: m.ReceiptModal }))
);
const PublicCustomerRegistrationPage = React.lazy(() =>
  import('./components/public/PublicCustomerRegistrationPage').then((m) => ({ default: m.PublicCustomerRegistrationPage }))
);
const PublicGroupCheckinPage = React.lazy(() =>
  import('./components/public/PublicGroupCheckinPage').then((m) => ({ default: m.PublicGroupCheckinPage }))
);
const PublicDigitalMenuPage = React.lazy(() =>
  import('./components/public/PublicDigitalMenuPage').then((m) => ({ default: m.PublicDigitalMenuPage }))
);
const CustomerPortalPage = React.lazy(() =>
  import('./components/public/CustomerPortalPage').then((m) => ({ default: m.CustomerPortalPage }))
);

const AdminDashboard = React.lazy(() =>
  import('./components/admin/AdminDashboard').then((m) => ({ default: m.AdminDashboard }))
);
const ParcelOrdersView = React.lazy(() =>
  import('./components/pos/ParcelOrdersView').then((m) => ({ default: m.ParcelOrdersView }))
);
const CashierStockManagement = React.lazy(() =>
  import('./components/cashier/CashierStockManagement').then((m) => ({ default: m.CashierStockManagement }))
);
const CashierExpenses = React.lazy(() =>
  import('./components/cashier/CashierExpenses').then((m) => ({ default: m.CashierExpenses }))
);

function MainApp() {
  const { isAuthenticated, loading, company, hasRole } = useAuth();
  const isWaiter = hasRole('WAITER');
  const isAdminOrManager = hasRole('ADMIN', 'STORE_MANAGER');
  const cashierQrState = useCashierQrOrders(!isWaiter && !isAdminOrManager);

  const [currentPath, setCurrentPath] = useState(
    typeof window !== 'undefined' ? window.location.pathname : '/'
  );
  const [cashierView, setCashierView] = useState(
    typeof window !== 'undefined' && window.location.pathname.includes('/cashier/expenses')
      ? 'expenses'
      : (typeof window !== 'undefined' && window.location.pathname.includes('/cashier/stock')
        ? 'stock'
        : (typeof window !== 'undefined' && window.location.pathname.includes('tables') ? 'tables' : 'pos'))
  );
  const [switchCashierOpen, setSwitchCashierOpen] = useState(false);
  const [invoicesHistoryOpen, setInvoicesHistoryOpen] = useState(false);
  const [parcelOrdersOpen, setParcelOrdersOpen] = useState(false);
  const [selectedInvoiceForReceipt, setSelectedInvoiceForReceipt] = useState(null);
  const [activeDraft, setActiveDraft] = useState(null);

  // Sync with browser back/forward buttons
  useEffect(() => {
    const handlePopState = () => {
      const path = window.location.pathname;
      setCurrentPath(path);
      if (path.includes('/cashier/expenses')) {
        setCashierView('expenses');
      } else if (path.includes('/cashier/stock')) {
        setCashierView('stock');
      } else if (path.includes('tables')) {
        setCashierView('tables');
      } else if (path === '/pos') {
        setCashierView('pos');
      }
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  // Enforce authoritative role-based URL routing & redirects
  useEffect(() => {
    if (loading) return;

    if (!isAuthenticated) {
      if (window.location.pathname !== '/login' && window.location.pathname !== '/') {
        window.history.replaceState({}, '', '/login');
        setCurrentPath('/login');
      }
      return;
    }

    if (isWaiter) {
      // Waiter: strictly restricted to /waiter/tables
      if (window.location.pathname !== '/waiter/tables') {
        window.history.replaceState({}, '', '/waiter/tables');
        setCurrentPath('/waiter/tables');
      }
    } else if (isAdminOrManager) {
      // Admin / Store Manager: strictly forbidden from Cashier POS billing interface
      // Directs to /admin/dashboard
      if (
        window.location.pathname === '/pos' ||
        window.location.pathname === '/waiter/tables' ||
        window.location.pathname === '/' ||
        window.location.pathname === '/login'
      ) {
        window.history.replaceState({}, '', '/admin/dashboard');
        setCurrentPath('/admin/dashboard');
      }
    } else {
      // Cashier: strictly forbidden from Admin & Waiter management portals
      // Directs to /pos or /cashier/tables
      if (
        window.location.pathname.startsWith('/admin') ||
        window.location.pathname.startsWith('/waiter') ||
        window.location.pathname.startsWith('/reports') ||
        window.location.pathname === '/' ||
        window.location.pathname === '/login'
      ) {
        window.history.replaceState({}, '', '/pos');
        setCurrentPath('/pos');
        setCashierView('pos');
      }
    }
  }, [isAuthenticated, loading, isAdminOrManager, isWaiter]);

  if (loading) {
    return (
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          height: '100vh',
          width: '100vw',
          backgroundColor: 'var(--color-bg)',
          color: 'var(--color-text)',
          gap: '16px'
        }}
      >
        <div
          style={{
            width: '40px',
            height: '40px',
            border: '3px solid rgba(23, 77, 56, 0.2)',
            borderTopColor: 'var(--color-primary)',
            borderRadius: '50%',
            animation: 'spin 0.8s linear infinite'
          }}
        />
        <div style={{ fontSize: '0.9rem', fontWeight: 600 }}>Loading HealthyCafe POS Terminal...</div>
      </div>
    );
  }

  // 1. Unauthenticated Login Screen
  if (!isAuthenticated) {
    return <LoginScreen />;
  }

  // 2. Waiter Experience (/waiter/tables)
  if (isWaiter) {
    return (
      <div className="app-shell waiter-portal">
        <PrintFailureBanner />
      <CashierQrAlertBanner
        pendingCount={cashierQrState.pendingCount}
        bannerAlert={cashierQrState.bannerAlert}
        soundEnabled={cashierQrState.soundEnabled}
        onToggleSound={cashierQrState.toggleSound}
        isOnTablesView={!parcelOrdersOpen && !invoicesHistoryOpen && cashierView === 'tables'}
        onOpenTables={() => {
          setInvoicesHistoryOpen(false);
          setParcelOrdersOpen(false);
          setCashierView('tables');
          window.history.pushState({}, '', '/cashier/tables');
        }}
      />
        <Suspense fallback={<div style={{ padding: '24px', textAlign: 'center' }}>Loading Waiter Portal...</div>}>
          <WaiterView />
        </Suspense>
      </div>
    );
  }

  // 3. Administrator & Store Manager Portal (Modern SaaS Dashboard - No POS Billing)
  if (isAdminOrManager) {
    return (
      <div className="app-shell admin-portal">
        <Suspense fallback={<div style={{ padding: '24px', textAlign: 'center' }}>Loading Admin Portal...</div>}>
          <AdminDashboard
            onOpenSwitchCashier={() => setSwitchCashierOpen(true)}
          />
        </Suspense>

        {switchCashierOpen && (
          <Suspense fallback={null}>
            <CashierSwitchModal
              isOpen={switchCashierOpen}
              onClose={() => setSwitchCashierOpen(false)}
            />
          </Suspense>
        )}
      </div>
    );
  }

  // 4. Cashier Dedicated POS Billing Terminal & Dine-in Tables
  return (
    <div className="app-shell cashier-pos-shell">
      {/* Top Navigation */}
      <Header
        currentView={invoicesHistoryOpen ? 'invoices' : parcelOrdersOpen ? 'parcel_orders' : cashierView}
        setView={(v) => {
          setInvoicesHistoryOpen(false);
          setParcelOrdersOpen(false);
          setCashierView(v);
          if (v === 'tables') {
            window.history.pushState({}, '', '/cashier/tables');
          } else if (v === 'stock') {
            window.history.pushState({}, '', '/cashier/stock');
          } else if (v === 'expenses') {
            window.history.pushState({}, '', '/cashier/expenses');
          } else if (v === 'pos') {
            window.history.pushState({}, '', '/pos');
          }
        }}
        onOpenSwitchCashier={() => setSwitchCashierOpen(true)}
        onOpenInvoices={() => setInvoicesHistoryOpen(true)}
        onOpenParcelOrders={() => {
          setInvoicesHistoryOpen(false);
          setParcelOrdersOpen(true);
        }}
      />
      <PrintFailureBanner />
      <CashierQrAlertBanner
        pendingCount={cashierQrState.pendingCount}
        bannerAlert={cashierQrState.bannerAlert}
        soundEnabled={cashierQrState.soundEnabled}
        onToggleSound={cashierQrState.toggleSound}
        isOnTablesView={!parcelOrdersOpen && !invoicesHistoryOpen && cashierView === 'tables'}
        onOpenTables={() => {
          setInvoicesHistoryOpen(false);
          setParcelOrdersOpen(false);
          setCashierView('tables');
          window.history.pushState({}, '', '/cashier/tables');
        }}
      />

      {/* Main Touchscreen POS Interface / Table Service Floor */}
      <div className="app-main">
        {parcelOrdersOpen ? (
          <Suspense fallback={<div style={{ padding: '24px', textAlign: 'center' }}>Loading Parcel Orders...</div>}>
            <ParcelOrdersView
              onBack={() => setParcelOrdersOpen(false)}
              onLoadIntoPos={(draft) => {
                setActiveDraft(draft);
                setParcelOrdersOpen(false);
                setCashierView('pos');
                window.history.pushState({}, '', '/pos');
              }}
            />
          </Suspense>
        ) : cashierView === 'expenses' ? (
          <Suspense fallback={<div style={{ padding: '24px', textAlign: 'center' }}>Loading Expenses...</div>}>
            <CashierExpenses />
          </Suspense>
        ) : cashierView === 'stock' ? (
          <Suspense fallback={<div style={{ padding: '24px', textAlign: 'center' }}>Loading Stock Management...</div>}>
            <CashierStockManagement />
          </Suspense>
        ) : cashierView === 'tables' ? (
          <Suspense fallback={<div style={{ padding: '24px', textAlign: 'center' }}>Loading Tables...</div>}>
            <CashierTableView
              company={company}
              sharedQrState={cashierQrState}
              onOpenPos={() => {
                setCashierView('pos');
                window.history.pushState({}, '', '/pos');
              }}
            />
          </Suspense>
        ) : (
          <Suspense fallback={<div style={{ padding: '24px', textAlign: 'center' }}>Loading POS...</div>}>
            <POSScreen
              activeDraft={activeDraft}
              onClearActiveDraft={() => setActiveDraft(null)}
            />
          </Suspense>
        )}
      </div>

      {/* Global Cashier Switch Keypad Modal */}
      {switchCashierOpen && (
        <Suspense fallback={null}>
          <CashierSwitchModal
            isOpen={switchCashierOpen}
            onClose={() => setSwitchCashierOpen(false)}
          />
        </Suspense>
      )}

      {/* Global Invoice History Modal */}
      {invoicesHistoryOpen && (
        <Suspense fallback={null}>
          <InvoiceHistoryModal
            isOpen={invoicesHistoryOpen}
            onClose={() => setInvoicesHistoryOpen(false)}
            onSelectInvoiceForReceipt={(inv) => setSelectedInvoiceForReceipt(inv)}
            onResumeDraft={(draft) => setActiveDraft(draft)}
          />
        </Suspense>
      )}

      {/* Global Receipt Print Modal */}
      {selectedInvoiceForReceipt && (
        <Suspense fallback={null}>
          <ReceiptModal
            isOpen={!!selectedInvoiceForReceipt}
            onClose={() => setSelectedInvoiceForReceipt(null)}
            invoice={selectedInvoiceForReceipt}
            company={company}
          />
        </Suspense>
      )}
    </div>
  );
}

export function App() {
  const publicRegToken = typeof window !== 'undefined'
    ? parsePublicRegistrationToken(window.location.pathname)
    : null;

  if (publicRegToken) {
    return (
      <Suspense fallback={<div style={{ padding: '24px', textAlign: 'center' }}>Loading Registration...</div>}>
        <PublicCustomerRegistrationPage publicToken={publicRegToken} />
      </Suspense>
    );
  }

  const groupCheckinToken = typeof window !== 'undefined'
    ? extractGroupCheckinTokenFromPath(window.location.pathname)
    : null;

  if (groupCheckinToken) {
    return (
      <Suspense fallback={<div style={{ padding: '24px', textAlign: 'center' }}>Loading Check-In...</div>}>
        <PublicGroupCheckinPage publicToken={groupCheckinToken} />
      </Suspense>
    );
  }

  const digitalMenuToken = typeof window !== 'undefined'
    ? extractDigitalMenuTokenFromPath(window.location.pathname)
    : null;

  if (digitalMenuToken) {
    return (
      <Suspense fallback={<div style={{ padding: '24px', textAlign: 'center' }}>Loading Menu...</div>}>
        <PublicDigitalMenuPage publicToken={digitalMenuToken} />
      </Suspense>
    );
  }

  const customerPortalToken = typeof window !== 'undefined'
    ? extractCustomerPortalTokenFromPath(window.location.pathname)
    : null;

  if (customerPortalToken) {
    return (
      <Suspense fallback={<div style={{ padding: '24px', textAlign: 'center' }}>Loading Loyalty Portal...</div>}>
        <CustomerPortalPage publicToken={customerPortalToken} />
      </Suspense>
    );
  }

  return (
    <AuthProvider>
      <NetworkStatusBanner />
      <PwaNotificationBanner />
      <MainApp />
    </AuthProvider>
  );
}

export default App;
