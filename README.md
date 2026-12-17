# Family Fridge

Open Family Fridge in AI Pages and choose the household Google account on the first visit. The shared calendar and inventory update while the page is open. Existing records upload on the first successful household sync. Use the change log to revert a saved update. Photos, dictation and unsaved drafts stay outside the shared change log.

Tap the floating microphone to record and tap Stop and send to queue the update. Recording requires the native household upload queue. An earlier local recording can be copied to the draft for review. Continue browsing or record another update while earlier clips process. Pending recordings resume on reopening. Household settings include automatic, Russian and English transcription.

## Background processing

AI Pages 0.3.12 also submits through Firestore when the phone loses the worker response. Both routes use the same update ID and pending document. The phone transcribes voice locally and submits plain-text updates with the signed-in household user's Firebase token. Android retains each submission until the server confirms its ID. Photos and questions use the existing on-device submission flow. Completed changes appear in the shared change log.

### Connect the existing worker

1. Use a dedicated Google service account for Fridge. In **IAM → Grant access** on the household project `fridge-517018`, add the service account's `client_email` as a principal with **Cloud Datastore User** (`roles/datastore.user`). If you need a key, open **Keys → Add key → Create new key → JSON** on that service account in its home project.
2. In Cloudflare, open **Workers & Pages → fridge-worker → Settings → Variables and Secrets**. Add the entire downloaded JSON as a **Secret** named `FRIDGE_FIRESTORE_ACCOUNT`. Add the project OpenAI key as a **Secret** named `FRIDGE_OPENAI_API_KEY` if it is not already set. Keep both values out of the repository and chat.
3. In **Settings → Builds → Connect**, choose `Ratslayer/fridge-page`, production branch `main`, root directory `worker`, and deploy command `npm run deploy`. Leave the build command empty. Run the production build. The deploy script creates `fridge-updates` if needed and installs the producer, consumer and recovery schedule.
4. Open [the worker health endpoint](https://fridge-worker.arseni-natapov.workers.dev/health). A `ready` value of `true` confirms the bindings are present and the service account can read the household's pending collection. If the reason is `firestore_permission_denied`, check the role in the household project. To verify the model call and Firestore write end to end, submit an update from a signed-in household phone, close the page after recording, and check the other phone's change log.

The pending document is written before the queue wake-up. Each new submission sends one wake-up. Every minute, the scheduled worker also attempts the oldest pending update directly, even when the queue is unavailable. Neither recovery nor duplicate submissions send more messages. Before inference, a Firestore update-time precondition reserves the job and records the attempt. After failures it waits 2, 4, 8, 16 and 32 minutes respectively. After five unsuccessful attempts the worker renames received to heldSince, keeping the original payload in voicePending and allowing newer updates through. To replay a held update after resolving the error, first verify its ID has no journal event and the update is still appropriate. Restore received from heldSince and remove heldSince, attempts, retryAt and invalid in one edit. Check Workers Logs for processing results and error codes. Applying a change and removing it from the backlog share a Firestore transaction. A repeated submission ID can create only one journal event. The existing household Firestore rules continue to govern mobile users.

### Local verification

In `worker`, run `npm ci` and `npm test`. To include the authenticated submission and Firestore transaction tests, set `FIRESTORE_EMULATOR_HOST` to a loopback Firestore emulator and run `npm test` again. The test clears the emulator's `fridge-517018` database, signs a fixture token, and substitutes a model response. Run `npx wrangler deploy --dry-run` to verify the Worker bundle and queue binding.
