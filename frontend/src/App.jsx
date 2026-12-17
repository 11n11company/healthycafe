import React, { useState, useEffect, Suspense } from 'react';
import { AuthProvider, useAuth } from './context/AuthContext';
import { LoginScreen } from './components/auth/LoginScreen';
import { Header } from './components/layout/Header';
import { POSScreen } from './components/pos/POSScreen';
import { WaiterView } from './components/waiter/WaiterView';
import { CashierTableView } from './components/cashier/CashierTableView';
import { CashierSwitchModal } from './components/pos/CashierSwitchModal';
import { InvoiceHistoryModal } from './components/pos/InvoiceHistoryModal';
import { ReceiptModal } from './components/pos/ReceiptModal';
import PwaNotificationBanner from './components/common/PwaNotificationBanner';
import { NetworkStatusBanner } from './components/common/NetworkStatusBanner';
import { PrintFailureBanner } from './components/common/PrintFailureBanner';
import { CashierQrAlertBanner } from './components/cashier/CashierQrAlertBanner';
import { useCashierQrOrders } from './hooks/useCashierQrOrders';
import { PublicCustomerRegistrationPage } from './components/public/PublicCustomerRegistrationPage';
import { parsePublicRegistrationToken } from './utils/publicRegistration';
import { PublicGroupCheckinPage } from './components/public/PublicGroupCheckinPage';
import { extractGroupCheckinTokenFromPath } from './utils/groupCheckin';
import { PublicDigitalMenuPage } from './components/public/PublicDigitalMenuPage';
import { extractDigitalMenuTokenFromPath } from './utils/digitalMenu';
import { CustomerPortalPage } from './components/public/CustomerPortalPage';
import { extractCustomerPortalTokenFromPath } from './utils/customerPortal';

const AdminDashboard = React.lazy(() =>
  import('./components/admin/AdminDashboard').then((m) => ({ default: m.AdminDashboard }))
);
const ParcelOrdersView = React.lazy(() =>
  import('./components/pos/ParcelOrdersView').then((m) => ({ default: m.ParcelOrdersView }))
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
    typeof window !== 'undefined' && window.location.pathname.includes('tables') ? 'tables' : 'pos'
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
      if (path.includes('tables')) {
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
        <WaiterView />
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
          <CashierSwitchModal
            isOpen={switchCashierOpen}
            onClose={() => setSwitchCashierOpen(false)}
          />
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
        ) : cashierView === 'tables' ? (
          <CashierTableView
            company={company}
            sharedQrState={cashierQrState}
            onOpenPos={() => {
              setCashierView('pos');
              window.history.pushState({}, '', '/pos');
            }}
          />
        ) : (
          <POSScreen
            activeDraft={activeDraft}
            onClearActiveDraft={() => setActiveDraft(null)}
          />
        )}
      </div>

      {/* Global Cashier Switch Keypad Modal */}
      {switchCashierOpen && (
        <CashierSwitchModal
          isOpen={switchCashierOpen}
          onClose={() => setSwitchCashierOpen(false)}
        />
      )}

      {/* Global Invoice History Modal */}
      {invoicesHistoryOpen && (
        <InvoiceHistoryModal
          isOpen={invoicesHistoryOpen}
          onClose={() => setInvoicesHistoryOpen(false)}
          onSelectInvoiceForReceipt={(inv) => setSelectedInvoiceForReceipt(inv)}
          onResumeDraft={(draft) => setActiveDraft(draft)}
        />
      )}

      {/* Global Receipt Print Modal */}
      {selectedInvoiceForReceipt && (
        <ReceiptModal
          isOpen={!!selectedInvoiceForReceipt}
          onClose={() => setSelectedInvoiceForReceipt(null)}
          invoice={selectedInvoiceForReceipt}
          company={company}
        />
      )}
    </div>
  );
}

export function App() {
  const publicRegToken = typeof window !== 'undefined'
    ? parsePublicRegistrationToken(window.location.pathname)
    : null;

  if (publicRegToken) {
    return <PublicCustomerRegistrationPage publicToken={publicRegToken} />;
  }

  const groupCheckinToken = typeof window !== 'undefined'
    ? extractGroupCheckinTokenFromPath(window.location.pathname)
    : null;

  if (groupCheckinToken) {
    return <PublicGroupCheckinPage publicToken={groupCheckinToken} />;
  }

  const digitalMenuToken = typeof window !== 'undefined'
    ? extractDigitalMenuTokenFromPath(window.location.pathname)
    : null;

  if (digitalMenuToken) {
    return <PublicDigitalMenuPage publicToken={digitalMenuToken} />;
  }

  const customerPortalToken = typeof window !== 'undefined'
    ? extractCustomerPortalTokenFromPath(window.location.pathname)
    : null;

  if (customerPortalToken) {
    return <CustomerPortalPage publicToken={customerPortalToken} />;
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
