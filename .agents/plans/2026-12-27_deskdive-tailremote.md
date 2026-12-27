---
title: "Folio with DeskDive on Sway"
date: 2026-12-27
description: "Keep TailRemote for the screen, add an independent presenter and test DeskDive observation."
tags: [folio, architecture, tailremote, deskdive, kubernetes]
---

# Folio with DeskDive on Sway

[Current code](../../docs/html/deskdive.html#current) · [Proposed design](../../docs/html/deskdive.html#proposed) · [Lifecycle](../../docs/html/deskdive-session.svg)

Today a linked meeting starts one headless Meet session and one private Sway pod. Folio proxies TailRemote’s H.264 stream to the admin’s WebCodecs viewer. DeskDive runs only in the lab.

1. **Prove sharing first.** Reuse `web/desktop.js` in an isolated presenter tab. Enforce view-only access in `desktops.js` and `desktop/gateway.js`. Verify that a second Meet participant sees moving pixels while the admin types and that the presenter cannot inject input.
2. **Test DeskDive on Sway.** Add DeskDive and `grim` to an experimental `desktop/Dockerfile` target. Verify an MCP snapshot at 1.5× against the live viewer. [DeskDive v0.4.2](https://github.com/lymvista/DeskDive/blob/v0.4.2/docs/wayland.md) supports capture only on Sway. Keep clicks and typing with the admin.
3. **Add the private bridge if observation helps.** Route scoped requests through Folio and the pod gateway on port 8080 to Rust `desktopd` over local gRPC. Verify that expired and cross-meeting requests fail and that streaming survives a bridge crash.
4. **Split the call workers.** Give `botd listen` and `botd present` separate deployments and tenant-scoped leases in `schema.sql`. Reuse the Meet and speech paths. Run two meetings concurrently, restart one presenter and verify a separate, uninterrupted transcript for each meeting.
5. **Edit saved content through Folio.** Reuse `server.js` and `db.js` revision checks for scoped bot edits. Verify stale writes return 409 and a new canvas card survives reopening.
6. **Test cleanup.** Update `meet/capture.js` and `desktops.js` to exclude bot identities from attendance. Verify that both bots alone trigger the 90-second timeout, the pod disappears and Postgres retains the transcript, notes and canvas.
