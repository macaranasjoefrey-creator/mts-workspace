# Smart support ticket intake

Route: `/production/user-portal/tickets/new`.

This production-only form uses authenticated portal account information, 12 issue categories, computer identification for every category, four business-impact levels, optional attachments, and published Zendesk custom fields. The legacy `/portal/tickets/new` form retains its original UI.

## Deployment

Use the Node version required by the lockfile (Node 22.22+ or compatible newer LTS). Install dependencies with `npm ci`, run `npm run typecheck`, and test with `npm test` and `npm run build:dev`. The project CI also runs `src/lib/portal/smart-ticket.test.ts`. Apply migration `0092_smart_ticket_intake.sql` through the existing migration mechanism before serving the new code. Run against staging before production.

Set the optional numeric group IDs in `sample.env` as server-side environment variables using verified Zendesk group IDs, or configure Zendesk triggers to route on `route_help_desk`, `route_onsite`, `route_security`, `route_onboarding` and `route_purchasing`. Priority is calculated on the server; security issues are at least high and a critical outage is always urgent. Existing MTS routing rules provide deterministic classification suggestions. AI-assisted summarization and advisory routing are optional: enable `MTS_SMART_INTAKE_AI=1` with the existing server-side `XAI_API_KEY` only after administrator approval for support-ticket text processing. It sends subject/description (which may still contain sensitive data) and category/impact, not contact fields or attachments. It never changes server-computed priority or the authoritative Zendesk group; the original description remains intact. It falls back to deterministic routing if disabled or unavailable.

Uploads accept PNG, JPEG, WebP and PDF (up to 3 files, 3 MiB total), with server-side base64, size and file signature validation. Pending bytes are stored with the ticket and removed after successful native Zendesk synchronization. Ensure database access, retention and backups are appropriate for customer support attachments. Verify request-size limits, group routing, attachment acceptance and the retry worker in staging. The existing portal lists synchronized tickets; pending submissions show a local reference and appear after synchronization.

## V2 category fields and attachments

The editable contact fields are prefilled from the session but the original authenticated requester and organization remain authoritative for ticket ownership. Contact values and category-specific fields are appended to the native Zendesk ticket comment, and controlled subcategory tags are sent with existing routing/impact tags. Native custom field IDs still come from the synced catalog; no new Zendesk IDs are guessed. The equipment request tile links to the existing authorized store. It also supports an equipment support request. Onboarding fields and individual mandatory flags are proposed defaults; ECP is a provisional interpretation of the third EHR name from the meeting and needs confirmation.

Images appear inline in the upload component with click-to-enlarge and removal. Object URLs are revoked on removal/unmount; original bytes are transmitted through the existing validated upload pipeline. PDF attachments show metadata. The existing 3 MB aggregate limit remains unchanged. No additional DB migration is needed after V1 migration 0092. Verify a successful Zendesk ticket, upload rendering, custom fields, group routing, retry behavior and portal isolation in staging before production use. AI routing suggestions remain advisory and are tagged separately.
