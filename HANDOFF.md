# HANDOFF: onboarding drop-out fix

Last updated: 2026-12-12.
**Live** on `main` since 12 Dec 2026 (`0edd838d` + `3effd39e`), after the owner reviewed it on localhost.
Confirmed on app.mygplink.com.au: `/api/health` reports commit `3effd39e` and `sw.js` VERSION `20261212a`.

## Why

Dr Martins Iwuze went to another agency and said onboarding was hard. Production data
(read-only, 9 Dec 2026): 38 real sign-ups, 19 finished. Where the other 19 stopped:

| Stopped at | Doctors | What the data showed |
|---|---|---|
| Never started | 3 | |
| "Plan your move" | 6 | 5 left it empty, 1 had no city |
| Country + register number | 6 | 3 India (waitlist, by design), 2 UK with no GMC number, 1 no country |
| Identity | 4 | all GMC-verified, none even tried an upload |

## Done (on the branch, tests green: 449 files / 8137 tests)

Doctor wizard (`pages/onboarding.html`, `js/onboarding.js`, script version `20261212a`):
- "Step 1 of 3" header with a bar, time left, "Saved. You can come back any time." and a
  "Stuck? Message us" link (WhatsApp, with the step named; falls back to email).
- Review screen is skipped (`REVIEW_STEP = 3`). The slide and `buildReview` are still in the
  file on purpose: saved drafts, `?step=N` links and `ONBOARDING_STEP_LABELS` keep their numbering.
- Plan your move: "I'm not sure yet" tick box for the date (`targetDateUnsure`), and
  "Not sure yet / open to anywhere" in the city list (stored as `Open to anywhere`).
- Country: plainer heading, and the "hold more than one qualification" hint now sits above the list.
- Register number: the error says how many digits are needed and how many were typed.
- Identity: plain "what to upload" list and PDFs accepted. **The ID cannot be skipped** (owner, 12 Dec 2026: it stops other recruiters opening accounts to see the practices). An "add my ID later" option was built and removed; tests keep it out.

Server (`server.js`):
- `/api/onboarding/complete` writes `target_arrival_date = ''` for "not sure yet". **Never null**:
  the column is NOT NULL and a null rejects the whole profile save (the doctor then never
  reaches the Candidates board). The in-memory test database does not enforce NOT NULL, so
  only a real Postgres shows this. It was caught on the local stack.
- `/api/ai/verify-identity` accepts a PDF (sent to the model as a document).
- `/api/support/whatsapp-handoff` accepts `{source:'onboarding', step}` and titles the staff task
  "GP stuck in sign-up".
- Staff candidate card: an unsure date reads "Not sure yet".

Other: `pages/account.html` city list gained "Open to anywhere" (it blanks any city it does
not list). `sw.js` VERSION `20261212a`.

## Checked by hand on the local stack (real Postgres)

Two new test doctors went through the wizard in Chrome: empty-field messages, "not sure" date
and city, the 6-digit GMC message, Back/Next skipping Review, Submit refused without an ID, the success
screen, the profile row, `?id=1` re-upload page, and the CEO candidate card.

## Not checked

- **A real ID or PDF scan.** The model call is blocked on the local stack. The PDF path is
  covered by source-level tests only. Upload a real PDF passport once after go-live.

## Known issues / decisions for the owner

1. **The ID rule is only enforced on the screen, not on the server.** `/api/onboarding/complete`
   trusts whatever it is sent (including `idVerification.status`), and nothing on the server
   checks for a verified ID before roles and practices are shown. A doctor using the app cannot
   skip the ID, but someone technical could call the endpoint directly. This was true before
   this work. Fixing it needs the server to know about the three legitimate no-ID cases: the
   listed tester accounts, local testing, and staff "Release · ID to follow". Not built; owner
   to say whether to build it next.
2. The four doctors who stopped at the ID step are now helped only by clearer guidance, PDF
   upload and the help link. Watch whether that step still loses people.
3. Nudge messages still count five steps ("step 2 of 5", "N steps left"), one more than the
   doctor now sees. Tests pin the five labels.
4. `/api/onboarding/complete` does no checks of its own; it trusts the wizard.
5. Letters typed into the register-number box are silently removed.
6. No "I don't have my GMC number to hand" option (2 UK doctors stopped there).
7. The waitlist screen sends no confirmation email.
8. Changing a city or date on the account page does not update the profile columns staff and
   matching read; only the wizard does.

## Next steps

1. Upload one real PDF passport on the live site: the PDF scan has never run against the real model.
2. Watch the drop-off numbers for two weeks, the ID step in particular.
3. Owner to decide on server-side enforcement of the ID rule (known issue 1).

## Local preview

A separate copy of the local test stack (`scripts/au-local` from `origin/au-gp-testing`,
untracked here, never commit it) with `AU_LOCAL_HOME` under the job's tmp folder and ports
3100 / 54421 / 54429 / 54430. Use the host `localhost.` (with the dot) for the doctor app: plain
`localhost` shows the ID step as "optional in local testing".
