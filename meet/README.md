# Google Meet

1. Set `GOOGLE_ACCOUNT_1_EMAIL` and `GOOGLE_ACCOUNT_1_PASSWORD` for the dedicated bot account in the project's ignored `.env` file. Use the [local Kubernetes deployment](../README.md#google-meet-on-local-kubernetes), which includes Chromium, agent-browser and Whisper. Open the [Meet form](http://127.0.0.1:14782/?new=meet).
2. Get consent from everyone on the call. In **New meeting**, enter a title and a link such as `https://meet.google.com/abc-defg-hij`. Select **Join and transcribe**.
3. Folio signs in automatically in a fresh headless Chrome session. The account’s Google display name appears in the call. Identify it to participants as the transcriber. [Google may reject automated browsers](https://support.google.com/accounts/answer/7675428?hl=en). If Google requires verification or rejects sign-in, Folio stops. It never switches to a guest or a second account.
4. Admit the bot within five minutes. Keep Folio running. The Listener sends speech to Whisper after roughly five seconds or at the first quiet poll, whichever comes first. **End** disconnects only the bot and finishes pending speech. **Export** downloads the workspace JSON. After a disconnect, choose **Reconnect** to rejoin the same call.

The app stores the meeting code in local Postgres for reconnection. It discards URL parameters. Headless Linux sessions give Chromium a private virtual speaker and deny microphone and camera permission prompts. After admission, Folio reads the incoming WebRTC mix and uses the speaker output if the incoming tracks are silent. Only one copy goes to local Whisper. These segments carry the Google Meet label. Folio keeps audio in memory and does not save it.

The Listener enables Meet captions in its own tab. When both audio sources are silent, it saves settled captions with the speaker name shown by Meet. After receiving audio it waits six seconds without a signal before resuming caption transcription to limit duplicates. The status **Transcribing · Meet captions** identifies this fallback. In the exported transcript, Whisper rows include a language code in `lang`. Caption rows have a null `lang` and an event starting with `["caption"`. If speaker capture fails, Folio reports the problem and continues to use direct tracks and captions.

The browser adapter recognizes English and Brazilian Portuguese controls. Changes to Meet's interface, browser restrictions and organization policies can prevent joining or capture. If the status stays on waiting for audio during speech, reconnect. The Kubernetes Meet profile disables the Mac desktop lab.

## Meeting tools and Freefall

In the authenticated Kubernetes deployment, any participant can address Folio. Send `@Folio` followed by your request or say “Hey Folio” and the request together. Ask in your own words. The Listener keeps the original transcript timestamps and groups consecutive audio segments until a pause before forwarding speech. If Whisper misses the name, send a chat message.

### Computer use

The Listener signs in, captures incoming sound, saves speech and forwards fresh chat and transcript events to that meeting’s own desktop pod. It skips old chat. The desktop discards ordinary conversation before calling a provider. For addressed requests Freefall uses its model to select one meeting tool or a graphical task. The Listener executes only structured meeting controls. These can start the desktop, share it, stop sharing or leave. Ask for one task at a time. The desktop agent uses the original task, screenshots and input actions to operate installed apps. It cannot guarantee every task will succeed.

**Privacy and cost.** Inform everyone before joining. A request can send the task and screenshots to the model provider and incur charges. The desktop can show anything an admin types or pastes. The provider receives no raw Meet audio, general chat history or Google login from this flow. The Listener and admin interface stay separate. Freefall off cancels automation. Manual controls remain available.

A new task or share can start the graphical session. Stop sharing preserves files. A confirmed empty room for 90 seconds deletes the pod. The Listener leaves after five minutes alone by default. Configure `FOLIO_MEET_ALONE_MINUTES` or Helm `meetAloneMinutes` to a positive number up to 1,440 minutes. A returning participant or unreadable roster resets the timers. After departure use **Reconnect** or submit a new invitation. Folio never polls calendars or rejoins on its own.

### Model configuration

The default model is `openrouter:openai/gpt-4.1-mini`. Store the concealed `OPENROUTER_API_KEY` field in the personal Kubernetes vault’s `meeting-bot` item. The Folio application in home-systems provisions a separate `folio-freefall` Secret in `folio-desktops` through External Secrets. The chart values `freefallProvider`, `freefallSecret` and `freefallKey` specify the provider, Secret name and key. Never place credentials in Helm values. Start a new desktop after a key change. Admin shortcuts remain available without model credentials.

Requests through Meet and the admin task field require a model. With no key, the admin reports the missing configuration. The authenticated admin can still present, stop and leave directly. Tasks accept up to 1,000 characters. The graphical agent has up to twelve planning turns and 100 seconds per request. Save files before leaving.
