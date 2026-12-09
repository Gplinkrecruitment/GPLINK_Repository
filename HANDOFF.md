# HANDOFF: onboarding drop-out fix

Last updated: 2026-12-09. Branch: `worktree-onboarding-dropout-fix` (based on `a1bae542`).
**Not live.** The owner asked to see it on localhost first. Do not push to `main` until they say so.

## Why

Dr Martins Iwuze went to another agency and said onboarding was hard. Production data
(read-only, 9 Dec 2026): 38 real sign-ups, 19 finished. Where the other 19 stopped:

| Stopped at | Doctors | What the data showed |
|---|---|---|
| Never started | 3 | |
| "Plan your move" | 6 | 5 left it empty, 1 had no city |
| Country + register number | 6 | 3 India (waitlist, by design), 2 UK with no GMC number, 1 no country |
| Identity | 4 | all GMC-verified, none even tried an upload |

## Done (on the branch, tests green: 449 files / 8138 tests)

Doctor wizard (`pages/onboarding.html`, `js/onboarding.js`, script version `20261209a`):
- "Step 1 of 3" header with a bar, time left, "Saved. You can come back any time." and a
  "Stuck? Message us" link (WhatsApp, with the step named; falls back to email).
- Review screen is skipped (`REVIEW_STEP = 3`). The slide and `buildReview` are still in the
  file on purpose: saved drafts, `?step=N` links and `ONBOARDING_STEP_LABELS` keep their numbering.
- Plan your move: "I'm not sure yet" tick box for the date (`targetDateUnsure`), and
  "Not sure yet / open to anywhere" in the city list (stored as `Open to anywhere`).
- Country: plainer heading, and the "hold more than one qualification" hint now sits above the list.
- Register number: the error says how many digits are needed and how many were typed.
- Identity: plain "what to upload" list, PDFs accepted, and "I'll add my ID later".

Server (`server.js`):
- `/api/onboarding/complete` opens the existing "upload your ID" to-do (`openIdRequestTask`,
  actor `system:onboarding`) whenever a doctor finishes without a settled ID. One per doctor.
- `/api/onboarding/complete` writes `target_arrival_date = ''` for "not sure yet". **Never null**:
  the column is NOT NULL and a null rejects the whole profile save (the doctor then never
  reaches the Candidates board). The in-memory test database does not enforce NOT NULL, so
  only a real Postgres shows this. It was caught on the local stack.
- `/api/ai/verify-identity` accepts a PDF (sent to the model as a document).
- `/api/support/whatsapp-handoff` accepts `{source:'onboarding', step}` and titles the staff task
  "GP stuck in sign-up".
- Staff candidate card: date reads "Not sure yet", and an ID the doctor still owes reads
  "Pending" instead of a red "Needs review".

Other: `pages/account.html` city list gained "Open to anywhere" (it blanks any city it does
not list). `sw.js` VERSION `20261209a`.

## Checked by hand on the local stack (real Postgres)

Two new test doctors went through the wizard in Chrome: empty-field messages, "not sure" date
and city, the 6-digit GMC message, Back/Next skipping Review, "add my ID later", the success
screen, the profile row, the ID to-do, `?id=1` re-upload page, and the CEO candidate card.

## Not checked

- **A real ID or PDF scan.** The model call is blocked on the local stack. The PDF path is
  covered by source-level tests only. Upload a real PDF passport once after go-live.
- The home-screen card for the owed ID was confirmed through `/api/gp/outstanding`, not by eye
  (the welcome tour covers the home screen for a brand-new doctor).

## Known issues / decisions for the owner

1. **Nothing stops staff sending a doctor to a practice without an ID.** The wizard tells the
   doctor "we'll need it before we introduce you to a practice", and staff see "Pending" plus a
   to-do, but there is no hard block. A block would also catch doctors staff have already
   released with "ID to follow". Owner to decide.
2. A deferred ID loses the relaxed register check for NHS "GP Registrar" entries
   (`hasVerifiedIdentityDocument`), so a few more GMC checks will land in "needs checking".
3. Nudge messages still count five steps ("step 2 of 5", "N steps left"), one more than the
   doctor now sees. Tests pin the five labels.
4. `/api/onboarding/complete` does no checks of its own; it trusts the wizard.
5. Letters typed into the register-number box are silently removed.
6. No "I don't have my GMC number to hand" option (2 UK doctors stopped there).
7. The waitlist screen sends no confirmation email.
8. Changing a city or date on the account page does not update the profile columns staff and
   matching read; only the wizard does.

## Next steps

1. Owner reviews on `http://localhost.:3100/pages/signin` and says go or asks for changes.
2. On go: `git fetch origin main`, rebase if needed, run the tests, `git push origin HEAD:main`.
3. After go-live: upload one real PDF passport, and watch the drop-off numbers for two weeks.

## Local preview

A separate copy of the local test stack (`scripts/au-local` from `origin/au-gp-testing`,
untracked here, never commit it) with `AU_LOCAL_HOME` under the job's tmp folder and ports
3100 / 54421 / 54429 / 54430. Use the host `localhost.` (with the dot) for the doctor app: plain
`localhost` shows the ID step as "optional in local testing".
