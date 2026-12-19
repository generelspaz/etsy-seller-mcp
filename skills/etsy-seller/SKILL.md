---
name: etsy-seller
description: Use the Etsy Seller MCP connector (official Open API v3) to inspect shop listings, orders, and profiles, build draft listings with photos from Google Photos or digital files, and perform guarded live updates/publishing/tracking.
---

# Etsy Seller MCP Workflow

## Safety Boundaries
- **Never** log, print, or paste `ETSY_API_KEY`, `ETSY_SHARED_SECRET`, access tokens, or refresh tokens in chat.
- **Draft-only writes** (`etsy_create_draft_listing`, `etsy_update_draft_listing`, `etsy_upload_listing_image`, `etsy_upload_listing_file`, `etsy_update_draft_inventory`) are safe to prepare drafts for review. `etsy_update_draft_listing`, `etsy_upload_listing_image`, `etsy_upload_listing_file`, and `etsy_update_draft_inventory` each fetch the target listing first and refuse to touch any listing whose state is not `"draft"`.
- **High-impact live writes** (`etsy_publish_listing`, `etsy_update_active_listing`, `etsy_deactivate_listing`, `etsy_delete_listing`, `etsy_delete_listing_image`, `etsy_update_active_inventory`, `etsy_create_receipt_shipment`) require explicit user approval first and `confirm: true`:
  - Publishing a listing makes it public and incurs Etsy's listing fee.
  - Adding shipment tracking marks the order shipped and emails the buyer.

## 1. Check / Complete Auth
1. Call `etsy_auth_status`.
2. If `ready` is `false`:
   - If `hasApiKey`, `hasSharedSecret`, or `hasRedirectUri` is `false`, ask the user to configure `ETSY_API_KEY`, `ETSY_SHARED_SECRET`, and `ETSY_REDIRECT_URI` via Vault / environment secrets.
   - Otherwise call `etsy_auth_start`, send `authUrl` to the user, and ask them to approve access and paste back the full redirected `https://...?code=...&state=...` URL from their browser address bar.
   - Pass that URL to `etsy_auth_complete`.

## 2. Google Photos -> Etsy Draft Listing Workflow
1. Use the `google-photos` connector (`photos_picker_create_session` -> user selects photos -> `photos_picker_list_items` -> `photos_picker_download_item`) to download product photos to a local directory (by default `~/.local/share/google-photos-mcp/downloads/`).
2. Look up required Etsy IDs using safe reads:
   - `etsy_search_taxonomy` for `taxonomyId`
   - `etsy_list_shipping_profiles` for `shippingProfileId` (physical listings)
   - `etsy_list_return_policies` for `returnPolicyId`
   - `etsy_list_sections` for `shopSectionId`
   - `etsy_list_processing_profiles` for `readinessStateId`
3. Create the draft with `etsy_create_draft_listing` (set `type: "download"` for digital products).
4. Upload each downloaded photo with `etsy_upload_listing_image` (`rank: 1` for primary photo, plus descriptive `altText` <= 500 chars). Etsy recommends >= 2000px images and <= 1MB per file.
5. For digital listings, upload the deliverable file(s) with `etsy_upload_listing_file`.
6. Stop and show the user the draft summary (title, price, tags, photo count, listing ID). Only call `etsy_publish_listing` with `confirm: true` after the user explicitly approves publishing.

## 3. Orders & Shipment Tracking
- Read orders with `etsy_list_receipts` and `etsy_get_receipt`.
- Only call `etsy_create_receipt_shipment` (`confirm: true`) after explicit user approval of the receipt ID, carrier, tracking code, and optional buyer note. If Etsy returns HTTP 403 due to regional Preferred Partner restrictions, inform the user to enter tracking directly in Etsy Shop Manager.
