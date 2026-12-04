# Site Memo phone preview + sign-off (v1)

Last step before send-out: the fixed signer **KS Ho — Senior Technical Manager** reviews the Draft on a phone/tablet and signs by hand; the tool writes a signed PDF with the company stamp.

## Flow

1. Author creates/edits the Draft `.doc` as before (Word-editable).
2. Draft UI → **Send for approval** (share) or **Copy link** (after Create Draft, or in section 4 for any existing Draft). The link is `…/approve/<token>`, where `<token>` is the base64url of the folder name (only `A-Za-z0-9_-`: no spaces or parentheses, so WhatsApp cannot cut it at `SM-15`). The author's **Open preview (read-only)** (`/preview/<token>`) has no Approve button or signature pad. KS Ho uses the shared approve link.
3. Approver opens the link (login first: `DRAFT_UI_PASSWORD`, or `APPROVE_UI_PASSWORD` if set), checks Subject / From / meta / body / photos + captions, draws the signature (required), confirms the date (default today), then **Approve and sign** or **Request changes** (optional note).
4. On approve the server writes next to the `.doc` (folder stays `(Draft)`):
   - `Site_Memo_LK-P01043-SM-NNN_signed.pdf` — letterhead on every page, stamp + drawn signature above `KS Ho / Senior Technical Manager`, plus "Date signed".
   - `Site_Memo_LK-P01043-SM-NNN.approval.json` — `status`, `approvedBy`, `approvedByTitle`, `approvedAt`, `signedDate`, `pdfPath`, `docSha256`, `note`.
5. Draft UI shows **Approved – awaiting send**. A human sends the PDF and renames `(Draft)` → `(Submitted)`. Nothing is auto-renamed or auto-sent.

### Request changes

**Request changes** (optional note, guidance only) sets status `changes_requested` in the sidecar, replaces the approval record (no `approvedBy`/`approvedAt`) and renames any signed PDF to `…_signed_superseded_<timestamp>.pdf`. Draft UI shows **Changes requested – edit and re-send** with the note; the author edits the `.doc` in Word (status becomes `Edited since changes requested – re-send for approval` once the file changes) and sends the same link again; KS Ho then approves as usual. It also works after an approval (withdraws the signed PDF).

### Authentication and roles

- `/approve/*`, `/preview/*`, `/api/drafts/*` and static assets all require the Draft UI session; there is no bypass. With no password configured the whole UI is open (existing behaviour) — set `DRAFT_UI_PASSWORD` before sharing a link.
- Optional `APPROVE_UI_PASSWORD`: `/approve/*` and `POST …/approve` / `…/request-changes` need a separate approver cookie (`sm_approve_auth_v1`); the Draft UI password is rejected there. An approver-only session can read just the memo being signed. Give this password to KS Ho only.
- Legacy links with a percent-encoded folder (`/approve/SM-15%204567%20%28Draft%29`) still work; the server accepts folder names or tokens in every `:folder` route.

Status labels: `Draft – not yet approved`, `Changes requested – edit and re-send`, `Edited since changes requested – re-send for approval`, `Approved – awaiting send`, `Approved, but .doc edited since – re-approve` (the `.doc` hash no longer matches the sidecar; approving again overwrites the PDF).

## Phone access

The link must be reachable from the phone: open Draft UI through `npm run tunnel` (set `DRAFT_UI_PASSWORD` first) or set `PUBLIC_BASE_URL=https://….trycloudflare.com` in `.env` so copied links use that host.

## PDF rendering

`puppeteer-core` drives the already-installed **Microsoft Edge** (or Google Chrome) headless — no Chromium download. The draft's Word-HTML is printed to A4; the letterhead is repeated via the browser page header, and the stamp (`assets/lap-kei-company-stamp.png`, multiply-blended, 85% opacity, circle-clipped) and signature are overlaid in the blank sign-off area. Override the browser with `PDF_BROWSER_PATH` in `.env`.

Limits: the preview and PDF read the Draft's Word-HTML. If Word re-saves the `.doc` as a binary Word file, the approve page says so; use Save As → Web Page (Filtered) under the same name, or regenerate the draft.

## Code map

| File | Role |
| --- | --- |
| `src/signoff.js` | approve / request-changes / preview logic + Express routes (behind the Draft UI auth gate) |
| `src/signoff-pdf.js` | stamp + signature overlay HTML, browser discovery, PDF render |
| `src/signoff-store.js` | Draft folder lookup (Draft only), sidecar read/write, status |
| `src/signature.js` | signature PNG validation (must contain ink), date parsing |
| `src/memo-parse.js` | read preview fields from the Draft `.doc` |
| `public/approve.*`, `public/signature-pad.mjs` | mobile approve page + canvas pad |

Routes: `GET /approve/:folder`, `GET /preview/:folder` (read-only), `GET /api/drafts`, `GET /api/drafts/:folder`, `…/photo/:block/:image`, `…/doc-view`, `POST …/approve`, `POST …/request-changes`, `GET …/signed-pdf`.
