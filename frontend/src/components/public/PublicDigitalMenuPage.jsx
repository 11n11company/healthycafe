import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { api } from '../../services/api';
import {
  isValidDigitalMenuToken,
  filterPublicMenuProducts,
  formatMenuPrice
} from '../../utils/digitalMenu';

export function PublicDigitalMenuPage({ publicToken, previewData = null }) {
  const [loading, setLoading] = useState(!previewData);
  const [menu, setMenu] = useState(previewData);
  const [error, setError] = useState('');
  const [selectedCategory, setSelectedCategory] = useState('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [brokenImages, setBrokenImages] = useState({});

  const loadMenu = useCallback(async () => {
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
    setLoading(true);
    setError('');
    try {
      const res = await api.publicDigitalMenu.getMenu(publicToken);
      setMenu(res?.data || res);
    } catch (err) {
      setError(err?.message || 'Unable to load the menu right now. Please try again.');
    } finally {
      setLoading(false);
    }
  }, [publicToken, previewData]);

  useEffect(() => {
    loadMenu();
  }, [loadMenu]);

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
          <h1 style={{ margin: '6px 0 4px', fontSize: '24px', fontWeight: 800 }}>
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
            {/* Search & Category Filters */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', marginBottom: '16px' }}>
              <input
                type="search"
                aria-label="Search menu"
                placeholder="Search dishes, drinks, or descriptions..."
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

                        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '4px' }}>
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
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
