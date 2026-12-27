# Google Meet

1. Set `GOOGLE_ACCOUNT_1_EMAIL` and `GOOGLE_ACCOUNT_1_PASSWORD` for the dedicated bot account in the project's ignored `.env` file. Use the [local Kubernetes deployment](../README.md#google-meet-on-local-kubernetes), which includes Chromium, agent-browser and Whisper. Open the [Meet form](http://127.0.0.1:14782/?new=meet).
2. Get consent from everyone on the call. In **New meeting**, enter a title and a link such as `https://meet.google.com/abc-defg-hij`. Select **Join and transcribe**.
3. Folio signs in automatically in a fresh headless Chrome session. The account’s Google display name appears in the call. Identify it to participants as the transcriber. [Google may reject automated browsers](https://support.google.com/accounts/answer/7675428?hl=en). If Google requires verification or rejects sign-in, Folio stops. It never switches to a guest or a second account.
4. Admit the bot within five minutes. Keep Folio running. Speech appears in the transcript in roughly five-second batches plus processing time. **End** disconnects only the bot and finishes pending speech. **Export** downloads the workspace JSON. After a disconnect, choose **Reconnect** to rejoin the same call.

The app stores the meeting code in local Postgres for reconnection. It discards URL parameters. Chrome runs with permission prompts denied and playback muted. Folio captures incoming WebRTC audio in memory and sends a mono mix to local Whisper. All participants share the Google Meet label. Notes and canvas rules also apply to these transcripts. Audio is not saved by Folio.

The browser adapter recognizes English and Brazilian Portuguese controls. Changes to Meet's interface, browser restrictions and organization policies can prevent joining or capture. If the status stays on waiting for audio during speech, reconnect. The Kubernetes Meet profile disables the Mac desktop lab.

## Meeting tools and Freefall

In the authenticated Kubernetes deployment, use [the Meet chat commands](../README.md#use-folio-inside-google-meet) or the admin buttons. Folio opens the chat panel in its dedicated browser and skips existing history. Anyone in the room can request a share or departure. Tell participants about transcription, presenting and model use before joining. The live presentation shows the entire temporary desktop, including anything the admin types. Google login and the admin interface stay outside this display.

The Listener also recognizes a saved speech segment beginning with “Folio” or “Fólio”. The share, stop and leave commands are handled locally, including `@Folio compartilhar tela`, `@Folio parar compartilhamento` and `@Folio sair`. A silent or uncertain roster never by itself triggers an automatic rejoin. If the connection ends, use **Reconnect** or submit a new Meet invitation link in admin. Folio does not poll email or calendars. A confirmed empty room starts the departure timer. Positive fractional values up to 1,440 minutes are supported in `FOLIO_MEET_ALONE_MINUTES` (Helm `meetAloneMinutes`). Unknown occupancy or a returning participant resets the timer.

### Model configuration

The server uses [Freefall 0.3.2](https://github.com/walidboulanouar/freefall/tree/v0.3.2) in Guide mode. It runs one planning turn per request. A new plain-text document displays the result. Commands from generated text cannot control the meeting, inject keystrokes or run programs. The planner receives the addressed request and Freefall’s instructions. Ordinary chat, full transcripts, raw audio, screenshots, clipboard contents and Google credentials stay out of the provider request. Participants can incur provider charges. Turn **Freefall** off to block model requests and generated documents. Local meeting controls remain available.

By default the chart reads `OPENROUTER_API_KEY` from the admin Secret and sets `FREEFALL_PROVIDER=openrouter:openai/gpt-4.1-mini`. For the personal deployment, put the concealed key in the `meeting-bot` item in the Kubernetes vault. External Secrets supplies the Kubernetes Secret. Roll the server after a key change. Helm values `freefallProvider`, `freefallSecret` and `freefallKey` select the provider, existing Secret and field. Keep actual keys out of Helm values. Only the server receives `FREEFALL_API_KEY`, and it passes the selected key only to the planner. Without a key, the local Freefall shortcuts in admin still work.

Requests are limited to 1,000 characters. Wait for one answer before sending another. Each meeting accepts one model request at a time and waits at least five seconds between starts. If a desktop is replaced or its Freefall switch changes, a pending response is discarded. Closing the call cancels the planner. Save important documents before leaving.
