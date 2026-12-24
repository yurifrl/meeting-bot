# Google Meet

1. Set `GOOGLE_ACCOUNT_1_EMAIL` and `GOOGLE_ACCOUNT_1_PASSWORD` for the dedicated bot account in the project's ignored `.env` file. Use the [local Kubernetes deployment](../README.md#google-meet-on-local-kubernetes), which includes Chromium, agent-browser and Whisper. Open the [Meet form](http://127.0.0.1:14782/?new=meet).
2. Get consent from everyone on the call. In **New meeting**, enter a title and a link such as `https://meet.google.com/abc-defg-hij`. Select **Join and transcribe**.
3. Folio signs in automatically in a fresh headless Chrome session. The account’s Google display name appears in the call. Identify it to participants as the transcriber. [Google may reject automated browsers](https://support.google.com/accounts/answer/7675428?hl=en). If Google requires verification or rejects sign-in, Folio stops. It never switches to a guest or a second account.
4. Admit the bot within five minutes. Keep Folio running. Speech appears in the transcript in roughly five-second batches plus processing time. **End** disconnects only the bot and finishes pending speech. **Export** downloads the workspace JSON. After a disconnect, choose **Reconnect** to rejoin the same call.

The app stores the meeting code in local Postgres for reconnection. It discards URL parameters. Chrome runs with permission prompts denied and playback muted. Folio captures incoming WebRTC audio in memory and sends a mono mix to local Whisper. All participants share the Google Meet label. Notes and canvas rules also apply to these transcripts. Audio is not saved by Folio.

The browser adapter recognizes English and Brazilian Portuguese controls. Changes to Meet's interface, browser restrictions and organization policies can prevent joining or capture. If the status stays on waiting for audio during speech, reconnect. The Kubernetes Meet profile disables the Mac desktop lab.
