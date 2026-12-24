/**
 * HealthyCafe Cloud POS — Phase 6 Integrated Financial Reporting Engine
 * Covers P&L (Estimated Operating Profit), Historical COGS from invoice_item_cogs_snapshots,
 * Missing-Cost Protection, Product & Category Profitability + Drill-down,
 * Loyalty & CRM Financial Performance, Supplier Balances, Inventory Financial Ledger,
 * Wastage & Cash Movement / Drawer Reconciliation Reports.
 */

const { pool } = require('../config/database');
const {
  STATUTORY_DISCLAIMER,
  getISTDateParts,
  resolveDateRange,
  validateBrandBelongsToCompany
} = require('./reports.service');

const round2 = (n) => Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;
const toMoney = (n) => round2(n).toFixed(2);

function resolveRangeDates(preset = 'this_month', startDate = null, endDate = null) {
  const range = resolveDateRange(preset, startDate, endDate);
  const startIst = getISTDateParts(new Date(range.start));
  const endIst = getISTDateParts(new Date(new Date(range.end).getTime() - 1));
  const pad = (n) => String(n).padStart(2, '0');
  const startDateStr = `${startIst.year}-${pad(startIst.month)}-${pad(startIst.day)}`;
  const endDateStr = `${endIst.year}-${pad(endIst.month)}-${pad(endIst.day)}`;
  return { range, startDateStr, endDateStr };
}

/**
 * Integrated Financial Overview & Management P&L Report
 */
async function getProfitabilityReport(companyId, options = {}) {
  const {
    preset = 'this_month',
    startDate = null,
    endDate = null,
    brandId = null,
    locationId = null
  } = options;

  if (brandId) {
    await validateBrandBelongsToCompany(companyId, brandId);
  }
  const { range, startDateStr, endDateStr } = resolveRangeDates(preset, startDate, endDate);

  const compRes = await pool.query(
    'SELECT inventory_tracking_enabled FROM companies WHERE id = $1',
    [companyId]
  );
  const inventoryTrackingEnabled = Boolean(compRes.rows[0]?.inventory_tracking_enabled);

  // Sales aggregation (from authoritative invoices / invoice_items)
  const salesQuery = brandId
    ? pool.query(
        `SELECT
           COUNT(DISTINCT i.id)::int AS invoice_count,
           COALESCE(SUM(ii.gross_amount), 0.00)::numeric(14,2) AS gross_sales,
           COALESCE(SUM(ii.discount_amount + COALESCE(ii.loyalty_discount_amount, 0)), 0.00)::numeric(14,2) AS total_discounts,
           COALESCE(SUM(ii.taxable_value), 0.00)::numeric(14,2) AS net_sales_excl_tax,
           COALESCE(SUM(ii.cgst_amount + ii.sgst_amount + ii.igst_amount + ii.cess_amount), 0.00)::numeric(14,2) AS total_gst,
           COALESCE(SUM(ii.line_total), 0.00)::numeric(14,2) AS net_sales_incl_tax
         FROM invoice_items ii
         JOIN invoices i ON ii.invoice_id = i.id
         WHERE i.company_id = $1 AND ii.brand_id = $2
           AND i.payment_status NOT IN ('VOIDED', 'PENDING')
           AND i.is_deleted IS FALSE
           AND i.created_at >= $3 AND i.created_at < $4`,
        [companyId, brandId, range.start, range.end]
      )
    : pool.query(
        `SELECT
           COUNT(id)::int AS invoice_count,
           COALESCE(SUM(subtotal_gross), 0.00)::numeric(14,2) AS gross_sales,
           COALESCE(SUM(total_discount_amount), 0.00)::numeric(14,2) AS total_discounts,
           COALESCE(SUM(total_taxable_amount), 0.00)::numeric(14,2) AS net_sales_excl_tax,
           COALESCE(SUM(total_cgst_amount + total_sgst_amount + total_igst_amount + total_cess_amount), 0.00)::numeric(14,2) AS total_gst,
           COALESCE(SUM(grand_total), 0.00)::numeric(14,2) AS net_sales_incl_tax
         FROM invoices
         WHERE company_id = $1
           AND payment_status NOT IN ('VOIDED', 'PENDING')
           AND is_deleted IS FALSE
           AND created_at >= $2 AND created_at < $3`,
        [companyId, range.start, range.end]
      );

  const creditNoteQuery = pool.query(
    `SELECT
       COUNT(*)::int AS credit_note_count,
       COALESCE(SUM(total_taxable_amount), 0.00)::numeric(14,2) AS cn_taxable,
       COALESCE(SUM(total_cgst_amount + total_sgst_amount + total_igst_amount + total_cess_amount), 0.00)::numeric(14,2) AS cn_tax,
       COALESCE(SUM(grand_total), 0.00)::numeric(14,2) AS cn_total
     FROM gst_credit_notes
     WHERE company_id = $1 AND status = 'ISSUED'
       AND created_at >= $2 AND created_at < $3`,
    [companyId, range.start, range.end]
  );

  // Refunds without an issued GST credit note must still reduce net sales without double-counting
  const standaloneRefundQuery = pool.query(
    `SELECT
       COUNT(*)::int AS standalone_refund_count,
       COALESCE(SUM(rv.amount), 0.00)::numeric(14,2) AS standalone_refund_total
     FROM refund_vouchers rv
     WHERE rv.company_id = $1 AND rv.status = 'COMPLETED'
       AND rv.created_at >= $2 AND rv.created_at < $3
       AND NOT EXISTS (
         SELECT 1 FROM gst_credit_notes cn
         WHERE cn.company_id = rv.company_id AND cn.refund_voucher_id = rv.id AND cn.status = 'ISSUED'
       )`,
    [companyId, range.start, range.end]
  );

  const locParams = locationId ? [companyId, range.start, range.end, locationId] : [companyId, range.start, range.end];
  const locClause = locationId ? ' AND location_id = $4' : '';

  const ledgerQuery = pool.query(
    `SELECT
       COALESCE(SUM(CASE WHEN movement_type = 'SALE' THEN ABS(total_cost) ELSE 0 END), 0.00)::numeric(14,2) AS sale_cogs,
       COALESCE(SUM(CASE WHEN movement_type = 'RETURN_RESTOCK' THEN ABS(total_cost) ELSE 0 END), 0.00)::numeric(14,2) AS restock_credit,
       COALESCE(SUM(CASE WHEN movement_type = 'WASTAGE' THEN ABS(total_cost) ELSE 0 END), 0.00)::numeric(14,2) AS wastage_cost
     FROM stock_movement_ledger
     WHERE company_id = $1 AND created_at >= $2 AND created_at < $3${locClause}`,
    locParams
  );

  const expLocParams = locationId ? [companyId, startDateStr, endDateStr, locationId] : [companyId, startDateStr, endDateStr];
  const expLocClause = locationId ? ' AND e.location_id = $4' : '';

  const expenseSummaryQuery = pool.query(
    `SELECT
       COALESCE(SUM(e.amount), 0.00)::numeric(14,2) AS total_approved_expenses,
       COALESCE(SUM(e.paid_amount), 0.00)::numeric(14,2) AS total_paid_expenses,
       COALESCE(SUM(GREATEST(e.amount - e.paid_amount, 0)), 0.00)::numeric(14,2) AS total_unpaid_expenses,
       COUNT(*)::int AS approved_count
     FROM expenses e
     WHERE e.company_id = $1 AND e.approval_status = 'APPROVED'
       AND e.incurred_date >= $2::date AND e.incurred_date <= $3::date${expLocClause}`,
    expLocParams
  );

  const outstandingSummaryQuery = Promise.all([
    pool.query(
      `SELECT COALESCE(SUM(GREATEST(amount - paid_amount, 0)), 0.00)::numeric(14,2) AS total_outstanding_expenses
       FROM expenses WHERE company_id = $1 AND approval_status = 'APPROVED'`,
      [companyId]
    ),
    pool.query(
      `SELECT
         COALESCE((SELECT SUM(total_amount) FROM stock_purchases WHERE company_id = $1 AND status IN ('RECEIVED', 'PARTIAL')), 0.00)::numeric(14,2) AS total_purchased,
         COALESCE((SELECT SUM(amount) FROM supplier_payments WHERE company_id = $1), 0.00)::numeric(14,2) AS total_paid`,
      [companyId]
    ),
    pool.query(
      `SELECT COALESCE(SUM(sb.quantity_on_hand * COALESCE(ii.current_cost, 0)), 0.00)::numeric(14,2) AS inventory_valuation
       FROM stock_balances sb
       JOIN inventory_items ii ON sb.inventory_item_id = ii.id
       WHERE sb.company_id = $1${locationId ? ' AND sb.location_id = $2' : ''}`,
      locationId ? [companyId, locationId] : [companyId]
    )
  ]);

  const expenseByClassQuery = pool.query(
    `SELECT e.expense_class_snapshot AS expense_class,
            COUNT(*)::int AS count,
            COALESCE(SUM(e.amount), 0.00)::numeric(14,2) AS total_amount
     FROM expenses e
     WHERE e.company_id = $1 AND e.approval_status = 'APPROVED'
       AND e.incurred_date >= $2::date AND e.incurred_date <= $3::date${expLocClause}
     GROUP BY e.expense_class_snapshot
     ORDER BY total_amount DESC`,
    expLocParams
  );

  const expenseByCatQuery = pool.query(
    `SELECT e.category_name_snapshot AS category_name,
            e.expense_class_snapshot AS expense_class,
            COUNT(*)::int AS count,
            COALESCE(SUM(e.amount), 0.00)::numeric(14,2) AS total_amount,
            COALESCE(SUM(e.paid_amount), 0.00)::numeric(14,2) AS paid_amount
     FROM expenses e
     WHERE e.company_id = $1 AND e.approval_status = 'APPROVED'
       AND e.incurred_date >= $2::date AND e.incurred_date <= $3::date${expLocClause}
     GROUP BY e.category_name_snapshot, e.expense_class_snapshot
     ORDER BY total_amount DESC`,
    expLocParams
  );

  const cashFlowQuery = Promise.all([
    pool.query(
      `SELECT COALESCE(SUM(amount), 0.00)::numeric(14,2) AS collected
       FROM payments WHERE company_id = $1 AND status = 'SUCCESS' AND created_at >= $2 AND created_at < $3`,
      [companyId, range.start, range.end]
    ),
    pool.query(
      `SELECT COALESCE(SUM(amount), 0.00)::numeric(14,2) AS refunded
       FROM refund_vouchers WHERE company_id = $1 AND status = 'COMPLETED' AND created_at >= $2 AND created_at < $3`,
      [companyId, range.start, range.end]
    ),
    pool.query(
      `SELECT COALESCE(SUM(amount), 0.00)::numeric(14,2) AS exp_paid
       FROM expense_payments WHERE company_id = $1 AND status = 'POSTED' AND payment_date >= $2::date AND payment_date <= $3::date`,
      [companyId, startDateStr, endDateStr]
    ),
    pool.query(
      `SELECT COALESCE(SUM(amount), 0.00)::numeric(14,2) AS sup_paid
       FROM supplier_payments WHERE company_id = $1 AND payment_date >= $2::date AND payment_date <= $3::date`,
      [companyId, startDateStr, endDateStr]
    ),
    pool.query(
      `SELECT COALESCE(SUM(total_amount), 0.00)::numeric(14,2) AS po_received
       FROM stock_purchases WHERE company_id = $1 AND status IN ('RECEIVED', 'PARTIAL') AND purchase_date >= $2::date AND purchase_date <= $3::date`,
      [companyId, startDateStr, endDateStr]
    )
  ]);

  const productProfitQuery = pool.query(
    `SELECT
       ii.product_id,
       MAX(ii.item_name_snapshot) AS product_name,
       MAX(cat.name) AS category_name,
       MAX(cat.id::text) AS category_id,
       SUM(ii.quantity)::int AS qty_sold,
       COALESCE(SUM(ii.taxable_value), 0.00)::numeric(14,2) AS net_revenue,
       COALESCE(SUM(ii.discount_amount + COALESCE(ii.loyalty_discount_amount, 0)), 0.00)::numeric(14,2) AS discounts,
       COALESCE(SUM(cogs.ingredient_cost), 0.00)::numeric(14,4) AS recorded_ingredient_cost,
       COALESCE(SUM(cogs.packaging_cost), 0.00)::numeric(14,4) AS recorded_packaging_cost,
       COALESCE(SUM(cogs.total_cogs), 0.00)::numeric(14,4) AS recorded_cogs,
       COUNT(ii.id)::int AS line_count,
       COUNT(*) FILTER (WHERE cogs.id IS NOT NULL)::int AS snapshot_count,
       COUNT(*) FILTER (WHERE cogs.id IS NULL)::int AS missing_snapshot_count,
       COUNT(*) FILTER (WHERE cogs.id IS NOT NULL AND cogs.cost_incomplete = TRUE)::int AS incomplete_snapshot_count,
       COALESCE(SUM(CASE WHEN cogs.id IS NULL OR cogs.cost_incomplete = TRUE THEN ii.taxable_value ELSE 0 END), 0.00)::numeric(14,2) AS incomplete_sales_value,
       BOOL_OR(pr_active.id IS NOT NULL) AS has_active_recipe
     FROM invoice_items ii
     JOIN invoices i ON ii.invoice_id = i.id
     LEFT JOIN products prod ON prod.id = ii.product_id
     LEFT JOIN categories cat ON cat.id = prod.category_id
     LEFT JOIN invoice_item_cogs_snapshots cogs
       ON cogs.company_id = $1 AND cogs.invoice_item_id = ii.id
     LEFT JOIN product_recipes pr_active
       ON pr_active.company_id = $1 AND pr_active.product_id = ii.product_id AND pr_active.is_active = TRUE
     WHERE i.company_id = $1
       AND i.payment_status NOT IN ('VOIDED', 'PENDING')
       AND i.is_deleted IS FALSE
       AND i.created_at >= $2 AND i.created_at < $3
       ${brandId ? 'AND ii.brand_id = $4' : ''}
       ${locationId ? (brandId ? 'AND cogs.location_id = $5' : 'AND cogs.location_id = $4') : ''}
     GROUP BY ii.product_id
     ORDER BY net_revenue DESC
     LIMIT 200`,
    (() => {
      const p = [companyId, range.start, range.end];
      if (brandId) p.push(brandId);
      if (locationId) p.push(locationId);
      return p;
    })()
  );

  const [
    salesRes,
    cnRes,
    standaloneRefRes,
    ledgerRes,
    expSumRes,
    [outExpRes, outSupRes, invValRes],
    expClassRes,
    expCatRes,
    [colRes, refRes, expPayRes, supPayRes, poRes],
    prodRes
  ] = await Promise.all([
    salesQuery,
    creditNoteQuery,
    standaloneRefundQuery,
    ledgerQuery,
    expenseSummaryQuery,
    outstandingSummaryQuery,
    expenseByClassQuery,
    expenseByCatQuery,
    cashFlowQuery,
    productProfitQuery
  ]);

  const s = salesRes.rows[0] || {};
  const cn = cnRes.rows[0] || {};
  const sr = standaloneRefRes.rows[0] || {};
  const cw = ledgerRes.rows[0] || {};
  const es = expSumRes.rows[0] || {};

  const grossSales = round2(s.gross_sales);
  const totalDiscounts = round2(s.total_discounts);
  const standaloneRefundTotal = round2(sr.standalone_refund_total);
  const salesReturnsExclTax = round2(Number(cn.cn_taxable || 0) + standaloneRefundTotal);
  const netRevenueExclTax = round2(Number(s.net_sales_excl_tax || 0) - salesReturnsExclTax);
  const totalGstCollected = round2(Number(s.total_gst || 0) - Number(cn.cn_tax || 0));
  const netSalesInclTax = round2(Number(s.net_sales_incl_tax || 0) - Number(cn.cn_total || 0));

  const ledgerCogsTotal = round2(Math.max(0, Number(cw.sale_cogs || 0) - Number(cw.restock_credit || 0)));
  const wastageCost = round2(cw.wastage_cost);
  const operatingExpensesTotal = round2(es.total_approved_expenses);

  let totalSoldLines = 0;
  let completeLines = 0;
  let missingCogsItemCount = 0;
  let incompleteCogsItemCount = 0;
  let incompleteCogsSalesValue = 0;
  let snapshotCogsTotal = 0;

  const categoryAgg = new Map();

  const productProfitability = prodRes.rows.map((p) => {
    const rev = round2(p.net_revenue);
    const disc = round2(p.discounts);
    const lineCnt = Number(p.line_count || 0);
    const snapCnt = Number(p.snapshot_count || 0);
    const missingCnt = Number(p.missing_snapshot_count || 0);
    const incompleteCnt = Number(p.incomplete_snapshot_count || 0);

    totalSoldLines += lineCnt;
    completeLines += Math.max(0, lineCnt - missingCnt - incompleteCnt);
    missingCogsItemCount += missingCnt;
    incompleteCogsItemCount += incompleteCnt;
    incompleteCogsSalesValue = round2(incompleteCogsSalesValue + Number(p.incomplete_sales_value || 0));

    const hasMissingSnapshot = missingCnt > 0;
    const costIncomplete = hasMissingSnapshot || incompleteCnt > 0;
    const recordedCogs = round2(p.recorded_cogs);
    snapshotCogsTotal = round2(snapshotCogsTotal + recordedCogs);

    const profit = hasMissingSnapshot && snapCnt === 0 ? null : round2(rev - recordedCogs);
    const margin = (profit !== null && rev > 0) ? round2((profit / rev) * 100) : null;
    const foodCostPct = (profit !== null && rev > 0) ? round2((recordedCogs / rev) * 100) : null;

    let costStatus = 'COMPLETE';
    if (!inventoryTrackingEnabled && snapCnt === 0) costStatus = 'PRE_INVENTORY';
    else if (hasMissingSnapshot && !p.has_active_recipe) costStatus = 'MISSING_RECIPE';
    else if (hasMissingSnapshot) costStatus = 'PARTIAL';
    else if (incompleteCnt > 0) costStatus = 'MISSING_INGREDIENT_COST';

    const catKey = p.category_name || 'Uncategorized';
    const cEntry = categoryAgg.get(catKey) || { categoryName: catKey, qtySold: 0, netSales: 0, totalCogs: 0, incompleteCount: 0 };
    cEntry.qtySold += Number(p.qty_sold || 0);
    cEntry.netSales = round2(cEntry.netSales + rev);
    cEntry.totalCogs = round2(cEntry.totalCogs + recordedCogs);
    cEntry.incompleteCount += missingCnt + incompleteCnt;
    categoryAgg.set(catKey, cEntry);

    return {
      productId: p.product_id,
      productName: p.product_name,
      categoryName: catKey,
      qtySold: Number(p.qty_sold || 0),
      netRevenue: toMoney(rev),
      discounts: toMoney(disc),
      recordedIngredientCost: toMoney(p.recorded_ingredient_cost),
      recordedPackagingCost: toMoney(p.recorded_packaging_cost),
      historicalRecordedCogs: (hasMissingSnapshot && snapCnt === 0) ? null : toMoney(recordedCogs),
      grossProfit: profit !== null ? toMoney(profit) : null,
      marginPct: margin !== null ? toMoney(margin) : null,
      foodCostPct: foodCostPct !== null ? toMoney(foodCostPct) : null,
      costIncomplete,
      costStatus
    };
  });

  const categoryProfitability = Array.from(categoryAgg.values()).map((c) => {
    const gp = round2(c.netSales - c.totalCogs);
    return {
      categoryName: c.categoryName,
      qtySold: c.qtySold,
      netSales: toMoney(c.netSales),
      totalCogs: toMoney(c.totalCogs),
      grossProfit: toMoney(gp),
      grossMarginPct: c.netSales > 0 ? toMoney((gp / c.netSales) * 100) : '0.00',
      costStatus: c.incompleteCount === 0 ? 'COMPLETE' : 'PARTIAL'
    };
  }).sort((a, b) => Number(b.netSales) - Number(a.netSales));

  // Primary historical COGS source: invoice_item_cogs_snapshots (fallback to ledger when snapshots absent)
  const cogsTotal = snapshotCogsTotal > 0 || totalSoldLines > 0 ? snapshotCogsTotal : ledgerCogsTotal;
  const grossProfit = round2(netRevenueExclTax - cogsTotal);
  const grossMarginPct = netRevenueExclTax !== 0 ? round2((grossProfit / netRevenueExclTax) * 100) : 0;
  const estimatedOperatingProfit = round2(grossProfit - wastageCost - operatingExpensesTotal);
  const estimatedOperatingMarginPct = netRevenueExclTax !== 0 ? round2((estimatedOperatingProfit / netRevenueExclTax) * 100) : 0;

  const costingCoveragePct = totalSoldLines > 0 ? round2((completeLines / totalSoldLines) * 100) : 100;
  const isFinancialDataComplete = missingCogsItemCount === 0 && incompleteCogsItemCount === 0;
  const completenessStatus = isFinancialDataComplete ? 'COMPLETE' : (completeLines > 0 ? 'PARTIAL' : 'INCOMPLETE');

  const outstandingExpensePayables = round2(outExpRes.rows[0]?.total_outstanding_expenses || 0);
  const outstandingSupplierBalances = round2(
    Math.max(0, Number(outSupRes.rows[0]?.total_purchased || 0) - Number(outSupRes.rows[0]?.total_paid || 0))
  );
  const inventoryValuation = round2(invValRes.rows[0]?.inventory_valuation || 0);

  const cashInflowSales = round2(Number(colRes.rows[0]?.collected || 0) - Number(refRes.rows[0]?.refunded || 0));
  const cashOutflowExpenses = round2(expPayRes.rows[0]?.exp_paid || 0);
  const cashOutflowSuppliers = round2(supPayRes.rows[0]?.sup_paid || 0);
  const inventoryPurchasesReceived = round2(poRes.rows[0]?.po_received || 0);
  const netCashFlow = round2(cashInflowSales - cashOutflowExpenses - cashOutflowSuppliers);

  return {
    period: range,
    disclaimer: STATUTORY_DISCLAIMER,
    summary: {
      invoiceCount: Number(s.invoice_count || 0),
      creditNoteCount: Number(cn.credit_note_count || 0),
      grossSales: toMoney(grossSales),
      totalDiscounts: toMoney(totalDiscounts),
      salesReturnsAndRefunds: toMoney(Number(cn.cn_total || 0) + standaloneRefundTotal),
      salesReturnsExclTax: toMoney(salesReturnsExclTax),
      netRevenueExclTax: toMoney(netRevenueExclTax),
      totalGstCollected: toMoney(totalGstCollected),
      netSalesInclTax: toMoney(netSalesInclTax),
      cogsTotal: toMoney(cogsTotal),
      snapshotCogsTotal: toMoney(snapshotCogsTotal),
      ledgerCogsTotal: toMoney(ledgerCogsTotal),
      cogsReconciliationVariance: toMoney(ledgerCogsTotal - snapshotCogsTotal),
      grossProfit: toMoney(grossProfit),
      grossMarginPct: toMoney(grossMarginPct),
      wastageCost: toMoney(wastageCost),
      operatingExpensesTotal: toMoney(operatingExpensesTotal),
      expensePaidTotal: toMoney(es.total_paid_expenses),
      expenseUnpaidTotal: toMoney(es.total_unpaid_expenses),
      approvedExpenseCount: Number(es.approved_count || 0),
      estimatedOperatingProfit: toMoney(estimatedOperatingProfit),
      estimatedOperatingMarginPct: toMoney(estimatedOperatingMarginPct),
      outstandingExpensePayables: toMoney(outstandingExpensePayables),
      outstandingSupplierBalances: toMoney(outstandingSupplierBalances),
      inventoryValuation: toMoney(inventoryValuation),
      inventoryTrackingEnabled,
      costingCoveragePct: toMoney(costingCoveragePct),
      incompleteCogsSalesCount: missingCogsItemCount + incompleteCogsItemCount,
      incompleteCogsSalesValue: toMoney(incompleteCogsSalesValue),
      completenessStatus,
      completenessWarning: isFinancialDataComplete
        ? null
        : 'Estimated profit is incomplete because some sold products do not have recorded historical costs.',
      missingCogsItemCount,
      incompleteCogsItemCount
    },
    cashFlow: {
      cashInflowSales: toMoney(cashInflowSales),
      cashOutflowExpenses: toMoney(cashOutflowExpenses),
      cashOutflowSuppliers: toMoney(cashOutflowSuppliers),
      inventoryPurchasesReceived: toMoney(inventoryPurchasesReceived),
      netCashFlow: toMoney(netCashFlow),
      note: 'Inventory purchases and supplier payments are tracked in Cash Flow and Stock Valuation and are never double-counted in Operating Expenses or COGS.'
    },
    expensesByClass: expClassRes.rows.map((r) => ({
      expenseClass: r.expense_class,
      count: r.count,
      totalAmount: toMoney(r.total_amount)
    })),
    expensesByCategory: expCatRes.rows.map((r) => ({
      categoryName: r.category_name,
      expenseClass: r.expense_class,
      count: r.count,
      totalAmount: toMoney(r.total_amount),
      paidAmount: toMoney(r.paid_amount)
    })),
    categoryProfitability,
    productProfitability
  };
}

/**
 * Filterable & Sortable Product-Wise Profitability Report
 */
async function getProductProfitabilityReport(companyId, options = {}) {
  const {
    preset = 'this_month',
    startDate = null,
    endDate = null,
    brandId = null,
    locationId = null,
    categoryId = null,
    orderSource = null,
    loyaltyOnly = false,
    missingCostOnly = false,
    sortBy = 'net_sales'
  } = options;

  const { range } = resolveRangeDates(preset, startDate, endDate);
  const conditions = [
    'i.company_id = $1',
    "i.payment_status NOT IN ('VOIDED', 'PENDING')",
    'i.is_deleted IS FALSE',
    'i.created_at >= $2',
    'i.created_at < $3'
  ];
  const params = [companyId, range.start, range.end];
  let idx = 4;

  if (brandId) {
    conditions.push(`ii.brand_id = $${idx++}`);
    params.push(brandId);
  }
  if (locationId) {
    conditions.push(`cogs.location_id = $${idx++}`);
    params.push(locationId);
  }
  if (categoryId) {
    conditions.push(`prod.category_id = $${idx++}`);
    params.push(categoryId);
  }
  if (orderSource) {
    conditions.push(`i.order_type = $${idx++}`);
    params.push(String(orderSource).toUpperCase());
  }
  if (loyaltyOnly === true || loyaltyOnly === 'true') {
    conditions.push('ii.is_loyalty_reward = TRUE');
  }

  const res = await pool.query(
    `SELECT
       ii.product_id,
       MAX(ii.item_name_snapshot) AS product_name,
       MAX(cat.name) AS category_name,
       SUM(ii.quantity)::int AS qty_sold,
       COALESCE(SUM(ii.taxable_value), 0.00)::numeric(14,2) AS net_sales,
       COALESCE(SUM(ii.discount_amount + COALESCE(ii.loyalty_discount_amount, 0)), 0.00)::numeric(14,2) AS discounts,
       COALESCE(SUM(cogs.ingredient_cost), 0.00)::numeric(14,4) AS food_cost,
       COALESCE(SUM(cogs.packaging_cost), 0.00)::numeric(14,4) AS packaging_cost,
       COALESCE(SUM(cogs.total_cogs), 0.00)::numeric(14,4) AS total_cogs,
       COUNT(*) FILTER (WHERE cogs.id IS NOT NULL)::int AS snapshot_count,
       COUNT(*) FILTER (WHERE cogs.id IS NULL)::int AS missing_snapshot_count,
       COUNT(*) FILTER (WHERE cogs.id IS NOT NULL AND cogs.cost_incomplete = TRUE)::int AS incomplete_snapshot_count
     FROM invoice_items ii
     JOIN invoices i ON ii.invoice_id = i.id
     LEFT JOIN products prod ON prod.id = ii.product_id
     LEFT JOIN categories cat ON cat.id = prod.category_id
     LEFT JOIN invoice_item_cogs_snapshots cogs ON cogs.company_id = $1 AND cogs.invoice_item_id = ii.id
     WHERE ${conditions.join(' AND ')}
     GROUP BY ii.product_id`,
    params
  );

  let rows = res.rows.map((p) => {
    const netSales = round2(p.net_sales);
    const totalCogs = round2(p.total_cogs);
    const snapCnt = Number(p.snapshot_count || 0);
    const missingCnt = Number(p.missing_snapshot_count || 0);
    const incompleteCnt = Number(p.incomplete_snapshot_count || 0);
    const hasMissing = missingCnt > 0 && snapCnt === 0;
    const grossProfit = hasMissing ? null : round2(netSales - totalCogs);
    const grossMarginPct = (grossProfit !== null && netSales > 0) ? round2((grossProfit / netSales) * 100) : null;
    const foodCostPct = (!hasMissing && netSales > 0) ? round2((totalCogs / netSales) * 100) : null;
    const costStatus = missingCnt === 0 && incompleteCnt === 0
      ? 'COMPLETE'
      : (hasMissing ? 'UNAVAILABLE' : 'PARTIAL');

    return {
      productId: p.product_id,
      productName: p.product_name,
      categoryName: p.category_name || 'Uncategorized',
      qtySold: Number(p.qty_sold || 0),
      netSales: toMoney(netSales),
      discounts: toMoney(p.discounts),
      foodCost: toMoney(p.food_cost),
      packagingCost: toMoney(p.packaging_cost),
      totalCogs: hasMissing ? null : toMoney(totalCogs),
      grossProfit: grossProfit !== null ? toMoney(grossProfit) : null,
      grossMarginPct: grossMarginPct !== null ? toMoney(grossMarginPct) : null,
      foodCostPct: foodCostPct !== null ? toMoney(foodCostPct) : null,
      costStatus
    };
  });

  if (missingCostOnly === true || missingCostOnly === 'true') {
    rows = rows.filter((r) => r.costStatus !== 'COMPLETE');
  }

  if (sortBy === 'most_profitable') rows.sort((a, b) => Number(b.grossProfit || -999999) - Number(a.grossProfit || -999999));
  else if (sortBy === 'lowest_margin') rows.sort((a, b) => Number(a.grossMarginPct ?? 999999) - Number(b.grossMarginPct ?? 999999));
  else if (sortBy === 'highest_food_cost_pct') rows.sort((a, b) => Number(b.foodCostPct || 0) - Number(a.foodCostPct || 0));
  else if (sortBy === 'qty_sold') rows.sort((a, b) => b.qtySold - a.qtySold);
  else rows.sort((a, b) => Number(b.netSales) - Number(a.netSales));

  return { period: range, items: rows };
}

/**
 * Product Drill-Down: Underlying Sales Lines & COGS Snapshots
 */
async function getProductSalesDrilldown(companyId, productId, options = {}) {
  const { preset = 'this_month', startDate = null, endDate = null } = options;
  const { range } = resolveRangeDates(preset, startDate, endDate);
  const res = await pool.query(
    `SELECT
       i.id AS invoice_id,
       i.invoice_number,
       i.order_type,
       i.created_at,
       ii.id AS invoice_item_id,
       ii.quantity,
       ii.taxable_value AS net_sales,
       ii.discount_amount,
       ii.is_loyalty_reward,
       cogs.recipe_version,
       cogs.ingredient_cost,
       cogs.packaging_cost,
       cogs.total_cogs,
       cogs.cost_incomplete
     FROM invoice_items ii
     JOIN invoices i ON ii.invoice_id = i.id
     LEFT JOIN invoice_item_cogs_snapshots cogs ON cogs.company_id = $1 AND cogs.invoice_item_id = ii.id
     WHERE i.company_id = $1 AND ii.product_id = $2
       AND i.payment_status NOT IN ('VOIDED', 'PENDING')
       AND i.is_deleted IS FALSE
       AND i.created_at >= $3 AND i.created_at < $4
     ORDER BY i.created_at DESC
     LIMIT 100`,
    [companyId, productId, range.start, range.end]
  );
  return { period: range, productId, sales: res.rows };
}

/**
 * Loyalty & CRM Financial Performance Report
 */
async function getLoyaltyFinancialReport(companyId, options = {}) {
  const { preset = 'this_month', startDate = null, endDate = null } = options;
  const { range } = resolveRangeDates(preset, startDate, endDate);

  const [rewardRes, custSalesRes] = await Promise.all([
    pool.query(
      `SELECT
         COUNT(DISTINCT lrr.id)::int AS rewards_redeemed_count,
         COALESCE(SUM(CASE WHEN ii.is_loyalty_reward = TRUE THEN COALESCE(cogs.total_cogs, 0) ELSE 0 END), 0.00)::numeric(14,2) AS reward_fulfillment_cogs,
         COALESCE(SUM(DISTINCT i.loyalty_reward_discount_amount), 0.00)::numeric(14,2) AS invoice_loyalty_discounts,
         COALESCE(SUM(ii.loyalty_discount_amount), 0.00)::numeric(14,2) AS item_loyalty_discounts
       FROM loyalty_reward_redemptions lrr
       JOIN invoices i ON lrr.invoice_id = i.id
       LEFT JOIN invoice_items ii ON ii.invoice_id = i.id
       LEFT JOIN invoice_item_cogs_snapshots cogs ON cogs.company_id = $1 AND cogs.invoice_item_id = ii.id
       WHERE lrr.company_id = $1 AND lrr.status = 'REDEEMED'
         AND i.payment_status NOT IN ('VOIDED', 'PENDING') AND i.is_deleted IS FALSE
         AND i.created_at >= $2 AND i.created_at < $3`,
      [companyId, range.start, range.end]
    ),
    pool.query(
      `WITH period_inv AS (
         SELECT i.id, i.customer_id, i.total_taxable_amount, i.created_at,
                (SELECT COUNT(*) FROM invoices p WHERE p.company_id = i.company_id AND p.customer_id = i.customer_id AND p.created_at < $2 AND p.is_deleted IS FALSE AND p.payment_status NOT IN ('VOIDED', 'PENDING')) AS prior_count
         FROM invoices i
         WHERE i.company_id = $1 AND i.customer_id IS NOT NULL
           AND i.payment_status NOT IN ('VOIDED', 'PENDING') AND i.is_deleted IS FALSE
           AND i.created_at >= $2 AND i.created_at < $3
       )
       SELECT
         COALESCE(SUM(total_taxable_amount), 0.00)::numeric(14,2) AS participating_customer_revenue,
         COALESCE(SUM(CASE WHEN prior_count > 0 THEN total_taxable_amount ELSE 0 END), 0.00)::numeric(14,2) AS repeat_customer_sales,
         COALESCE(SUM(CASE WHEN prior_count = 0 THEN total_taxable_amount ELSE 0 END), 0.00)::numeric(14,2) AS new_customer_sales,
         COUNT(DISTINCT customer_id)::int AS active_customers_count
       FROM period_inv`,
      [companyId, range.start, range.end]
    )
  ]);

  const rw = rewardRes.rows[0] || {};
  const cs = custSalesRes.rows[0] || {};
  const loyaltyDiscountsTotal = round2(Number(rw.invoice_loyalty_discounts || 0) + Number(rw.item_loyalty_discounts || 0));

  return {
    period: range,
    summary: {
      rewardsRedeemedCount: Number(rw.rewards_redeemed_count || 0),
      rewardFulfillmentCogs: toMoney(rw.reward_fulfillment_cogs),
      loyaltyDiscountsTotal: toMoney(loyaltyDiscountsTotal),
      participatingCustomerRevenue: toMoney(cs.participating_customer_revenue),
      repeatCustomerSales: toMoney(cs.repeat_customer_sales),
      returningCustomerSales: toMoney(cs.repeat_customer_sales),
      newCustomerSales: toMoney(cs.new_customer_sales),
      activeCustomersCount: Number(cs.active_customers_count || 0)
    },
    disclaimer: 'Loyalty-associated customer revenue is observational and does not imply proven incremental causation.'
  };
}

/**
 * Supplier Balances & Purchase Integration Report
 */
async function getSupplierFinancialReport(companyId, options = {}) {
  const { preset = 'this_month', startDate = null, endDate = null } = options;
  const { range, startDateStr, endDateStr } = resolveRangeDates(preset, startDate, endDate);

  const [supRes, periodRes] = await Promise.all([
    pool.query(
      `SELECT s.id, s.name, s.code, s.phone,
              COALESCE(p.total_purchased, 0.00)::numeric(14,2) AS total_purchased,
              COALESCE(pay.total_paid, 0.00)::numeric(14,2) AS total_paid,
              GREATEST(COALESCE(p.total_purchased, 0) - COALESCE(pay.total_paid, 0), 0)::numeric(14,2) AS outstanding_balance
       FROM suppliers s
       LEFT JOIN (
         SELECT supplier_id, SUM(total_amount) AS total_purchased
         FROM stock_purchases WHERE company_id = $1 AND status IN ('RECEIVED', 'PARTIAL')
         GROUP BY supplier_id
       ) p ON p.supplier_id = s.id
       LEFT JOIN (
         SELECT supplier_id, SUM(amount) AS total_paid
         FROM supplier_payments WHERE company_id = $1
         GROUP BY supplier_id
       ) pay ON pay.supplier_id = s.id
       WHERE s.company_id = $1
       ORDER BY outstanding_balance DESC, s.name ASC`,
      [companyId]
    ),
    pool.query(
      `SELECT
         COALESCE((SELECT SUM(total_amount) FROM stock_purchases WHERE company_id = $1 AND status IN ('RECEIVED', 'PARTIAL') AND purchase_date >= $2::date AND purchase_date <= $3::date), 0.00)::numeric(14,2) AS period_purchased,
         COALESCE((SELECT SUM(amount) FROM supplier_payments WHERE company_id = $1 AND payment_date >= $2::date AND payment_date <= $3::date), 0.00)::numeric(14,2) AS period_paid`,
      [companyId, startDateStr, endDateStr]
    )
  ]);

  const totalOutstanding = supRes.rows.reduce((acc, r) => round2(acc + Number(r.outstanding_balance || 0)), 0);
  return {
    period: range,
    summary: {
      periodPurchased: toMoney(periodRes.rows[0]?.period_purchased),
      periodPaid: toMoney(periodRes.rows[0]?.period_paid),
      totalOutstandingBalance: toMoney(totalOutstanding)
    },
    suppliers: supRes.rows
  };
}

/**
 * Inventory Financial Valuation & Movement Ledger Report
 */
async function getInventoryFinancialReport(companyId, options = {}) {
  const { preset = 'this_month', startDate = null, endDate = null, locationId = null } = options;
  const { range } = resolveRangeDates(preset, startDate, endDate);
  const locClause = locationId ? ' AND location_id = $4' : '';
  const params = locationId ? [companyId, range.start, range.end, locationId] : [companyId, range.start, range.end];

  const [movRes, histValRes, balRes, resvRes] = await Promise.all([
    pool.query(
      `SELECT
         COALESCE(SUM(CASE WHEN movement_type IN ('OPENING_STOCK', 'PURCHASE_IN') THEN ABS(total_cost) ELSE 0 END), 0.00)::numeric(14,2) AS stock_received_value,
         COALESCE(SUM(CASE WHEN movement_type = 'SALE' THEN ABS(total_cost) ELSE 0 END), 0.00)::numeric(14,2) AS consumed_sales_value,
         COALESCE(SUM(CASE WHEN movement_type = 'BATCH_PRODUCTION_OUT' THEN ABS(total_cost) ELSE 0 END), 0.00)::numeric(14,2) AS batch_input_value,
         COALESCE(SUM(CASE WHEN movement_type = 'BATCH_PRODUCTION_IN' THEN ABS(total_cost) ELSE 0 END), 0.00)::numeric(14,2) AS batch_output_value,
         COALESCE(SUM(CASE WHEN movement_type = 'WASTAGE' THEN ABS(total_cost) ELSE 0 END), 0.00)::numeric(14,2) AS wastage_value,
         COALESCE(SUM(CASE WHEN movement_type IN ('ADJUSTMENT_IN', 'ADJUSTMENT_OUT') THEN total_cost ELSE 0 END), 0.00)::numeric(14,2) AS adjustment_net_value,
         COALESCE(SUM(CASE WHEN movement_type IN ('TRANSFER_IN', 'TRANSFER_OUT') THEN ABS(total_cost) ELSE 0 END), 0.00)::numeric(14,2) AS transfer_volume_value
       FROM stock_movement_ledger
       WHERE company_id = $1 AND created_at >= $2 AND created_at < $3${locClause}`,
      params
    ),
    pool.query(
      `SELECT
         COALESCE(SUM(CASE WHEN created_at < $2 THEN (CASE WHEN quantity < 0 THEN -ABS(total_cost) ELSE ABS(total_cost) END) ELSE 0 END), 0.00)::numeric(14,2) AS opening_valuation_at_start,
         COALESCE(SUM(CASE WHEN created_at < $3 THEN (CASE WHEN quantity < 0 THEN -ABS(total_cost) ELSE ABS(total_cost) END) ELSE 0 END), 0.00)::numeric(14,2) AS closing_valuation_at_end
       FROM stock_movement_ledger
       WHERE company_id = $1 AND created_at < $3${locClause}`,
      params
    ),
    pool.query(
      `SELECT
         ii.id, ii.name, ii.sku, ii.current_cost, GREATEST(COALESCE(ii.minimum_stock, 0), COALESCE(ii.reorder_level, 0)) AS low_stock_threshold,
         COALESCE(SUM(sb.quantity_on_hand), 0.0000)::numeric(14,4) AS physical_qty,
         COALESCE(SUM(sb.quantity_on_hand * COALESCE(ii.current_cost, 0)), 0.00)::numeric(14,2) AS closing_valuation
       FROM inventory_items ii
       LEFT JOIN stock_balances sb ON sb.inventory_item_id = ii.id AND sb.company_id = $1${locationId ? ' AND sb.location_id = $2' : ''}
       WHERE ii.company_id = $1 AND ii.is_active = TRUE
       GROUP BY ii.id
       ORDER BY closing_valuation DESC`,
      locationId ? [companyId, locationId] : [companyId]
    ),
    pool.query(
      `SELECT inventory_item_id, COALESCE(SUM(reserved_quantity), 0)::numeric(14,4) AS reserved_qty
       FROM stock_reservations
       WHERE company_id = $1 AND status = 'ACTIVE'${locationId ? ' AND location_id = $2' : ''}
       GROUP BY inventory_item_id`,
      locationId ? [companyId, locationId] : [companyId]
    )
  ]);

  const resvMap = new Map(resvRes.rows.map((r) => [r.inventory_item_id, Number(r.reserved_qty || 0)]));
  let totalClosingValuation = 0;
  let missingValuationCount = 0;
  let lowStockCount = 0;
  let outOfStockCount = 0;

  const items = balRes.rows.map((it) => {
    const phys = Number(it.physical_qty || 0);
    const resv = resvMap.get(it.id) || 0;
    const avail = Math.max(0, phys - resv);
    const val = round2(it.closing_valuation);
    totalClosingValuation = round2(totalClosingValuation + val);
    if (Number(it.current_cost || 0) <= 0 && phys > 0) missingValuationCount += 1;
    if (avail <= 0) outOfStockCount += 1;
    else if (Number(it.low_stock_threshold || 0) > 0 && avail <= Number(it.low_stock_threshold)) lowStockCount += 1;

    return {
      inventoryItemId: it.id,
      name: it.name,
      sku: it.sku,
      physicalQty: phys.toFixed(4),
      reservedQty: resv.toFixed(4),
      availableQty: avail.toFixed(4),
      currentCost: Number(it.current_cost || 0).toFixed(4),
      closingValuation: toMoney(val)
    };
  });

  const m = movRes.rows[0] || {};
  const hv = histValRes.rows[0] || {};
  return {
    period: range,
    summary: {
      openingValuationAtStart: toMoney(Math.max(0, Number(hv.opening_valuation_at_start || 0))),
      closingValuationAtEnd: toMoney(Math.max(0, Number(hv.closing_valuation_at_end || 0))),
      stockReceivedValue: toMoney(m.stock_received_value),
      consumedSalesValue: toMoney(m.consumed_sales_value),
      batchInputValue: toMoney(m.batch_input_value),
      batchOutputValue: toMoney(m.batch_output_value),
      wastageValue: toMoney(m.wastage_value),
      adjustmentNetValue: toMoney(m.adjustment_net_value),
      transferVolumeValue: toMoney(m.transfer_volume_value),
      closingValuation: toMoney(totalClosingValuation),
      missingValuationCount,
      lowStockCount,
      outOfStockCount
    },
    items
  };
}

/**
 * Separate Cash Movement & Shift Drawer Reconciliation Report (actual payment dates)
 */
async function getCashMovementsReport(companyId, options = {}) {
  const { preset = 'this_month', startDate = null, endDate = null } = options;
  const { range, startDateStr, endDateStr } = resolveRangeDates(preset, startDate, endDate);

  const [payRes, refRes, expPayRes, supPayRes, shiftRes] = await Promise.all([
    pool.query(
      `SELECT payment_method, COALESCE(SUM(amount), 0.00)::numeric(14,2) AS total
       FROM payments WHERE company_id = $1 AND status = 'SUCCESS' AND created_at >= $2 AND created_at < $3
       GROUP BY payment_method`,
      [companyId, range.start, range.end]
    ),
    pool.query(
      `SELECT COALESCE(SUM(amount), 0.00)::numeric(14,2) AS total_refunded
       FROM refund_vouchers WHERE company_id = $1 AND status = 'COMPLETED' AND created_at >= $2 AND created_at < $3`,
      [companyId, range.start, range.end]
    ),
    pool.query(
      `SELECT
         COALESCE(SUM(CASE WHEN status = 'POSTED' THEN amount ELSE 0 END), 0.00)::numeric(14,2) AS total_posted,
         COALESCE(SUM(CASE WHEN status = 'REVERSED' THEN amount ELSE 0 END), 0.00)::numeric(14,2) AS total_reversed,
         COALESCE(SUM(CASE WHEN status = 'POSTED' AND payment_source = 'POS_CASH_DRAWER' THEN amount ELSE 0 END), 0.00)::numeric(14,2) AS drawer_posted
       FROM expense_payments
       WHERE company_id = $1 AND payment_date >= $2::date AND payment_date <= $3::date`,
      [companyId, startDateStr, endDateStr]
    ),
    pool.query(
      `SELECT COALESCE(SUM(amount), 0.00)::numeric(14,2) AS total_paid
       FROM supplier_payments
       WHERE company_id = $1 AND payment_date >= $2::date AND payment_date <= $3::date`,
      [companyId, startDateStr, endDateStr]
    ),
    pool.query(
      `SELECT cs.id, cs.cashier_id, u.full_name AS cashier_name, cs.opened_at, cs.closed_at,
              cs.opening_float, cs.expected_cash, cs.actual_cash, cs.variance, cs.status
       FROM cashier_shifts cs
       LEFT JOIN users u ON cs.cashier_id = u.id
       WHERE cs.company_id = $1 AND cs.opened_at >= $2 AND cs.opened_at < $3
       ORDER BY cs.opened_at DESC`,
      [companyId, range.start, range.end]
    )
  ]);

  let cashReceipts = 0;
  let upiReceipts = 0;
  let cardReceipts = 0;
  let otherReceipts = 0;
  for (const r of payRes.rows) {
    const amt = round2(r.total);
    if (r.payment_method === 'CASH') cashReceipts += amt;
    else if (r.payment_method === 'UPI') upiReceipts += amt;
    else if (r.payment_method === 'CARD') cardReceipts += amt;
    else otherReceipts += amt;
  }

  const totalReceipts = round2(cashReceipts + upiReceipts + cardReceipts + otherReceipts);
  const refundPayments = round2(refRes.rows[0]?.total_refunded || 0);
  const expensePayments = round2(expPayRes.rows[0]?.total_posted || 0);
  const reversedExpensePayments = round2(expPayRes.rows[0]?.total_reversed || 0);
  const supplierPayments = round2(supPayRes.rows[0]?.total_paid || 0);
  const netRecordedCashMovements = round2(totalReceipts - refundPayments - expensePayments - supplierPayments);

  return {
    period: range,
    summary: {
      cashReceipts: toMoney(cashReceipts),
      upiReceipts: toMoney(upiReceipts),
      cardReceipts: toMoney(cardReceipts),
      otherReceipts: toMoney(otherReceipts),
      totalReceipts: toMoney(totalReceipts),
      refundPayments: toMoney(refundPayments),
      expensePayments: toMoney(expensePayments),
      reversedExpensePayments: toMoney(reversedExpensePayments),
      drawerExpensePayments: toMoney(expPayRes.rows[0]?.drawer_posted || 0),
      supplierPayments: toMoney(supplierPayments),
      netRecordedCashMovements: toMoney(netRecordedCashMovements)
    },
    shifts: shiftRes.rows,
    disclaimer: 'Recorded cash movements reflect POS sales, refunds, expense payments, and supplier payments tracked in HealthyCafe and do not represent a complete external bank statement.'
  };
}

module.exports = {
  getProfitabilityReport,
  getProductProfitabilityReport,
  getProductSalesDrilldown,
  getLoyaltyFinancialReport,
  getSupplierFinancialReport,
  getInventoryFinancialReport,
  getCashMovementsReport
};
