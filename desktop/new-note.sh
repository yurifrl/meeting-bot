#!/bin/sh
set -eu
umask 077
path=$(mktemp --suffix=.txt "$HOME/Folio-XXXXXXXX")
exec mousepad "$path"
