import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { loadConfig, type PluginConfig } from "./config.ts";
import {
  createEtsyApiClient,
  LISTING_STATE_VALUES,
  WHEN_MADE_VALUES,
  WHO_MADE_VALUES,
  type EtsyApiClient,
} from "./etsy-api.ts";
import { createOAuthManager, type OAuthManager } from "./oauth.ts";
import { scrubSecretEnv } from "./process-env.ts";

function toolText(payload: unknown): { content: { type: "text"; text: string }[] } {
  return {
    content: [
      {
        type: "text",
        text: typeof payload === "string" ? payload : JSON.stringify(payload, null, 2),
      },
    ],
  };
}

function toolError(error: unknown): {
  content: { type: "text"; text: string }[];
  isError: true;
} {
  const message = error instanceof Error ? error.message : "Unknown Etsy Seller MCP error";
  process.stderr.write(`etsy-seller-mcp error: ${message}\n`);
  return {
    content: [{ type: "text", text: message }],
    isError: true,
  };
}

const positiveInt = z.number().int().positive();

const listingPatchFieldsSchema = {
  title: z.string().min(1).max(140).optional().describe("Listing title (max 140 chars)."),
  description: z.string().min(1).optional().describe("Listing description."),
  materials: z.array(z.string().min(1)).max(13).optional().describe("Up to 13 materials."),
  tags: z.array(z.string().min(1)).max(13).optional().describe("Up to 13 tags."),
  shouldAutoRenew: z.boolean().optional().describe("Auto-renew listing upon expiration."),
  shippingProfileId: positiveInt.optional().describe("Shipping profile ID."),
  returnPolicyId: positiveInt.optional().describe("Return policy ID."),
  shopSectionId: positiveInt.optional().describe("Shop section ID."),
  taxonomyId: positiveInt.optional().describe("Seller taxonomy ID."),
  whoMade: z.enum(WHO_MADE_VALUES).optional().describe("Who made the item."),
  whenMade: z.enum(WHEN_MADE_VALUES).optional().describe("When the item was made."),
  isSupply: z.boolean().optional().describe("True if craft supply, false if finished product."),
  type: z.enum(["physical", "download"]).optional().describe("Physical or digital download."),
};

const inventoryOfferingSchema = z.object({
  price: z.number().positive().describe("Offering price in shop currency (float, e.g. 24.50)."),
  quantity: z.number().int().min(0).describe("Available quantity for this offering."),
  is_enabled: z.boolean().describe("Whether this offering is enabled."),
  readiness_state_id: positiveInt.optional().describe("Optional processing profile ID."),
});

const inventoryPropertyValueSchema = z.object({
  property_id: positiveInt,
  property_name: z.string().optional(),
  scale_id: positiveInt.nullable().optional(),
  value_ids: z.array(z.number().int()),
  values: z.array(z.string()),
});

const inventoryProductSchema = z.object({
  sku: z.string().optional().describe("Product SKU."),
  property_values: z.array(inventoryPropertyValueSchema).describe("Variation property values (empty array if no variations)."),
  offerings: z.array(inventoryOfferingSchema).min(1).describe("At least one offering."),
});

const inventoryInputSchema = {
  listingId: positiveInt.describe("Etsy listing ID."),
  products: z.array(inventoryProductSchema).min(1).describe("Array of products for this listing."),
  priceOnProperty: z.array(positiveInt).optional().describe("Property IDs that affect price."),
  quantityOnProperty: z.array(positiveInt).optional().describe("Property IDs that affect quantity."),
  skuOnProperty: z.array(positiveInt).optional().describe("Property IDs that affect SKU."),
  readinessStateOnProperty: z
    .array(positiveInt)
    .optional()
    .describe("Property IDs that affect processing profile."),
};

export function createEtsySellerMcpServer(
  config: PluginConfig,
  deps: {
    oauth?: OAuthManager;
    api?: EtsyApiClient;
  } = {},
): McpServer {
  const oauth = deps.oauth ?? createOAuthManager(config);
  const api = deps.api ?? createEtsyApiClient(oauth);

  const server = new McpServer({
    name: "etsy-seller",
    version: "1.0.0",
  });

  // =========================================================================
  // Auth Tools (3)
  // =========================================================================

  server.registerTool(
    "etsy_auth_status",
    {
      title: "Etsy Auth Status",
      description:
        "Check whether Etsy API key, shared secret, redirect URI, OAuth tokens, refresh token, expiry, scopes, and shop ID are configured and ready. Never returns secrets or tokens.",
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      try {
        return toolText(oauth.getStatus());
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "etsy_auth_start",
    {
      title: "Start Etsy OAuth (PKCE)",
      description:
        "Generate an Etsy OAuth 2.0 PKCE (S256) authorization URL and state token. Open authUrl in your browser while signed into your Etsy seller account, approve access, and paste the final redirected https://...?code=...&state=... URL into etsy_auth_complete.",
      inputSchema: {
        redirectUri: z
          .string()
          .url()
          .optional()
          .describe("Optional https:// redirect URI override (must match Etsy App registration exactly)."),
        scopes: z
          .array(z.string().min(1))
          .optional()
          .describe("Optional OAuth scopes override (defaults to shops_r listings_r listings_w listings_d transactions_r transactions_w)."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ redirectUri, scopes }) => {
      try {
        return toolText(oauth.startAuth({ redirectUri, scopes }));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "etsy_auth_complete",
    {
      title: "Complete Etsy OAuth",
      description:
        "Finish the Etsy OAuth PKCE flow by validating state, exchanging the authorization code for tokens, verifying user_id/shop_id via GET /users/me, and atomically saving tokens to the mode-600 token file. Requires the OAuth state from the pending etsy_auth_start session (inside redirectUrl or as state); a missing, empty, or mismatched state is rejected.",
      inputSchema: {
        redirectUrl: z
          .string()
          .min(1)
          .optional()
          .describe("Full pasted redirect URL (https://...?code=...&state=...)."),
        code: z.string().min(1).optional().describe("Authorization code from Etsy OAuth redirect."),
        state: z.string().min(1).optional().describe("State parameter to validate against the pending session. Required unless redirectUrl already includes a non-empty state."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ redirectUrl, code, state }) => {
      try {
        return toolText(await oauth.completeAuth({ redirectUrl, code, state }));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  // =========================================================================
  // Safe Read Tools (12)
  // =========================================================================

  server.registerTool(
    "etsy_get_shop",
    {
      title: "Get Etsy Shop",
      description:
        "Fetch shop details for the authenticated seller's shop (auto-discovered via getMe if shopId is omitted).",
      inputSchema: {
        shopId: positiveInt.optional().describe("Optional numeric Etsy shop ID."),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ shopId }) => {
      try {
        return toolText(await api.getShop(shopId));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "etsy_list_listings",
    {
      title: "List Shop Listings",
      description:
        "List listings belonging to the seller's shop, optionally filtered by state (active, inactive, sold_out, draft, expired).",
      inputSchema: {
        shopId: positiveInt.optional().describe("Optional numeric shop ID."),
        state: z.enum(LISTING_STATE_VALUES).optional().describe("Filter by listing state."),
        limit: z.number().int().min(1).max(100).optional().describe("Page size (1-100, default 25)."),
        offset: z.number().int().min(0).optional().describe("Pagination offset."),
        sortOn: z.enum(["created", "price", "updated", "score"]).optional().describe("Sort field."),
        sortOrder: z.enum(["asc", "desc"]).optional().describe("Sort direction."),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        return toolText(await api.listListings(args));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "etsy_get_listing",
    {
      title: "Get Listing",
      description:
        "Get full details for a single Etsy listing by listingId, with optional includes (e.g. Images, Inventory, Shop).",
      inputSchema: {
        listingId: positiveInt.describe("Numeric Etsy listing ID."),
        includes: z
          .array(z.string().min(1))
          .optional()
          .describe("Optional associated resources to include (e.g. ['Images', 'Inventory', 'Shop'])."),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ listingId, includes }) => {
      try {
        return toolText(await api.getListing(listingId, includes));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "etsy_get_listing_images",
    {
      title: "Get Listing Images",
      description: "Retrieve all images associated with an Etsy listing.",
      inputSchema: {
        listingId: positiveInt.describe("Numeric Etsy listing ID."),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ listingId }) => {
      try {
        return toolText(await api.getListingImages(listingId));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "etsy_get_inventory",
    {
      title: "Get Listing Inventory",
      description: "Retrieve the inventory record (products, variations, prices, quantities, SKUs) for a listing.",
      inputSchema: {
        listingId: positiveInt.describe("Numeric Etsy listing ID."),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ listingId }) => {
      try {
        return toolText(await api.getInventory(listingId));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "etsy_list_sections",
    {
      title: "List Shop Sections",
      description: "List all shop sections for the seller's shop (useful for shopSectionId when creating drafts).",
      inputSchema: {
        shopId: positiveInt.optional().describe("Optional numeric shop ID."),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ shopId }) => {
      try {
        return toolText(await api.listSections(shopId));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "etsy_list_shipping_profiles",
    {
      title: "List Shipping Profiles",
      description: "List shipping profiles for the seller's shop (required for physical listings).",
      inputSchema: {
        shopId: positiveInt.optional().describe("Optional numeric shop ID."),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ shopId }) => {
      try {
        return toolText(await api.listShippingProfiles(shopId));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "etsy_list_return_policies",
    {
      title: "List Return Policies",
      description: "List return policies for the seller's shop (required for active physical listings).",
      inputSchema: {
        shopId: positiveInt.optional().describe("Optional numeric shop ID."),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ shopId }) => {
      try {
        return toolText(await api.listReturnPolicies(shopId));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "etsy_list_processing_profiles",
    {
      title: "List Processing Profiles",
      description: "List processing profiles (readiness state definitions) for the seller's shop.",
      inputSchema: {
        shopId: positiveInt.optional().describe("Optional numeric shop ID."),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ shopId }) => {
      try {
        return toolText(await api.listProcessingProfiles(shopId));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "etsy_search_taxonomy",
    {
      title: "Search Seller Taxonomy",
      description:
        "Fetch and cache Etsy's seller taxonomy tree in memory, then search by keyword/path to find valid taxonomy_id values for creating draft listings.",
      inputSchema: {
        query: z.string().min(1).describe("Keyword(s) to match against taxonomy node names and paths (e.g. 'dangle earrings' or 'printable nursing')."),
        limit: z.number().int().min(1).max(100).optional().describe("Max matches to return (default 20)."),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ query, limit }) => {
      try {
        return toolText(await api.searchTaxonomy(query, limit));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "etsy_list_receipts",
    {
      title: "List Shop Receipts (Orders)",
      description: "List receipts/orders for the seller's shop with optional paid/shipped/canceled filters.",
      inputSchema: {
        shopId: positiveInt.optional().describe("Optional numeric shop ID."),
        wasPaid: z.boolean().optional().describe("Filter by paid status."),
        wasShipped: z.boolean().optional().describe("Filter by shipped status."),
        wasCanceled: z.boolean().optional().describe("Filter by canceled status."),
        limit: z.number().int().min(1).max(100).optional().describe("Page size (1-100, default 25)."),
        offset: z.number().int().min(0).optional().describe("Pagination offset."),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        return toolText(await api.listReceipts(args));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "etsy_get_receipt",
    {
      title: "Get Shop Receipt",
      description: "Retrieve full details for a single shop receipt/order by receiptId.",
      inputSchema: {
        receiptId: positiveInt.describe("Numeric Etsy receipt ID."),
        shopId: positiveInt.optional().describe("Optional numeric shop ID."),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ receiptId, shopId }) => {
      try {
        return toolText(await api.getReceipt(receiptId, shopId));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  // =========================================================================
  // Low-Risk Draft Write Tools (5)
  // =========================================================================

  server.registerTool(
    "etsy_create_draft_listing",
    {
      title: "Create Draft Listing",
      description:
        "Create a new DRAFT listing in the seller's shop (not visible to buyers, no listing fee until published). Use etsy_search_taxonomy, etsy_list_shipping_profiles, and etsy_list_sections first to get valid IDs.",
      inputSchema: {
        shopId: positiveInt.optional().describe("Optional numeric shop ID."),
        title: z.string().min(1).max(140).describe("Listing title (max 140 chars)."),
        description: z.string().min(1).describe("Listing description."),
        price: z.number().positive().describe("Positive product price in shop currency (e.g. 24.99)."),
        quantity: z.number().int().positive().describe("Positive integer quantity available."),
        whoMade: z.enum(WHO_MADE_VALUES).describe("Who made the item: i_did, someone_else, or collective."),
        whenMade: z.enum(WHEN_MADE_VALUES).describe("When made (e.g. made_to_order, 2020_2026)."),
        taxonomyId: positiveInt.describe("Numeric seller taxonomy ID from etsy_search_taxonomy."),
        type: z.enum(["physical", "download"]).optional().describe("physical (default) or download."),
        shippingProfileId: positiveInt.optional().describe("Shipping profile ID (required for physical listings)."),
        returnPolicyId: positiveInt.optional().describe("Return policy ID."),
        readinessStateId: positiveInt.optional().describe("Processing profile ID."),
        shopSectionId: positiveInt.optional().describe("Shop section ID."),
        tags: z.array(z.string().min(1)).max(13).optional().describe("Up to 13 listing tags."),
        materials: z.array(z.string().min(1)).max(13).optional().describe("Up to 13 materials."),
        isSupply: z.boolean().optional().describe("True if craft supply, false if finished product."),
        shouldAutoRenew: z.boolean().optional().describe("Auto-renew after 4 months."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      try {
        return toolText(await api.createDraftListing(args));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "etsy_update_draft_listing",
    {
      title: "Update Draft Listing (Draft-Only Guard)",
      description:
        "Update fields on an existing DRAFT listing. Automatically fetches the listing first and REFUSES to modify it if its state is not 'draft'. Cannot change listing state.",
      inputSchema: {
        listingId: positiveInt.describe("Numeric Etsy listing ID (must currently be in 'draft' state)."),
        shopId: positiveInt.optional().describe("Optional numeric shop ID."),
        ...listingPatchFieldsSchema,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ listingId, shopId, ...fields }) => {
      try {
        return toolText(await api.updateDraftListing(listingId, fields, shopId));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "etsy_upload_listing_image",
    {
      title: "Upload Listing Image (Draft-Only Guard)",
      description:
        "Upload a local image file (jpg/jpeg/png/gif/webp, e.g. downloaded via google-photos) to a DRAFT Etsy listing via multipart/form-data. Automatically fetches the listing first and REFUSES to upload if its state is not 'draft'. Listings support up to 20 images; Etsy recommends >= 2000px and <= 1MB.",
      inputSchema: {
        listingId: positiveInt.describe("Numeric Etsy listing ID (must currently be in 'draft' state)."),
        filePath: z.string().min(1).describe("Absolute or relative local path to the image file."),
        shopId: positiveInt.optional().describe("Optional numeric shop ID."),
        rank: z.number().int().min(1).max(20).optional().describe("Display position (1 = primary photo)."),
        overwrite: z.boolean().optional().describe("Replace existing image at the given rank."),
        isWatermarked: z.boolean().optional().describe("Whether the image has a watermark."),
        altText: z.string().max(500).optional().describe("Accessibility alt text (max 500 chars)."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      try {
        return toolText(await api.uploadListingImage(args));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "etsy_upload_listing_file",
    {
      title: "Upload Digital Listing File (Draft-Only Guard)",
      description:
        "Upload a local digital file (PDF, ZIP, PNG, etc.) to a DRAFT digital download listing via multipart/form-data. Automatically fetches the listing first and REFUSES to upload if its state is not 'draft'.",
      inputSchema: {
        listingId: positiveInt.describe("Numeric Etsy listing ID (must currently be in 'draft' state)."),
        filePath: z.string().min(1).describe("Local path to the digital file to upload."),
        name: z.string().min(1).optional().describe("Display filename for buyers (defaults to basename of filePath)."),
        rank: z.number().int().min(1).max(5).optional().describe("File display order (1-5)."),
        shopId: positiveInt.optional().describe("Optional numeric shop ID."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      try {
        return toolText(await api.uploadListingFile(args));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "etsy_update_draft_inventory",
    {
      title: "Update Draft Listing Inventory (Draft-Only Guard)",
      description:
        "Update products, variations, SKUs, prices, and quantities on a DRAFT listing. Automatically fetches the listing first and REFUSES to modify it if its state is not 'draft'.",
      inputSchema: inventoryInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        return toolText(await api.updateDraftInventory(args));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  // =========================================================================
  // High-Impact Guarded Live Write Tools (7)
  // =========================================================================

  server.registerTool(
    "etsy_publish_listing",
    {
      title: "Publish Listing Live (Guarded)",
      description:
        "HIGH-IMPACT LIVE WRITE: Publish a draft listing to state='active' on Etsy.com. WARNING: Publishing makes the listing public to buyers and incurs Etsy's listing fee. Verifies at least 1 listing image exists. Requires confirm: true after explicit user approval.",
      inputSchema: {
        listingId: positiveInt.describe("Numeric Etsy listing ID to publish."),
        shopId: positiveInt.optional().describe("Optional numeric shop ID."),
        confirm: z
          .boolean()
          .describe("Must be true to execute after explicit user approval (publishing incurs Etsy's listing fee)."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        return toolText(await api.publishListing(args));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "etsy_update_active_listing",
    {
      title: "Update Live/Active Listing (Guarded)",
      description:
        "HIGH-IMPACT LIVE WRITE: Modify fields on a live/active (or non-draft) Etsy listing. Changes are immediately visible to buyers. Requires confirm: true after explicit user approval.",
      inputSchema: {
        listingId: positiveInt.describe("Numeric Etsy listing ID."),
        shopId: positiveInt.optional().describe("Optional numeric shop ID."),
        confirm: z.boolean().describe("Must be true to execute after explicit user approval."),
        ...listingPatchFieldsSchema,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ listingId, shopId, confirm, ...fields }) => {
      try {
        return toolText(await api.updateActiveListing({ listingId, shopId, fields, confirm }));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "etsy_deactivate_listing",
    {
      title: "Deactivate Listing (Guarded)",
      description:
        "HIGH-IMPACT LIVE WRITE: Set an active listing to state='inactive' (removes it from public Etsy search/shopfront). Requires confirm: true after explicit user approval.",
      inputSchema: {
        listingId: positiveInt.describe("Numeric Etsy listing ID."),
        shopId: positiveInt.optional().describe("Optional numeric shop ID."),
        confirm: z.boolean().describe("Must be true to execute after explicit user approval."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        return toolText(await api.deactivateListing(args));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "etsy_delete_listing",
    {
      title: "Delete Listing (Guarded Destructive)",
      description:
        "DESTRUCTIVE WRITE: Permanently delete an Etsy listing. Requires confirm: true after explicit user approval.",
      inputSchema: {
        listingId: positiveInt.describe("Numeric Etsy listing ID to permanently delete."),
        confirm: z.boolean().describe("Must be true to execute after explicit user approval."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        return toolText(await api.deleteListing(args));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "etsy_delete_listing_image",
    {
      title: "Delete Listing Image (Guarded Destructive)",
      description:
        "DESTRUCTIVE WRITE: Remove an image from an Etsy listing. Requires confirm: true after explicit user approval.",
      inputSchema: {
        listingId: positiveInt.describe("Numeric Etsy listing ID."),
        listingImageId: positiveInt.describe("Numeric listing image ID to remove."),
        shopId: positiveInt.optional().describe("Optional numeric shop ID."),
        confirm: z.boolean().describe("Must be true to execute after explicit user approval."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        return toolText(await api.deleteListingImage(args));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "etsy_update_active_inventory",
    {
      title: "Update Live/Active Inventory (Guarded)",
      description:
        "HIGH-IMPACT LIVE WRITE: Update products, prices, quantities, variations, and SKUs on a live/active listing. Changes take effect immediately for buyers. Requires confirm: true after explicit user approval.",
      inputSchema: {
        ...inventoryInputSchema,
        confirm: z.boolean().describe("Must be true to execute after explicit user approval."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        return toolText(await api.updateActiveInventory(args));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "etsy_create_receipt_shipment",
    {
      title: "Add Shipment Tracking (Guarded)",
      description:
        "HIGH-IMPACT LIVE WRITE: Submit tracking information for an order receipt. WARNING: Marks the order as shipped and sends a shipping notification email to the buyer. Requires confirm: true after explicit user approval.",
      inputSchema: {
        receiptId: positiveInt.describe("Numeric Etsy receipt ID."),
        trackingCode: z.string().min(1).describe("Carrier tracking number."),
        carrierName: z.string().min(1).describe("Carrier name (e.g. usps, ups, fedex, or 'other')."),
        sendBcc: z.boolean().optional().describe("If true, also BCC the seller on the shipping email."),
        noteToBuyer: z.string().optional().describe("Optional message included in the buyer's shipping email."),
        shopId: positiveInt.optional().describe("Optional numeric shop ID."),
        confirm: z
          .boolean()
          .describe("Must be true to execute after explicit user approval (marks shipped and emails buyer)."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      try {
        return toolText(await api.createReceiptShipment(args));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  return server;
}

export async function startMcpServer(): Promise<void> {
  const config = loadConfig(process.env);
  scrubSecretEnv(process.env);
  const server = createEtsySellerMcpServer(config);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
