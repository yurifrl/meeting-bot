#!/bin/sh
# If the stream service stops, terminate this desktop so it can be reaped.
bun /opt/folio/gateway.js
swaymsg exit
