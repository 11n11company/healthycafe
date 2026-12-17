/**
 * Pure frontend helpers for Feature 11: Administrator-Managed QR Digital Menu.
 */

const TOKEN_REGEX = /^[A-Za-z0-9_-]{16,80}$/;
const HEX_COLOR_REGEX = /^#[0-9A-Fa-f]{6}$/;

export function extractDigitalMenuTokenFromPath(pathname = '') {
  const match = String(pathname || '').match(/^\/menu\/([^/?#]+)/);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

export function isValidDigitalMenuToken(token) {
  return typeof token === 'string' && TOKEN_REGEX.test(token.trim());
}

export function validateDigitalMenuSettings(form = {}) {
  const errors = [];
  const title = String(form.menu_title || '').trim();
  if (title.length < 2 || title.length > 150) {
    errors.push('Menu title must be between 2 and 150 characters.');
  }
  const welcome = String(form.welcome_message || '').trim();
  if (welcome.length < 2 || welcome.length > 500) {
    errors.push('Welcome message must be between 2 and 500 characters.');
  }
  const color = String(form.accent_color || '').trim();
  if (!HEX_COLOR_REGEX.test(color)) {
    errors.push('Accent color must be a valid 6-digit hex color (e.g. #065F46).');
  }
  return { valid: errors.length === 0, errors };
}

export function filterPublicMenuProducts(products = [], { categoryId = 'ALL', searchQuery = '' } = {}) {
  const q = String(searchQuery || '').trim().toLowerCase();
  return (Array.isArray(products) ? products : []).filter((p) => {
    if (categoryId && categoryId !== 'ALL' && p.category_id !== categoryId) {
      return false;
    }
    if (!q) return true;
    const nameMatch = String(p.name || '').toLowerCase().includes(q);
    const descMatch = String(p.description || '').toLowerCase().includes(q);
    return nameMatch || descMatch;
  });
}

export function formatMenuPrice(amount) {
  const num = Number(amount || 0);
  return `₹${num.toFixed(2)}`;
}
