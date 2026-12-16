/**
 * HealthyCafe Cloud POS — Centralized Frontend Branding Configuration
 *
 * All UI components, receipts, reports, and PWA surfaces read default branding
 * from this module when tenant company settings are not yet loaded.
 */

export const BRAND_CONFIG = {
  appName: 'HealthyCafe',
  shortName: 'HealthyCafe',
  fullTitle: 'HealthyCafe Cloud POS',
  logoText: 'HC',
  reportFilePrefix: 'healthycafe',
  defaultUserEmailPlaceholder: 'staff@healthycafe.internal',
  printAgentName: 'HealthyCafe Print Agent'
};

/**
 * Resolves the display business name from company settings with centralized fallback.
 * @param {Object|null|undefined} company
 * @returns {string}
 */
export function resolveBusinessName(company) {
  return company?.trade_name || company?.legal_name || BRAND_CONFIG.appName;
}
