---
title: "Folio meeting and desktop AI handoff"
date: 2026-12-28
description: "Keep transcription independent and give each meeting one AI at a time."
tags: [folio, google-meet, freefall, architecture]
---

# Folio meeting and desktop AI handoff

**Handoff contract.** Participants always address Folio in Meet. They never have to select an AI or open admin. The meeting AI handles text. Freefall can also see and operate the desktop. Both can use the same model provider.

The **Listener** stays in the call, captures audio and chat, and saves the transcript. Dispatch runs independently so a slow model, tool call or desktop startup cannot block the next audio batch. Retry speech failures and mark any transcript gap. Keep captions as a fallback.

## Who handles a request

| Desktop state | Active AI | Behavior |
| --- | --- | --- |
| Off | Meeting AI, outside the desktop | Handle meeting requests immediately. Only start a desktop for work that needs it. |
| Starting | Meeting AI | Acknowledge startup in Meet, retain pending work and keep accepting changes, stop and leave. |
| Ready | Freefall, inside the desktop | Receive new requests directly. Operate apps and call the same meeting tools. The meeting AI stands by. |
| Lost or stopped | Meeting AI | Resume after revoking the desktop's authority. Clear any pending share and report interrupted work. |
| Left | Neither | Cancel pending actions, finish the transcript and release the desktop. Require a new invitation or admin reconnect. |

Use the existing meeting session to route events by state. Only the active AI interprets language. Both can call `start_desktop`, `share_screen`, `stop_sharing` and `leave`. The Listener controls Meet and verifies tool results. Let stop and leave interrupt long desktop tasks. Keep manual controls available during model outages.

## What crosses the boundary

1. Give each addressed request an ID and its original capture time. Preserve the original wording, outstanding work, completed steps and current presentation state. Keep unrelated transcript history and credentials out of the handoff.
2. Wait for the desktop agent to acknowledge the handoff with its model and input ready and a real TailRemote frame available. A running pod alone is insufficient.
3. Switch the active AI in one operation. Increment a per-meeting version on every transfer. Reject results from old versions and skip completed steps. Report uncertain outcomes instead of repeating actions.
4. If startup fails or times out, keep the meeting AI active. Report the failure in Meet. A late desktop must never start sharing after a stop, timeout or departure.

## Example

“Folio, share your screen and draft a poem.” The meeting AI requests one desktop and reports that it is starting. On handoff, Freefall receives the pending goal, calls the share tool, waits for Meet to confirm the live track and writes the poem. If the user says “stop sharing” during startup, cancel the presentation and keep the independent writing task private. Exclude Folio's own status messages from incoming requests.

Starting a desktop alone never grants permission to present. Stopping a presentation keeps the desktop and Freefall active. Retain the 90-second empty-room desktop cleanup and the configurable five-minute leave timer.

The handoff covers desktop startup and failure. Loss of the Listener or the cluster can still interrupt the call. Report that separately and never claim a share succeeded without confirmation from Meet.

## Release checks

The server allows ten minutes for startup by default. The same desktop image supplies a private meeting AI Deployment and the per-meeting pods. A cold presentation requires Freefall to confirm the pending presentation after takeover. A failed stop blocks further GUI work until the track state is known.

Exercise a slow image pull, a duplicate event, stop during startup or transcription, a busy desktop, a crash during an action and late results after leave. Verify continuous saved audio, one active AI, no duplicate side effects, and no presentation without a current request. Test the real model and Meet separately from scripted GitHub checks.
