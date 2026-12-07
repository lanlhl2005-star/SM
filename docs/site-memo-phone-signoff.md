# Site Memo phone preview + sign-off (v1)

Last step before send-out: the fixed signer **KS Ho — Senior Technical Manager** reviews the Draft on a phone/tablet and signs by hand; the tool writes a signed PDF with the company stamp.

## Flow

1. Author creates a Draft in Draft UI, or opens an existing one with **Edit in Draft UI** / `/?edit=<token>`, edits fields and photo blocks, then **Save Draft .doc** (same folder + SM number; Word hand-edit still works). Create/Save always writes **two** unlocked `.doc` files (same printable Site Memo body):
   - `Site_Memo_LK-P01043-SM-NNN_draft_system.doc` — system-readable Word-HTML used by Draft UI edit, preview, approve, and request-changes.
   - `Site_Memo_LK-P01043-SM-NNN_print.doc` — human-editable wet-sign/print copy for staff to print for KS Ho to stamp if needed. Do not use this file as the Draft UI source of truth.
2. Draft UI → **Send for approval** (share) or **Copy link** (after Create/Save Draft, or in section 4 for any existing Draft). The link is `…/approve/<token>`, where `<token>` is the base64url of the folder name (only `A-Za-z0-9_-`: no spaces or parentheses, so WhatsApp cannot cut it at `SM-15`). The author's **Open preview (read-only)** (`/preview/<token>`) has no Approve button or signature pad. KS Ho uses the shared approve link. After Save, refresh `/preview` or `/approve` to see the latest system `.doc`.
3. Approver opens the link (no login needed to view), checks Subject / From / meta / body / photos + captions, draws the signature (required), confirms the date (default today), taps **Send code** (email OTP to KS Ho), enters the code, then taps **Approve and sign** or **Request changes** (optional note). If email OTP is not configured, the page falls back to the approve password field instead.
4. On approve the server writes next to the system `.doc` (folder stays `(Draft)`):
   - `Site_Memo_LK-P01043-SM-NNN_signed.pdf` — letterhead on every page, stamp + drawn signature above `KS Ho / Senior Technical Manager`, plus "Date signed".
   - `Site_Memo_LK-P01043-SM-NNN_signed_backup.doc` — unlocked Word-HTML backup of the approved content with stamp + signature embedded (fallback if post-sign manual edits are needed).
   - `Site_Memo_LK-P01043-SM-NNN_draft_system.approval.json` — `status`, `approvedBy`, `approvedByTitle`, `approvedAt`, `signedDate`, `pdfPath`, `backupDocPath`, `docSha256`, `note`.
5. Draft UI shows **Approved – awaiting send**. A human sends the PDF and renames `(Draft)` → `(Submitted)`. Nothing is auto-renamed or auto-sent.

### Request changes

**Request changes** (optional note, guidance only) sets status `changes_requested` in the sidecar, replaces the approval record (no `approvedBy`/`approvedAt`) and archives any signed PDF / Word backup to `…_signed_superseded_<timestamp>.pdf` and `…_signed_backup_superseded_<timestamp>.doc`. Draft UI shows **Changes requested – edit and re-send** with the note; the author uses **Edit in Draft UI** (or edits the system `.doc` in Word). Saving/regenerating in Draft UI keeps the same folder token, rewrites both `_draft_system.doc` and `_print.doc`, and invalidates any prior signed artifacts the same way; status becomes `Edited since changes requested – re-send for approval` once the system file changes. Send the same link again; KS Ho then approves as usual. It also works after an approval (withdraws the signed PDF and backup).

### Authentication and roles

- **View needs only the link.** `GET /approve/<token>`, `/preview/<token>`, `/approve.*` assets, `/signature-pad.mjs` and `GET /api/drafts/<token>[/photo/…|/doc-view|/signed-pdf]` skip the Draft UI login (only for a valid `(Draft)` token; legacy percent-encoded folder links and `GET /api/drafts` still need the Draft UI session). The token is the base64url of the folder name, so treat the link as semi-private and share it only with KS Ho.
- **Acting prefers email OTP.** When `SMTP_HOST`, `SMTP_USER`, `SMTP_PASS`, and `APPROVE_OTP_EMAIL` are set, `POST …/approve-otp/send` emails a 6-digit code (default TTL ~10 min, single-use). Then `POST …/approve` and `POST …/request-changes` need `approveOtp` in the JSON body (or `X-Approve-Otp`). Codes: `401 APPROVE_OTP_REQUIRED` / `APPROVE_OTP_INVALID` / `APPROVE_OTP_EXPIRED`, `429 APPROVE_OTP_LOCKED` / `APPROVE_OTP_SEND_LOCKED`, `503 APPROVE_OTP_NOT_CONFIGURED`. Fill `SMTP_PASS` and `APPROVE_OTP_EMAIL` in local `.env` only (placeholders stay empty in `.env.example`).
- **Password fallback** when OTP is not configured: `approvePassword` / `X-Approve-Password` with `APPROVE_UI_PASSWORD` if set, else `DRAFT_UI_PASSWORD`, else open (dev). OTP wins over passwords when both are configured. A Draft UI session cookie alone never approves.
- `GET /api/drafts/<token>` returns `approveAuth: { required, mode: "otp"|"password"|"none", otpEmailHint }` so the page shows Send code + OTP field, or the password field, only when needed.
- With neither OTP nor password configured, approve actions are open (dev only) — configure SMTP + `APPROVE_OTP_EMAIL` (preferred) before sharing a link.
- Legacy links with a percent-encoded folder (`/approve/SM-15%204567%20%28Draft%29`) still work; the server accepts folder names or tokens in every `:folder` route.

Status labels: `Draft – not yet approved`, `Changes requested – edit and re-send`, `Edited since changes requested – re-send for approval`, `Approved – awaiting send`, `Approved, but .doc edited since – re-approve` (the `.doc` hash no longer matches the sidecar; approving again overwrites the PDF).

## Phone access

The link must be reachable from the phone: open Draft UI through `npm run tunnel` (set `DRAFT_UI_PASSWORD` first) or set `PUBLIC_BASE_URL=https://….trycloudflare.com` in `.env` so copied links use that host.

## PDF rendering

`puppeteer-core` drives the already-installed **Microsoft Edge** (or Google Chrome) headless — no Chromium download. The draft's Word-HTML is printed to A4; the letterhead is repeated via the browser page header, and the stamp (`assets/lap-kei-company-stamp.png`, multiply-blended, 85% opacity, circle-clipped) and signature are overlaid in the blank sign-off area. The stamp’s outermost circle is sized in CSS `mm` so it measures **17 mm** diameter on a physical A4 printout (`STAMP_OUTER_DIAMETER_MM` in `src/signoff-pdf.js`; image width accounts for PNG padding around the ink circle). Override the browser with `PDF_BROWSER_PATH` in `.env`.

Limits: the preview and PDF read the Draft's **system** Word-HTML (`*_draft_system.doc`). If Word re-saves that `.doc` as a binary Word file, the approve page says so; use Save As → Web Page (Filtered) under the same name, or regenerate the draft. Prefer printing/wet-signing from `*_print.doc` (or the approved PDF) so the system file stays machine-readable.

### Dual Word filenames

| Role | Filename pattern |
| --- | --- |
| System (Draft UI / approve) | `Site_Memo_LK-P01043-SM-NNN_draft_system.doc` |
| Human print / wet-sign | `Site_Memo_LK-P01043-SM-NNN_print.doc` |
| Signed deliverable | `Site_Memo_LK-P01043-SM-NNN_signed.pdf` |
| Editable signed backup | `Site_Memo_LK-P01043-SM-NNN_signed_backup.doc` |
| Approval sidecar | `Site_Memo_LK-P01043-SM-NNN_draft_system.approval.json` |

Legacy folders that still have a single `Site_Memo_…-SM-NNN.doc` (no `_draft_system` suffix) keep working; Create/Save Draft now writes the dual pair.

## Code map

| File | Role |
| --- | --- |
| `src/signoff.js` | approve / request-changes / preview logic + Express routes (view by link token; actions behind OTP or password) |
| `src/approve-otp.js` | SMTP email OTP send/verify, TTL, IP throttle |
| `src/signoff-pdf.js` | stamp + signature overlay HTML, browser discovery, PDF render |
| `src/signoff-store.js` | Draft folder lookup (Draft only), sidecar read/write, status |
| `src/signature.js` | signature PNG validation (must contain ink), date parsing |
| `src/memo-parse.js` | read preview fields from the Draft `.doc` |
| `src/draft-edit.js` | load Draft into UI fields; regenerate `.doc` in place |
| `public/approve.*`, `public/signature-pad.mjs` | mobile approve page + canvas pad |

Routes: `GET /approve/:folder`, `GET /preview/:folder` (read-only), `GET /api/drafts`, `GET /api/drafts/:folder`, `GET /api/drafts/:folder/edit` (Draft UI login), `PUT /api/drafts/:folder` (regenerate), `…/photo/:block/:image`, `…/doc-view`, `POST …/approve-otp/send`, `POST …/approve`, `POST …/request-changes`, `GET …/signed-pdf`.
