import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { api } from '../../services/api';
import {
  isValidDigitalMenuToken,
  filterPublicMenuProducts,
  formatMenuPrice
} from '../../utils/digitalMenu';
import {
  QR_ORDER_STATUS_LABELS,
  TERMINAL_QR_ORDER_STATUSES,
  generateIdempotencyKey,
  computeCartTotals,
  upsertCartItem,
  updateCartItemInstructions
} from '../../utils/qrOrdering';

export function PublicDigitalMenuPage({ publicToken, previewData = null }) {
  const [loading, setLoading] = useState(!previewData);
  const [menu, setMenu] = useState(previewData);
  const [error, setError] = useState('');
  const [selectedCategory, setSelectedCategory] = useState('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [brokenImages, setBrokenImages] = useState({});

  // Feature 12 / Phase 4: Persistent table self-ordering & real-time sync (TABLE_MENU only)
  const [cart, setCart] = useState([]);
  const [orderInstructions, setOrderInstructions] = useState('');
  const [cartOpen, setCartOpen] = useState(false);
  const [previewQuote, setPreviewQuote] = useState(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [submittingOrder, setSubmittingOrder] = useState(false);
  const [orderError, setOrderError] = useState('');
  const [idempotencyKey, setIdempotencyKey] = useState(() => generateIdempotencyKey());
  const [sessionOrders, setSessionOrders] = useState([]);
  const [sseReconnectNonce, setSseReconnectNonce] = useState(0);

  const searchInputRef = useRef(null);
  const hasInteractedWithCartRef = useRef(false);
  const sessionOrdersRef = useRef(sessionOrders);
  sessionOrdersRef.current = sessionOrders;
  const menuRef = useRef(menu);
  menuRef.current = menu;
  const realtimeConnectedRef = useRef(false);

  const canSelfOrder = Boolean(!previewData && menu?.available && menu?.qr_type === 'TABLE_MENU' && menu?.self_ordering?.enabled);
  const maxQtyPerItem = menu?.self_ordering?.max_qty_per_item || 10;
  const specialInstrEnabled = menu?.self_ordering?.special_instructions_enabled !== false;
  const trackingEnabled = menu?.self_ordering?.customer_tracking_enabled !== false;

  const loadMenu = useCallback(async (silent = false) => {
    if (previewData) {
      setMenu(previewData);
      setLoading(false);
      return;
    }
    if (!isValidDigitalMenuToken(publicToken)) {
      setMenu({
        available: false,
        reason_code: 'QR_INVALID',
        message: 'This digital menu QR code is invalid or no longer active.'
      });
      setLoading(false);
      return;
    }
    if (!silent) setLoading(true);
    setError('');
    try {
      const res = await api.publicDigitalMenu.getMenu(publicToken);
      const nextMenu = res?.data || res;
      setMenu(nextMenu);
      if (nextMenu?.available && Array.isArray(nextMenu?.products)) {
        const prodMap = new Map(nextMenu.products.map((p) => [p.id, p]));
        setCart((prevCart) => {
          if (prevCart.length === 0) return prevCart;
          let changed = false;
          const reconciled = [];
          for (const ci of prevCart) {
            const live = prodMap.get(ci.productId);
            if (!live || live.is_sold_out) {
              changed = true;
              continue;
            }
            if (Number(live.display_price) !== Number(ci.display_price)) {
              changed = true;
              reconciled.push({ ...ci, name: live.name, display_price: live.display_price });
            } else {
              reconciled.push(ci);
            }
          }
          if (changed) {
            setOrderError('Menu prices or availability changed. Your cart has been updated.');
            setPreviewQuote(null);
          }
          return changed ? reconciled : prevCart;
        });
      }
    } catch (err) {
      if (!silent) {
        setError(err?.message || 'Unable to load the menu right now. Please try again.');
      }
    } finally {
      if (!silent) setLoading(false);
    }
  }, [publicToken, previewData]);

  useEffect(() => {
    loadMenu(false);
  }, [loadMenu]);

  // Real-time menu/price/stock updates without spinner or clearing customer cart
  useEffect(() => {
    if (!publicToken || previewData || !isValidDigitalMenuToken(publicToken)) return undefined;
    return api.publicDigitalMenu.subscribeMenuStream(publicToken, {
      onEvent: (eventName) => {
        if (eventName === 'menu_update' || eventName === 'sync_required') {
          loadMenu(true);
        }
      }
    });
  }, [publicToken, previewData, loadMenu]);

  const clearClientOrderTracking = useCallback((clearCartToo = false) => {
    setSessionOrders([]);
    try {
      if (publicToken) {
        window.localStorage?.removeItem(`hc_qr_track_${publicToken}`);
        window.sessionStorage?.removeItem(`hc_qr_track_${publicToken}`);
      }
    } catch {
      // Ignore storage errors
    }
    if (clearCartToo) {
      hasInteractedWithCartRef.current = false;
      setCart([]);
      setOrderInstructions('');
      setPreviewQuote(null);
      setCartOpen(false);
    }
  }, [publicToken]);

  const loadActiveSession = useCallback(async () => {
    if (!publicToken || previewData || !isValidDigitalMenuToken(publicToken)) return;
    if (menuRef.current && menuRef.current.qr_type !== 'TABLE_MENU') return;
    try {
      const res = await api.publicQrOrdering.getSession(publicToken);
      const data = res?.data || {};
      if (data.session_closed) {
        clearClientOrderTracking(true);
        return;
      }

      const incomingOrders = Array.isArray(data.orders) ? data.orders : [];
      if (incomingOrders.length > 0) {
        setSessionOrders(incomingOrders);
        try {
          const latestToken = incomingOrders[incomingOrders.length - 1]?.tracking_token;
          if (latestToken) window.localStorage?.setItem(`hc_qr_track_${publicToken}`, latestToken);
        } catch {
          // Ignore storage errors
        }
      } else {
        // Persistent localStorage fallback (handles scanner/app reopens when cookies are isolated)
        let savedToken = '';
        try {
          savedToken =
            window.localStorage?.getItem(`hc_qr_track_${publicToken}`) ||
            window.sessionStorage?.getItem(`hc_qr_track_${publicToken}`) ||
            '';
        } catch {
          savedToken = '';
        }
        if (savedToken) {
          try {
            const trackRes = await api.publicQrOrdering.trackOrder(savedToken);
            const tracked = trackRes?.data?.order;
            if (tracked && !tracked.session_closed && tracked.status !== 'BILLED' && tracked.status !== 'CANCELLED') {
              setSessionOrders([tracked]);
            } else {
              clearClientOrderTracking(false);
            }
          } catch {
            clearClientOrderTracking(false);
          }
        } else {
          setSessionOrders([]);
        }
      }

      if (!hasInteractedWithCartRef.current && Array.isArray(data.draft_cart) && data.draft_cart.length > 0) {
        const productsMap = new Map((menuRef.current?.products || []).map((p) => [p.id, p]));
        const hydrated = data.draft_cart
          .filter((it) => it && it.productId && Number(it.quantity) > 0)
          .map((it) => {
            const liveProd = productsMap.get(it.productId);
            return {
              productId: it.productId,
              name: liveProd?.name || it.name || 'Item',
              display_price: liveProd?.display_price ?? it.display_price ?? 0,
              tax_label: liveProd?.tax_label || it.tax_label || '',
              quantity: Number(it.quantity),
              preparationInstructions: it.preparationInstructions || ''
            };
          });
        if (hydrated.length > 0) {
          setCart(hydrated);
        }
      }
    } catch {
      // Ignore transient session load errors
    }
  }, [publicToken, previewData, clearClientOrderTracking]);

  useEffect(() => {
    if (!menu?.available || menu?.qr_type !== 'TABLE_MENU' || previewData) return;
    loadActiveSession();
  }, [menu?.available, menu?.qr_type, previewData, loadActiveSession]);

  // Debounced server-side draft cart persistence while browsing
  useEffect(() => {
    if (!canSelfOrder || !hasInteractedWithCartRef.current) return undefined;
    const timer = setTimeout(() => {
      api.publicQrOrdering.saveDraftCart(
        publicToken,
        cart.map((i) => ({
          productId: i.productId,
          name: i.name,
          display_price: i.display_price,
          tax_label: i.tax_label,
          quantity: i.quantity,
          preparationInstructions: i.preparationInstructions || ''
        }))
      ).catch(() => {});
    }, 350);
    return () => clearTimeout(timer);
  }, [cart, canSelfOrder, publicToken]);

  // Real-time SSE + visibility/focus refresh + adaptive fallback polling
  useEffect(() => {
    if (!canSelfOrder || !trackingEnabled) return undefined;

    let cancelled = false;
    let pollTimer = null;
    const primaryTrackingToken = sessionOrdersRef.current[0]?.tracking_token || '';

    const scheduleFallback = () => {
      if (cancelled) return;
      if (pollTimer) clearTimeout(pollTimer);
      const hasActive = sessionOrdersRef.current.some((o) => !TERMINAL_QR_ORDER_STATUSES.includes(o.status));
      const delay = realtimeConnectedRef.current ? 15000 : (hasActive ? 4000 : 15000);
      pollTimer = setTimeout(async () => {
        if (sessionOrdersRef.current.length > 0) {
          await loadActiveSession();
        }
        scheduleFallback();
      }, delay);
    };

    scheduleFallback();

    const unsubscribe = api.publicQrOrdering.subscribeEvents(publicToken, {
      trackingToken: primaryTrackingToken,
      onStatusChange: (status) => {
        if (cancelled) return;
        realtimeConnectedRef.current = status === 'connected';
      },
      onEvent: (eventName, payload) => {
        if (cancelled) return;
        if (eventName === 'customer_order_update') {
          if (payload?.type === 'TABLE_SESSION_CLOSED' || payload?.sessionClosed === true) {
            clearClientOrderTracking(true);
          } else {
            loadActiveSession();
          }
        } else if (eventName === 'connected' && sessionOrdersRef.current.length > 0) {
          loadActiveSession();
        }
      }
    });

    const handleResume = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        loadActiveSession();
      }
    };
    window.addEventListener('focus', handleResume);
    window.addEventListener('pageshow', handleResume);
    document.addEventListener('visibilitychange', handleResume);

    return () => {
      cancelled = true;
      if (pollTimer) clearTimeout(pollTimer);
      unsubscribe();
      window.removeEventListener('focus', handleResume);
      window.removeEventListener('pageshow', handleResume);
      document.removeEventListener('visibilitychange', handleResume);
    };
  }, [publicToken, canSelfOrder, trackingEnabled, sseReconnectNonce, loadActiveSession, clearClientOrderTracking]);

  const cartTotals = useMemo(() => computeCartTotals(cart), [cart]);

  const handleAdjustCart = (product, delta) => {
    hasInteractedWithCartRef.current = true;
    setOrderError('');
    setPreviewQuote(null);
    setIdempotencyKey(generateIdempotencyKey());
    setCart((prev) => upsertCartItem(prev, product, delta, maxQtyPerItem));
  };

  const handleOpenCart = async () => {
    setCartOpen(true);
    setOrderError('');
    if (cart.length === 0) return;
    setPreviewLoading(true);
    try {
      const res = await api.publicQrOrdering.previewOrder(publicToken, {
        items: cart.map((i) => ({
          productId: i.productId,
          quantity: i.quantity,
          preparationInstructions: i.preparationInstructions
        })),
        customerInstructions: orderInstructions
      });
      setPreviewQuote(res?.data || null);
    } catch (err) {
      setOrderError(err?.message || 'Unable to verify cart pricing.');
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleSubmitOrder = async () => {
    if (cart.length === 0 || submittingOrder) return;
    setSubmittingOrder(true);
    setOrderError('');
    try {
      const res = await api.publicQrOrdering.submitOrder(publicToken, {
        idempotencyKey,
        quoteFingerprint: previewQuote?.quote_fingerprint || undefined,
        customerInstructions: orderInstructions,
        items: cart.map((i) => ({
          productId: i.productId,
          quantity: i.quantity,
          preparationInstructions: i.preparationInstructions
        }))
      });
      const submitted = res?.data?.order || null;
      hasInteractedWithCartRef.current = false;
      setCart([]);
      setOrderInstructions('');
      setPreviewQuote(null);
      setCartOpen(false);
      setIdempotencyKey(generateIdempotencyKey());
      if (submitted) {
        setSessionOrders((prev) => {
          const filtered = prev.filter((o) => o.public_order_ref !== submitted.public_order_ref);
          return [...filtered, submitted];
        });
        try {
          window.localStorage?.setItem(`hc_qr_track_${publicToken}`, submitted.tracking_token);
        } catch {
          // Ignore storage errors
        }
        setSseReconnectNonce((n) => n + 1);
      }
      loadActiveSession();
    } catch (err) {
      if (err?.code === 'SESSION_CLOSED_REFRESH') {
        clearClientOrderTracking(false);
        setOrderError('Your previous bill was settled. Tap Place Order again to start a fresh order.');
        setIdempotencyKey(generateIdempotencyKey());
        return;
      }
      if (err?.code === 'PRICE_OR_AVAILABILITY_CHANGED' && err?.details) {
        setPreviewQuote(err.details);
      }
      setOrderError(err?.message || 'Failed to place order. Please tap again.');
    } finally {
      setSubmittingOrder(false);
    }
  };

  const filteredProducts = useMemo(() => {
    if (!menu?.products) return [];
    return filterPublicMenuProducts(menu.products, {
      categoryId: selectedCategory,
      searchQuery
    });
  }, [menu?.products, selectedCategory, searchQuery]);

  const accent = menu?.accent_color || '#065F46';

  return (
    <div style={{
      minHeight: '100vh',
      backgroundColor: '#F8FAFC',
      fontFamily: 'Inter, system-ui, -apple-system, sans-serif',
      color: '#0F172A',
      paddingBottom: '32px'
    }}>
      {/* Header Banner */}
      <div style={{
        backgroundColor: accent,
        color: '#FFFFFF',
        padding: '20px 16px 22px',
        boxShadow: '0 4px 12px rgba(15, 23, 42, 0.12)'
      }}>
        <div style={{ maxWidth: '720px', margin: '0 auto' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <div style={{ fontSize: '12px', fontWeight: 700, letterSpacing: '0.08em', textTransform: 'uppercase', opacity: 0.9 }}>
              {menu?.company_name || 'HealthyCafe'}
            </div>
            {menu?.table_display_name && (
              <span style={{
                backgroundColor: 'rgba(255,255,255,0.2)',
                padding: '4px 10px',
                borderRadius: '999px',
                fontSize: '12px',
                fontWeight: 700
              }}>
                {menu.table_display_name}
              </span>
            )}
          </div>
          <h1 style={{ margin: '6px 0 4px', fontSize: '24px', fontWeight: 800, color: '#FFFFFF' }}>
            {menu?.menu_title || 'Our Menu'}
          </h1>
          {menu?.welcome_message && (
            <p style={{ margin: 0, fontSize: '14px', opacity: 0.92, lineHeight: 1.45 }}>
              {menu.welcome_message}
            </p>
          )}
        </div>
      </div>

      <div style={{ maxWidth: '720px', margin: '0 auto', padding: '16px' }}>
        {loading && (
          <div style={{ textAlign: 'center', padding: '40px 16px', color: '#64748B', fontSize: '15px' }}>
            Loading menu...
          </div>
        )}

        {!loading && error && (
          <div style={{ padding: '18px', borderRadius: '12px', backgroundColor: '#FEF2F2', border: '1px solid #FECACA', color: '#991B1B', textAlign: 'center' }}>
            <div style={{ fontSize: '14px', marginBottom: '10px' }}>{error}</div>
            <button
              type="button"
              onClick={loadMenu}
              style={{ padding: '8px 16px', borderRadius: '8px', border: 'none', backgroundColor: accent, color: '#FFF', fontWeight: 600, cursor: 'pointer' }}
            >
              Retry
            </button>
          </div>
        )}

        {!loading && !error && menu && !menu.available && (
          <div style={{ padding: '24px', borderRadius: '14px', backgroundColor: '#FFFBEB', border: '1px solid #FDE68A', color: '#92400E', textAlign: 'center', lineHeight: 1.5 }}>
            <div style={{ fontWeight: 700, fontSize: '16px', marginBottom: '6px' }}>Menu Unavailable</div>
            <div style={{ fontSize: '14px' }}>{menu.message}</div>
          </div>
        )}

        {!loading && !error && menu?.available && (
          <>
            {/* Persistent My Order & Live Order Status */}
            {trackingEnabled && sessionOrders.length > 0 && (
              <div style={{
                marginBottom: '16px',
                backgroundColor: '#FFFFFF',
                borderRadius: '14px',
                border: `2px solid ${accent}`,
                padding: '14px'
              }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginBottom: '10px' }}>
                  <div>
                    <div style={{ fontSize: '15px', fontWeight: 800, color: '#0F172A' }}>
                      My Order ({sessionOrders.length})
                    </div>
                    <div style={{ fontSize: '12px', color: '#475569', fontWeight: 600 }}>
                      Order Status · Total {formatMenuPrice(
                        sessionOrders
                          .filter((o) => !['REJECTED', 'EXPIRED', 'CANCELLED'].includes(o.status))
                          .reduce((sum, o) => sum + Number(o.estimated_total || 0), 0)
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => searchInputRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
                    style={{
                      padding: '6px 12px',
                      borderRadius: '999px',
                      border: `1px solid ${accent}`,
                      backgroundColor: '#ECFDF5',
                      color: accent,
                      fontWeight: 700,
                      fontSize: '12px',
                      cursor: 'pointer'
                    }}
                  >
                    + Add Items
                  </button>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  {sessionOrders.map((ord, idx) => (
                    <div
                      key={ord.id || idx}
                      style={{
                        borderTop: idx > 0 ? '1px solid #E2E8F0' : 'none',
                        paddingTop: idx > 0 ? '8px' : '0'
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                        <span style={{ fontSize: '12px', fontWeight: 700, color: '#334155' }}>
                          {ord.public_order_ref}
                        </span>
                        <span style={{
                          fontSize: '11px',
                          fontWeight: 800,
                          padding: '2px 8px',
                          borderRadius: '999px',
                          backgroundColor: ord.status === 'PENDING' ? '#FEF3C7' : ['REJECTED', 'CANCELLED', 'EXPIRED'].includes(ord.status) ? '#FEE2E2' : '#ECFDF5',
                          color: ord.status === 'PENDING' ? '#92400E' : ['REJECTED', 'CANCELLED', 'EXPIRED'].includes(ord.status) ? '#991B1B' : '#065F46'
                        }}>
                          {QR_ORDER_STATUS_LABELS[ord.status] || ord.status}
                        </span>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginTop: '4px', gap: '8px' }}>
                        <div style={{ fontSize: '13px', color: '#0F172A' }}>
                          {(ord.items || []).map((it, itIdx) => (
                            <div key={it.id || itIdx}>
                              {it.quantity}× {it.product_name}
                            </div>
                          ))}
                        </div>
                        <div style={{ fontSize: '13px', fontWeight: 700, color: '#0F172A', flexShrink: 0 }}>
                          {formatMenuPrice(ord.estimated_total)}
                        </div>
                      </div>
                      {ord.rejection_reason && (
                        <div style={{ marginTop: '4px', fontSize: '12px', color: '#991B1B' }}>
                          Note: {ord.rejection_reason}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Search & Category Filters */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', marginBottom: '16px' }}>
              <input
                ref={searchInputRef}
                type="search"
                aria-label="Search menu"
                placeholder="Search items..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                style={{
                  width: '100%',
                  padding: '12px 14px',
                  borderRadius: '12px',
                  border: '1px solid #CBD5E1',
                  fontSize: '15px',
                  backgroundColor: '#FFFFFF',
                  boxSizing: 'border-box'
                }}
              />

              {menu.categories?.length > 0 && (
                <div style={{ display: 'flex', gap: '8px', overflowX: 'auto', paddingBottom: '4px' }}>
                  <button
                    type="button"
                    onClick={() => setSelectedCategory('ALL')}
                    style={{
                      padding: '8px 14px',
                      borderRadius: '999px',
                      border: `1px solid ${selectedCategory === 'ALL' ? accent : '#CBD5E1'}`,
                      backgroundColor: selectedCategory === 'ALL' ? accent : '#FFFFFF',
                      color: selectedCategory === 'ALL' ? '#FFFFFF' : '#334155',
                      fontSize: '13px',
                      fontWeight: 600,
                      whiteSpace: 'nowrap',
                      cursor: 'pointer'
                    }}
                  >
                    All
                  </button>
                  {menu.categories.map((cat) => (
                    <button
                      key={cat.id}
                      type="button"
                      onClick={() => setSelectedCategory(cat.id)}
                      style={{
                        padding: '8px 14px',
                        borderRadius: '999px',
                        border: `1px solid ${selectedCategory === cat.id ? accent : '#CBD5E1'}`,
                        backgroundColor: selectedCategory === cat.id ? accent : '#FFFFFF',
                        color: selectedCategory === cat.id ? '#FFFFFF' : '#334155',
                        fontSize: '13px',
                        fontWeight: 600,
                        whiteSpace: 'nowrap',
                        cursor: 'pointer'
                      }}
                    >
                      {cat.name}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Empty Menu or No Search Results */}
            {menu.products?.length === 0 ? (
              <div style={{ padding: '32px 16px', textAlign: 'center', backgroundColor: '#FFFFFF', borderRadius: '14px', border: '1px solid #E2E8F0', color: '#64748B' }}>
                No menu items are currently published. Please check back shortly.
              </div>
            ) : filteredProducts.length === 0 ? (
              <div style={{ padding: '32px 16px', textAlign: 'center', backgroundColor: '#FFFFFF', borderRadius: '14px', border: '1px solid #E2E8F0', color: '#64748B' }}>
                No items match &ldquo;{searchQuery}&rdquo;.
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                {filteredProducts.map((item) => {
                  const isSoldOut = item.availability_status === 'SOLD_OUT';
                  const showImg = item.image_url && !brokenImages[item.id];
                  return (
                    <div
                      key={item.id}
                      style={{
                        display: 'flex',
                        gap: '12px',
                        backgroundColor: '#FFFFFF',
                        borderRadius: '14px',
                        border: '1px solid #E2E8F0',
                        padding: '12px',
                        opacity: isSoldOut ? 0.72 : 1,
                        alignItems: 'center'
                      }}
                    >
                      <div style={{
                        width: '84px',
                        height: '84px',
                        borderRadius: '10px',
                        backgroundColor: '#F1F5F9',
                        flexShrink: 0,
                        overflow: 'hidden',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        fontSize: '12px',
                        color: '#94A3B8',
                        fontWeight: 600
                      }}>
                        {showImg ? (
                          <img
                            src={item.image_url}
                            alt={item.name}
                            loading="lazy"
                            decoding="async"
                            onError={() => setBrokenImages((prev) => ({ ...prev, [item.id]: true }))}
                            style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                          />
                        ) : (
                          <span>No Image</span>
                        )}
                      </div>

                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px' }}>
                          <div style={{ fontWeight: 700, fontSize: '15px', color: '#0F172A' }}>
                            {item.name}
                          </div>
                          <div style={{ textAlign: 'right', flexShrink: 0 }}>
                            <div style={{ fontWeight: 800, fontSize: '15px', color: accent }}>
                              {formatMenuPrice(item.display_price)}
                            </div>
                            <div style={{ fontSize: '10px', color: '#64748B' }}>{item.tax_label}</div>
                          </div>
                        </div>

                        {item.description && (
                          <p style={{ margin: '4px 0 6px', fontSize: '13px', color: '#475569', lineHeight: 1.4 }}>
                            {item.description}
                          </p>
                        )}

                        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '4px', alignItems: 'center', justifyContent: 'space-between' }}>
                          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                            {item.is_featured && (
                              <span style={{ fontSize: '11px', fontWeight: 700, padding: '2px 8px', borderRadius: '999px', backgroundColor: '#FEF3C7', color: '#92400E' }}>
                                Featured
                              </span>
                            )}
                            <span style={{
                              fontSize: '11px',
                              fontWeight: 700,
                              padding: '2px 8px',
                              borderRadius: '999px',
                              backgroundColor: isSoldOut ? '#FEE2E2' : '#ECFDF5',
                              color: isSoldOut ? '#991B1B' : '#065F46'
                            }}>
                              {isSoldOut ? 'Sold Out' : 'Available'}
                            </span>
                          </div>

                          {canSelfOrder && !isSoldOut && (() => {
                            const inCart = cart.find((c) => c.productId === item.id);
                            if (!inCart) {
                              return (
                                <button
                                  type="button"
                                  onClick={() => handleAdjustCart(item, 1)}
                                  style={{
                                    padding: '5px 12px',
                                    borderRadius: '999px',
                                    border: `1px solid ${accent}`,
                                    backgroundColor: '#FFFFFF',
                                    color: accent,
                                    fontWeight: 700,
                                    fontSize: '12px',
                                    cursor: 'pointer'
                                  }}
                                >
                                  + Add
                                </button>
                              );
                            }
                            return (
                              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', backgroundColor: accent, color: '#FFFFFF', borderRadius: '999px', padding: '2px 6px' }}>
                                <button
                                  type="button"
                                  onClick={() => handleAdjustCart(item, -1)}
                                  style={{ border: 'none', background: 'transparent', color: '#FFFFFF', fontWeight: 800, cursor: 'pointer', padding: '2px 6px' }}
                                >
                                  −
                                </button>
                                <span style={{ fontSize: '13px', fontWeight: 800, minWidth: '16px', textAlign: 'center' }}>{inCart.quantity}</span>
                                <button
                                  type="button"
                                  onClick={() => handleAdjustCart(item, 1)}
                                  style={{ border: 'none', background: 'transparent', color: '#FFFFFF', fontWeight: 800, cursor: 'pointer', padding: '2px 6px' }}
                                >
                                  +
                                </button>
                              </div>
                            );
                          })()}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>

      {/* Sticky Bottom Cart Bar */}
      {canSelfOrder && cartTotals.totalUnits > 0 && (
        <div style={{
          position: 'fixed',
          bottom: '14px',
          left: '50%',
          transform: 'translateX(-50%)',
          width: 'calc(100% - 24px)',
          maxWidth: '680px',
          backgroundColor: accent,
          color: '#FFFFFF',
          borderRadius: '14px',
          padding: '12px 16px',
          boxShadow: '0 10px 25px rgba(15, 23, 42, 0.22)',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          zIndex: 40
        }}>
          <div>
            <div style={{ fontSize: '13px', fontWeight: 800 }}>
              {cartTotals.totalUnits} {cartTotals.totalUnits === 1 ? 'item' : 'items'} in cart
            </div>
            <div style={{ fontSize: '12px', opacity: 0.9 }}>
              Est. {formatMenuPrice(cartTotals.estimatedDisplayTotal)}
            </div>
          </div>
          <button
            type="button"
            onClick={handleOpenCart}
            style={{
              backgroundColor: '#FFFFFF',
              color: accent,
              border: 'none',
              borderRadius: '10px',
              padding: '8px 16px',
              fontWeight: 800,
              fontSize: '13px',
              cursor: 'pointer'
            }}
          >
            Review Order
          </button>
        </div>
      )}

      {/* Cart Review Modal */}
      {cartOpen && (
        <div style={{
          position: 'fixed',
          inset: 0,
          backgroundColor: 'rgba(15, 23, 42, 0.55)',
          display: 'flex',
          alignItems: 'flex-end',
          justifyContent: 'center',
          zIndex: 50,
          padding: '12px'
        }}>
          <div style={{
            width: '100%',
            maxWidth: '540px',
            maxHeight: '85vh',
            overflowY: 'auto',
            backgroundColor: '#FFFFFF',
            borderRadius: '16px',
            padding: '18px'
          }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
              <h2 style={{ margin: 0, fontSize: '18px', fontWeight: 800 }}>My Order</h2>
              <button type="button" onClick={() => setCartOpen(false)} style={{ border: 'none', background: 'transparent', fontSize: '18px', cursor: 'pointer' }}>✕</button>
            </div>

            {orderError && (
              <div style={{ marginBottom: '10px', padding: '10px', borderRadius: '8px', backgroundColor: '#FEF2F2', color: '#991B1B', fontSize: '13px' }}>
                {orderError}
              </div>
            )}

            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginBottom: '12px' }}>
              {cart.map((item) => (
                <div key={item.productId} style={{ borderBottom: '1px solid #E2E8F0', paddingBottom: '10px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <div style={{ fontWeight: 700, fontSize: '14px' }}>{item.name} × {item.quantity}</div>
                    <div style={{ fontWeight: 700, fontSize: '14px' }}>{formatMenuPrice(Number(item.display_price) * item.quantity)}</div>
                  </div>
                  {specialInstrEnabled && (
                    <input
                      type="text"
                      maxLength={200}
                      placeholder="Item notes (optional, e.g. less sugar)"
                      value={item.preparationInstructions || ''}
                      onChange={(e) => {
                        hasInteractedWithCartRef.current = true;
                        setCart((prev) => updateCartItemInstructions(prev, item.productId, e.target.value));
                      }}
                      style={{ marginTop: '6px', width: '100%', padding: '6px 8px', borderRadius: '6px', border: '1px solid #CBD5E1', fontSize: '12px', boxSizing: 'border-box' }}
                    />
                  )}
                </div>
              ))}
            </div>

            {specialInstrEnabled && (
              <div style={{ marginBottom: '12px' }}>
                <label style={{ display: 'block', fontSize: '12px', fontWeight: 700, marginBottom: '4px' }}>Kitchen Note (optional)</label>
                <input
                  type="text"
                  maxLength={300}
                  placeholder="Any request for kitchen/staff?"
                  value={orderInstructions}
                  onChange={(e) => setOrderInstructions(e.target.value)}
                  style={{ width: '100%', padding: '8px 10px', borderRadius: '8px', border: '1px solid #CBD5E1', fontSize: '13px', boxSizing: 'border-box' }}
                />
              </div>
            )}

            <div style={{ backgroundColor: '#F8FAFC', borderRadius: '10px', padding: '10px 12px', marginBottom: '14px', fontSize: '13px' }}>
              {previewLoading ? (
                <div>Updating total...</div>
              ) : previewQuote ? (
                <>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>Subtotal</span><span>{formatMenuPrice(previewQuote.estimated_subtotal)}</span></div>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>Tax (GST)</span><span>{formatMenuPrice(previewQuote.estimated_tax)}</span></div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 800, fontSize: '15px', marginTop: '4px' }}>
                    <span>Total</span>
                    <span>{formatMenuPrice(previewQuote.estimated_total)}</span>
                  </div>
                </>
              ) : (
                <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 800 }}>
                  <span>Total</span>
                  <span>{formatMenuPrice(cartTotals.estimatedDisplayTotal)}</span>
                </div>
              )}
            </div>

            <button
              type="button"
              disabled={submittingOrder || previewLoading || cart.length === 0}
              onClick={handleSubmitOrder}
              style={{
                width: '100%',
                padding: '12px',
                borderRadius: '10px',
                border: 'none',
                backgroundColor: accent,
                color: '#FFFFFF',
                fontWeight: 800,
                fontSize: '15px',
                cursor: submittingOrder ? 'not-allowed' : 'pointer',
                opacity: submittingOrder ? 0.7 : 1
              }}
            >
              {submittingOrder ? 'Sending Order...' : 'Place Order'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
