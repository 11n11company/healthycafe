/**
 * HealthyCafe Cloud POS — Administrator-Managed QR Digital Menu Service (Feature 11)
 *
 * Read-only public catalog integrated with authoritative products, categories,
 * GST pricing (gst-calculation.service.js), inventory availability, and restaurant_tables.
 * Does NOT create orders, carts, table sessions, KOTs, invoices, customers, or loyalty records.
 */

const crypto = require('crypto');
const QRCode = require('qrcode');
const { pool } = require('../config/database');
const { calculateLineTax } = require('./gst-calculation.service');
const { stringToPaise, paiseToString } = require('../utils/tax-decimal');
const { recordAuditEventTx } = require('./audit.service');
const { resolvePublicFrontendOrigin } = require('./customer-registration-qr.service');
const { publishStaffDomainEvent, publishPublicMenuEvent } = require('./realtime-events.service');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_REGEX = /^[A-Za-z0-9_-]{16,80}$/;
const HEX_COLOR_REGEX = /^#[0-9A-Fa-f]{6}$/;

class DigitalMenuError extends Error {
  constructor(message, code = 'DIGITAL_MENU_ERROR', statusCode = 400, details = null) {
    super(message);
    this.name = 'DigitalMenuError';
    this.code = code;
    this.statusCode = statusCode;
    if (details) this.details = details;
  }
}

function validateUuid(id, label = 'ID') {
  if (!id || typeof id !== 'string' || !UUID_REGEX.test(id.trim())) {
    throw new DigitalMenuError(`Invalid ${label} format.`, 'INVALID_ID', 400);
  }
  return id.trim();
}

function generateOpaqueToken() {
  return crypto.randomBytes(24).toString('base64url');
}

function buildPublicMenuUrl(publicToken) {
  const origin = resolvePublicFrontendOrigin();
  return `${origin}/menu/${encodeURIComponent(publicToken)}`;
}

const SAFE_LOCAL_MEDIA_PATH = /^\/api\/v1\/media\/product-images\/[a-f0-9]{32}\.(jpg|png|webp)$/;

function sanitizePublicImageUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (SAFE_LOCAL_MEDIA_PATH.test(trimmed)) {
    return trimmed;
  }
  const r2Base = (process.env.R2_MEDIA_PUBLIC_URL || process.env.R2_PUBLIC_BASE_URL || '').trim();
  if (r2Base) {
    try {
      const allowedOrigin = new URL(r2Base).origin;
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'https:' && !parsed.username && !parsed.password && parsed.origin === allowedOrigin) {
        return parsed.toString();
      }
    } catch {
      // reject invalid URLs
    }
  }
  return null;
}

function computeAuthoritativePublicPrice(row) {
  const unitPricePaise = stringToPaise(String(row.base_price ?? '0.00'));
  const isTaxInclusive = Boolean(row.is_tax_inclusive);
  const taxRatePct = Number(row.rate_percentage || 0);
  const cessRatePct = Number(row.cess_rate || 0);
  const taxRateHundredths = BigInt(Math.round(taxRatePct * 100));
  const cessRateHundredths = BigInt(Math.round(cessRatePct * 100));

  const calc = calculateLineTax({
    unitPricePaise,
    quantity: 1n,
    isTaxInclusive,
    taxRateHundredths,
    cessRateHundredths,
    isInterstate: false
  });

  return {
    base_price: paiseToString(unitPricePaise),
    display_price: paiseToString(calc.lineTotalPaise),
    is_tax_inclusive: isTaxInclusive,
    tax_rate_percent: taxRatePct,
    tax_label: isTaxInclusive
      ? 'Incl. of all taxes'
      : (taxRatePct > 0 ? `+ ${taxRatePct}% GST` : 'Tax exempt')
  };
}

async function getOrInitMenuSettingsTx(client, companyId) {
  await client.query(
    `INSERT INTO digital_menu_settings (company_id)
     VALUES ($1)
     ON CONFLICT (company_id) DO NOTHING`,
    [companyId]
  );
  const res = await client.query(
    `SELECT * FROM digital_menu_settings WHERE company_id = $1`,
    [companyId]
  );
  return res.rows[0];
}

async function getDigitalMenuSettings(companyId, dbPool = pool) {
  const client = await dbPool.connect();
  try {
    return await getOrInitMenuSettingsTx(client, companyId);
  } finally {
    client.release();
  }
}

async function updateDigitalMenuSettings(companyId, userId, payload = {}, dbPool = pool, auditContext = {}) {
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const cur = await getOrInitMenuSettingsTx(client, companyId);

    const enabledRaw = payload.digitalMenuEnabled ?? payload.digital_menu_enabled;
    if (enabledRaw !== undefined && typeof enabledRaw !== 'boolean') {
      throw new DigitalMenuError('digitalMenuEnabled must be a boolean.', 'INVALID_SETTINGS', 400);
    }
    const nextEnabled = enabledRaw !== undefined ? enabledRaw : Boolean(cur.digital_menu_enabled);

    const rawTitle = payload.menuTitle ?? payload.menu_title ?? cur.menu_title;
    const nextTitle = typeof rawTitle === 'string' ? rawTitle.trim() : '';
    if (nextTitle.length < 2 || nextTitle.length > 150) {
      throw new DigitalMenuError('Menu title must be between 2 and 150 characters.', 'INVALID_MENU_TITLE', 400);
    }

    const rawWelcome = payload.welcomeMessage ?? payload.welcome_message ?? cur.welcome_message;
    const nextWelcome = typeof rawWelcome === 'string' ? rawWelcome.trim() : '';
    if (nextWelcome.length < 2 || nextWelcome.length > 500) {
      throw new DigitalMenuError('Welcome message must be between 2 and 500 characters.', 'INVALID_WELCOME_MESSAGE', 400);
    }

    const rawColor = payload.accentColor ?? payload.accent_color ?? cur.accent_color;
    const nextColor = typeof rawColor === 'string' ? rawColor.trim() : '';
    if (!HEX_COLOR_REGEX.test(nextColor)) {
      throw new DigitalMenuError('Accent color must be a valid 6-digit hex color (e.g. #065F46).', 'INVALID_ACCENT_COLOR', 400);
    }

    const showSoldOutRaw = payload.showSoldOutItems ?? payload.show_sold_out_items;
    if (showSoldOutRaw !== undefined && typeof showSoldOutRaw !== 'boolean') {
      throw new DigitalMenuError('showSoldOutItems must be a boolean.', 'INVALID_SETTINGS', 400);
    }
    const nextShowSoldOut = showSoldOutRaw !== undefined ? showSoldOutRaw : Boolean(cur.show_sold_out_items);

    const upd = await client.query(
      `UPDATE digital_menu_settings
       SET digital_menu_enabled = $1,
           menu_title = $2,
           welcome_message = $3,
           accent_color = $4,
           show_sold_out_items = $5,
           menu_revision = menu_revision + 1,
           published_at = clock_timestamp(),
           updated_by = $6,
           updated_at = clock_timestamp()
       WHERE company_id = $7
       RETURNING *`,
      [nextEnabled, nextTitle, nextWelcome, nextColor, nextShowSoldOut, userId, companyId]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: nextEnabled !== cur.digital_menu_enabled
        ? (nextEnabled ? 'DIGITAL_MENU_ENABLED' : 'DIGITAL_MENU_DISABLED')
        : 'DIGITAL_MENU_SETTINGS_UPDATED',
      entityType: 'DIGITAL_MENU_SETTINGS',
      entityId: companyId,
      oldValues: {
        digital_menu_enabled: cur.digital_menu_enabled,
        menu_title: cur.menu_title,
        accent_color: cur.accent_color
      },
      newValues: {
        digital_menu_enabled: nextEnabled,
        menu_title: nextTitle,
        accent_color: nextColor,
        show_sold_out_items: nextShowSoldOut,
        menu_revision: upd.rows[0].menu_revision
      },
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });

    await client.query('COMMIT');
    publishStaffDomainEvent(companyId, 'menu', 'MENU_UPDATED');
    publishPublicMenuEvent(companyId, { type: 'MENU_UPDATED' });
    return upd.rows[0];
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function getAdminMenuCatalog(companyId, dbPool = pool) {
  const settings = await getDigitalMenuSettings(companyId, dbPool);

  const [catRes, prodRes] = await Promise.all([
    dbPool.query(
      `SELECT c.id, c.name, c.is_active AS pos_active, c.display_order AS pos_order,
              COALESCE(dmcs.is_visible, FALSE) AS is_visible,
              dmcs.display_name,
              COALESCE(dmcs.display_order, c.display_order, 0) AS display_order
       FROM categories c
       LEFT JOIN digital_menu_category_settings dmcs
         ON dmcs.category_id = c.id AND dmcs.company_id = c.company_id
       WHERE c.company_id = $1
       ORDER BY COALESCE(dmcs.display_order, c.display_order, 0) ASC, c.name ASC`,
      [companyId]
    ),
    dbPool.query(
      `SELECT p.id, p.category_id, p.name, p.base_price, p.is_tax_inclusive,
              p.is_active AS pos_active, p.description AS pos_description, p.image_url,
              tr.rate_percentage, tr.cess_rate,
              COALESCE(dmps.is_visible, FALSE) AS is_visible,
              dmps.public_description,
              COALESCE(dmps.display_order, 0) AS display_order,
              COALESCE(dmps.is_featured, FALSE) AS is_featured,
              COALESCE(dmps.manual_sold_out, FALSE) AS manual_sold_out
       FROM products p
       LEFT JOIN tax_rates tr ON tr.id = p.tax_rate_id AND tr.company_id = p.company_id
       LEFT JOIN digital_menu_product_settings dmps
         ON dmps.product_id = p.id AND dmps.company_id = p.company_id
       WHERE p.company_id = $1
       ORDER BY COALESCE(dmps.display_order, 0) ASC, p.name ASC`,
      [companyId]
    )
  ]);

  return {
    settings,
    categories: catRes.rows,
    products: prodRes.rows.map((p) => ({
      id: p.id,
      category_id: p.category_id,
      name: p.name,
      pos_active: Boolean(p.pos_active),
      image_url: sanitizePublicImageUrl(p.image_url),
      pos_description: p.pos_description || '',
      is_visible: Boolean(p.is_visible),
      public_description: p.public_description || '',
      display_order: Number(p.display_order || 0),
      is_featured: Boolean(p.is_featured),
      manual_sold_out: Boolean(p.manual_sold_out),
      ...computeAuthoritativePublicPrice(p)
    }))
  };
}

async function saveMenuCatalogVisibility(companyId, userId, payload = {}, dbPool = pool, auditContext = {}) {
  const categories = Array.isArray(payload.categories) ? payload.categories : [];
  const products = Array.isArray(payload.products) ? payload.products : [];

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    await getOrInitMenuSettingsTx(client, companyId);

    for (const c of categories) {
      const catId = validateUuid(c.categoryId || c.category_id || c.id, 'Category ID');
      const owns = await client.query(`SELECT id FROM categories WHERE id = $1 AND company_id = $2`, [catId, companyId]);
      if (owns.rows.length === 0) {
        throw new DigitalMenuError('Category not found in company.', 'CATEGORY_NOT_FOUND', 404);
      }
      const isVisible = Boolean(c.isVisible ?? c.is_visible);
      const displayName = typeof (c.displayName ?? c.display_name) === 'string' && (c.displayName ?? c.display_name).trim()
        ? (c.displayName ?? c.display_name).trim().slice(0, 120)
        : null;
      const displayOrder = Number.isInteger(Number(c.displayOrder ?? c.display_order))
        ? Number(c.displayOrder ?? c.display_order)
        : 0;

      await client.query(
        `INSERT INTO digital_menu_category_settings (company_id, category_id, is_visible, display_name, display_order, updated_by, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp())
         ON CONFLICT (company_id, category_id) DO UPDATE
         SET is_visible = EXCLUDED.is_visible,
             display_name = EXCLUDED.display_name,
             display_order = EXCLUDED.display_order,
             updated_by = EXCLUDED.updated_by,
             updated_at = clock_timestamp()`,
        [companyId, catId, isVisible, displayName, displayOrder, userId]
      );
    }

    for (const p of products) {
      const prodId = validateUuid(p.productId || p.product_id || p.id, 'Product ID');
      const owns = await client.query(`SELECT id FROM products WHERE id = $1 AND company_id = $2`, [prodId, companyId]);
      if (owns.rows.length === 0) {
        throw new DigitalMenuError('Product not found in company.', 'PRODUCT_NOT_FOUND', 404);
      }
      const isVisible = Boolean(p.isVisible ?? p.is_visible);
      const publicDesc = typeof (p.publicDescription ?? p.public_description) === 'string' && (p.publicDescription ?? p.public_description).trim()
        ? (p.publicDescription ?? p.public_description).trim().slice(0, 500)
        : null;
      const displayOrder = Number.isInteger(Number(p.displayOrder ?? p.display_order))
        ? Number(p.displayOrder ?? p.display_order)
        : 0;
      const isFeatured = Boolean(p.isFeatured ?? p.is_featured);
      const manualSoldOut = Boolean(p.manualSoldOut ?? p.manual_sold_out);

      await client.query(
        `INSERT INTO digital_menu_product_settings (
           company_id, product_id, is_visible, public_description, display_order, is_featured, manual_sold_out, updated_by, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, clock_timestamp())
         ON CONFLICT (company_id, product_id) DO UPDATE
         SET is_visible = EXCLUDED.is_visible,
             public_description = EXCLUDED.public_description,
             display_order = EXCLUDED.display_order,
             is_featured = EXCLUDED.is_featured,
             manual_sold_out = EXCLUDED.manual_sold_out,
             updated_by = EXCLUDED.updated_by,
             updated_at = clock_timestamp()`,
        [companyId, prodId, isVisible, publicDesc, displayOrder, isFeatured, manualSoldOut, userId]
      );
    }

    const revUpd = await client.query(
      `UPDATE digital_menu_settings
       SET menu_revision = menu_revision + 1, published_at = clock_timestamp(), updated_by = $1, updated_at = clock_timestamp()
       WHERE company_id = $2
       RETURNING menu_revision`,
      [userId, companyId]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'DIGITAL_MENU_CATALOG_UPDATED',
      entityType: 'DIGITAL_MENU_SETTINGS',
      entityId: companyId,
      newValues: {
        updated_categories: categories.length,
        updated_products: products.length,
        menu_revision: revUpd.rows[0]?.menu_revision || 1
      },
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });

    await client.query('COMMIT');
    publishStaffDomainEvent(companyId, 'menu', 'MENU_UPDATED');
    publishPublicMenuEvent(companyId, { type: 'MENU_UPDATED' });
    return { updated: true, menu_revision: revUpd.rows[0]?.menu_revision || 1 };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

function mapQrRow(row) {
  let menuUrl = null;
  try {
    menuUrl = buildPublicMenuUrl(row.public_token);
  } catch {
    menuUrl = `/menu/${encodeURIComponent(row.public_token)}`;
  }
  return {
    id: row.id,
    company_id: row.company_id,
    qr_type: row.qr_type,
    table_id: row.table_id || null,
    table_number: row.table_number ?? null,
    table_name: row.table_name || null,
    label: row.label,
    public_token: row.public_token,
    menu_url: menuUrl,
    is_active: Boolean(row.is_active),
    expires_at: row.expires_at || null,
    deactivated_at: row.deactivated_at || null,
    rotated_at: row.rotated_at || null,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

async function listDigitalMenuQrCodes(companyId, dbPool = pool) {
  const res = await dbPool.query(
    `SELECT q.*, rt.table_number, rt.name AS table_name, rt.is_active AS table_active
     FROM digital_menu_qr_codes q
     LEFT JOIN restaurant_tables rt ON rt.id = q.table_id AND rt.company_id = q.company_id
     WHERE q.company_id = $1
     ORDER BY q.created_at DESC, q.id DESC`,
    [companyId]
  );
  return res.rows.map(mapQrRow);
}

async function createDigitalMenuQrCode(companyId, userId, payload = {}, dbPool = pool, auditContext = {}) {
  const qrType = String(payload.qrType || payload.qr_type || '').trim().toUpperCase();
  if (qrType !== 'GENERAL_MENU' && qrType !== 'TABLE_MENU') {
    throw new DigitalMenuError('qrType must be GENERAL_MENU or TABLE_MENU.', 'INVALID_QR_TYPE', 400);
  }

  const label = typeof payload.label === 'string' ? payload.label.trim() : '';
  if (label.length < 2 || label.length > 120) {
    throw new DigitalMenuError('QR label must be between 2 and 120 characters.', 'INVALID_QR_LABEL', 400);
  }

  let tableId = null;
  if (qrType === 'TABLE_MENU') {
    tableId = validateUuid(payload.tableId || payload.table_id, 'Table ID');
  }

  let expiresAt = null;
  const rawExp = payload.expiresAt ?? payload.expires_at;
  if (rawExp !== null && rawExp !== undefined && rawExp !== '') {
    const d = new Date(rawExp);
    if (Number.isNaN(d.getTime())) {
      throw new DigitalMenuError('Invalid expiration timestamp.', 'INVALID_EXPIRY', 400);
    }
    expiresAt = d.toISOString();
  }

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');

    let tableInfo = { table_number: null, table_name: null };
    if (qrType === 'TABLE_MENU') {
      const tblRes = await client.query(
        `SELECT id, table_number, name, is_active FROM restaurant_tables WHERE id = $1 AND company_id = $2 LIMIT 1`,
        [tableId, companyId]
      );
      if (tblRes.rows.length === 0 || !tblRes.rows[0].is_active) {
        throw new DigitalMenuError('Selected dining table is not active or not found.', 'TABLE_NOT_FOUND', 404);
      }
      tableInfo = { table_number: tblRes.rows[0].table_number, table_name: tblRes.rows[0].name };
    }

    const token = generateOpaqueToken();
    const ins = await client.query(
      `INSERT INTO digital_menu_qr_codes (
         company_id, qr_type, table_id, label, public_token, is_active, expires_at, created_by, updated_by
       ) VALUES ($1, $2, $3, $4, $5, TRUE, $6, $7, $7)
       RETURNING *`,
      [companyId, qrType, tableId, label, token, expiresAt, userId]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'DIGITAL_MENU_QR_CREATED',
      entityType: 'DIGITAL_MENU_QR',
      entityId: ins.rows[0].id,
      newValues: { qr_type: qrType, table_id: tableId, label },
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });

    await client.query('COMMIT');
    publishStaffDomainEvent(companyId, 'menu', 'MENU_UPDATED');
    return mapQrRow({ ...ins.rows[0], ...tableInfo });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.code === '23505' && String(err.constraint || '').includes('uq_dmqc_active_table_qr')) {
      throw new DigitalMenuError('An active QR code already exists for this table. Rotate or deactivate it first.', 'ACTIVE_TABLE_QR_EXISTS', 409);
    }
    throw err;
  } finally {
    client.release();
  }
}

async function setDigitalMenuQrStatus(companyId, userId, qrId, isActive, dbPool = pool, auditContext = {}) {
  const validId = validateUuid(qrId, 'QR ID');
  const nextActive = Boolean(isActive);
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const curRes = await client.query(
      `SELECT * FROM digital_menu_qr_codes WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [validId, companyId]
    );
    if (curRes.rows.length === 0) {
      throw new DigitalMenuError('Digital menu QR code not found.', 'QR_NOT_FOUND', 404);
    }

    const upd = await client.query(
      `UPDATE digital_menu_qr_codes
       SET is_active = $1,
           deactivated_at = CASE WHEN $1 THEN NULL ELSE clock_timestamp() END,
           updated_by = $2,
           updated_at = clock_timestamp()
       WHERE id = $3 AND company_id = $4
       RETURNING *`,
      [nextActive, userId, validId, companyId]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: nextActive ? 'DIGITAL_MENU_QR_ACTIVATED' : 'DIGITAL_MENU_QR_DEACTIVATED',
      entityType: 'DIGITAL_MENU_QR',
      entityId: validId,
      newValues: { is_active: nextActive },
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });

    await client.query('COMMIT');
    publishStaffDomainEvent(companyId, 'menu', 'MENU_UPDATED');
    publishPublicMenuEvent(companyId, { type: 'MENU_UPDATED' });
    return mapQrRow(upd.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.code === '23505') {
      throw new DigitalMenuError('An active QR code already exists for this table.', 'ACTIVE_TABLE_QR_EXISTS', 409);
    }
    throw err;
  } finally {
    client.release();
  }
}

async function rotateDigitalMenuQrToken(companyId, userId, qrId, dbPool = pool, auditContext = {}) {
  const validId = validateUuid(qrId, 'QR ID');
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const curRes = await client.query(
      `SELECT * FROM digital_menu_qr_codes WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [validId, companyId]
    );
    if (curRes.rows.length === 0) {
      throw new DigitalMenuError('Digital menu QR code not found.', 'QR_NOT_FOUND', 404);
    }

    const newToken = generateOpaqueToken();
    const upd = await client.query(
      `UPDATE digital_menu_qr_codes
       SET public_token = $1, rotated_at = clock_timestamp(), updated_by = $2, updated_at = clock_timestamp()
       WHERE id = $3 AND company_id = $4
       RETURNING *`,
      [newToken, userId, validId, companyId]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'DIGITAL_MENU_QR_ROTATED',
      entityType: 'DIGITAL_MENU_QR',
      entityId: validId,
      newValues: { rotated: true },
      ipAddress: auditContext.ipAddress || null,
      userAgent: auditContext.userAgent || null
    });

    await client.query('COMMIT');
    publishStaffDomainEvent(companyId, 'menu', 'MENU_UPDATED');
    publishPublicMenuEvent(companyId, { type: 'MENU_UPDATED' });
    return mapQrRow(upd.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function generateDigitalMenuQrAssets(companyId, qrId, dbPool = pool) {
  const validId = validateUuid(qrId, 'QR ID');
  const res = await dbPool.query(
    `SELECT q.*, rt.table_number, rt.name AS table_name, c.trade_name, c.legal_name
     FROM digital_menu_qr_codes q
     JOIN companies c ON c.id = q.company_id
     LEFT JOIN restaurant_tables rt ON rt.id = q.table_id AND rt.company_id = q.company_id
     WHERE q.id = $1 AND q.company_id = $2
     LIMIT 1`,
    [validId, companyId]
  );
  if (res.rows.length === 0) {
    throw new DigitalMenuError('Digital menu QR code not found.', 'QR_NOT_FOUND', 404);
  }
  const row = res.rows[0];
  const url = buildPublicMenuUrl(row.public_token);

  const [pngDataUrl, svgString] = await Promise.all([
    QRCode.toDataURL(url, {
      errorCorrectionLevel: 'M',
      margin: 4,
      width: 512,
      color: { dark: '#000000', light: '#FFFFFF' }
    }),
    QRCode.toString(url, {
      type: 'svg',
      errorCorrectionLevel: 'M',
      margin: 4,
      color: { dark: '#000000', light: '#FFFFFF' }
    })
  ]);

  return {
    id: row.id,
    qr_type: row.qr_type,
    label: row.label,
    table_number: row.table_number ?? null,
    table_name: row.table_name || null,
    company_name: row.trade_name || row.legal_name || 'HealthyCafe',
    menu_url: url,
    png_data_url: pngDataUrl,
    svg: svgString
  };
}

/**
 * Single batched query fetching public categories & products with tracked inventory availability.
 * Zero N+1 queries; never exposes internal costs, stock quantities, or recipes.
 */
async function fetchMenuCatalogPayload(companyId, showSoldOutItems, dbPool = pool) {
  const [catRes, prodRes] = await Promise.all([
    dbPool.query(
      `SELECT c.id,
              COALESCE(NULLIF(TRIM(dmcs.display_name), ''), c.name) AS display_name,
              COALESCE(dmcs.display_order, c.display_order, 0) AS display_order
       FROM categories c
       JOIN digital_menu_category_settings dmcs
         ON dmcs.category_id = c.id AND dmcs.company_id = c.company_id
       WHERE c.company_id = $1
         AND c.is_active = TRUE
         AND dmcs.is_visible = TRUE
       ORDER BY COALESCE(dmcs.display_order, c.display_order, 0) ASC, c.name ASC
       LIMIT 100`,
      [companyId]
    ),
    dbPool.query(
      `WITH stock_totals AS (
         SELECT sb.inventory_item_id,
                SUM(GREATEST(0, sb.quantity_on_hand - sb.reserved_quantity)) AS net_available
         FROM stock_balances sb
         JOIN stock_locations sl
           ON sl.id = sb.location_id AND sl.company_id = sb.company_id
         WHERE sb.company_id = $1
           AND sl.is_active = TRUE
           AND sl.is_default = TRUE
         GROUP BY sb.inventory_item_id
       ),
       mapping_avail AS (
         SELECT pim.product_id,
                BOOL_AND(COALESCE(st.net_available, 0) >= pim.quantity_multiplier) AS mapping_in_stock
         FROM product_inventory_mappings pim
         LEFT JOIN stock_totals st ON st.inventory_item_id = pim.inventory_item_id
         WHERE pim.company_id = $1 AND pim.is_active = TRUE
         GROUP BY pim.product_id
       ),
       recipe_avail AS (
         SELECT pr.product_id,
                BOOL_AND(COALESCE(st.net_available, 0) >= (rc.quantity / GREATEST(1, pr.yield_quantity))) AS recipe_in_stock
         FROM product_recipes pr
         JOIN recipe_components rc ON rc.recipe_id = pr.id AND rc.company_id = pr.company_id
         LEFT JOIN stock_totals st ON st.inventory_item_id = rc.inventory_item_id
         WHERE pr.company_id = $1 AND pr.is_active = TRUE
         GROUP BY pr.product_id
       )
       SELECT p.id,
              p.category_id,
              p.name,
              p.base_price,
              p.is_tax_inclusive,
              p.image_url,
              COALESCE(NULLIF(TRIM(dmps.public_description), ''), p.description, '') AS description,
              COALESCE(dmps.display_order, 0) AS display_order,
              COALESCE(dmps.is_featured, FALSE) AS is_featured,
              COALESCE(dmps.manual_sold_out, FALSE) AS manual_sold_out,
              tr.rate_percentage,
              tr.cess_rate,
              CASE
                WHEN COALESCE(dmps.manual_sold_out, FALSE) THEN FALSE
                WHEN ma.product_id IS NOT NULL AND NOT ma.mapping_in_stock THEN FALSE
                WHEN ra.product_id IS NOT NULL AND NOT ra.recipe_in_stock THEN FALSE
                ELSE TRUE
              END AS is_available
       FROM products p
       JOIN categories c ON c.id = p.category_id AND c.company_id = p.company_id
       JOIN digital_menu_category_settings dmcs
         ON dmcs.category_id = c.id AND dmcs.company_id = c.company_id
       JOIN digital_menu_product_settings dmps
         ON dmps.product_id = p.id AND dmps.company_id = p.company_id
       LEFT JOIN tax_rates tr ON tr.id = p.tax_rate_id AND tr.company_id = p.company_id
       LEFT JOIN mapping_avail ma ON ma.product_id = p.id
       LEFT JOIN recipe_avail ra ON ra.product_id = p.id
       WHERE p.company_id = $1
         AND p.is_active = TRUE
         AND c.is_active = TRUE
         AND dmcs.is_visible = TRUE
         AND dmps.is_visible = TRUE
       ORDER BY COALESCE(dmps.is_featured, FALSE) DESC, COALESCE(dmps.display_order, 0) ASC, p.name ASC
       LIMIT 500`,
      [companyId]
    )
  ]);

  const categories = catRes.rows.map((c) => ({
    id: c.id,
    name: c.display_name,
    display_order: Number(c.display_order || 0)
  }));

  const products = prodRes.rows
    .filter((p) => showSoldOutItems || p.is_available)
    .map((p) => ({
      id: p.id,
      category_id: p.category_id,
      name: p.name,
      description: p.description || '',
      image_url: sanitizePublicImageUrl(p.image_url),
      is_featured: Boolean(p.is_featured),
      availability_status: p.is_available ? 'AVAILABLE' : 'SOLD_OUT',
      display_order: Number(p.display_order || 0),
      ...computeAuthoritativePublicPrice(p)
    }));

  return { categories, products };
}

/**
 * Lightweight token -> companyId lookup for public digital menu SSE stream.
 */
async function resolvePublicMenuCompanyId(rawToken, dbPool = pool) {
  const token = typeof rawToken === 'string' ? rawToken.trim() : '';
  if (!TOKEN_REGEX.test(token)) return null;
  const res = await dbPool.query(
    `SELECT q.company_id
     FROM digital_menu_qr_codes q
     JOIN companies c ON c.id = q.company_id
     WHERE q.public_token = $1
       AND q.is_active = TRUE
       AND c.is_active = TRUE
       AND (q.expires_at IS NULL OR q.expires_at > CURRENT_TIMESTAMP)
     LIMIT 1`,
    [token]
  );
  return res.rows[0]?.company_id || null;
}

/**
 * Unauthenticated public digital menu lookup by opaque token.
 */
async function getPublicDigitalMenuByToken(rawToken, dbPool = pool) {
  const token = typeof rawToken === 'string' ? rawToken.trim() : '';
  if (!TOKEN_REGEX.test(token)) {
    return {
      available: false,
      reason_code: 'QR_INVALID',
      message: 'This digital menu QR code is invalid or no longer active.'
    };
  }

  const qrRes = await dbPool.query(
    `SELECT q.id AS qr_id, q.company_id, q.qr_type, q.table_id, q.is_active AS qr_active, q.expires_at,
            c.trade_name, c.legal_name, c.is_active AS company_active,
            rt.table_number, rt.name AS table_name, rt.is_active AS table_active,
            COALESCE(s.digital_menu_enabled, FALSE) AS digital_menu_enabled,
            COALESCE(s.menu_title, 'Our Menu') AS menu_title,
            COALESCE(s.welcome_message, 'Explore our freshly prepared food and beverages.') AS welcome_message,
            COALESCE(s.accent_color, '#065F46') AS accent_color,
            COALESCE(s.show_sold_out_items, TRUE) AS show_sold_out_items,
            COALESCE(s.menu_revision, 1) AS menu_revision,
            COALESCE(qos.qr_ordering_enabled, FALSE) AS qr_ordering_enabled,
            COALESCE(qos.customer_tracking_enabled, TRUE) AS customer_tracking_enabled,
            COALESCE(qos.special_instructions_enabled, TRUE) AS special_instructions_enabled,
            COALESCE(qos.max_qty_per_item, 10) AS max_qty_per_item,
            COALESCE(qos.max_distinct_items_per_order, 20) AS max_distinct_items_per_order,
            COALESCE(qos.max_total_units_per_order, 40) AS max_total_units_per_order
     FROM digital_menu_qr_codes q
     JOIN companies c ON c.id = q.company_id
     LEFT JOIN restaurant_tables rt ON rt.id = q.table_id AND rt.company_id = q.company_id
     LEFT JOIN digital_menu_settings s ON s.company_id = q.company_id
     LEFT JOIN qr_ordering_settings qos ON qos.company_id = q.company_id
     WHERE q.public_token = $1
     LIMIT 1`,
    [token]
  );

  if (qrRes.rows.length === 0 || !qrRes.rows[0].company_active) {
    return {
      available: false,
      reason_code: 'QR_INVALID',
      message: 'This digital menu QR code is invalid or no longer active.'
    };
  }

  const row = qrRes.rows[0];
  const companyName = row.trade_name || row.legal_name || 'HealthyCafe';

  if (!row.digital_menu_enabled) {
    return {
      available: false,
      reason_code: 'MENU_DISABLED',
      company_name: companyName,
      message: 'Our digital menu is currently unavailable. Please ask our staff for assistance.'
    };
  }

  if (!row.qr_active) {
    return {
      available: false,
      reason_code: 'QR_DISABLED',
      company_name: companyName,
      message: 'This menu QR code has been deactivated.'
    };
  }

  if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) {
    return {
      available: false,
      reason_code: 'QR_EXPIRED',
      company_name: companyName,
      message: 'This menu QR code has expired.'
    };
  }

  if (row.qr_type === 'TABLE_MENU' && !row.table_active) {
    return {
      available: false,
      reason_code: 'TABLE_UNAVAILABLE',
      company_name: companyName,
      message: 'This table is currently unavailable for digital menu browsing.'
    };
  }

  const { categories, products } = await fetchMenuCatalogPayload(row.company_id, Boolean(row.show_sold_out_items), dbPool);

  return {
    available: true,
    company_name: companyName,
    company_logo_url: null,
    menu_title: row.menu_title,
    welcome_message: row.welcome_message,
    accent_color: row.accent_color,
    qr_type: row.qr_type,
    table_display_name: row.qr_type === 'TABLE_MENU'
      ? (row.table_name ? `${row.table_name} (Table ${row.table_number})` : `Table ${row.table_number}`)
      : null,
    table_number: row.qr_type === 'TABLE_MENU' ? Number(row.table_number) : null,
    menu_revision: Number(row.menu_revision || 1),
    self_ordering: row.qr_type === 'TABLE_MENU'
      ? {
          enabled: Boolean(row.qr_ordering_enabled),
          customer_tracking_enabled: Boolean(row.customer_tracking_enabled),
          special_instructions_enabled: Boolean(row.special_instructions_enabled),
          max_qty_per_item: Number(row.max_qty_per_item || 10),
          max_distinct_items_per_order: Number(row.max_distinct_items_per_order || 20),
          max_total_units_per_order: Number(row.max_total_units_per_order || 40)
        }
      : { enabled: false },
    categories,
    products
  };
}

/**
 * Authenticated administrator preview (includes unpublished configuration).
 */
async function getAdminDigitalMenuPreview(companyId, dbPool = pool) {
  const compRes = await dbPool.query(
    `SELECT trade_name, legal_name FROM companies WHERE id = $1 LIMIT 1`,
    [companyId]
  );
  const settings = await getDigitalMenuSettings(companyId, dbPool);
  const { categories, products } = await fetchMenuCatalogPayload(companyId, Boolean(settings.show_sold_out_items), dbPool);
  const companyName = compRes.rows[0]?.trade_name || compRes.rows[0]?.legal_name || 'HealthyCafe';

  return {
    available: true,
    is_preview: true,
    digital_menu_enabled: Boolean(settings.digital_menu_enabled),
    company_name: companyName,
    company_logo_url: null,
    menu_title: settings.menu_title,
    welcome_message: settings.welcome_message,
    accent_color: settings.accent_color,
    qr_type: 'GENERAL_MENU',
    table_display_name: null,
    menu_revision: Number(settings.menu_revision || 1),
    categories,
    products
  };
}

module.exports = {
  DigitalMenuError,
  sanitizePublicImageUrl,
  computeAuthoritativePublicPrice,
  getDigitalMenuSettings,
  updateDigitalMenuSettings,
  getAdminMenuCatalog,
  saveMenuCatalogVisibility,
  listDigitalMenuQrCodes,
  createDigitalMenuQrCode,
  setDigitalMenuQrStatus,
  rotateDigitalMenuQrToken,
  generateDigitalMenuQrAssets,
  getPublicDigitalMenuByToken,
  resolvePublicMenuCompanyId,
  getAdminDigitalMenuPreview
};
