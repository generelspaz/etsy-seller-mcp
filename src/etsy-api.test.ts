import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DEFAULT_SCOPES, type PluginConfig } from "./config.ts";
import { createEtsyApiClient } from "./etsy-api.ts";
import { createOAuthManager } from "./oauth.ts";
import { createTokenStore } from "./token-store.ts";

function setupClient(handler: (url: URL, init: RequestInit | undefined) => Promise<Response> | Response) {
  const dir = mkdtempSync(join(tmpdir(), "etsy-api-"));
  const tokenFile = join(dir, "tokens.json");
  const store = createTokenStore(tokenFile);
  store.save({
    access_token: "112233.valid_access",
    refresh_token: "112233.valid_refresh",
    expiry_date: Date.now() + 3_600_000,
    scope: DEFAULT_SCOPES.join(" "),
    token_type: "Bearer",
    user_id: 112233,
    shop_id: 999001,
  });
  const config: PluginConfig = {
    apiKey: "my_keystring",
    sharedSecret: "my_shared_secret",
    redirectUri: "https://example.com/etsy/callback",
    shopId: 999001,
    tokenFile,
    scopes: [...DEFAULT_SCOPES],
  };
  const oauth = createOAuthManager(config, { tokenStore: store });
  const api = createEtsyApiClient(oauth, {
    fetchImpl: async (input, init) => handler(new URL(String(input)), init),
  });
  return { dir, api };
}

test("sends x-api-key: keystring:shared_secret and Bearer token on requests", async () => {
  let seenApiKey = "";
  let seenAuth = "";
  const { dir, api } = setupClient((url, init) => {
    const headers = init?.headers as Record<string, string>;
    seenApiKey = headers["x-api-key"];
    seenAuth = headers.Authorization;
    assert.equal(url.pathname, "/v3/application/shops/999001");
    return new Response(JSON.stringify({ shop_id: 999001, shop_name: "ExampleShop" }), { status: 200 });
  });
  try {
    const shop = (await api.getShop()) as { shop_name: string };
    assert.equal(shop.shop_name, "ExampleShop");
    assert.equal(seenApiKey, "my_keystring:my_shared_secret");
    assert.equal(seenAuth, "Bearer 112233.valid_access");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("draft-only safety guard refuses active listings for updateDraftListing and updateDraftInventory", async () => {
  let patchAttempted = false;
  let putAttempted = false;
  const { dir, api } = setupClient((url, init) => {
    if (init?.method === "GET" && url.pathname === "/v3/application/listings/101") {
      return new Response(JSON.stringify({ listing_id: 101, state: "active" }), { status: 200 });
    }
    if (init?.method === "GET" && url.pathname === "/v3/application/listings/102") {
      return new Response(JSON.stringify({ listing_id: 102, state: "draft" }), { status: 200 });
    }
    if (init?.method === "PATCH") {
      patchAttempted = true;
      return new Response(JSON.stringify({ listing_id: 102, title: "Updated Draft" }), { status: 200 });
    }
    if (init?.method === "PUT") {
      putAttempted = true;
      return new Response(JSON.stringify({ products: [] }), { status: 200 });
    }
    throw new Error(`Unexpected ${init?.method} ${url.pathname}`);
  });

  try {
    await assert.rejects(
      () => api.updateDraftListing(101, { title: "Should Fail" }),
      /current state is "active".*only "draft" listings are allowed/i,
    );
    await assert.rejects(
      () =>
        api.updateDraftInventory({
          listingId: 101,
          products: [{ property_values: [], offerings: [{ price: 10, quantity: 1, is_enabled: true }] }],
        }),
      /current state is "active".*only "draft" listings are allowed/i,
    );
    assert.equal(patchAttempted, false);
    assert.equal(putAttempted, false);

    // Succeeds on draft listing 102
    await api.updateDraftListing(102, { title: "Updated Draft" });
    await api.updateDraftInventory({
      listingId: 102,
      products: [{ property_values: [], offerings: [{ price: 12.5, quantity: 3, is_enabled: true }] }],
    });
    assert.equal(patchAttempted, true);
    assert.equal(putAttempted, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("multipart image upload and digital file upload send FormData correctly", async () => {
  const seenRequests: Array<{ path: string; hasFile: boolean; extraFields: Record<string, string> }> = [];
  const stateChecks: string[] = [];
  const { dir, api } = setupClient((url, init) => {
    if (init?.method === "GET" && url.pathname === "/v3/application/listings/555") {
      stateChecks.push(url.pathname);
      return new Response(JSON.stringify({ listing_id: 555, state: "draft" }), { status: 200 });
    }
    assert.equal(init?.method, "POST");
    assert.ok(init?.body instanceof FormData, "Expected FormData body");
    const fd = init.body as FormData;
    const extraFields: Record<string, string> = {};
    let hasFile = false;
    for (const [k, v] of fd.entries()) {
      if (v instanceof Blob) {
        hasFile = true;
      } else {
        extraFields[k] = String(v);
      }
    }
    seenRequests.push({ path: url.pathname, hasFile, extraFields });
    return new Response(JSON.stringify({ ok: true }), { status: 201 });
  });

  try {
    const imgPath = join(dir, "earrings.png");
    const pdfPath = join(dir, "nurse-report.pdf");
    writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));
    writeFileSync(pdfPath, Buffer.from("%PDF-1.4 sample"));

    await api.uploadListingImage({
      listingId: 555,
      filePath: imgPath,
      rank: 1,
      overwrite: true,
      altText: "Handmade wood earrings",
    });

    await api.uploadListingFile({
      listingId: 555,
      filePath: pdfPath,
      name: "SBAR-Nurse-Sheet.pdf",
      rank: 1,
    });

    assert.equal(seenRequests.length, 2);
    assert.equal(seenRequests[0].path, "/v3/application/shops/999001/listings/555/images");
    assert.equal(seenRequests[0].hasFile, true);
    assert.equal(seenRequests[0].extraFields.rank, "1");
    assert.equal(seenRequests[0].extraFields.alt_text, "Handmade wood earrings");

    assert.equal(seenRequests[1].path, "/v3/application/shops/999001/listings/555/files");
    assert.equal(seenRequests[1].hasFile, true);
    assert.equal(seenRequests[1].extraFields.name, "SBAR-Nurse-Sheet.pdf");
    assert.equal(stateChecks.length, 2, "Each upload must check the listing state first");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("guarded live writes enforce confirm: true, image check on publish, and 403 shipment hint", async () => {
  let imageCount = 0;
  let shipmentStatus = 200;

  const { dir, api } = setupClient((url, init) => {
    if (url.pathname === "/v3/application/listings/200/images" && init?.method === "GET") {
      return new Response(
        JSON.stringify({
          count: imageCount,
          results: imageCount > 0 ? [{ listing_image_id: 1 }] : [],
        }),
        { status: 200 },
      );
    }
    if (url.pathname === "/v3/application/shops/999001/listings/200" && init?.method === "PATCH") {
      const params = new URLSearchParams(String(init?.body ?? ""));
      return new Response(JSON.stringify({ listing_id: 200, state: params.get("state") }), { status: 200 });
    }
    if (url.pathname === "/v3/application/shops/999001/receipts/777/tracking" && init?.method === "POST") {
      if (shipmentStatus === 403) {
        return new Response(JSON.stringify({ error: "Forbidden" }), { status: 403 });
      }
      return new Response(JSON.stringify({ receipt_id: 777, shipped: true }), { status: 200 });
    }
    if (init?.method === "DELETE") {
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected ${init?.method} ${url.pathname}`);
  });

  try {
    // Reject when confirm: false
    await assert.rejects(() => api.publishListing({ listingId: 200, confirm: false }), /confirm: true/i);
    await assert.rejects(() => api.deleteListing({ listingId: 200, confirm: false }), /confirm: true/i);
    await assert.rejects(
      () =>
        api.createReceiptShipment({
          receiptId: 777,
          trackingCode: "9400111",
          carrierName: "usps",
          confirm: false,
        }),
      /confirm: true/i,
    );

    // Publish rejects when listing has 0 images
    await assert.rejects(
      () => api.publishListing({ listingId: 200, confirm: true }),
      /at least 1 listing image/i,
    );

    // Publish succeeds when >= 1 image
    imageCount = 2;
    const pub = (await api.publishListing({ listingId: 200, confirm: true })) as { state: string };
    assert.equal(pub.state, "active");

    // Delete succeeds with confirm: true
    const del = await api.deleteListing({ listingId: 200, confirm: true });
    assert.equal(del.deleted, true);

    // Shipment succeeds with confirm: true
    const ship = (await api.createReceiptShipment({
      receiptId: 777,
      trackingCode: "9400111",
      carrierName: "usps",
      confirm: true,
    })) as { shipped: boolean };
    assert.equal(ship.shipped, true);

    // Shipment 403 surfaces Preferred Partner hint
    shipmentStatus = 403;
    await assert.rejects(
      () =>
        api.createReceiptShipment({
          receiptId: 777,
          trackingCode: "9400111",
          carrierName: "usps",
          confirm: true,
        }),
      /Preferred Partner Program/i,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("searchTaxonomy flattens nested nodes, caches result, and matches keywords", async () => {
  let fetches = 0;
  const { dir, api } = setupClient((url) => {
    assert.equal(url.pathname, "/v3/application/seller-taxonomy/nodes");
    fetches += 1;
    return new Response(
      JSON.stringify({
        results: [
          {
            id: 1,
            level: 0,
            name: "Jewelry",
            parent_id: null,
            children: [
              {
                id: 10,
                level: 1,
                name: "Earrings",
                parent_id: 1,
                children: [
                  { id: 101, level: 2, name: "Dangle & Drop Earrings", parent_id: 10, children: [] },
                  { id: 102, level: 2, name: "Stud Earrings", parent_id: 10, children: [] },
                ],
              },
            ],
          },
          {
            id: 2,
            level: 0,
            name: "Paper & Party Supplies",
            parent_id: null,
            children: [
              { id: 201, level: 1, name: "Templates", parent_id: 2, children: [] },
            ],
          },
        ],
      }),
      { status: 200 },
    );
  });

  try {
    const r1 = await api.searchTaxonomy("dangle earrings");
    assert.equal(fetches, 1);
    assert.equal(r1.totalNodesCached, 6);
    assert.equal(r1.matches[0]?.id, 101);
    assert.equal(r1.matches[0]?.path, "Jewelry > Earrings > Dangle & Drop Earrings");

    const r2 = await api.searchTaxonomy("templates");
    assert.equal(fetches, 1, "Expected taxonomy tree to be cached in memory");
    assert.equal(r2.matches[0]?.id, 201);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("draft-only safety guard refuses non-draft listings for uploadListingImage and uploadListingFile without uploading", async () => {
  const uploadPosts: string[] = [];
  const { dir, api } = setupClient((url, init) => {
    if (init?.method === "GET" && url.pathname === "/v3/application/listings/301") {
      return new Response(JSON.stringify({ listing_id: 301, state: "active" }), { status: 200 });
    }
    if (init?.method === "GET" && url.pathname === "/v3/application/listings/302") {
      return new Response(JSON.stringify({ listing_id: 302, state: "inactive" }), { status: 200 });
    }
    if (init?.method === "GET" && url.pathname === "/v3/application/listings/303") {
      return new Response(JSON.stringify({ listing_id: 303, state: "draft" }), { status: 200 });
    }
    if (init?.method === "POST") {
      uploadPosts.push(url.pathname);
      return new Response(JSON.stringify({ ok: true }), { status: 201 });
    }
    throw new Error(`Unexpected ${init?.method} ${url.pathname}`);
  });

  try {
    const imgPath = join(dir, "photo.jpg");
    const pdfPath = join(dir, "download.pdf");
    writeFileSync(imgPath, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    writeFileSync(pdfPath, Buffer.from("%PDF-1.4 sample"));

    // Active listing: both uploads refused
    await assert.rejects(
      () => api.uploadListingImage({ listingId: 301, filePath: imgPath, rank: 1 }),
      /etsy_upload_listing_image.*current state is "active".*only "draft" listings are allowed/i,
    );
    await assert.rejects(
      () => api.uploadListingFile({ listingId: 301, filePath: pdfPath }),
      /etsy_upload_listing_file.*current state is "active".*only "draft" listings are allowed/i,
    );
    // Other non-draft state (inactive): both uploads refused
    await assert.rejects(
      () => api.uploadListingImage({ listingId: 302, filePath: imgPath }),
      /current state is "inactive".*only "draft" listings are allowed/i,
    );
    await assert.rejects(
      () => api.uploadListingFile({ listingId: 302, filePath: pdfPath }),
      /current state is "inactive".*only "draft" listings are allowed/i,
    );
    assert.equal(uploadPosts.length, 0, "No upload POST may be sent for a non-draft listing");

    // Draft listing: both uploads succeed
    await api.uploadListingImage({ listingId: 303, filePath: imgPath, rank: 1 });
    await api.uploadListingFile({ listingId: 303, filePath: pdfPath });
    assert.deepEqual(uploadPosts, [
      "/v3/application/shops/999001/listings/303/images",
      "/v3/application/shops/999001/listings/303/files",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
