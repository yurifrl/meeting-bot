// SPDX-License-Identifier: AGPL-3.0-only
// Folio addition to TailRemote 2.5.1. Each viewer owns a pipe and a capture
// session. All display access, encoding and input stay inside TailRemote.
#include "tr_capture.h"
#include "tr_encoder.h"
#include "tr_input.h"

#include <arpa/inet.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

enum { FPS = 20, MAX_PACKET = 4 * 1024 * 1024 };

static void packet(const tr_encoded_pkt_t *pkt, void *unused) {
    (void)unused;
    if (!pkt->size || pkt->size >= MAX_PACKET) _Exit(1);
    uint32_t length = htonl((uint32_t)pkt->size + 1);
    if (fwrite(&length, sizeof length, 1, stdout) != 1 ||
        fputc(pkt->is_keyframe ? 1 : 0, stdout) == EOF ||
        fwrite(pkt->data, 1, pkt->size, stdout) != pkt->size || fflush(stdout))
        _Exit(1);
}

static void frame(const tr_frame_t *src, void *userdata) {
    tr_encoder_t **encoder = userdata;
    bool first = !*encoder;
    if (first) {
        tr_encoder_cfg_t cfg = {
            .codec = TR_CODEC_H264, .width = src->width, .height = src->height,
            .fps = FPS, .bitrate_bps = 2400000, .h264_profile_idc = 66,
        };
        *encoder = tr_encoder_create(&cfg, packet, NULL);
        if (!*encoder) _Exit(1);
        fprintf(stderr, "TailRemote %ux%u %s\n", src->width, src->height,
                tr_encoder_backend_name(*encoder));
    }
    if (tr_encoder_encode(*encoder, src, first) < 0) _Exit(1);
}

// Only bounded pointer, wheel, key and text input. No clipboard or commands.
static void input(tr_input_t *in, const char *line) {
    int a, b;
    char code[40];
    if (sscanf(line, "move %6d %6d", &a, &b) == 2 && (unsigned)a <= 65535 && (unsigned)b <= 65535)
        tr_input_mouse_move(in, a / 65535.0, b / 65535.0);
    else if (sscanf(line, "button %1d %1d", &a, &b) == 2 && a <= 4 && b <= 1)
        tr_input_mouse_button(in, (unsigned)a, b);
    else if (sscanf(line, "wheel %5d %5d", &a, &b) == 2 && abs(a) <= 4000 && abs(b) <= 4000)
        tr_input_mouse_wheel(in, a, b);
    else if (sscanf(line, "key %1d %2d %39[a-zA-Z0-9]", &a, &b, code) == 3 &&
             a <= 1 && (unsigned)b <= 15)
        tr_input_key(in, code, a, (uint8_t)b);
    else if (!strncmp(line, "text ", 5))
        tr_input_text(in, line + 5);
    else if (!strcmp(line, "release"))
        tr_input_release_all(in);
}

// Freefall can send a shortcut without opening a third video stream.
int folio_stream(int video) {
    tr_encoder_t *encoder = NULL;
    tr_input_t *in = tr_input_create_for_display("HEADLESS-1");
    if (!in) return 1;
    tr_capture_t *cap = NULL;
    if (video) {
        cap = tr_capture_create("HEADLESS-1", FPS, frame, &encoder);
        if (!cap) return 1;
        tr_capture_disable_dmabuf(cap);
        tr_capture_set_show_cursor(cap, true);
        if (tr_capture_start(cap) != 0) {
            fprintf(stderr, "%s\n", tr_capture_startup_error(cap));
            return 1;
        }
    }
    // A one-shot keyboard needs time to appear on the compositor's seat.
    // A stream already waits for display initialization before input.
    if (!video) usleep(180000);
    char line[512];
    while (fgets(line, sizeof line, stdin)) {
        line[strcspn(line, "\r\n")] = '\0';
        input(in, line);
    }
    if (!video) usleep(180000);
    tr_input_release_all(in);
    tr_input_destroy(in);
    if (cap) tr_capture_destroy(cap);
    if (encoder) tr_encoder_destroy(encoder);
    return 0;
}
