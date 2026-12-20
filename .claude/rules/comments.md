---
paths:
  - "src/services/CommentService.ts"
  - "src/services/GlobalCommentService.ts"
  - "src/services/CommentReportService.ts"
  - "src/utils/commentVisibility.ts"
  - "src/database/migrations/sharedTips.ts"
  - "admin-ui/src/components/CommentCard.tsx"
  - "admin-ui/src/components/CommentOriginTag.tsx"
  - "admin-ui/src/lib/commentScope.ts"
  - "admin-ui/src/pages/GlobalGameDetail.tsx"
---

# Comments and tips

Two stores: `game_comments` (a room's, keyed on room + game name) and `global_game_comments` (keyed on `global_game_id`). Posting to either needs a login since v2.86.0 (`requireLinkedUser`); rows from before that may hold a guest's browser id, which owns nothing (only an admin deletes one). Ratings are a separate, already-unified store (ADR 0035, `catalogue.md`).

- **Reading and owning (D6, migration 253):** every reader of `game_comments` / `global_game_comments` takes its condition from `src/utils/commentVisibility.ts`. The author, by account and its linked logins (`expandCandidates`), edits in place (the POST's checks; the text only) and soft-deletes (`deleted_at`, `deleted_by`); an admin never edits, and an admin's delete removes the row. Both pages draw `components/CommentCard.tsx`. `comment_reports.reported_body` keeps the words as reported; account deletion clears it and removes the rows (the account's and its linked Google logins', D22), so never copy a comment's text into `audit_log`, which account deletion does not reach. Reports target room rows only (`CommentReportService`).
- **Names resolve at read** through `withCommentLabels` (`CommentService.ts`): the author's `resolveUserLabels` label, else the name typed with it when that is not an id, else "A player". Both GET routes go through it; never render `display_name` from the row alone.
- **Shared tips (C3, migration 274, owner 2026-12-19).** A room tip posted with `share_globally: true` (the room form's "Share globally" box, on by default for a signed-in player) also writes a `global_game_comments` row whose `origin_comment_id` is the room row's id (unique; declared `ON DELETE SET NULL`, so deleting a room leaves its players' copies standing, unlinked). Only `CommentService.shareTarget` decides: a provider account id (`isProviderUserId`, never a guest) on a room game LINKED to a catalogue game (`GameStatsScopeService.linkedCatalogueGame`, the game page's rule, never a name search); otherwise the tip stays in the room. The Discord `/submit-score` tip is room only.
  - **Edit and delete follow the link in the services, not the routes:** the author's edit or soft delete on either page changes both rows; `CommentService.deleteComment` (a room admin, a super admin on the room page, a report's Remove) removes the Global copy too; `GlobalCommentService.deleteComment` (a super admin on the Global page) removes the copy only, and the room tip turns room only. A room ban hides the room row only; a global ban hides both (`ScoreReportService`).
  - **The room page reads `GET /api/rooms/:roomId/games/:name/comments?scope=both`** (`CommentService.getRoomView`; default `room`): each row carries `origin` = `room` | `shared` (the room row of a shared tip; its copy is never listed beside it, also when a room ban hid the room row) | `global` (written on the Global page or shared from another room, with `global_game_id` so the page edits it through the Global route). The page filters with `lib/commentScope.ts` (Both by default, This room, Global; `RailTabs`) and tags with `CommentOriginTag` ("Shared", "From the Global page"); a `global` row gets no Report button and only a super admin's delete. No catalogue link: no box, no filter, room rows only.
  - **The Global page never names a private room:** `GlobalCommentService.getComments` returns `origin` = null (written there) or `{ room }`, where `room` is null for an `approval` room (`JOIN_POLICY === 'approval'`) or a suspended one; the page shows "From a room". It never sends the room's id or the room comment's id. Migration 274's one-time copy (a `repair`) left approval rooms' tips out entirely; a player there shares a new one by ticking the box.
