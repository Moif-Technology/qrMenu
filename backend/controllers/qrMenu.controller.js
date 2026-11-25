// backend/controllers/qrMenu.controller.js
import NodeCache from "node-cache";
import {
  getAllProductsFromMaster,
  createQrMainGroup,
  createQrGroup,
  createQrSubgroup,
  addProductToQrMenu,
  listQrMainGroups,
  listQrGroups,
  listQrSubgroups,
  listQrProducts,
  updateQrMainGroup,
  updateQrGroup,
  updateQrSubgroup,
  deleteQrMainGroup,
  deleteQrGroup,
  deleteQrSubgroup,
  removeProductFromQrMenu,
  updateQrProductAssignment,
  getQrMenuCategories,
  getQrMenuItems,
} from "../services/qrMenu.service.js";
import { registerMenuCache, invalidateMenuCaches } from "../utils/menuCacheRegistry.js";

// Cache configuration: 3 minutes TTL for QR menu items (shorter than regular menu since QR menu may change more frequently)
const qrMenuCache = new NodeCache({
  stdTTL: 180, // 3 minutes
  checkperiod: 60, // Check for expired keys every minute
  useClones: false // Better performance for large objects
});

// Package writes change what this cache serves (a package header is a
// QrProductMaster row), so it has to be reachable from the shared invalidator.
registerMenuCache("qrMenuCache", qrMenuCache);

/**
 * GET /api/qr-menu/products/all
 * Fetch all products from ProductMaster
 * Query params: searchTerm, groupId, subgroupId
 */
export async function getAllProducts(req, res, next) {
  try {
    const { searchTerm, groupId, subgroupId } = req.query;
    
    const filters = {};
    if (searchTerm) filters.searchTerm = searchTerm;
    if (groupId) filters.groupId = Number(groupId);
    if (subgroupId) filters.subgroupId = Number(subgroupId);
    
    const products = await getAllProductsFromMaster(filters);
    res.json({ ok: true, data: products });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/qr-menu/main-groups
 * Create a new QR Main Group
 */
export async function createMainGroup(req, res, next) {
  try {
    const mainGroupData = req.body;
    const result = await createQrMainGroup(mainGroupData);
    clearQrMenuCache();
    res.json({ ok: true, data: result });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/qr-menu/main-groups
 * List all QR Main Groups
 */
export async function getMainGroups(req, res, next) {
  try {
    const mainGroups = await listQrMainGroups();
    res.json({ ok: true, data: mainGroups });
  } catch (error) {
    next(error);
  }
}

/**
 * PUT /api/qr-menu/main-groups/:qrMainGroupId
 * Update a QR Main Group
 */
export async function updateMainGroup(req, res, next) {
  try {
    const { qrMainGroupId } = req.params;
    const result = await updateQrMainGroup(Number(qrMainGroupId), req.body);
    clearQrMenuCache();
    res.json({ ok: true, data: result });
  } catch (error) {
    next(error);
  }
}

/**
 * DELETE /api/qr-menu/main-groups/:qrMainGroupId
 * Delete a QR Main Group
 */
export async function deleteMainGroup(req, res, next) {
  try {
    const { qrMainGroupId } = req.params;
    const result = await deleteQrMainGroup(Number(qrMainGroupId));
    clearQrMenuCache();
    res.json({ ok: true, data: result });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/qr-menu/groups
 * Create a new QR Group
 */
export async function createGroup(req, res, next) {
  try {
    const groupData = req.body;
    const result = await createQrGroup(groupData);
    
    // Clear QR menu cache to ensure fresh data after creating group
    clearQrMenuCache();
    
    res.json({ ok: true, data: result });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/qr-menu/groups
 * List all QR Groups
 */
export async function getGroups(req, res, next) {
  try {
    const groups = await listQrGroups();
    res.json({ ok: true, data: groups });
  } catch (error) {
    next(error);
  }
}

/**
 * PUT /api/qr-menu/groups/:qrGroupId
 * Update a QR Group
 */
export async function updateGroup(req, res, next) {
  try {
    const { qrGroupId } = req.params;
    const updateData = req.body;
    const result = await updateQrGroup(Number(qrGroupId), updateData);
    
    // Clear QR menu cache to ensure fresh data after group updates
    clearQrMenuCache();
    
    res.json({ ok: true, data: result });
  } catch (error) {
    next(error);
  }
}

/**
 * DELETE /api/qr-menu/groups/:qrGroupId
 * Delete a QR Group
 */
export async function deleteGroup(req, res, next) {
  try {
    const { qrGroupId } = req.params;
    const result = await deleteQrGroup(Number(qrGroupId));
    res.json({ ok: true, data: result });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/qr-menu/subgroups
 * Create a new QR Subgroup
 */
export async function createSubgroup(req, res, next) {
  try {
    const subgroupData = req.body;
    const result = await createQrSubgroup(subgroupData);
    
    // Clear QR menu cache to ensure fresh data after creating subgroup
    clearQrMenuCache();
    
    res.json({ ok: true, data: result });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/qr-menu/subgroups
 * List QR Subgroups (optionally filtered by qrGroupId query param)
 */
export async function getSubgroups(req, res, next) {
  try {
    const { qrGroupId } = req.query;
    const qrGroupIdNum = qrGroupId ? Number(qrGroupId) : null;
    const subgroups = await listQrSubgroups(qrGroupIdNum);
    res.json({ ok: true, data: subgroups });
  } catch (error) {
    next(error);
  }
}

/**
 * PUT /api/qr-menu/subgroups/:qrSubgroupId
 * Update a QR Subgroup
 */
export async function updateSubgroup(req, res, next) {
  try {
    const { qrSubgroupId } = req.params;
    const updateData = req.body;
    const result = await updateQrSubgroup(Number(qrSubgroupId), updateData);
    
    // Clear QR menu cache to ensure fresh data after subgroup updates
    clearQrMenuCache();
    
    res.json({ ok: true, data: result });
  } catch (error) {
    next(error);
  }
}

/**
 * DELETE /api/qr-menu/subgroups/:qrSubgroupId
 * Delete a QR Subgroup
 */
export async function deleteSubgroup(req, res, next) {
  try {
    const { qrSubgroupId } = req.params;
    const result = await deleteQrSubgroup(Number(qrSubgroupId));
    res.json({ ok: true, data: result });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/qr-menu/products
 * Add a product to QR Menu (from ProductMaster)
 */
export async function addProduct(req, res, next) {
  try {
    const productData = req.body;
    
    if (!productData.ProductID) {
      return res.status(400).json({ ok: false, error: "ProductID is required" });
    }
    
    const result = await addProductToQrMenu(productData);
    
    // Clear QR menu cache to ensure fresh data after adding product
    clearQrMenuCache();
    
    res.json({ ok: true, data: result });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/qr-menu/products
 * List QR Products (optionally filtered by qrGroupId, qrSubgroupId, isActive query params)
 */
export async function getProducts(req, res, next) {
  try {
    const { qrGroupId, qrSubgroupId, isActive } = req.query;
    
    const filters = {};
    if (qrGroupId) filters.qrGroupId = Number(qrGroupId);
    if (qrSubgroupId) filters.qrSubgroupId = Number(qrSubgroupId);
    if (isActive !== undefined) filters.isActive = isActive === "true" || isActive === "1";
    
    const products = await listQrProducts(filters);
    res.json({ ok: true, data: products });
  } catch (error) {
    next(error);
  }
}

/**
 * PUT /api/qr-menu/products/:productId
 * Update QR product assignment (inline editing)
 */
export async function updateProduct(req, res, next) {
  try {
    const { productId } = req.params;
    const updateData = req.body;
    const result = await updateQrProductAssignment(Number(productId), updateData);
    
    // Clear QR menu cache to ensure fresh data after updates
    clearQrMenuCache();
    
    res.json({ ok: true, data: result });
  } catch (error) {
    next(error);
  }
}

/**
 * DELETE /api/qr-menu/products/:productId
 * Remove a product from QR Menu
 */
export async function removeProduct(req, res, next) {
  try {
    const { productId } = req.params;
    const result = await removeProductFromQrMenu(Number(productId));
    
    // Clear QR menu cache to ensure fresh data after removing product
    clearQrMenuCache();
    
    res.json({ ok: true, data: result });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/qr-menu/categories
 * Get QR Menu Categories (Groups and Subgroups) for frontend display
 */
export async function getQrCategories(req, res, next) {
  try {
    // stationId: festival QR guests see only their station's menu
    const stationId = Number(req.query.stationId) || null;
    const categories = await getQrMenuCategories({ stationId });
    res.json({ ok: true, data: categories });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/qr-menu/menu-items
 * Get QR Menu Items (Products from QrProductMaster)
 * Query params: page, pageSize, search, qrGroupId, qrSubgroupId, sort, _t (cache-busting timestamp)
 */
export async function getQrMenuItemsController(req, res, next) {
  try {
    const { page = 1, pageSize = 24, search = "", qrMainGroupId, qrGroupId, qrSubgroupId, productId, productIds, sort = "new", _t } = req.query;
    // stationId: festival QR guests see only their station's menu and prices
    const stationId = Number(req.query.stationId) || null;

    // productIds: comma-separated ProductID list (Chef's Special multi-pick)
    const productIdList = String(productIds || "")
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n > 0);

    // If cache-busting timestamp is provided, skip cache
    const skipCache = _t !== undefined;

    // Only cache if no search and no cache-busting (search results are dynamic)
    const hasSearch = search && search.trim().length > 0;
    const cacheKey = (hasSearch || skipCache)
      ? null // Don't cache search results or when cache-busting
      : `qr-menu-items:${qrMainGroupId || 'all'}:${qrGroupId || 'all'}:${qrSubgroupId || 'all'}:${productId || 'all'}:${productIdList.join('_') || 'all'}:${page}:${pageSize}:${sort}:${stationId || 'all'}`;
    
    // Check cache first (only if not skipping cache)
    let result = (!skipCache && cacheKey) ? qrMenuCache.get(cacheKey) : null;
    
    if (!result) {
      // Cache miss - fetch from database
      if (cacheKey && !skipCache) {
        console.log(`[QR-MENU][CACHE] MISS: ${cacheKey}`);
      } else if (skipCache) {
        console.log(`[QR-MENU][CACHE] BYPASS: Cache-busting requested (_t=${_t})`);
      }
      
      result = await getQrMenuItems({
        page: Number(page),
        pageSize: Number(pageSize),
        search: search.trim(),
        qrMainGroupId: qrMainGroupId ? Number(qrMainGroupId) : null,
        qrGroupId: qrGroupId ? Number(qrGroupId) : null,
        qrSubgroupId: qrSubgroupId ? Number(qrSubgroupId) : null,
        productId: productId ? Number(productId) : null,
        productIds: productIdList.length > 0 ? productIdList : null,
        sort,
        stationId,
      });
      
      // Cache the result (only if no search and not cache-busting)
      if (cacheKey && !skipCache) {
        qrMenuCache.set(cacheKey, result);
        console.log(`[QR-MENU][CACHE] CACHED: ${cacheKey} (${result.data?.length || 0} items)`);
      }
    } else {
      // Cache hit
      console.log(`[QR-MENU][CACHE] HIT: ${cacheKey} (${result.data?.length || 0} items)`);
    }
    
    res.json({ ok: true, ...result });
  } catch (error) {
    next(error);
  }
}

// Export cache instance for manual cache clearing (e.g., when QR menu is updated)
// Kept as the name every handler in this file already calls, but it now clears
// the package cache too. Hiding a package through the qr-menu product endpoint
// used to leave package:headers:* serving it for up to 300s, so the admin saw
// no change and toggled again.
export function clearQrMenuCache() {
  invalidateMenuCaches("qr-menu write");
}
