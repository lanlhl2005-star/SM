# Site Memo phone preview + sign-off (v1)

Last step before send-out: the fixed signer **KS Ho — Senior Technical Manager** reviews the Draft on a phone/tablet and signs by hand; the tool writes a signed PDF with the company stamp.

## Flow

1. Author creates a Draft in Draft UI, or opens an existing one with **Edit in Draft UI** / `/?edit=<token>`, edits fields and photo blocks, then **Save Draft .doc** (same folder + SM number; Word hand-edit still works). Draft UI also collects the author’s email and (when SMTP is configured) emails the creator the editable `.doc` **plus unsigned PDF preview** on **Create Draft** and again after **Save Draft** (to the stored `creatorEmail`), the signed PDF only after **Approve**, and a notify-only email after **Request changes** (From = `SMTP_USER`). Create/Save/Approve/Request changes still succeed if SMTP is missing; the UI shows `emailWarning`.
2. Draft UI → **Send for approval** (share) or **Copy link** (after Create/Save Draft, or in section 4 for any existing Draft). The link is `…/approve/<token>`, where `<token>` is an unguessable random id (only `A-Za-z0-9_-`: no spaces or parentheses, so WhatsApp cannot cut it at `SM-15`), mapped to the Draft folder in `Site Memo/.approve-link-tokens.json`. Legacy links that used base64url of the folder name still resolve while the folder remains `(Draft)`. The author's **Open preview (read-only)** (`/preview/<token>`) has no Approve button or signature pad. KS Ho uses the shared approve link. After Save, refresh `/preview` or `/approve` to see the latest `.doc`.
3. Approver opens the link (no login needed to view), reviews the **unsigned PDF preview** painted page-by-page on canvas (works on iOS Safari / Android Chrome where iframe PDF embeds are blank; same A4/letterhead layout that will be sent, without stamp or signature yet). After **Approve**, the same panel switches to the **signed** PDF. Draws the signature (required), confirms the date (default today), taps **Send code** (email OTP to KS Ho), enters the code, then taps **Approve and sign** or **Request changes** (optional note). If email OTP is not configured (non-production only), the page falls back to the approve password field instead.
4. Create/Save Draft also writes `Site_Memo_LK-P01043-SM-NNN_preview_unsigned.pdf` beside the `.doc` (same A4/letterhead layout, blank sign-off). That file is the phone preview source, the create/save email PDF attachment, and the on-disk base until Approve. On approve the server writes next to the `.doc` (folder stays `(Draft)`; the unsigned preview PDF is kept):
   - `Site_Memo_LK-P01043-SM-NNN_signed.pdf` — letterhead on every page, stamp + drawn signature above `KS Ho / Senior Technical Manager`, plus "Date signed".
   - `Site_Memo_LK-P01043-SM-NNN.approval.json` — `status`, `approvedBy`, `approvedByTitle`, `approvedAt`, `signedDate`, `pdfPath`, `docSha256`, `note`.
   (When SMTP is configured, it also emails the creator the signed PDF only — not the editable `.doc`. If SMTP/creator email is missing, approval still succeeds but the UI shows a warning.)
5. Draft UI shows **Approved – awaiting send**. A human sends the PDF/memo out themselves (no auto WhatsApp). **After** that send-out, use Draft UI **Mark as Submitted** (or rename the folder by hand) so `(Draft)` → `(Submitted)`. Create/generate still writes `(Draft)` only. Mark as Submitted revokes the opaque token mapping — old `/approve/<token>` / `/preview/<token>` links no longer resolve.

### Request changes

**Request changes** (optional note, guidance only) sets status `changes_requested` in the sidecar, replaces the approval record (no `approvedBy`/`approvedAt`) and renames any signed PDF to `…_signed_superseded_<timestamp>.pdf`. When SMTP is configured it also emails the stored `creatorEmail` a notify-only message (no attachment) asking them to edit and resubmit; the optional note is included in the body. Missing SMTP/creator email does not fail the action — the UI shows `emailWarning`. Draft UI shows **Changes requested – edit and re-send** with the note; the author uses **Edit in Draft UI** (or edits the `.doc` in Word). Saving/regenerating in Draft UI keeps the same folder token and invalidates any prior signed PDF the same way; status becomes `Edited since changes requested – re-send for approval` once the file changes. Send the same link again; KS Ho then approves as usual. It also works after an approval (withdraws the signed PDF).

### Authentication and roles

- **View needs only the link.** `GET /approve/<token>`, `/preview/<token>`, `/approve.*` assets, `/signature-pad.mjs`, `/pdf-viewer.mjs`, `/vendor/pdfjs/*`, and `GET /api/drafts/<token>[/photo/…|/doc-view|/preview-pdf|/signed-pdf]` skip the Draft UI login (only for a valid `(Draft)` token; legacy percent-encoded folder links and `GET /api/drafts` still need the Draft UI session). Treat the link as a capability secret and share it only with KS Ho.
- **Acting prefers email OTP.** When `SMTP_HOST`, `SMTP_USER`, `SMTP_PASS`, and `APPROVE_OTP_EMAIL` are set, `POST …/approve-otp/send` emails a 6-digit code (default TTL ~10 min, single-use). Then `POST …/approve` and `POST …/request-changes` need `approveOtp` in the JSON body (or `X-Approve-Otp`). Codes: `401 APPROVE_OTP_REQUIRED` / `APPROVE_OTP_INVALID` / `APPROVE_OTP_EXPIRED`, `429 APPROVE_OTP_LOCKED` / `APPROVE_OTP_SEND_LOCKED`, `503 APPROVE_OTP_NOT_CONFIGURED`. Fill `SMTP_PASS` and `APPROVE_OTP_EMAIL` in local `.env` only (placeholders stay empty in `.env.example`).
- **Production fail-closed.** With `NODE_ENV=production` or `REQUIRE_APPROVE_OTP=1`, missing SMTP/`APPROVE_OTP_EMAIL` refuses Approve / Request changes (`503 APPROVE_OTP_NOT_CONFIGURED`) instead of falling back to password/open. Emergency escape hatch only: `ALLOW_OPEN_APPROVE=1`.
- **Password fallback** when OTP is not configured (non-production): `approvePassword` / `X-Approve-Password` with `APPROVE_UI_PASSWORD` if set, else `DRAFT_UI_PASSWORD`, else open (dev). OTP wins over passwords when both are configured. A Draft UI session cookie alone never approves.
- `GET /api/drafts/<token>` returns `approveAuth: { required, mode: "otp"|"otp_required"|"password"|"none", otpEmailHint }` so the page shows Send code + OTP field, or the password field, only when needed.
- With neither OTP nor password configured, approve actions are open (dev only) — configure SMTP + `APPROVE_OTP_EMAIL` (preferred) before sharing a link.
- Legacy links with a percent-encoded folder (`/approve/SM-15%204567%20%28Draft%29`) or the old base64url folder token still work while the folder is `(Draft)`; the server accepts folder names or tokens in every `:folder` route (folder-name URLs still need the Draft UI session).

### Verify OTP is live (production)

1. Fill `SMTP_HOST`, `SMTP_USER`, `SMTP_PASS`, `APPROVE_OTP_EMAIL` in local `.env` (never commit).
2. Restart `npm start`. Startup banner must show `approve action: email OTP → a***@…` (not OPEN / REFUSED / password-only).
3. Open an approve link → page shows **Send code** (not just a password field).
4. Tap Send code → mailbox receives a 6-digit code; wrong code is rejected; Approve succeeds with a fresh code.
5. Optional: `REQUIRE_APPROVE_OTP=1` even outside `NODE_ENV=production` to refuse actions until OTP is configured.

Status labels: `Draft – not yet approved`, `Changes requested – edit and re-send`, `Edited since changes requested – re-send for approval`, `Approved – awaiting send`, `Approved, but .doc edited since – re-approve` (the `.doc` hash no longer matches the sidecar; approving again overwrites the PDF).

## Phone access

The link must be reachable from the phone: open Draft UI through `npm run tunnel` (set `DRAFT_UI_PASSWORD` first) or set `PUBLIC_BASE_URL=https://….trycloudflare.com` in `.env` so copied links use that host.

## PDF rendering

`puppeteer-core` drives the already-installed **Microsoft Edge** (or Google Chrome) headless — no Chromium download. The draft's Word-HTML is printed to A4; the letterhead is repeated via the browser page header. Create/Save and `GET …/preview-pdf` persist an **unsigned** preview PDF beside the `.doc` (`…_preview_unsigned.pdf`, `buildUnsignedPdf` / `unsigned: true`) with the same layout but a blank sign-off; the approve page paints those pages with pdf.js so phones can see them. On Approve, a separate `_signed.pdf` is written (stamp `assets/lap-kei-company-stamp.png`, multiply-blended, 85% opacity, circle-clipped, plus signature). The stamp’s outermost circle is sized in CSS `mm` so it measures **17 mm** diameter on a physical A4 printout (`STAMP_OUTER_DIAMETER_MM` in `src/signoff-pdf.js`; image width accounts for PNG padding around the ink circle). Override the browser with `PDF_BROWSER_PATH` in `.env`.

Limits: the preview and PDF read the Draft's Word-HTML. If Word re-saves the `.doc` as a binary Word file, the approve page says so; use Save As → Web Page (Filtered) under the same name, or regenerate the draft.

## Code map

| File | Role |
| --- | --- |
| `src/signoff.js` | approve / request-changes / preview logic + Express routes (view by link token; actions behind OTP or password) |
| `src/approve-otp.js` | SMTP email OTP send/verify, TTL, IP throttle |
| `src/creator-email.js` | SMTP email delivery to the author: editable `.doc` + unsigned PDF on Create/Save; signed PDF only on Approve |
| `src/signoff-pdf.js` | stamp + signature overlay HTML, unsigned preview mode, browser discovery, PDF render |
| `src/signoff-store.js` | Draft folder lookup (Draft only), sidecar read/write, status |
| `src/signature.js` | signature PNG validation (must contain ink), date parsing |
| `src/memo-parse.js` | read preview fields from the Draft `.doc` |
| `src/draft-edit.js` | load Draft into UI fields; regenerate `.doc` in place |
| `public/approve.*`, `public/signature-pad.mjs`, `public/pdf-viewer.mjs`, `public/vendor/pdfjs/` | mobile approve page, signature pad, phone PDF canvas viewer (pdf.js) |

Routes: `GET /approve/:folder`, `GET /preview/:folder` (read-only), `GET /api/drafts`, `GET /api/drafts/:folder`, `GET /api/drafts/:folder/edit` (Draft UI login), `PUT /api/drafts/:folder` (regenerate), `…/photo/:block/:image`, `…/doc-view`, `…/preview-pdf` (unsigned), `POST …/approve-otp/send`, `POST …/approve`, `POST …/request-changes`, `GET …/signed-pdf`.
