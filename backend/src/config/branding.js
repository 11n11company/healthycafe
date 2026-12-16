/**
 * HealthyCafe Cloud POS — Centralized Default Branding Configuration
 *
 * Provides fallback business/brand labels when tenant-level company or brand
 * settings are not yet populated in the database. Tenant database records
 * (companies.trade_name, companies.legal_name, brands.name) always take precedence.
 */

const DEFAULT_BUSINESS_NAME = 'HealthyCafe';
const DEFAULT_TRADE_NAME = 'HealthyCafe';
const DEFAULT_RECEIPT_HEADER = 'HealthyCafe';
const DEFAULT_KOT_HEADER = 'HealthyCafe';
const SERVICE_NAME = 'healthycafe-pos';

/**
 * Resolves the display header from a company/invoice snapshot, falling back to
 * DEFAULT_RECEIPT_HEADER if no tenant name is present.
 * @param {Object} [companyOrInvoice]
 * @returns {string}
 */
function resolveCompanyHeader(companyOrInvoice) {
  if (!companyOrInvoice || typeof companyOrInvoice !== 'object') {
    return DEFAULT_RECEIPT_HEADER;
  }
  return (
    companyOrInvoice.trade_name ||
    companyOrInvoice.company_trade_name_snapshot ||
    companyOrInvoice.legal_name ||
    companyOrInvoice.company_legal_name_snapshot ||
    DEFAULT_RECEIPT_HEADER
  );
}

module.exports = {
  DEFAULT_BUSINESS_NAME,
  DEFAULT_TRADE_NAME,
  DEFAULT_RECEIPT_HEADER,
  DEFAULT_KOT_HEADER,
  SERVICE_NAME,
  resolveCompanyHeader
};
