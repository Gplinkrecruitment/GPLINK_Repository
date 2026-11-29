'use strict';

// Account deletion rules shared by server.js and its tests.
//
// A GP account is deleted by "archiving" it (user_profiles.account_status =
// 'archived', purge_after = +90 days; /api/cron/purge-accounts erases it after
// that). Two people can do it:
//   • the GP, from their Account page  -> archived_reason 'user_requested'
//     (or another reason a past ops script wrote, e.g. 'duplicate_account');
//   • the CEO, from the GP's file on the dashboard -> archived_reason
//     'admin_deleted' (owner, 2026-11-29: "let me delete gp accounts from the
//     app directly from their profile on the dashboard").
//
// The difference that matters: a GP who deleted their own account gets a
// "reinstate?" prompt when they sign in again. An account the CEO closed does
// NOT — sign-in answers with ADMIN_CLOSED_SIGNIN_MESSAGE, and only the CEO can
// reinstate it (RSOs -> Deleted accounts, or the GP file's banner).

const ADMIN_DELETED_REASON = 'admin_deleted';

const ADMIN_CLOSED_SIGNIN_MESSAGE =
  'This GP Link account has been closed. If you think this is a mistake, email hello@mygplink.com.au.';

// row: a user_profiles row (or getAccountArchiveStatus() result) with
// account_status + archived_reason. Null/undefined -> false.
function isAdminClosedAccount(row) {
  return !!(row && row.account_status === 'archived' && row.archived_reason === ADMIN_DELETED_REASON);
}

module.exports = {
  ADMIN_DELETED_REASON,
  ADMIN_CLOSED_SIGNIN_MESSAGE,
  isAdminClosedAccount
};
