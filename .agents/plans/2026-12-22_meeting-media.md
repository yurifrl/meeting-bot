---
title: Meeting transport and speaker attribution
date: 2026-12-22
description: Reuse candidates and integration tests for Huddles and Zoom
tags: [architecture, audio, kubernetes]
---

# One meeting, independent consumers

The app creates one Postgres occurrence from an invitation, URL or Slack command. Two Kubernetes deployments independently observe the same start and end. Each claims its own work per occurrence and reconnects independently. Share provider adapter code. Isolate browser and audio devices by meeting and role.

| Consumer | Input | Output |
|---|---|---|
| Transcriber | Individual audio streams when available, otherwise mixed audio | Final timestamped text via replaceable speech deployment |
| Desktop | All incoming voices mixed together | DeskDive virtual microphone, agent audio back to the room, presentation and authenticated browser link |
| Workspace agent | Saved transcript segments | Versioned notes and canvas edits through app tools |

Disable media recording and verify no retained media files. Keep the authenticated remote control URL separate from the view-only presentation stream. Keep the outgoing microphone separate from meeting playback to prevent feedback.

## Reuse choices

- Reuse local ganesha-v2 Huddle detection in src/app.ts, Playwright joining in src/browser.ts and FFmpeg PulseAudio input in src/audio.ts. Replace incident monitoring with explicit invitation or command. Stream samples instead of recording files. [Slack events](https://docs.slack.dev/reference/events/user_huddle_changed/) indicate status. [Calls API](https://docs.slack.dev/apis/web-api/using-the-calls-api/) registers external calls. Neither supplies Huddle audio. [HuddleFM](https://github.com/ingoau/huddlefm) is an AGPL-3.0 reference for invitations and presentation. Verify two simultaneous participant identities.

## Attribution and tests

Keep provider session, speaker ID, display name at capture, attribution method, start and end offsets, text, language and stable segment ID. Two people at one microphone still share a track. Mixed audio diarization gives anonymous labels. Only add names with reliable matching evidence. [Granola](https://docs.granola.ai/help-center/taking-notes/speaker-attribution) uses active-speaker UI signals on supported platforms.

Test alternating and overlapping Portuguese and English speakers, a rename and a reconnect. Compare to known utterances. Restart each bot while its peer continues. Verify no feedback, no exposed controls and no duplicated edits after replay. Test native Huddle invitations separately from slash commands. These tests remain pending.
