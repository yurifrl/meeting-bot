# Google Meet

1. Set `GOOGLE_ACCOUNT_1_EMAIL` and `GOOGLE_ACCOUNT_1_PASSWORD` for the dedicated bot account in the project's ignored `.env` file. Use the [local Kubernetes deployment](../README.md#google-meet-on-local-kubernetes), which includes Chromium, agent-browser and Whisper. Open the [Meet form](http://127.0.0.1:14782/?new=meet).
2. Get consent from everyone on the call. In **New meeting**, paste `https://meet.google.com/abc-defg-hij` or the dial-in link `https://tel.meet/abc-defg-hij`. Select **Join and transcribe**. Folio opens the same video meeting for either link and discards any dial-in PIN.
3. Folio signs in automatically in a fresh headless Chrome session. The account’s Google display name appears in the call. Identify it to participants as the transcriber. [Google may reject automated browsers](https://support.google.com/accounts/answer/7675428?hl=en). If Google requires verification or rejects sign-in, Folio stops. It never switches to a guest or a second account.
4. Admit the bot within five minutes. Keep Folio running. The Listener sends speech to Whisper at the first quiet poll or after roughly twelve seconds of continuous speech, whichever comes first. **End** disconnects only the bot and finishes pending speech. **Export** downloads the workspace JSON. After a disconnect, choose **Reconnect** to rejoin the same call.

In Folio admin, select **Change meeting** beside the workspace title and paste the new link. **Move bot** leaves the current call, stops sharing, and requests admission to the next room. The desktop, files, transcript, chat and notes stay in this workspace. Choose **Share screen** again to present in the new room. When the bot is stopped, **Save link** updates the destination and **Join Meet** starts the bot. For a desktop-only workspace, choose **Add Meet link** first.

The app stores the meeting code in Postgres for reconnection. It discards URL parameters. Headless Linux sessions give Chromium a private virtual speaker and deny microphone and camera permission prompts. After admission, Folio reads the incoming WebRTC mix and uses the speaker output if the incoming tracks are silent. Only one copy goes to local Whisper. These segments carry the Google Meet label. Folio keeps audio in memory and does not save it.

The Listener enables Meet captions in its own tab. When both audio sources are silent, it saves settled captions with the speaker name shown by Meet. After receiving audio it waits six seconds without a signal before resuming caption transcription to limit duplicates. The status **Transcribing · Meet captions** identifies this fallback. In the exported transcript, Whisper rows include a language code in `lang`. Caption rows have a null `lang` and an event starting with `["caption"`. If speaker capture fails, Folio reports the problem and continues to use direct tracks and captions.

The browser adapter recognizes English and Brazilian Portuguese controls. Changes to Meet's interface, browser restrictions and organization policies can prevent joining or capture. If the status stays on waiting for audio during speech, reconnect. The Kubernetes Meet profile disables the Mac desktop lab.

## Meeting tools and Freefall

In the authenticated Kubernetes deployment, any participant can address Folio. Send `@Folio` followed by your request or say “Hey Folio” and the request together. Ask in your own words. The Listener keeps the original transcript timestamps and groups consecutive audio segments until a pause before forwarding speech. If Whisper misses the name, send a chat message.

### Computer use

For example, send `@Folio share your screen and draft an agenda in the open document`. You can follow up with `@Folio stop sharing` or `@Folio leave the call`. Watch Meet chat for progress if chat is enabled. The admin page is optional.

1. The Listener keeps capturing audio and saving the transcript during model calls, startup and computer work. Failed speech batches retry in order. If a batch still fails, Folio flags a possible gap and withholds incomplete voice requests. Captions remain a fallback.
2. The meeting AI receives fresh chat and complete speech turns. It ignores ordinary conversation locally. A model selects tools for addressed requests. Only a request for a desktop, presentation or computer task starts a pod.
3. During startup the meeting AI can stop a pending presentation, cancel or replace the latest pending task, or leave. Give a replacement task in full. Set Helm `desktopStartupSeconds` to adjust the default ten-minute deadline. Stop sharing cancels the presentation and allows other work to proceed once Meet confirms the desktop is private.
4. Freefall takes control after a TailRemote frame, screen capture, input and model checks. Each new speech batch goes to the desktop gateway for offline decoding. Only the Listener writes the transcript. Its standalone speech worker also covers startup and desktop outages. For a pending presentation Freefall confirms the original request. The Listener verifies the live track before reporting success. Freefall uses screenshots and input to do the work. Start and stop sharing remain independent of the desktop lifetime.
5. When the desktop disconnects, the meeting AI resumes. Check interrupted work before requesting it again. Folio never automatically repeats a task whose outcome is unknown.

**Privacy and cost.** Inform everyone before joining. Addressed requests and desktop screenshots can incur model charges. Each new meeting desktop also checks vision using a small generated color sample. A presentation requested during startup gets a second model decision on the desktop. The desktop can show anything an admin types or pastes. The provider receives no raw Meet audio, general chat history or Google login from this flow. The Listener and admin interface stay separate. Freefall off cancels automation. Manual controls remain available.

If video drops, Folio tries to restore the feed from the same desktop while Meet still has a live presentation. Stopping the share cancels recovery. The admin viewer reconnects independently and leaves its microphone off. If the desktop itself has closed, request a new share to start a fresh one.

A new task or share can start the graphical session. Stop sharing preserves files. A confirmed empty room for 90 seconds deletes the pod. The Listener leaves after five minutes alone by default. Configure `FOLIO_MEET_ALONE_MINUTES` or Helm `meetAloneMinutes` to a positive number up to 1,440 minutes. A returning participant or unreadable roster resets the timers. After departure use **Reconnect** or submit a new invitation. Folio never polls calendars or rejoins on its own.

### Model configuration

The default model is `openrouter:openai/gpt-4.1-mini`. Store the concealed `OPENROUTER_API_KEY` field in the personal Kubernetes vault’s `meeting-bot` item. The Folio application in home-systems provisions a separate `folio-freefall` Secret in `folio-desktops` through External Secrets. The chart values `freefallProvider`, `freefallSecret` and `freefallKey` specify the provider, Secret name and key. Never place credentials in Helm values. After a key change, refresh the meeting AI Deployment and start a new desktop. Both read their configuration at process startup. Admin shortcuts remain available without model credentials.

Requests through Meet and the admin task field require a model. With no key, the admin reports the missing configuration. The authenticated admin can still present, stop and leave directly. Tasks accept up to 1,000 characters. The graphical agent has up to twelve planning turns and 100 seconds per request. Save files before leaving.
