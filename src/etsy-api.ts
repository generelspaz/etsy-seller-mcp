import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, extname, resolve } from "node:path";

import type { OAuthManager } from "./oauth.ts";

export const ETSY_API_BASE = "https://api.etsy.com/v3/application";

export const WHO_MADE_VALUES = ["i_did", "someone_else", "collective"] as const;
export type WhoMade = (typeof WHO_MADE_VALUES)[number];

export const WHEN_MADE_VALUES = [
  "made_to_order",
  "2020_2026",
  "2010_2019",
  "2007_2009",
  "before_2007",
  "2000_2006",
  "1990s",
  "1980s",
  "1970s",
  "1960s",
  "1950s",
  "1940s",
  "1930s",
  "1920s",
  "1910s",
  "1900s",
  "1800s",
  "1700s",
  "before_1700",
] as const;
export type WhenMade = (typeof WHEN_MADE_VALUES)[number];

export const LISTING_STATE_VALUES = [
  "active",
  "inactive",
  "sold_out",
  "draft",
  "expired",
] as const;
export type ListingState = (typeof LISTING_STATE_VALUES)[number];

export type ListingType = "physical" | "download";

export type TaxonomyNode = {
  id: number;
  level: number;
  name: string;
  parent_id: number | null;
  children?: TaxonomyNode[];
  full_path_taxonomy_ids?: number[];
};

export type FlattenedTaxonomyNode = {
  id: number;
  name: string;
  path: string;
  level: number;
  parentId: number | null;
  isLeaf: boolean;
};

export type CreateDraftListingInput = {
  shopId?: number;
  title: string;
  description: string;
  price: number;
  quantity: number;
  whoMade: WhoMade;
  whenMade: WhenMade;
  taxonomyId: number;
  type?: ListingType;
  shippingProfileId?: number;
  returnPolicyId?: number;
  readinessStateId?: number;
  shopSectionId?: number;
  tags?: string[];
  materials?: string[];
  isSupply?: boolean;
  shouldAutoRenew?: boolean;
};

export type ListingPatchFields = {
  title?: string;
  description?: string;
  materials?: string[];
  tags?: string[];
  shouldAutoRenew?: boolean;
  shippingProfileId?: number;
  returnPolicyId?: number;
  shopSectionId?: number;
  taxonomyId?: number;
  whoMade?: WhoMade;
  whenMade?: WhenMade;
  isSupply?: boolean;
  type?: ListingType;
};

export type UploadListingImageInput = {
  shopId?: number;
  listingId: number;
  filePath: string;
  rank?: number;
  overwrite?: boolean;
  isWatermarked?: boolean;
  altText?: string;
};

export type UploadListingFileInput = {
  shopId?: number;
  listingId: number;
  filePath: string;
  name?: string;
  rank?: number;
};

export type InventoryOfferingInput = {
  price: number;
  quantity: number;
  is_enabled: boolean;
  readiness_state_id?: number;
};

export type InventoryPropertyValueInput = {
  property_id: number;
  property_name?: string;
  scale_id?: number | null;
  value_ids: number[];
  values: string[];
};

export type InventoryProductInput = {
  sku?: string;
  property_values: InventoryPropertyValueInput[];
  offerings: InventoryOfferingInput[];
};

export type UpdateInventoryInput = {
  listingId: number;
  products: InventoryProductInput[];
  priceOnProperty?: number[];
  quantityOnProperty?: number[];
  skuOnProperty?: number[];
  readinessStateOnProperty?: number[];
};

export type CreateReceiptShipmentInput = {
  shopId?: number;
  receiptId: number;
  trackingCode: string;
  carrierName: string;
  sendBcc?: boolean;
  noteToBuyer?: string;
  confirm: boolean;
};

export type EtsyApiClient = {
  resolveShopId: (explicitShopId?: number) => Promise<number>;
  getShop: (shopId?: number) => Promise<unknown>;
  listListings: (input?: {
    shopId?: number;
    state?: ListingState;
    limit?: number;
    offset?: number;
    sortOn?: "created" | "price" | "updated" | "score";
    sortOrder?: "asc" | "desc";
  }) => Promise<unknown>;
  getListing: (listingId: number, includes?: string[]) => Promise<Record<string, unknown>>;
  getListingImages: (listingId: number) => Promise<{ count?: number; results?: unknown[] }>;
  getInventory: (listingId: number) => Promise<unknown>;
  listSections: (shopId?: number) => Promise<unknown>;
  listShippingProfiles: (shopId?: number) => Promise<unknown>;
  listReturnPolicies: (shopId?: number) => Promise<unknown>;
  listProcessingProfiles: (shopId?: number) => Promise<unknown>;
  searchTaxonomy: (query: string, limit?: number) => Promise<{
    query: string;
    totalNodesCached: number;
    matches: FlattenedTaxonomyNode[];
  }>;
  listReceipts: (input?: {
    shopId?: number;
    wasPaid?: boolean;
    wasShipped?: boolean;
    wasCanceled?: boolean;
    limit?: number;
    offset?: number;
  }) => Promise<unknown>;
  getReceipt: (receiptId: number, shopId?: number) => Promise<unknown>;
  createDraftListing: (input: CreateDraftListingInput) => Promise<unknown>;
  updateDraftListing: (
    listingId: number,
    fields: ListingPatchFields,
    shopId?: number,
  ) => Promise<unknown>;
  uploadListingImage: (input: UploadListingImageInput) => Promise<unknown>;
  uploadListingFile: (input: UploadListingFileInput) => Promise<unknown>;
  updateDraftInventory: (input: UpdateInventoryInput) => Promise<unknown>;
  publishListing: (input: {
    listingId: number;
    shopId?: number;
    confirm: boolean;
  }) => Promise<unknown>;
  updateActiveListing: (input: {
    listingId: number;
    shopId?: number;
    fields: ListingPatchFields;
    confirm: boolean;
  }) => Promise<unknown>;
  deactivateListing: (input: {
    listingId: number;
    shopId?: number;
    confirm: boolean;
  }) => Promise<unknown>;
  deleteListing: (input: { listingId: number; confirm: boolean }) => Promise<{ deleted: true; listingId: number }>;
  deleteListingImage: (input: {
    listingId: number;
    listingImageId: number;
    shopId?: number;
    confirm: boolean;
  }) => Promise<{ deleted: true; listingId: number; listingImageId: number }>;
  updateActiveInventory: (input: UpdateInventoryInput & { confirm: boolean }) => Promise<unknown>;
  createReceiptShipment: (input: CreateReceiptShipmentInput) => Promise<unknown>;
};

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

function flattenTaxonomyTree(nodes: TaxonomyNode[], prefix = ""): FlattenedTaxonomyNode[] {
  const out: FlattenedTaxonomyNode[] = [];
  for (const node of nodes) {
    const path = prefix ? `${prefix} > ${node.name}` : node.name;
    const children = Array.isArray(node.children) ? node.children : [];
    out.push({
      id: node.id,
      name: node.name,
      path,
      level: node.level,
      parentId: node.parent_id ?? null,
      isLeaf: children.length === 0,
    });
    if (children.length > 0) {
      out.push(...flattenTaxonomyTree(children, path));
    }
  }
  return out;
}

function appendListingPatchParams(params: URLSearchParams, fields: ListingPatchFields): void {
  if (fields.title !== undefined) params.set("title", fields.title);
  if (fields.description !== undefined) params.set("description", fields.description);
  if (fields.materials !== undefined) params.set("materials", fields.materials.join(","));
  if (fields.tags !== undefined) params.set("tags", fields.tags.join(","));
  if (fields.shouldAutoRenew !== undefined) {
    params.set("should_auto_renew", String(fields.shouldAutoRenew));
  }
  if (fields.shippingProfileId !== undefined) {
    params.set("shipping_profile_id", String(fields.shippingProfileId));
  }
  if (fields.returnPolicyId !== undefined) {
    params.set("return_policy_id", String(fields.returnPolicyId));
  }
  if (fields.shopSectionId !== undefined) {
    params.set("shop_section_id", String(fields.shopSectionId));
  }
  if (fields.taxonomyId !== undefined) {
    params.set("taxonomy_id", String(fields.taxonomyId));
  }
  if (fields.whoMade !== undefined) params.set("who_made", fields.whoMade);
  if (fields.whenMade !== undefined) params.set("when_made", fields.whenMade);
  if (fields.isSupply !== undefined) params.set("is_supply", String(fields.isSupply));
  if (fields.type !== undefined) params.set("type", fields.type);
}

function assertConfirmed(confirm: boolean | undefined, actionName: string): void {
  if (confirm !== true) {
    throw new Error(
      `${actionName} is a high-impact live write and requires confirm: true after explicit user approval.`,
    );
  }
}

export function createEtsyApiClient(
  oauth: OAuthManager,
  deps: { fetchImpl?: typeof fetch } = {},
): EtsyApiClient {
  const fetchImpl = deps.fetchImpl ?? fetch;
  let cachedTaxonomy: FlattenedTaxonomyNode[] | null = null;

  async function request<T>(
    path: string,
    options: {
      method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
      query?: Record<string, string | number | boolean | undefined>;
      formBody?: URLSearchParams;
      jsonBody?: unknown;
      multipartBody?: FormData;
      requireAuth?: boolean;
      extra403Hint?: string;
    } = {},
  ): Promise<T> {
    const method = options.method ?? "GET";
    const requireAuth = options.requireAuth ?? true;
    const url = new URL(`${ETSY_API_BASE}${path}`);

    if (options.query) {
      for (const [k, v] of Object.entries(options.query)) {
        if (v !== undefined) {
          url.searchParams.set(k, String(v));
        }
      }
    }

    const headers: Record<string, string> = {
      "x-api-key": oauth.getApiKeyHeader(),
      Accept: "application/json",
    };

    if (requireAuth) {
      const token = await oauth.getValidAccessToken();
      headers.Authorization = `Bearer ${token}`;
    }

    let body: string | FormData | undefined;
    if (options.formBody) {
      headers["Content-Type"] = "application/x-www-form-urlencoded; charset=utf-8";
      body = options.formBody.toString();
    } else if (options.jsonBody !== undefined) {
      headers["Content-Type"] = "application/json; charset=utf-8";
      body = JSON.stringify(options.jsonBody);
    } else if (options.multipartBody) {
      body = options.multipartBody;
    }

    const resp = await fetchImpl(url.toString(), {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
    });

    if (resp.status === 204) {
      return undefined as T;
    }

    const text = await resp.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }

    if (!resp.ok) {
      const errObj =
        parsed && typeof parsed === "object"
          ? (parsed as { error?: string; error_description?: string; message?: string })
          : null;
      const detail =
        errObj?.error_description ??
        errObj?.error ??
        errObj?.message ??
        (typeof parsed === "string" && parsed.trim() ? parsed.trim().slice(0, 300) : resp.statusText);

      if (resp.status === 429) {
        const retryAfter = resp.headers.get("retry-after");
        throw new Error(
          `Etsy API rate limit exceeded (HTTP 429${retryAfter ? `, retry-after: ${retryAfter}s` : ""}): ${detail}`,
        );
      }
      if (resp.status === 403 && options.extra403Hint) {
        throw new Error(`Etsy API HTTP 403 Forbidden: ${detail}. ${options.extra403Hint}`);
      }
      throw new Error(`Etsy API HTTP ${resp.status} (${method} ${path}): ${detail}`);
    }

    return parsed as T;
  }

  async function resolveShopId(explicitShopId?: number): Promise<number> {
    if (explicitShopId !== undefined) return explicitShopId;
    const cached = oauth.getCachedShopId();
    if (cached !== null) return cached;

    const me = await request<{ user_id?: number; shop_id?: number }>("/users/me", {
      method: "GET",
      requireAuth: true,
    });

    if (typeof me.shop_id !== "number" || !Number.isSafeInteger(me.shop_id) || me.shop_id <= 0) {
      throw new Error(
        "Could not resolve shop_id from GET /v3/application/users/me. Pass shopId explicitly or set ETSY_SHOP_ID.",
      );
    }

    oauth.updateCachedShopInfo({
      shopId: me.shop_id,
      ...(typeof me.user_id === "number" ? { userId: me.user_id } : {}),
    });
    return me.shop_id;
  }

  async function getListing(listingId: number, includes?: string[]): Promise<Record<string, unknown>> {
    return request<Record<string, unknown>>(`/listings/${listingId}`, {
      method: "GET",
      query: includes && includes.length > 0 ? { includes: includes.join(",") } : undefined,
      requireAuth: true,
    });
  }

  async function assertListingIsDraft(listingId: number, toolName: string): Promise<Record<string, unknown>> {
    const listing = await getListing(listingId);
    const state = typeof listing.state === "string" ? listing.state : "unknown";
    if (state !== "draft") {
      throw new Error(
        `Refusing to modify listing ${listingId} via ${toolName} because its current state is "${state}" (only "draft" listings are allowed). Use the guarded active-listing tool with confirm: true if you intentionally want to modify a live or non-draft listing.`,
      );
    }
    return listing;
  }

  async function getListingImages(listingId: number): Promise<{ count?: number; results?: unknown[] }> {
    return request<{ count?: number; results?: unknown[] }>(`/listings/${listingId}/images`, {
      method: "GET",
      requireAuth: true,
    });
  }

  async function updateInventoryRequest(input: UpdateInventoryInput): Promise<unknown> {
    const payload: Record<string, unknown> = {
      products: input.products,
    };
    if (input.priceOnProperty !== undefined) payload.price_on_property = input.priceOnProperty;
    if (input.quantityOnProperty !== undefined) {
      payload.quantity_on_property = input.quantityOnProperty;
    }
    if (input.skuOnProperty !== undefined) payload.sku_on_property = input.skuOnProperty;
    if (input.readinessStateOnProperty !== undefined) {
      payload.readiness_state_on_property = input.readinessStateOnProperty;
    }

    return request(`/listings/${input.listingId}/inventory`, {
      method: "PUT",
      jsonBody: payload,
      requireAuth: true,
    });
  }

  return {
    resolveShopId,

    async getShop(shopId?: number) {
      const id = await resolveShopId(shopId);
      return request(`/shops/${id}`, { method: "GET", requireAuth: true });
    },

    async listListings(input = {}) {
      const id = await resolveShopId(input.shopId);
      return request(`/shops/${id}/listings`, {
        method: "GET",
        query: {
          state: input.state,
          limit: input.limit,
          offset: input.offset,
          sort_on: input.sortOn,
          sort_order: input.sortOrder,
        },
        requireAuth: true,
      });
    },

    getListing,
    getListingImages,

    async getInventory(listingId: number) {
      return request(`/listings/${listingId}/inventory`, {
        method: "GET",
        requireAuth: true,
      });
    },

    async listSections(shopId?: number) {
      const id = await resolveShopId(shopId);
      return request(`/shops/${id}/sections`, { method: "GET", requireAuth: true });
    },

    async listShippingProfiles(shopId?: number) {
      const id = await resolveShopId(shopId);
      return request(`/shops/${id}/shipping-profiles`, { method: "GET", requireAuth: true });
    },

    async listReturnPolicies(shopId?: number) {
      const id = await resolveShopId(shopId);
      return request(`/shops/${id}/policies/return`, { method: "GET", requireAuth: true });
    },

    async listProcessingProfiles(shopId?: number) {
      const id = await resolveShopId(shopId);
      return request(`/shops/${id}/readiness-state-definitions`, {
        method: "GET",
        requireAuth: true,
      });
    },

    async searchTaxonomy(query: string, limit = 20) {
      if (!cachedTaxonomy) {
        const resp = await request<{ results?: TaxonomyNode[] }>("/seller-taxonomy/nodes", {
          method: "GET",
          requireAuth: false,
        });
        cachedTaxonomy = flattenTaxonomyTree(Array.isArray(resp.results) ? resp.results : []);
      }

      const terms = query
        .toLowerCase()
        .split(/\s+/)
        .map((t) => t.trim())
        .filter(Boolean);

      const scored: Array<{ node: FlattenedTaxonomyNode; score: number }> = [];
      for (const node of cachedTaxonomy) {
        const nameLower = node.name.toLowerCase();
        const pathLower = node.path.toLowerCase();
        if (terms.length > 0 && !terms.every((t) => pathLower.includes(t))) {
          continue;
        }
        let score = 0;
        const fullQuery = terms.join(" ");
        if (nameLower === fullQuery) score += 100;
        else if (nameLower.includes(fullQuery)) score += 60;
        if (node.isLeaf) score += 20;
        score += Math.min(node.level * 2, 10);
        scored.push({ node, score });
      }

      scored.sort((a, b) => b.score - a.score || a.node.path.localeCompare(b.node.path));

      return {
        query,
        totalNodesCached: cachedTaxonomy.length,
        matches: scored.slice(0, Math.max(1, Math.min(limit, 100))).map((s) => s.node),
      };
    },

    async listReceipts(input = {}) {
      const id = await resolveShopId(input.shopId);
      return request(`/shops/${id}/receipts`, {
        method: "GET",
        query: {
          was_paid: input.wasPaid,
          was_shipped: input.wasShipped,
          was_canceled: input.wasCanceled,
          limit: input.limit,
          offset: input.offset,
        },
        requireAuth: true,
      });
    },

    async getReceipt(receiptId: number, shopId?: number) {
      const id = await resolveShopId(shopId);
      return request(`/shops/${id}/receipts/${receiptId}`, {
        method: "GET",
        requireAuth: true,
      });
    },

    async createDraftListing(input: CreateDraftListingInput) {
      if (input.tags && input.tags.length > 13) {
        throw new Error("Etsy allows at most 13 tags per listing.");
      }
      if (input.materials && input.materials.length > 13) {
        throw new Error("Etsy allows at most 13 materials per listing.");
      }

      const id = await resolveShopId(input.shopId);
      const form = new URLSearchParams();
      form.set("title", input.title);
      form.set("description", input.description);
      form.set("price", String(input.price));
      form.set("quantity", String(input.quantity));
      form.set("who_made", input.whoMade);
      form.set("when_made", input.whenMade);
      form.set("taxonomy_id", String(input.taxonomyId));

      if (input.type !== undefined) form.set("type", input.type);
      if (input.shippingProfileId !== undefined) {
        form.set("shipping_profile_id", String(input.shippingProfileId));
      }
      if (input.returnPolicyId !== undefined) {
        form.set("return_policy_id", String(input.returnPolicyId));
      }
      if (input.readinessStateId !== undefined) {
        form.set("readiness_state_id", String(input.readinessStateId));
      }
      if (input.shopSectionId !== undefined) {
        form.set("shop_section_id", String(input.shopSectionId));
      }
      if (input.tags !== undefined) form.set("tags", input.tags.join(","));
      if (input.materials !== undefined) form.set("materials", input.materials.join(","));
      if (input.isSupply !== undefined) form.set("is_supply", String(input.isSupply));
      if (input.shouldAutoRenew !== undefined) {
        form.set("should_auto_renew", String(input.shouldAutoRenew));
      }

      return request(`/shops/${id}/listings`, {
        method: "POST",
        formBody: form,
        requireAuth: true,
      });
    },

    async updateDraftListing(listingId: number, fields: ListingPatchFields, shopId?: number) {
      if (fields.tags && fields.tags.length > 13) {
        throw new Error("Etsy allows at most 13 tags per listing.");
      }
      if (fields.materials && fields.materials.length > 13) {
        throw new Error("Etsy allows at most 13 materials per listing.");
      }
      await assertListingIsDraft(listingId, "etsy_update_draft_listing");

      const id = await resolveShopId(shopId);
      const form = new URLSearchParams();
      appendListingPatchParams(form, fields);
      if ([...form.keys()].length === 0) {
        throw new Error("Provide at least one listing field to update.");
      }

      return request(`/shops/${id}/listings/${listingId}`, {
        method: "PATCH",
        formBody: form,
        requireAuth: true,
      });
    },

    async uploadListingImage(input: UploadListingImageInput) {
      const resolvedPath = resolve(input.filePath);
      if (!existsSync(resolvedPath)) {
        throw new Error(`Image file not found: ${resolvedPath}`);
      }
      const stat = statSync(resolvedPath);
      if (!stat.isFile()) {
        throw new Error(`Path is not a regular file: ${resolvedPath}`);
      }
      if (stat.size === 0) {
        throw new Error(`Image file is empty: ${resolvedPath}`);
      }

      const ext = extname(resolvedPath).toLowerCase();
      const mime = IMAGE_MIME_BY_EXT[ext];
      if (!mime) {
        throw new Error(
          `Unsupported image extension "${ext || "(none)"}". Supported formats: ${Object.keys(IMAGE_MIME_BY_EXT).join(", ")}.`,
        );
      }

      if (input.altText !== undefined && input.altText.length > 500) {
        throw new Error("altText must be 500 characters or fewer.");
      }

      // Draft-only guard: fetch the listing first and refuse to upload to any non-draft listing.
      await assertListingIsDraft(input.listingId, "etsy_upload_listing_image");

      const bytes = readFileSync(resolvedPath);
      const form = new FormData();
      form.append("image", new Blob([bytes], { type: mime }), basename(resolvedPath));
      if (input.rank !== undefined) form.append("rank", String(input.rank));
      if (input.overwrite !== undefined) form.append("overwrite", String(input.overwrite));
      if (input.isWatermarked !== undefined) {
        form.append("is_watermarked", String(input.isWatermarked));
      }
      if (input.altText !== undefined) form.append("alt_text", input.altText);

      const id = await resolveShopId(input.shopId);
      return request(`/shops/${id}/listings/${input.listingId}/images`, {
        method: "POST",
        multipartBody: form,
        requireAuth: true,
      });
    },

    async uploadListingFile(input: UploadListingFileInput) {
      const resolvedPath = resolve(input.filePath);
      if (!existsSync(resolvedPath)) {
        throw new Error(`Digital file not found: ${resolvedPath}`);
      }
      const stat = statSync(resolvedPath);
      if (!stat.isFile()) {
        throw new Error(`Path is not a regular file: ${resolvedPath}`);
      }
      if (stat.size === 0) {
        throw new Error(`Digital file is empty: ${resolvedPath}`);
      }

      // Draft-only guard: fetch the listing first and refuse to upload to any non-draft listing.
      await assertListingIsDraft(input.listingId, "etsy_upload_listing_file");

      const fileName = input.name?.trim() || basename(resolvedPath);
      const bytes = readFileSync(resolvedPath);
      const form = new FormData();
      form.append("file", new Blob([bytes], { type: "application/octet-stream" }), fileName);
      form.append("name", fileName);
      if (input.rank !== undefined) form.append("rank", String(input.rank));

      const id = await resolveShopId(input.shopId);
      return request(`/shops/${id}/listings/${input.listingId}/files`, {
        method: "POST",
        multipartBody: form,
        requireAuth: true,
      });
    },

    async updateDraftInventory(input: UpdateInventoryInput) {
      await assertListingIsDraft(input.listingId, "etsy_update_draft_inventory");
      return updateInventoryRequest(input);
    },

    async publishListing(input) {
      assertConfirmed(input.confirm, "etsy_publish_listing");
      const imagesResp = await getListingImages(input.listingId);
      const imageCount = Array.isArray(imagesResp.results)
        ? imagesResp.results.length
        : (imagesResp.count ?? 0);
      if (imageCount < 1) {
        throw new Error(
          `Cannot publish listing ${input.listingId}: Etsy requires at least 1 listing image before setting state to "active". Upload an image with etsy_upload_listing_image first.`,
        );
      }

      const id = await resolveShopId(input.shopId);
      const form = new URLSearchParams();
      form.set("state", "active");
      return request(`/shops/${id}/listings/${input.listingId}`, {
        method: "PATCH",
        formBody: form,
        requireAuth: true,
      });
    },

    async updateActiveListing(input) {
      assertConfirmed(input.confirm, "etsy_update_active_listing");
      if (input.fields.tags && input.fields.tags.length > 13) {
        throw new Error("Etsy allows at most 13 tags per listing.");
      }
      if (input.fields.materials && input.fields.materials.length > 13) {
        throw new Error("Etsy allows at most 13 materials per listing.");
      }
      const id = await resolveShopId(input.shopId);
      const form = new URLSearchParams();
      appendListingPatchParams(form, input.fields);
      if ([...form.keys()].length === 0) {
        throw new Error("Provide at least one listing field to update.");
      }

      return request(`/shops/${id}/listings/${input.listingId}`, {
        method: "PATCH",
        formBody: form,
        requireAuth: true,
      });
    },

    async deactivateListing(input) {
      assertConfirmed(input.confirm, "etsy_deactivate_listing");
      const id = await resolveShopId(input.shopId);
      const form = new URLSearchParams();
      form.set("state", "inactive");
      return request(`/shops/${id}/listings/${input.listingId}`, {
        method: "PATCH",
        formBody: form,
        requireAuth: true,
      });
    },

    async deleteListing(input) {
      assertConfirmed(input.confirm, "etsy_delete_listing");
      await request<void>(`/listings/${input.listingId}`, {
        method: "DELETE",
        requireAuth: true,
      });
      return { deleted: true, listingId: input.listingId };
    },

    async deleteListingImage(input) {
      assertConfirmed(input.confirm, "etsy_delete_listing_image");
      const id = await resolveShopId(input.shopId);
      await request<void>(`/shops/${id}/listings/${input.listingId}/images/${input.listingImageId}`, {
        method: "DELETE",
        requireAuth: true,
      });
      return { deleted: true, listingId: input.listingId, listingImageId: input.listingImageId };
    },

    async updateActiveInventory(input) {
      assertConfirmed(input.confirm, "etsy_update_active_inventory");
      return updateInventoryRequest(input);
    },

    async createReceiptShipment(input) {
      assertConfirmed(input.confirm, "etsy_create_receipt_shipment");
      const id = await resolveShopId(input.shopId);
      const form = new URLSearchParams();
      form.set("tracking_code", input.trackingCode);
      form.set("carrier_name", input.carrierName);
      if (input.sendBcc !== undefined) form.set("send_bcc", String(input.sendBcc));
      if (input.noteToBuyer !== undefined) form.set("note_to_buyer", input.noteToBuyer);

      return request(`/shops/${id}/receipts/${input.receiptId}/tracking`, {
        method: "POST",
        formBody: form,
        requireAuth: true,
        extra403Hint:
          "In regions where Etsy enforces its Preferred Partner Program, POST /receipts/{receipt_id}/tracking can return 403 for apps that are not approved fulfillment partners or seller-owned personal apps. You may need to add tracking directly in Etsy Shop Manager.",
      });
    },
  };
}
