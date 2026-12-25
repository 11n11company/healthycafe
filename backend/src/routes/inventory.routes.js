/**
 * 8it Cafe Cloud POS — Inventory & Stock Management Routes
 * REST API endpoints for inventory items, categories, UOMs, recipes, mappings,
 * stock adjustments, receipts, counts, and reports.
 */

const express = require('express');
const inventoryService = require('../services/inventory.service');
const inventoryOpsService = require('../services/inventory-ops.service');
const recipeService = require('../services/recipe.service');
const stockLifecycleService = require('../services/stock-lifecycle.service');
const { publishStaffDomainEvent } = require('../services/realtime-events.service');
const { authenticate } = require('../middleware/authenticate');
const { requirePermission, authorizeRoles } = require('../middleware/authorize');

function createInventoryRouter() {
  const router = express.Router();

  // --------------------------------------------------------------------------
  // Units of Measurement
  // --------------------------------------------------------------------------
  router.get(
    '/uom',
    authenticate,
    requirePermission('inventory:read'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const uoms = await inventoryService.listUnitsOfMeasurement(req.tenant.companyId, req.query || {});
        return res.status(200).json({ success: true, data: uoms, meta: { timestamp, requestId } });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    '/uom',
    authenticate,
    requirePermission('inventory:adjust'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const uom = await inventoryService.createUnitOfMeasurement(req.tenant.companyId, req.body);
        publishStaffDomainEvent(req.tenant.companyId, 'inventory', 'INVENTORY_UPDATED', { unitId: uom.id });
        return res.status(201).json({ success: true, data: uom, meta: { timestamp, requestId } });
      } catch (err) {
        if (err.statusCode) {
          return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message }, meta: { timestamp, requestId } });
        }
        next(err);
      }
    }
  );

  router.patch(
    '/uom/:id',
    authenticate,
    requirePermission('inventory:adjust'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const uom = await inventoryService.updateUnitOfMeasurement(req.tenant.companyId, req.params.id, req.body);
        publishStaffDomainEvent(req.tenant.companyId, 'inventory', 'INVENTORY_UPDATED', { unitId: uom.id });
        return res.status(200).json({ success: true, data: uom, meta: { timestamp, requestId } });
      } catch (err) {
        if (err.statusCode) {
          return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message }, meta: { timestamp, requestId } });
        }
        next(err);
      }
    }
  );

  router.delete(
    '/uom/:id',
    authenticate,
    requirePermission('inventory:adjust'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const result = await inventoryService.deleteUnitOfMeasurement(req.tenant.companyId, req.params.id);
        publishStaffDomainEvent(req.tenant.companyId, 'inventory', 'INVENTORY_UPDATED', { unitId: req.params.id });
        return res.status(200).json({ success: true, data: result, meta: { timestamp, requestId } });
      } catch (err) {
        if (err.statusCode) {
          return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message }, meta: { timestamp, requestId } });
        }
        next(err);
      }
    }
  );

  router.post(
    '/uom/seed-starter',
    authenticate,
    requirePermission('inventory:adjust'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const uoms = await inventoryService.seedStarterUnitsOfMeasurement(req.tenant.companyId);
        publishStaffDomainEvent(req.tenant.companyId, 'inventory', 'INVENTORY_UPDATED', { seeded: 'uom' });
        return res.status(200).json({ success: true, data: uoms, meta: { timestamp, requestId } });
      } catch (err) {
        next(err);
      }
    }
  );

  // --------------------------------------------------------------------------
  // Inventory Categories
  // --------------------------------------------------------------------------
  router.get(
    '/categories',
    authenticate,
    requirePermission('inventory:read'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const cats = await inventoryService.listInventoryCategories(req.tenant.companyId, req.query || {});
        return res.status(200).json({ success: true, data: cats, meta: { timestamp, requestId } });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    '/categories',
    authenticate,
    requirePermission('inventory:adjust'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const cat = await inventoryService.createInventoryCategory(req.tenant.companyId, req.body);
        publishStaffDomainEvent(req.tenant.companyId, 'inventory', 'INVENTORY_UPDATED', { categoryId: cat.id });
        return res.status(201).json({ success: true, data: cat, meta: { timestamp, requestId } });
      } catch (err) {
        if (err.statusCode) {
          return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message }, meta: { timestamp, requestId } });
        }
        next(err);
      }
    }
  );

  router.patch(
    '/categories/:id',
    authenticate,
    requirePermission('inventory:adjust'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const cat = await inventoryService.updateInventoryCategory(req.tenant.companyId, req.params.id, req.body);
        publishStaffDomainEvent(req.tenant.companyId, 'inventory', 'INVENTORY_UPDATED', { categoryId: cat.id });
        return res.status(200).json({ success: true, data: cat, meta: { timestamp, requestId } });
      } catch (err) {
        if (err.statusCode) {
          return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message }, meta: { timestamp, requestId } });
        }
        next(err);
      }
    }
  );

  router.delete(
    '/categories/:id',
    authenticate,
    requirePermission('inventory:adjust'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const result = await inventoryService.deleteInventoryCategory(req.tenant.companyId, req.params.id);
        publishStaffDomainEvent(req.tenant.companyId, 'inventory', 'INVENTORY_UPDATED', { categoryId: req.params.id });
        return res.status(200).json({ success: true, data: result, meta: { timestamp, requestId } });
      } catch (err) {
        if (err.statusCode) {
          return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message }, meta: { timestamp, requestId } });
        }
        next(err);
      }
    }
  );

  router.post(
    '/categories/seed-starter',
    authenticate,
    requirePermission('inventory:adjust'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const cats = await inventoryService.seedStarterIngredientCategories(req.tenant.companyId);
        publishStaffDomainEvent(req.tenant.companyId, 'inventory', 'INVENTORY_UPDATED', { seeded: 'categories' });
        return res.status(200).json({ success: true, data: cats, meta: { timestamp, requestId } });
      } catch (err) {
        next(err);
      }
    }
  );

  // --------------------------------------------------------------------------
  // Setup Wizard Status & Activation
  // --------------------------------------------------------------------------
  router.get(
    '/setup-status',
    authenticate,
    requirePermission('inventory:read'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const status = await inventoryService.getInventorySetupStatus(req.tenant.companyId);
        return res.status(200).json({ success: true, data: status, meta: { timestamp, requestId } });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    '/setup-activate',
    authenticate,
    requirePermission('inventory:adjust'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const enabled = req.body?.enabled !== false;
        const result = await inventoryService.activateInventoryTracking(req.tenant.companyId, req.user.id, enabled);
        publishStaffDomainEvent(req.tenant.companyId, 'inventory', 'INVENTORY_UPDATED', { trackingEnabled: enabled });
        return res.status(200).json({ success: true, data: result, meta: { timestamp, requestId } });
      } catch (err) {
        if (err.statusCode) {
          return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message }, meta: { timestamp, requestId } });
        }
        next(err);
      }
    }
  );

  // --------------------------------------------------------------------------
  // Ingredient-Specific Packaging & Kitchen Conversions
  // --------------------------------------------------------------------------
  router.get(
    '/items/:id/conversions',
    authenticate,
    requirePermission('inventory:read'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const rows = await inventoryService.listIngredientConversions(req.tenant.companyId, req.params.id);
        return res.status(200).json({ success: true, data: rows, meta: { timestamp, requestId } });
      } catch (err) {
        if (err.statusCode) {
          return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message }, meta: { timestamp, requestId } });
        }
        next(err);
      }
    }
  );

  router.post(
    '/items/:id/conversions',
    authenticate,
    requirePermission('inventory:adjust'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const conv = await inventoryService.createIngredientConversion(req.tenant.companyId, req.user.id, req.params.id, req.body);
        publishStaffDomainEvent(req.tenant.companyId, 'inventory', 'INVENTORY_UPDATED', { itemId: req.params.id });
        return res.status(201).json({ success: true, data: conv, meta: { timestamp, requestId } });
      } catch (err) {
        if (err.statusCode) {
          return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message }, meta: { timestamp, requestId } });
        }
        next(err);
      }
    }
  );

  router.post(
    '/items/:id/conversions/preview',
    authenticate,
    requirePermission('inventory:read'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const preview = await inventoryService.previewIngredientConversion(req.tenant.companyId, req.params.id, req.body);
        return res.status(200).json({ success: true, data: preview, meta: { timestamp, requestId } });
      } catch (err) {
        if (err.statusCode) {
          return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message }, meta: { timestamp, requestId } });
        }
        next(err);
      }
    }
  );

  router.patch(
    '/conversions/:conversionId',
    authenticate,
    requirePermission('inventory:adjust'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const conv = await inventoryService.updateIngredientConversion(req.tenant.companyId, req.user.id, req.params.conversionId, req.body);
        publishStaffDomainEvent(req.tenant.companyId, 'inventory', 'INVENTORY_UPDATED', { conversionId: req.params.conversionId });
        return res.status(200).json({ success: true, data: conv, meta: { timestamp, requestId } });
      } catch (err) {
        if (err.statusCode) {
          return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message }, meta: { timestamp, requestId } });
        }
        next(err);
      }
    }
  );

  router.delete(
    '/conversions/:conversionId',
    authenticate,
    requirePermission('inventory:adjust'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const result = await inventoryService.deleteIngredientConversion(req.tenant.companyId, req.user.id, req.params.conversionId);
        publishStaffDomainEvent(req.tenant.companyId, 'inventory', 'INVENTORY_UPDATED', { conversionId: req.params.conversionId });
        return res.status(200).json({ success: true, data: result, meta: { timestamp, requestId } });
      } catch (err) {
        if (err.statusCode) {
          return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message }, meta: { timestamp, requestId } });
        }
        next(err);
      }
    }
  );

  // --------------------------------------------------------------------------
  // Stock Locations
  // --------------------------------------------------------------------------
  router.get(
    '/locations',
    authenticate,
    requirePermission('inventory:read'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const locs = await inventoryService.listStockLocations(req.tenant.companyId);
        return res.status(200).json({ success: true, data: locs, meta: { timestamp, requestId } });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    '/locations',
    authenticate,
    requirePermission('inventory:adjust'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const loc = await inventoryService.createStockLocation(req.tenant.companyId, req.body);
        return res.status(201).json({ success: true, data: loc, meta: { timestamp, requestId } });
      } catch (err) {
        if (err.statusCode) {
          return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message }, meta: { timestamp, requestId } });
        }
        next(err);
      }
    }
  );

  // --------------------------------------------------------------------------
  // Inventory Items (CRUD & Toggle Active)
  // --------------------------------------------------------------------------
  router.get(
    '/items',
    authenticate,
    requirePermission('inventory:read'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const result = await inventoryService.listInventoryItems(req.tenant.companyId, req.query);
        return res.status(200).json({ success: true, data: result.items, pagination: result.pagination, meta: { timestamp, requestId } });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    '/items/:id',
    authenticate,
    requirePermission('inventory:read'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const item = await inventoryService.getInventoryItemById(req.tenant.companyId, req.params.id);
        return res.status(200).json({ success: true, data: item, meta: { timestamp, requestId } });
      } catch (err) {
        if (err.statusCode) {
          return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message }, meta: { timestamp, requestId } });
        }
        next(err);
      }
    }
  );

  router.post(
    '/items',
    authenticate,
    requirePermission('inventory:adjust'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const item = await inventoryService.createInventoryItem(req.tenant.companyId, req.user.id, req.body);
        return res.status(201).json({ success: true, data: item, meta: { timestamp, requestId } });
      } catch (err) {
        if (err.statusCode) {
          return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message }, meta: { timestamp, requestId } });
        }
        next(err);
      }
    }
  );

  router.patch(
    '/items/:id',
    authenticate,
    requirePermission('inventory:adjust'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const item = await inventoryService.updateInventoryItem(req.tenant.companyId, req.user.id, req.params.id, req.body);
        return res.status(200).json({ success: true, data: item, meta: { timestamp, requestId } });
      } catch (err) {
        if (err.statusCode) {
          return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message }, meta: { timestamp, requestId } });
        }
        next(err);
      }
    }
  );

  router.patch(
    '/items/:id/active',
    authenticate,
    requirePermission('inventory:adjust'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const { isActive } = req.body;
        const item = await inventoryService.toggleInventoryItemActive(req.tenant.companyId, req.user.id, req.params.id, isActive);
        return res.status(200).json({ success: true, data: item, meta: { timestamp, requestId } });
      } catch (err) {
        if (err.statusCode) {
          return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message }, meta: { timestamp, requestId } });
        }
        next(err);
      }
    }
  );

  // --------------------------------------------------------------------------
  // Product Inventory Mappings (Packaged Goods)
  // --------------------------------------------------------------------------
  router.post(
    '/mappings',
    authenticate,
    requirePermission('inventory:adjust'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const mapping = await inventoryService.mapProductToInventoryItem(req.tenant.companyId, req.user.id, req.body);
        return res.status(201).json({ success: true, data: mapping, meta: { timestamp, requestId } });
      } catch (err) {
        if (err.statusCode) {
          return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message }, meta: { timestamp, requestId } });
        }
        next(err);
      }
    }
  );

  router.get(
    '/mappings/:productId',
    authenticate,
    requirePermission('inventory:read'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const mapping = await inventoryService.getProductInventoryMapping(req.tenant.companyId, req.params.productId);
        if (!mapping) {
          return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'No inventory mapping found for product.' }, meta: { timestamp, requestId } });
        }
        return res.status(200).json({ success: true, data: mapping, meta: { timestamp, requestId } });
      } catch (err) {
        next(err);
      }
    }
  );

  // --------------------------------------------------------------------------
  // Product Recipes (BOM for Prepared Goods)
  // --------------------------------------------------------------------------
  router.post(
    '/recipes',
    authenticate,
    requirePermission('inventory:adjust'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const recipe = await inventoryService.createOrUpdateProductRecipe(req.tenant.companyId, req.user.id, req.body);
        return res.status(201).json({ success: true, data: recipe, meta: { timestamp, requestId } });
      } catch (err) {
        if (err.statusCode) {
          return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message }, meta: { timestamp, requestId } });
        }
        next(err);
      }
    }
  );

  router.get(
    '/recipes/dashboard',
    authenticate,
    authorizeRoles('ADMIN', 'STORE_MANAGER'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const data = await recipeService.getRecipeDashboard(req.tenant.companyId, req.query);
        return res.status(200).json({ success: true, data, meta: { timestamp, requestId } });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    '/recipes/:productId',
    authenticate,
    requirePermission('inventory:read'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const version = req.query.version ? parseInt(req.query.version, 10) : null;
        const recipe = await inventoryService.getProductRecipe(req.tenant.companyId, req.params.productId, version);
        if (!recipe) {
          return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'No recipe found for product.' }, meta: { timestamp, requestId } });
        }
        return res.status(200).json({ success: true, data: recipe, meta: { timestamp, requestId } });
      } catch (err) {
        next(err);
      }
    }
  );

  // --------------------------------------------------------------------------
  // Stock Movement Operations (Opening, Receipts, Adjustments, Transfers)
  // --------------------------------------------------------------------------
  router.post(
    '/opening-stock',
    authenticate,
    requirePermission('inventory:adjust'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const mov = await inventoryService.setOpeningStock(req.tenant.companyId, req.user.id, req.body);
        return res.status(200).json({ success: true, data: mov, meta: { timestamp, requestId } });
      } catch (err) {
        if (err.statusCode) {
          return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message }, meta: { timestamp, requestId } });
        }
        next(err);
      }
    }
  );

  router.post(
    '/receipts',
    authenticate,
    requirePermission('inventory:adjust'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const movements = await inventoryService.receivePurchaseStock(req.tenant.companyId, req.user.id, req.body);
        return res.status(200).json({ success: true, data: movements, meta: { timestamp, requestId } });
      } catch (err) {
        if (err.statusCode) {
          return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message }, meta: { timestamp, requestId } });
        }
        next(err);
      }
    }
  );

  router.post(
    '/adjustments',
    authenticate,
    requirePermission('inventory:adjust'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const adj = await inventoryService.createStockAdjustment(req.tenant.companyId, req.user.id, req.body);
        return res.status(200).json({ success: true, data: adj, meta: { timestamp, requestId } });
      } catch (err) {
        if (err.statusCode) {
          return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message }, meta: { timestamp, requestId } });
        }
        next(err);
      }
    }
  );

  router.post(
    '/transfers',
    authenticate,
    requirePermission('inventory:adjust'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const transfer = await inventoryService.createStockTransfer(req.tenant.companyId, req.user.id, req.body);
        return res.status(200).json({ success: true, data: transfer, meta: { timestamp, requestId } });
      } catch (err) {
        if (err.statusCode) {
          return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message }, meta: { timestamp, requestId } });
        }
        next(err);
      }
    }
  );

  // --------------------------------------------------------------------------
  // Stock Count Sessions & Reconciliation
  // --------------------------------------------------------------------------
  router.post(
    '/counts',
    authenticate,
    requirePermission('inventory:adjust'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const session = await inventoryService.startStockCountSession(req.tenant.companyId, req.user.id, req.body);
        return res.status(201).json({ success: true, data: session, meta: { timestamp, requestId } });
      } catch (err) {
        if (err.statusCode) {
          return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message }, meta: { timestamp, requestId } });
        }
        next(err);
      }
    }
  );

  router.patch(
    '/counts/:sessionId/lines',
    authenticate,
    requirePermission('inventory:adjust'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const line = await inventoryService.updateStockCountLine(req.tenant.companyId, req.user.id, req.params.sessionId, req.body);
        return res.status(200).json({ success: true, data: line, meta: { timestamp, requestId } });
      } catch (err) {
        if (err.statusCode) {
          return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message }, meta: { timestamp, requestId } });
        }
        next(err);
      }
    }
  );

  router.post(
    '/counts/:sessionId/reconcile',
    authenticate,
    requirePermission('inventory:adjust'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const result = await inventoryService.reconcileStockCountSession(req.tenant.companyId, req.user.id, req.params.sessionId);
        return res.status(200).json({ success: true, data: result, meta: { timestamp, requestId } });
      } catch (err) {
        if (err.statusCode) {
          return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message }, meta: { timestamp, requestId } });
        }
        next(err);
      }
    }
  );

  // --------------------------------------------------------------------------
  // Movement History & Ledger
  // --------------------------------------------------------------------------
  router.get(
    '/movements',
    authenticate,
    requirePermission('inventory:read'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const result = await inventoryService.getStockMovementReport(req.tenant.companyId, req.query);
        return res.status(200).json({ success: true, data: result.movements, pagination: result.pagination, meta: { timestamp, requestId } });
      } catch (err) {
        next(err);
      }
    }
  );

  // --------------------------------------------------------------------------
  // Reports
  // --------------------------------------------------------------------------
  router.get(
    '/reports/current-stock',
    authenticate,
    requirePermission('inventory:read'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const items = await inventoryService.getCurrentStockReport(req.tenant.companyId, req.query);
        return res.status(200).json({ success: true, data: items, meta: { timestamp, requestId } });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    '/reports/low-stock',
    authenticate,
    requirePermission('inventory:read'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const items = await inventoryService.getLowStockReport(req.tenant.companyId);
        return res.status(200).json({ success: true, data: items, meta: { timestamp, requestId } });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    '/reports/out-of-stock',
    authenticate,
    requirePermission('inventory:read'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const items = await inventoryService.getOutOfStockReport(req.tenant.companyId);
        return res.status(200).json({ success: true, data: items, meta: { timestamp, requestId } });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    '/reports/wastage',
    authenticate,
    requirePermission('inventory:read'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const report = await inventoryService.getWastageReport(req.tenant.companyId, req.query);
        return res.status(200).json({ success: true, data: report.items, summary: report.summary, meta: { timestamp, requestId } });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    '/reports/valuation',
    authenticate,
    requirePermission('inventory:read'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const report = await inventoryService.getInventoryValuationReport(req.tenant.companyId);
        return res.status(200).json({ success: true, data: report, meta: { timestamp, requestId } });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    '/reports/brand-wise',
    authenticate,
    requirePermission('inventory:read'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const report = await inventoryService.getBrandWiseInventoryReport(req.tenant.companyId);
        return res.status(200).json({ success: true, data: report, meta: { timestamp, requestId } });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    '/reports/consolidated',
    authenticate,
    requirePermission('inventory:read'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const report = await inventoryService.getConsolidatedCompanyReport(req.tenant.companyId);
        return res.status(200).json({ success: true, data: report, meta: { timestamp, requestId } });
      } catch (err) {
        next(err);
      }
    }
  );

  // ==========================================================================
  // Phase 2: Opening Stock, Suppliers, Purchases, Counts, Wastage & Cashier
  // ==========================================================================
  router.get('/dashboard', authenticate, requirePermission('inventory:read'), async (req, res, next) => {
    try {
      const data = await inventoryOpsService.getOutletInventoryDashboard(req.tenant.companyId, req.query || {});
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) { next(err); }
  });

  router.get('/cashier/context', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER', 'CASHIER'), async (req, res, next) => {
    try {
      const data = await inventoryOpsService.getCashierStockContext(req.tenant.companyId, req.query || {});
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) { next(err); }
  });

  router.post('/opening-stock/initialize', authenticate, requirePermission('inventory:adjust'), async (req, res, next) => {
    try {
      const data = await inventoryOpsService.initializeOpeningStock(req.tenant.companyId, req.user.id, req.body);
      return res.status(201).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      if (err.statusCode) return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message } });
      next(err);
    }
  });

  router.get('/suppliers', authenticate, requirePermission('inventory:read'), async (req, res, next) => {
    try {
      const data = await inventoryOpsService.listSuppliers(req.tenant.companyId, req.query || {});
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) { next(err); }
  });

  router.get('/suppliers/:id', authenticate, requirePermission('inventory:adjust'), async (req, res, next) => {
    try {
      const data = await inventoryOpsService.getSupplierById(req.tenant.companyId, req.params.id);
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      if (err.statusCode) return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message } });
      next(err);
    }
  });

  router.post('/suppliers', authenticate, requirePermission('inventory:adjust'), async (req, res, next) => {
    try {
      const data = await inventoryOpsService.createSupplier(req.tenant.companyId, req.user.id, req.body);
      return res.status(201).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      if (err.statusCode) return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message } });
      next(err);
    }
  });

  router.patch('/suppliers/:id', authenticate, requirePermission('inventory:adjust'), async (req, res, next) => {
    try {
      const data = await inventoryOpsService.updateSupplier(req.tenant.companyId, req.params.id, req.body);
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      if (err.statusCode) return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message } });
      next(err);
    }
  });

  router.post('/suppliers/:id/ingredients', authenticate, requirePermission('inventory:adjust'), async (req, res, next) => {
    try {
      const data = await inventoryOpsService.linkSupplierIngredient(req.tenant.companyId, req.params.id, req.body);
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      if (err.statusCode) return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message } });
      next(err);
    }
  });

  router.post('/suppliers/:id/payments', authenticate, requirePermission('inventory:adjust'), async (req, res, next) => {
    try {
      const data = await inventoryOpsService.recordSupplierPayment(req.tenant.companyId, req.user.id, req.params.id, req.body);
      return res.status(201).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      if (err.statusCode) return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message } });
      next(err);
    }
  });

  router.get('/purchases', authenticate, requirePermission('inventory:read'), async (req, res, next) => {
    try {
      const data = await inventoryOpsService.listStockPurchases(req.tenant.companyId, req.query || {});
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) { next(err); }
  });

  router.get('/purchases/:id', authenticate, requirePermission('inventory:read'), async (req, res, next) => {
    try {
      const data = await inventoryOpsService.getStockPurchaseById(req.tenant.companyId, req.params.id);
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      if (err.statusCode) return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message } });
      next(err);
    }
  });

  router.post('/purchases', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER', 'CASHIER'), async (req, res, next) => {
    try {
      const idempotencyKey = req.body?.idempotencyKey || req.get('X-Idempotency-Key') || req.get('Idempotency-Key') || null;
      const data = await inventoryOpsService.createStockPurchase(req.tenant.companyId, req.user.id, req.user.role, { ...req.body, idempotencyKey });
      return res.status(201).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      if (err.statusCode) return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message } });
      next(err);
    }
  });

  router.post('/purchases/:id/receive', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER', 'CASHIER'), async (req, res, next) => {
    try {
      const data = await inventoryOpsService.receivePurchaseOrder(req.tenant.companyId, req.user.id, req.params.id, req.body || {});
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      if (err.statusCode) return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message } });
      next(err);
    }
  });

  router.post('/purchases/:id/complete-costing', authenticate, requirePermission('inventory:adjust'), async (req, res, next) => {
    try {
      const data = await inventoryOpsService.completePurchaseCosting(req.tenant.companyId, req.user.id, req.params.id, req.body?.items || []);
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      if (err.statusCode) return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message } });
      next(err);
    }
  });

  router.get('/stock-counts', authenticate, requirePermission('inventory:read'), async (req, res, next) => {
    try {
      const data = await inventoryOpsService.listStockCountSessions(req.tenant.companyId, req.query || {});
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) { next(err); }
  });

  router.post('/stock-counts', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER', 'CASHIER'), async (req, res, next) => {
    try {
      const data = await inventoryOpsService.submitStockCount(req.tenant.companyId, req.user.id, req.user.role, req.body);
      return res.status(201).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      if (err.statusCode) return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message } });
      next(err);
    }
  });

  router.post('/stock-counts/:id/review', authenticate, requirePermission('inventory:adjust'), async (req, res, next) => {
    try {
      const data = await inventoryOpsService.reviewStockCountSession(req.tenant.companyId, req.user.id, req.params.id, req.body || {});
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      if (err.statusCode) return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message } });
      next(err);
    }
  });

  router.get('/wastage-adjustments', authenticate, requirePermission('inventory:read'), async (req, res, next) => {
    try {
      const data = await inventoryOpsService.listWastageAndAdjustments(req.tenant.companyId, req.query || {});
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) { next(err); }
  });

  router.post('/wastage-adjustments', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER', 'CASHIER'), async (req, res, next) => {
    try {
      const data = await inventoryOpsService.submitWastageOrAdjustment(req.tenant.companyId, req.user.id, req.user.role, req.body);
      return res.status(201).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      if (err.statusCode) return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message } });
      next(err);
    }
  });

  router.post('/wastage-adjustments/:id/review', authenticate, requirePermission('inventory:adjust'), async (req, res, next) => {
    try {
      const data = await inventoryOpsService.reviewStockAdjustment(req.tenant.companyId, req.user.id, req.params.id, req.body || {});
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      if (err.statusCode) return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message } });
      next(err);
    }
  });

  // ==========================================================================
  // Phase 3: Product Recipes / SOP, Costing, Versions & Requirement Resolver
  // ==========================================================================
  router.get(
    '/recipes/:productId/costing',
    authenticate,
    authorizeRoles('ADMIN', 'STORE_MANAGER'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const modifierIds = req.query.modifierIds ? String(req.query.modifierIds).split(',').filter(Boolean) : [];
        const data = await recipeService.getRecipeWithCosting(req.tenant.companyId, req.params.productId, {
          version: req.query.version ? Number(req.query.version) : null,
          locationId: req.query.locationId || null,
          orderType: req.query.orderType || 'DINE_IN',
          variantName: req.query.variantName || null,
          quantity: req.query.quantity ? Number(req.query.quantity) : 1,
          modifierIds
        });
        return res.status(200).json({ success: true, data, meta: { timestamp, requestId } });
      } catch (err) {
        if (err.statusCode) {
          return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message }, meta: { timestamp, requestId } });
        }
        next(err);
      }
    }
  );

  router.get(
    '/recipes/:productId/versions',
    authenticate,
    authorizeRoles('ADMIN', 'STORE_MANAGER'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const versions = await recipeService.listRecipeVersions(req.tenant.companyId, req.params.productId);
        return res.status(200).json({ success: true, data: versions, meta: { timestamp, requestId } });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    '/recipes/save',
    authenticate,
    authorizeRoles('ADMIN', 'STORE_MANAGER'),
    requirePermission('inventory:adjust'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const recipe = await recipeService.saveProductRecipe(req.tenant.companyId, req.user.id, req.body);
        return res.status(201).json({ success: true, data: recipe, meta: { timestamp, requestId } });
      } catch (err) {
        if (err.statusCode) {
          return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message }, meta: { timestamp, requestId } });
        }
        next(err);
      }
    }
  );

  router.post(
    '/recipes/:recipeId/activate',
    authenticate,
    authorizeRoles('ADMIN', 'STORE_MANAGER'),
    requirePermission('inventory:adjust'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const recipe = await recipeService.activateRecipeVersion(req.tenant.companyId, req.user.id, req.params.recipeId);
        return res.status(200).json({ success: true, data: recipe, meta: { timestamp, requestId } });
      } catch (err) {
        if (err.statusCode) {
          return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message }, meta: { timestamp, requestId } });
        }
        next(err);
      }
    }
  );

  router.post(
    '/recipes/:recipeId/duplicate',
    authenticate,
    authorizeRoles('ADMIN', 'STORE_MANAGER'),
    requirePermission('inventory:adjust'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const recipe = await recipeService.duplicateProductRecipe(
          req.tenant.companyId,
          req.user.id,
          req.params.recipeId,
          req.body?.targetProductId || null
        );
        return res.status(201).json({ success: true, data: recipe, meta: { timestamp, requestId } });
      } catch (err) {
        if (err.statusCode) {
          return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message }, meta: { timestamp, requestId } });
        }
        next(err);
      }
    }
  );

  router.post(
    '/recipes/:productId/resolve',
    authenticate,
    authorizeRoles('ADMIN', 'STORE_MANAGER'),
    async (req, res, next) => {
      const timestamp = new Date().toISOString();
      const requestId = req.id || null;
      try {
        const resolved = await recipeService.resolveRecipeRequirements(null, {
          companyId: req.tenant.companyId,
          productId: req.params.productId,
          ...(req.body || {})
        });
        return res.status(200).json({ success: true, data: resolved, meta: { timestamp, requestId } });
      } catch (err) {
        if (err.statusCode) {
          return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message }, meta: { timestamp, requestId } });
        }
        next(err);
      }
    }
  );

  // ==========================================================================
  // Phase 4: Reservations, Batch Production, Alerts & Shortage Policy
  // ==========================================================================
  router.get('/alerts', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER', 'CASHIER'), async (req, res, next) => {
    try {
      const data = await stockLifecycleService.listInventoryAlerts(req.tenant.companyId, req.query || {});
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) { next(err); }
  });

  router.get('/reservations', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER'), async (req, res, next) => {
    try {
      const data = await stockLifecycleService.listActiveReservations(req.tenant.companyId, req.query || {});
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) { next(err); }
  });

  router.get('/batch-productions', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER'), async (req, res, next) => {
    try {
      const data = await stockLifecycleService.listBatchProductions(req.tenant.companyId);
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) { next(err); }
  });

  router.post('/batch-productions', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER'), requirePermission('inventory:adjust'), async (req, res, next) => {
    try {
      const data = await stockLifecycleService.recordBatchProduction(req.tenant.companyId, req.user.id, req.body);
      return res.status(201).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      if (err.statusCode) return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message } });
      next(err);
    }
  });

  router.patch('/shortage-policy', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER'), requirePermission('inventory:adjust'), async (req, res, next) => {
    try {
      const data = await stockLifecycleService.updateStockShortagePolicy(req.tenant.companyId, req.user.id, req.body || {});
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      if (err.statusCode) return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message } });
      next(err);
    }
  });

  return router;
}

module.exports = {
  createInventoryRouter
};
