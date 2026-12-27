# Google Meet

1. Set `GOOGLE_ACCOUNT_1_EMAIL` and `GOOGLE_ACCOUNT_1_PASSWORD` for the dedicated bot account in the project's ignored `.env` file. Use the [local Kubernetes deployment](../README.md#google-meet-on-local-kubernetes), which includes Chromium, agent-browser and Whisper. Open the [Meet form](http://127.0.0.1:14782/?new=meet).
2. Get consent from everyone on the call. In **New meeting**, enter a title and a link such as `https://meet.google.com/abc-defg-hij`. Select **Join and transcribe**.
3. Folio signs in automatically in a fresh headless Chrome session. The account’s Google display name appears in the call. Identify it to participants as the transcriber. [Google may reject automated browsers](https://support.google.com/accounts/answer/7675428?hl=en). If Google requires verification or rejects sign-in, Folio stops. It never switches to a guest or a second account.
4. Admit the bot within five minutes. Keep Folio running. The Listener sends speech to Whisper after roughly five seconds or at the first quiet poll, whichever comes first. **End** disconnects only the bot and finishes pending speech. **Export** downloads the workspace JSON. After a disconnect, choose **Reconnect** to rejoin the same call.

The app stores the meeting code in local Postgres for reconnection. It discards URL parameters. Headless Linux sessions give Chromium a private virtual speaker and deny microphone and camera permission prompts. After admission, Folio reads the incoming WebRTC mix and uses the speaker output if the incoming tracks are silent. Only one copy goes to local Whisper. These segments carry the Google Meet label. Folio keeps audio in memory and does not save it.

The Listener enables Meet captions in its own tab. When both audio sources are silent, it saves settled captions with the speaker name shown by Meet. After receiving audio it waits six seconds without a signal before resuming caption transcription to limit duplicates. The status **Transcribing · Meet captions** identifies this fallback. In the exported transcript, Whisper rows include a language code in `lang`. Caption rows have a null `lang` and an event starting with `["caption"`. If speaker capture fails, Folio reports the problem and continues to use direct tracks and captions.

The browser adapter recognizes English and Brazilian Portuguese controls. Changes to Meet's interface, browser restrictions and organization policies can prevent joining or capture. If the status stays on waiting for audio during speech, reconnect. The Kubernetes Meet profile disables the Mac desktop lab.

## Meeting tools and Freefall

In the authenticated Kubernetes deployment, use [the Meet chat commands](../README.md#use-folio-inside-google-meet) or the admin buttons. Folio opens the chat panel in its dedicated browser and skips existing history. Anyone in the room can request a share or departure. Tell participants about transcription, presenting and model use before joining. The live presentation shows the entire temporary desktop, including anything the admin types. Google login and the admin interface stay outside this display.

Joining or reconnecting to Meet does not create a desktop. Send `@Folio start desktop` or `@Folio iniciar desktop` to prepare one without sharing. The share tool and Freefall also start it on first use. Stop sharing keeps it available. A confirmed empty roster for 90 seconds removes the desktop even if an admin is watching. If the roster becomes unreadable or someone returns, the empty-room timer resets. Starting a desktop after the Listener leaves does not rejoin the meeting.

Say “Hey, Folio, open a browser” or “Fólio, abrir o navegador” in one phrase. The Listener recognizes the name at the start of a saved segment, with or without “Hey”. If speech recognition misses the name, use `@Folio open a browser` in Meet chat.

The share, stop and leave commands are handled locally, including `@Folio compartilhar tela`, `@Folio parar compartilhamento` and `@Folio sair`. A silent or uncertain roster never by itself triggers an automatic rejoin. If the connection ends, use **Reconnect** or submit a new Meet invitation link in admin. Folio does not poll email or calendars. A confirmed empty room starts the departure timer. Positive fractional values up to 1,440 minutes are supported in `FOLIO_MEET_ALONE_MINUTES` (Helm `meetAloneMinutes`). Unknown occupancy or a returning participant resets the timer.

### Computer use

The Listener runs in the bot pod. It keeps the Google login, reads Meet chat and transcribes speech. It handles share, stop and leave requests directly. For other requests beginning with `@Folio` in chat or “Folio” in a saved transcript segment, it sends the request text to that meeting’s desktop.

Each pod runs two containers from the same desktop image. Sway runs NetSurf and Mousepad. The gateway runs TailRemote and [Freefall 0.3.2](https://github.com/walidboulanouar/freefall/tree/v0.3.2). They share the display sockets. Only the gateway receives the model key. The admin iframe and Meet presentation can both watch. Freefall works even when neither is watching.

**Privacy and cost.** Anyone in the room can issue requests. A task sends the request and screenshots of the entire meeting desktop to the configured provider and can incur model charges. The screen may include anything an admin typed or pasted. The provider does not receive the Listener’s browser, raw meeting audio, ordinary chat or full transcript through this path. Use a blank desktop for sensitive calls and switch Freefall off before entering private material.

Freefall uses the screen to plan actions and check their result. It can open the browser, visit a public HTTPS URL, click, scroll and write in a fresh note. Its input adapter rejects arbitrary commands, form filling and typing into existing notes. NetSurf has limited support for JavaScript-heavy sites. The desktop network policy permits cluster DNS and outbound public HTTP and HTTPS on clusters enforcing NetworkPolicy. It creates no public endpoint. Manual clicks and keystrokes cancel a running task. **Freefall off** stops automation and leaves meeting controls and manual input available.

### Model configuration

The default model is `openrouter:openai/gpt-4.1-mini`. Store the concealed `OPENROUTER_API_KEY` field in the personal Kubernetes vault’s `meeting-bot` item. The Folio application in home-systems provisions a separate `folio-freefall` Secret in `folio-desktops` through External Secrets. The chart values `freefallProvider`, `freefallSecret` and `freefallKey` specify the provider, Secret name and key. Never place credentials in Helm values. Start a new desktop after a key change. Admin shortcuts remain available without model credentials.

Freefall handles a simple `@Folio open a browser` locally, even without model credentials. It reuses an existing NetSurf window. Navigation and writing tasks use the vision model.

Each meeting accepts one task at a time, with a minimum five-second interval between starts. Requests are limited to 1,000 characters. A task has up to eight planning turns and a 100-second deadline. Leaving Meet cancels the task. Save any important files externally before the desktop stops.
