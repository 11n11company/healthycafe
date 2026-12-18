import React, { useState, useEffect, useRef, useCallback } from 'react';
import { ProductCard } from './ProductCard';
import { CartPanel } from './CartPanel';
import { CheckoutModal } from './CheckoutModal';
import { ReceiptModal } from './ReceiptModal';
import { InvoiceHistoryModal } from './InvoiceHistoryModal';
import { Modal } from '../common/Modal';
import { Alert } from '../common/Alert';
import { useAuth } from '../../context/AuthContext';
import { api } from '../../services/api';
import { subscribeStaffRealtime } from '../../utils/realtimeClient';
import { ClipboardList, Square, SquareCheck, ChefHat, Printer, AlertCircle, Clock, PanelLeftClose, PanelLeftOpen } from 'lucide-react';

function generateParcelRef() {
  const d = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const r = Math.random().toString(36).substring(2, 6).toUpperCase();
  return `PCL-${d}-${r}`;
}

export function POSScreen({ activeDraft = null, onClearActiveDraft = null }) {
  const { company, hasRole } = useAuth();
  const isAdmin = hasRole('ADMIN');

  // Order Type & Parcel State
  const [orderType, setOrderType] = useState('PARCEL');
  const [parcelOrderNumber, setParcelOrderNumber] = useState(() => generateParcelRef());
  const [isSendingParcelKot, setIsSendingParcelKot] = useState(false);

  // Catalogs state - unified across 8itcafe and Seri's Hub
  const [categories, setCategories] = useState([]);
  const [categoriesOpen, setCategoriesOpen] = useState(true);
  const [selectedCategoryId, setSelectedCategoryId] = useState('');
  const [products, setProducts] = useState([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [kitchenOnly, setKitchenOnly] = useState(false);

  const [loadingCatalog, setLoadingCatalog] = useState(true);
  const [catalogError, setCatalogError] = useState(null);

  // Cart & Draft state
  const [cart, setCart] = useState([]);
  const [activeDraftInvoiceId, setActiveDraftInvoiceId] = useState(null);
  const [activeDraftInvoiceNumber, setActiveDraftInvoiceNumber] = useState(null);
  const [calculation, setCalculation] = useState(null);
  const [isCalculating, setIsCalculating] = useState(false);
  const [calcError, setCalcError] = useState(null);
  const [isHolding, setIsHolding] = useState(false);

  // Modals state
  const [checkoutOpen, setCheckoutOpen] = useState(false);
  const [receiptOpen, setReceiptOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);

  // Mandatory KOT dispatch safeguard state
  const [kotGuardModalOpen, setKotGuardModalOpen] = useState(false);
  const [unsentKotItems, setUnsentKotItems] = useState([]);
  const [isVerifyingKot, setIsVerifyingKot] = useState(false);
  const [isDispatchingFromGuard, setIsDispatchingFromGuard] = useState(false);
  const [kotGuardError, setKotGuardError] = useState(null);
  const [kotGuardQueuedNotice, setKotGuardQueuedNotice] = useState(null);
  const [completedInvoice, setCompletedInvoice] = useState(null);
  const [completedGroupSession, setCompletedGroupSession] = useState(null);
  const [completedGroupError, setCompletedGroupError] = useState(null);
  const [completedGroupRetryParams, setCompletedGroupRetryParams] = useState(null);
  const [printNotification, setPrintNotification] = useState(null);
  const [lastSettledInvoice, setLastSettledInvoice] = useState(null);
  const [isRetryingPrint, setIsRetryingPrint] = useState(false);

  // Auto-dismiss print notification toast after 4 seconds
  useEffect(() => {
    if (printNotification) {
      const timer = setTimeout(() => {
        setPrintNotification(null);
      }, 4000);
      return () => clearTimeout(timer);
    }
  }, [printNotification]);

  // 1. Fetch Categories on Mount (all active categories across both brands)
  useEffect(() => {
    let isMounted = true;
    setLoadingCatalog(true);

    api.categories.list()
      .then((cRes) => {
        if (!isMounted) return;
        setCategories(cRes?.data || []);
      })
      .catch((err) => {
        if (!isMounted) return;
        setCatalogError(err.message || 'Failed to load categories');
      })
      .finally(() => {
        if (isMounted) setLoadingCatalog(false);
      });

    return () => { isMounted = false; };
  }, []);

  // 2. Fetch Products whenever filters change
  // Loads all active products belonging to both brands together under All Products
  const fetchProducts = useCallback(() => {
    const params = {};
    if (selectedCategoryId) params.category_id = selectedCategoryId;
    if (searchQuery) params.search = searchQuery;
    if (!isAdmin) params.is_active = true; // Cashiers only see active products

    api.products.list(params)
      .then((res) => {
        setProducts(res?.data || []);
      })
      .catch((err) => {
        setCatalogError(err.message || 'Failed to fetch products');
      });
  }, [selectedCategoryId, searchQuery, isAdmin]);

  useEffect(() => {
    const timer = setTimeout(() => {
      fetchProducts();
    }, searchQuery ? 180 : 0);
    return () => clearTimeout(timer);
  }, [fetchProducts, searchQuery]);

  // Real-time catalog, price & inventory sync on Cashier POS (never overwrites cashier cart)
  useEffect(() => {
    return subscribeStaffRealtime({
      domains: ['product', 'inventory', 'menu', 'settings'],
      onEvent: (eventName) => {
        if (eventName === 'cashier_update' || eventName === 'sync_required') {
          api.categories.list().then((cRes) => setCategories(cRes?.data || [])).catch(() => {});
          fetchProducts();
        }
      }
    });
  }, [fetchProducts]);

  // Handle external or internal Resumed Draft (supports both held invoices and parcel orders)
  const loadDraftIntoCart = useCallback((draft) => {
    if (!draft || !draft.items) return;

    const isParcelOrder = Boolean(draft.parcel_order_number);
    const activeItems = draft.items.filter(
      (it) => it.kot_status !== 'CANCELLED' && Number(it.quantity) > 0
    );

    const itemsFromDraft = activeItems.map((it) => ({
      product: {
        id: it.product_id,
        name: it.product_name_snapshot || it.item_name_snapshot || it.name,
        brand_id: it.brand_id,
        brand_name: it.brand_name_snapshot,
        selling_price: Number(it.unit_price_snapshot ?? it.unit_price ?? it.selling_price ?? 0),
        is_kitchen_item: Boolean(it.is_kitchen_item_snapshot ?? it.is_kitchen_item),
        is_active: true
      },
      quantity: Number(it.quantity),
      discountAmount: Number(it.discount_amount || 0),
      notes: it.notes || ''
    }));

    setCart(itemsFromDraft);

    if (isParcelOrder) {
      setOrderType('PARCEL');
      setParcelOrderNumber(draft.parcel_order_number);
      setActiveDraftInvoiceId(draft.invoice_id || null);
      setActiveDraftInvoiceNumber(draft.invoice_number || null);
    } else {
      if (draft.order_type) {
        setOrderType(draft.order_type);
      }
      setActiveDraftInvoiceId(draft.id);
      setActiveDraftInvoiceNumber(draft.invoice_number);
    }
  }, []);

  useEffect(() => {
    if (activeDraft) {
      loadDraftIntoCart(activeDraft);
    }
  }, [activeDraft, loadDraftIntoCart]);

  // 3. Debounced Authoritative Backend Calculation whenever cart changes
  const calcTimerRef = useRef(null);
  useEffect(() => {
    if (cart.length === 0) {
      setCalculation(null);
      setCalcError(null);
      return;
    }

    if (calcTimerRef.current) {
      clearTimeout(calcTimerRef.current);
    }

    setIsCalculating(true);
    calcTimerRef.current = setTimeout(() => {
      const payloadItems = cart.map(item => ({
        productId: item.product.id,
        quantity: item.quantity,
        discountAmount: item.discountAmount || 0
      }));

      api.billing.calculateCartPreview(payloadItems)
        .then((res) => {
          setCalculation(res?.data || null);
          setCalcError(null);
        })
        .catch((err) => {
          setCalcError(err.message || 'Tax calculation failed');
        })
        .finally(() => {
          setIsCalculating(false);
        });
    }, 200);

    return () => {
      if (calcTimerRef.current) clearTimeout(calcTimerRef.current);
    };
  }, [cart]);

  // Cart operations
  const handleAddToCart = (product) => {
    setCart((prev) => {
      const existing = prev.find(i => i.product.id === product.id);
      if (existing) {
        return prev.map(i =>
          i.product.id === product.id ? { ...i, quantity: i.quantity + 1 } : i
        );
      }
      return [...prev, { product, quantity: 1, discountAmount: 0 }];
    });
  };

  const handleUpdateQty = (productId, newQty) => {
    if (newQty <= 0) {
      handleRemoveItem(productId);
      return;
    }
    setCart((prev) =>
      prev.map(i => (i.product.id === productId ? { ...i, quantity: newQty } : i))
    );
  };

  const handleRemoveItem = (productId) => {
    setCart(prev => prev.filter(i => i.product.id !== productId));
  };

  const handleUpdateItemNotes = (productId, notes) => {
    setCart((prev) =>
      prev.map(i => (i.product.id === productId ? { ...i, notes } : i))
    );
  };

  const handleChangeOrderType = (newType) => {
    if (newType === 'DINE_IN') {
      window.history.pushState({}, '', '/cashier/tables');
      window.dispatchEvent(new PopStateEvent('popstate'));
    } else {
      setOrderType('PARCEL');
    }
  };

  const handleSendParcelKot = async () => {
    if (cart.length === 0) {
      alert('Your cart is empty. Please add items to send a PARCEL KOT.');
      return;
    }

    const kitchenItems = cart;

    setIsSendingParcelKot(true);
    try {
      const payload = {
        parcelOrderNumber,
        items: cart.map(i => ({
          productId: i.product.id,
          quantity: i.quantity,
          notes: i.notes || null
        }))
      };

      const res = await api.kot.sendParcelKot(payload);
      if (res && res.data) {
        if (res.data.printerOnline === false || (res.data.message && res.data.message.includes('waiting for kitchen printer'))) {
          alert(`KOT queued — waiting for kitchen printer\n\nParcel Order Ref: ${res.data.parcelOrderNumber || parcelOrderNumber}\nTicket #${res.data.kotNumber || res.data.kotId} is accepted in the backend queue and will print when the kitchen printer reconnects.`);
        } else {
          alert(`✓ PARCEL KOT #${res.data.kotNumber || res.data.kotId} successfully dispatched to kitchen!\nParcel Order Ref: ${res.data.parcelOrderNumber || parcelOrderNumber}\nKitchen items sent: ${res.data.itemCount || kitchenItems.length}`);
        }
      }
    } catch (err) {
      if (err.code === 'NO_KITCHEN_ITEMS') {
        alert('No kitchen items in this order.');
      } else {
        alert(err.message || 'Failed to dispatch PARCEL KOT.');
      }
    } finally {
      setIsSendingParcelKot(false);
    }
  };

  // Mandatory KOT dispatch safeguard check before proceeding to payment
  const handleProceedToPayment = async () => {
    if (cart.length === 0) return;

    // Dine-in order check (preserve existing dine-in behavior)
    if (orderType !== 'PARCEL') {
      setCheckoutOpen(true);
      return;
    }

    // Every item in parcel orders goes to kitchen KOT before payment
    const kitchenItems = cart;

    // Check with backend if all kitchen quantities have been dispatched
    setIsVerifyingKot(true);
    try {
      const verifyRes = await api.kot.verifyParcelDispatch({
        parcelOrderNumber,
        invoiceId: activeDraftInvoiceId || null,
        items: cart.map((i) => ({
          productId: i.product.id,
          itemName: i.product.name,
          quantity: i.quantity,
          isKitchenItem: Boolean(i.product.is_kitchen_item) || true
        }))
      });

      if (verifyRes?.data?.allDispatched) {
        // Requirement 7: If every kitchen-eligible quantity has already been dispatched, allow payment without another KOT
        setCheckoutOpen(true);
      } else {
        // Requirement 2: Kitchen items remain unsent, block payment completion and display clear warning
        setUnsentKotItems(verifyRes?.data?.unsentItems || []);
        setKotGuardError(null);
        setKotGuardModalOpen(true);
      }
    } catch (err) {
      // If verification endpoint fails, fall back safely to blocking and alerting
      alert(err.message || 'Failed to verify kitchen ticket dispatch status.');
    } finally {
      setIsVerifyingKot(false);
    }
  };

  const handleSendKotFromGuard = async () => {
    setIsDispatchingFromGuard(true);
    setKotGuardError(null);
    setKotGuardQueuedNotice(null);

    try {
      const payload = {
        parcelOrderNumber,
        invoiceId: activeDraftInvoiceId || null,
        items: cart.map((i) => ({
          productId: i.product.id,
          quantity: i.quantity,
          notes: i.notes || null
        }))
      };

      const res = await api.kot.sendParcelKot(payload);
      const isQueuedWaiting = res?.data?.printerOnline === false ||
        (res?.data?.message && res.data.message.includes('waiting for kitchen printer'));

      if (isQueuedWaiting) {
        // Requirement 4: If backend accepts KOT but printer is offline, show "KOT queued — waiting for kitchen printer"
        setKotGuardQueuedNotice('KOT queued — waiting for kitchen printer');
        setTimeout(() => {
          setKotGuardModalOpen(false);
          setUnsentKotItems([]);
          setKotGuardError(null);
          setKotGuardQueuedNotice(null);
          setCheckoutOpen(true);
        }, 1200);
      } else {
        // Requirement 4: After successful KOT dispatch, refresh the order's KOT state and allow payment to continue
        setKotGuardModalOpen(false);
        setUnsentKotItems([]);
        setKotGuardError(null);
        setCheckoutOpen(true);
      }
    } catch (err) {
      // Requirement 6: If queue submission genuinely fails, keep payment blocked and show a useful error with retry option
      setKotGuardError(err.message || 'Kitchen printer is unavailable. Please check kitchen printer connection and retry.');
    } finally {
      setIsDispatchingFromGuard(false);
    }
  };

  const handleCancelKotGuard = () => {
    setKotGuardModalOpen(false);
    setKotGuardError(null);
    setKotGuardQueuedNotice(null);
    setUnsentKotItems([]);
  };

  const handleClearCart = () => {
    setCart([]);
    setCalculation(null);
    setCalcError(null);
    setActiveDraftInvoiceId(null);
    setActiveDraftInvoiceNumber(null);
    setParcelOrderNumber(generateParcelRef());
    if (onClearActiveDraft) onClearActiveDraft();
  };

  // SAVE Draft Action
  const handleSaveDraft = async () => {
    if (cart.length === 0) return;
    setIsHolding(true);
    try {
      const itemsPayload = cart.map(i => ({
        productId: i.product.id,
        quantity: i.quantity,
        discountAmount: i.discountAmount || 0
      }));

      const res = await api.billing.createInvoice({
        items: itemsPayload,
        orderType: 'PARCEL',
        parcelOrderNumber
      });
      alert(`Draft saved successfully!\nInvoice #: ${res.data.invoice_number}`);
      handleClearCart();
    } catch (err) {
      alert(err.message || 'Failed to save draft invoice');
    } finally {
      setIsHolding(false);
    }
  };

  // Checkout Success Callback: Thermal print job is dispatched by backend queue to Android Print Agent
  const handleCheckoutSuccess = (invoice, groupSession = null, groupError = null, groupRetryParams = null) => {
    setCheckoutOpen(false);
    handleClearCart();
    setLastSettledInvoice(invoice);
    setCompletedGroupSession(groupSession || null);
    setCompletedGroupError(groupError || null);
    setCompletedGroupRetryParams(groupRetryParams || null);
    if (groupSession?.checkin_url || groupError) {
      setCompletedInvoice(invoice);
      setReceiptOpen(true);
    }
    setPrintNotification({
      type: groupError ? 'warning' : 'success',
      message: groupError ? `Bill settled · Loyalty QR pending retry` : 'Bill sent to printer'
    });
  };

  const handleRetryPrint = async (invoiceId) => {
    if (!invoiceId || isRetryingPrint) return;
    setIsRetryingPrint(true);
    try {
      await api.billing.printReceipt(invoiceId, { reason: 'Cashier manual print retry' });
      setPrintNotification({
        type: 'success',
        message: 'Bill sent to printer'
      });
    } catch (err) {
      setPrintNotification({
        type: 'error',
        message: 'Printing failed. Please check printer connection.'
      });
    } finally {
      setIsRetryingPrint(false);
    }
  };

  // Filter products by kitchen item toggle if active
  const displayedProducts = kitchenOnly
    ? products.filter(p => p.is_kitchen_item)
    : products;

  return (
    <div className={`pos-screen ${!categoriesOpen ? 'sidebar-collapsed' : ''}`}>
      {/* 1. LEFT SIDEBAR: CATEGORIES (UNIFIED CATALOGUE) */}
      <aside className={`pos-sidebar ${!categoriesOpen ? 'collapsed' : ''}`}>
        {/* Categories List */}
        <div className="sidebar-category-section" style={{ flex: 1, overflowY: 'auto' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
            <h3 className="pos-sidebar-title">Categories</h3>
            <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
              {categories.length + 1} total
            </span>
          </div>

          <div className="category-nav-list">
            <button
              type="button"
              className={`category-nav-item ${selectedCategoryId === '' ? 'active' : ''}`}
              onClick={() => setSelectedCategoryId('')}
              style={{ minHeight: '44px' }}
            >
              <span>All Products</span>
              <span className="category-count">{products.length}</span>
            </button>
            {categories.map((c) => (
              <button
                key={c.id}
                type="button"
                className={`category-nav-item ${selectedCategoryId === c.id ? 'active' : ''}`}
                onClick={() => setSelectedCategoryId(c.id)}
                style={{ minHeight: '44px' }}
              >
                <span>{c.name}</span>
              </button>
            ))}
          </div>
        </div>

        {/* History / Drafts Quick Access */}
        <div style={{ padding: '12px', borderTop: '1px solid var(--border-default)' }}>
          <button type="button" className="pos-sidebar-link" onClick={() => setHistoryOpen(true)}>
            <ClipboardList className="ui-icon" aria-hidden="true" />
            <span>Orders & Drafts</span>
          </button>
        </div>
      </aside>

      {/* 2. MAIN CENTER: SEARCH BAR & PRODUCT GRID */}
      <main className="pos-catalog">
        {/* Search & Quick Filters */}
        <div className="catalog-search-bar" style={{ display: 'flex', gap: '10px', alignItems: 'center' }}>
          <button
            type="button"
            className={`btn-toggle-categories ${categoriesOpen ? 'active' : ''}`}
            onClick={() => setCategoriesOpen(prev => !prev)}
            title={categoriesOpen ? "Collapse Categories Sidebar" : "Expand Categories Sidebar"}
            aria-label="Toggle Categories Sidebar"
          >
            {categoriesOpen ? <PanelLeftClose className="ui-icon" aria-hidden="true" /> : <PanelLeftOpen className="ui-icon" aria-hidden="true" />}
            <span className="btn-categories-text">Categories</span>
          </button>

          <div className="search-input-wrapper" style={{ flex: 1 }}>
            <span className="search-icon">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="11" cy="11" r="8" />
                <line x1="21" y1="21" x2="16.65" y2="16.65" />
              </svg>
            </span>
            <input
              type="text"
              className="search-input"
              placeholder="Search products by name or Item Code..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              style={{ minHeight: '44px' }}
            />
          </div>

          <button
            type="button"
            className={`filter-toggle-btn ${kitchenOnly ? 'active' : ''}`}
            onClick={() => setKitchenOnly(!kitchenOnly)}
            title="Filter kitchen order ticket eligible items"
            aria-pressed={kitchenOnly}
            style={{ minHeight: '44px', padding: '0 16px' }}
          >
            {kitchenOnly ? <SquareCheck className="ui-icon" aria-hidden="true" /> : <Square className="ui-icon" aria-hidden="true" />}
            <span>Kitchen Only</span>
          </button>
        </div>

        {/* Product Cards Grid */}
        <div className="catalog-grid-container">
          {loadingCatalog ? (
            <div style={{ textAlign: 'center', padding: '40px', color: 'var(--text-muted)' }}>
              Loading product catalog...
            </div>
          ) : catalogError ? (
            <div style={{ textAlign: 'center', padding: '40px', color: 'var(--danger)' }}>
              {catalogError}
            </div>
          ) : displayedProducts.length === 0 ? (
            <div style={{ textAlign: 'center', padding: '60px 20px', color: 'var(--text-muted)' }}>
              <div style={{ display: 'flex', justifyContent: 'center', marginBottom: '12px' }}>
                <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" style={{ opacity: 0.4 }}>
                  <circle cx="11" cy="11" r="8" />
                  <line x1="21" y1="21" x2="16.65" y2="16.65" />
                </svg>
              </div>
              <p style={{ fontWeight: 600, color: 'var(--text-primary)' }}>No matching products found</p>
              <p className="text-sm">Try selecting a different category or clearing the search query</p>
            </div>
          ) : (
            <div className="product-grid">
              {displayedProducts.map((p) => (
                <ProductCard
                  key={p.id}
                  product={p}
                  searchQuery={searchQuery}
                  showBrand={isAdmin}
                  onAddToCart={handleAddToCart}
                />
              ))}
            </div>
          )}
        </div>
      </main>

      {/* 3. RIGHT SECTION: CART & CHECKOUT PANEL */}
      <CartPanel
        items={cart}
        calculation={calculation}
        isCalculating={isCalculating || isVerifyingKot}
        calcError={calcError}
        onUpdateQty={handleUpdateQty}
        onRemoveItem={handleRemoveItem}
        onClearCart={handleClearCart}
        onOpenCheckout={handleProceedToPayment}
        onHoldDraft={handleSaveDraft}
        isHolding={isHolding}
        activeDraftInvoiceNumber={activeDraftInvoiceNumber}
        onDiscardDraft={handleClearCart}
        orderType={orderType}
        onChangeOrderType={handleChangeOrderType}
        parcelOrderNumber={parcelOrderNumber}
        onSendParcelKot={handleSendParcelKot}
        isSendingParcelKot={isSendingParcelKot}
        onUpdateItemNotes={handleUpdateItemNotes}
      />

      {/* Checkout Modal (CHARGE screen) */}
      {checkoutOpen && (
        <CheckoutModal
          isOpen={checkoutOpen}
          onClose={() => setCheckoutOpen(false)}
          cartItems={cart}
          calculation={calculation}
          onCheckoutSuccess={handleCheckoutSuccess}
          activeDraftInvoiceId={activeDraftInvoiceId}
          activeDraftInvoiceNumber={activeDraftInvoiceNumber}
          orderType={orderType}
          parcelOrderNumber={parcelOrderNumber}
        />
      )}

      {/* Non-blocking Cashier Print Notification Toast */}
      {printNotification && (
        <div
          role="status"
          style={{
            position: 'fixed',
            top: '20px',
            right: '20px',
            zIndex: 9999,
            minWidth: '280px',
            maxWidth: '400px',
            boxShadow: '0 6px 20px rgba(0,0,0,0.2)',
            borderRadius: '8px'
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '12px 16px',
              backgroundColor: printNotification.type === 'error' ? '#dc2626' : '#15803d',
              color: '#ffffff',
              borderRadius: '8px',
              fontSize: '0.92rem',
              fontWeight: 600,
              gap: '12px'
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <span>{printNotification.type === 'error' ? '!' : '✓'}</span>
              <span>{printNotification.message}</span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              {printNotification.type === 'error' && lastSettledInvoice && (
                <button
                  type="button"
                  onClick={() => handleRetryPrint(lastSettledInvoice.id || lastSettledInvoice.invoice_id)}
                  disabled={isRetryingPrint}
                  style={{
                    background: 'rgba(255,255,255,0.25)',
                    border: 'none',
                    color: '#ffffff',
                    padding: '3px 8px',
                    borderRadius: '4px',
                    cursor: 'pointer',
                    fontSize: '0.8rem',
                    fontWeight: 700
                  }}
                >
                  {isRetryingPrint ? 'Retrying...' : 'Retry'}
                </button>
              )}
              <button
                type="button"
                onClick={() => setPrintNotification(null)}
                style={{
                  background: 'none',
                  border: 'none',
                  color: '#ffffff',
                  cursor: 'pointer',
                  fontSize: '1rem',
                  lineHeight: 1,
                  opacity: 0.8
                }}
                aria-label="Dismiss"
              >
                ✕
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Receipt Modal (Thermal Bill & PRINT KOT) */}
      {receiptOpen && (
        <ReceiptModal
          isOpen={receiptOpen}
          onClose={() => {
            setReceiptOpen(false);
            setCompletedGroupSession(null);
            setCompletedGroupError(null);
            setCompletedGroupRetryParams(null);
          }}
          invoice={completedInvoice}
          company={company}
          initialGroupSession={completedGroupSession}
          initialGroupError={completedGroupError}
          initialGroupRetryParams={completedGroupRetryParams}
        />
      )}

      {/* Invoices & Saved Drafts History Modal */}
      {historyOpen && (
        <InvoiceHistoryModal
          isOpen={historyOpen}
          onClose={() => setHistoryOpen(false)}
          onSelectInvoiceForReceipt={(inv) => {
            setCompletedGroupSession(null);
            setCompletedGroupError(null);
            setCompletedGroupRetryParams(null);
            setCompletedInvoice(inv);
            setReceiptOpen(true);
          }}
          onResumeDraft={loadDraftIntoCart}
        />
      )}

      {/* Mandatory KOT Dispatch Safeguard Modal (Redesigned Kitchen Ticket Required Modal) */}
      {kotGuardModalOpen && (
        <Modal
          isOpen={kotGuardModalOpen}
          onClose={isDispatchingFromGuard ? undefined : handleCancelKotGuard}
          icon={
            <div className="kot-guard-header-icon" aria-hidden="true">
              <ChefHat size={24} color="#dc2626" strokeWidth={2.2} />
            </div>
          }
          title="Kitchen Ticket Required"
          subtitle="This parcel order has not been sent to the kitchen."
          className="kot-guard-modal"
          maxWidth="520px"
          footer={
            <div className="kot-guard-footer-actions">
              <button
                type="button"
                className="kot-guard-btn kot-guard-btn--cancel"
                onClick={handleCancelKotGuard}
                disabled={isDispatchingFromGuard}
              >
                Cancel and return to order
              </button>
              <button
                type="button"
                className="kot-guard-btn kot-guard-btn--primary"
                onClick={handleSendKotFromGuard}
                disabled={isDispatchingFromGuard}
              >
                <Printer size={18} color="#ffffff" strokeWidth={2.2} />
                <span>
                  {isDispatchingFromGuard
                    ? 'Sending to Kitchen...'
                    : kotGuardQueuedNotice
                      ? 'KOT Queued'
                      : kotGuardError
                        ? 'Retry Send to KOT'
                        : 'Send to KOT'}
                </span>
              </button>
            </div>
          }
        >
          <div className="kot-guard-body">
            {/* 3. Warning Section */}
            <div className="kot-guard-warning-banner" role="alert">
              <div className="kot-guard-warning-title">
                <AlertCircle size={18} color="#dc2626" strokeWidth={2.2} />
                <span>Kitchen ticket has not been sent.</span>
              </div>
              <div className="kot-guard-warning-text">
                Please send the KOT before completing payment.
              </div>
              <span style={{ display: 'none' }}>
                Kitchen ticket has not been sent. Please send the KOT before completing payment.
              </span>
            </div>

            {/* Queue accepted notice if printer offline */}
            {kotGuardQueuedNotice && (
              <div
                className="kot-guard-queued-banner"
                role="status"
                style={{
                  background: '#fef3c7',
                  border: '1.5px solid #f59e0b',
                  borderRadius: '12px',
                  padding: '12px 16px',
                  color: '#92400e',
                  fontSize: '0.88rem',
                  fontWeight: 600,
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px'
                }}
              >
                <Clock size={18} color="#d97706" />
                <span>KOT queued — waiting for kitchen printer</span>
              </div>
            )}

            {/* Error state if dispatch fails or kitchen printer offline */}
            {kotGuardError && (
              <div className="kot-guard-error-banner" role="alert">
                <strong>Kitchen Printer Offline / Error:</strong> {kotGuardError}
              </div>
            )}

            {/* 4. Parcel Reference */}
            <div className="kot-guard-parcel-ref">
              <span className="kot-guard-ref-label">Parcel Reference</span>
              <span className="kot-guard-ref-badge">{parcelOrderNumber}</span>
            </div>

            {/* 5. Unsent Kitchen Items */}
            {unsentKotItems && unsentKotItems.length > 0 && (
              <div className="kot-guard-items-card">
                <div className="kot-guard-items-heading">
                  <span>Unsent Kitchen Items</span>
                  <span style={{ fontSize: '0.78rem', color: '#64748b', fontWeight: 600 }}>
                    {unsentKotItems.length} {unsentKotItems.length === 1 ? 'item' : 'items'}
                  </span>
                </div>
                <ul className="kot-guard-items-list">
                  {unsentKotItems.map((item, idx) => (
                    <li key={idx} className="kot-guard-item-row">
                      <span className="kot-guard-item-name">{item.name}</span>
                      <span className="kot-guard-qty-badge">
                        Qty: {item.unsentQuantity || item.requiredQuantity}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </Modal>
      )}
    </div>
  );
}
