import express from "express";

const router = express.Router();
import { sessionAuthMiddleware } from "../../middleware/auth/sessionAuthMiddleware.js";
import { requireAccess, tenantFromParam } from "../../middleware/auth/permissionMiddleware.js";
import {readInventoryService,addInvetoryItemService,updateInventoryItemService,recordStockMovementService,listStockMovementsService,} from "../services/inventoryService.js";
import {inventoryMiddleware,updateInventoryMiddleware,stockMovementMiddleware,itemIdParam,} from "../../middleware/inventory/inventoryMiddleware.js";
import { log } from "../../util/breadcrumb.js";
import { paginationMiddleware } from "../../middleware/fetch/paginationMiddleware.js";
import { requireTenantMember } from "../../middleware/tenant/requireTenantMember.js";

router.get("/health/", (req, res) => {
  res.json({ message: "Inventory route is working!" });
});


router.get(
  "/tenants/:tenant_id/items",
  log("INVENTORY_READ", "INVENTORY ROUTE START"),
  sessionAuthMiddleware,
  log("INVENTORY_READ", "SESSION MIDDLEWARE PASSED - USER AUTHENTICATED"),
  requireAccess("INVENTORY_READ", tenantFromParam("tenant_id")),
  log("INVENTORY_READ", "PERMISSION MIDDLEWARE PASSED - USER HAS PERMISSION"),
  requireTenantMember(),
  log("INVENTORY_READ", "TENANT MEMBERSHIP VERIFIED"),
  paginationMiddleware,
  readInventoryService,
);

// One branch's stock (the caller's branch reach is enforced by the service).
router.get(
  "/tenants/:tenant_id/branches/:branch_id/items",
  sessionAuthMiddleware,
  requireAccess("INVENTORY_READ", tenantFromParam("tenant_id")),
  requireTenantMember(),
  paginationMiddleware,
  readInventoryService,
);

router.post("/tenants/:tenant_id/items",
  log("INVENTORY_ADD", "INVENTORY ROUTE START"),
  sessionAuthMiddleware,
  log("INVENTORY_ADD", "SESSION MIDDLEWARE PASSED - USER AUTHENTICATED"),
  requireAccess("INVENTORY_CREATE", tenantFromParam("tenant_id")),
  log("INVENTORY_ADD", "PERMISSION MIDDLEWARE PASSED - USER HAS PERMISSION"),
  // QA-001: stock mutations need an owner/admin MEMBERSHIP in this tenant even when the account role holds the permission.
  requireTenantMember({ roles: ["owner", "admin"], requireActive: true }),
  log("INVENTORY_ADD", "TENANT MEMBERSHIP VERIFIED"),
  inventoryMiddleware,
  log("INVENTORY_ADD","INVENTORY MIDDLEWARE PASSED - INVENTORY DATA VALIDATED", ),
  addInvetoryItemService,
);

router.put("/tenants/:tenant_id/items/:id",
  log("INVENTORY_UPDATE", "INVENTORY UPDATE ROUTE START"),
  sessionAuthMiddleware,
  log("INVENTORY_UPDATE", "SESSION MIDDLEWARE PASSED - USER AUTHENTICATED"),
  requireAccess("INVENTORY_UPDATE", tenantFromParam("tenant_id")),
  log("INVENTORY_UPDATE", "PERMISSION MIDDLEWARE PASSED - USER HAS PERMISSION"),
  requireTenantMember({ roles: ["owner", "admin"], requireActive: true }),
  log("INVENTORY_UPDATE", "TENANT MEMBERSHIP VERIFIED"),
  updateInventoryMiddleware,
  log("INVENTORY_UPDATE", "INVENTORY MIDDLEWARE PASSED - UPDATE DATA VALIDATED"),
  updateInventoryItemService,
);

// Stock ledger: receipts, manual or periodic issues, waste and counts for one item, and its history.
router.post("/tenants/:tenant_id/items/:id/movements",
  sessionAuthMiddleware,
  requireAccess("INVENTORY_UPDATE", tenantFromParam("tenant_id")),
  requireTenantMember({ roles: ["owner", "admin"], requireActive: true }),
  stockMovementMiddleware,
  recordStockMovementService,
);

router.get("/tenants/:tenant_id/items/:id/movements",
  sessionAuthMiddleware,
  requireAccess("INVENTORY_READ", tenantFromParam("tenant_id")),
  requireTenantMember(),
  itemIdParam,
  paginationMiddleware,
  listStockMovementsService,
);

export default router;
