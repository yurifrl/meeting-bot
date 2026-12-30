import { expect, mock, test, spyOn } from "bun:test";
import { transcription } from "./stream.js";

test("caption actions run only after a new transcript row is saved", async () => {
  const inserted = Promise.withResolvers();
  const query = mock(async () => ({ count: 0 })).mockImplementationOnce(
    () => inserted.promise,
  );
  const action = mock();
  const error = mock();
  const speech = transcription("meeting", error, action, query);
  const line = { speaker: "Ana", text: "Folio, share screen", at: 1200 };
  speech.caption(line);
  speech.caption(line);
  const finished = speech.end();
  await Promise.resolve();
  expect(query).toHaveBeenCalledTimes(1);
  expect(action).not.toHaveBeenCalled();
  inserted.resolve({ count: 1 });
  await finished;
  expect(query.mock.calls[0].slice(2)).toEqual([
    "Ana",
    line.text,
    null,
    1200,
    "meeting",
  ]);
  expect(query.mock.calls[0][1]).toBe(query.mock.calls[1][1]);
  expect(action.mock.calls).toEqual([[line.text, line.at]]);
  expect(error).not.toHaveBeenCalled();
});

test("a failed caption write never dispatches or retries an action", async () => {
  const fail = mock(async () => {
    throw Error("Write failed");
  });
  const action = mock();
  const error = mock();
  const speech = transcription("meeting", error, action, fail);
  speech.caption({ speaker: "Jo", text: "Folio leave", at: 50 });
  await speech.end();
  await speech.end();
  expect(fail).toHaveBeenCalledTimes(1);
  expect(error).toHaveBeenCalledTimes(1);
  expect(action).not.toHaveBeenCalled();
});

test("Whisper retains its timestamps and skips actions for duplicate rows", async () => {
  const recognize = spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({
      language: "en",
      segments: [
        { text: "Folio leave", start: 0.1, end: 0.5 },
        { text: "Next sentence", start: 1.5, end: 2 },
      ],
    }),
  );
  const query = mock(async () => ({ count: 1 })).mockResolvedValueOnce({
    count: 0,
  });
  const action = mock();
  const speech = transcription("meeting", mock(), action, query);
  try {
    speech.push({ who: "Google Meet", at: 1000, pcm: Buffer.alloc(64000) });
    await speech.end();
    expect(query.mock.calls[1].slice(2)).toEqual([
      "Google Meet",
      "Next sentence",
      "en",
      2500,
      "meeting",
    ]);
    expect(action.mock.calls).toEqual([["Next sentence", 2500]]);
  } finally {
    recognize.mockRestore();
  }
});

test("a skipped continuation cannot turn the saved prefix into a command", async () => {
  const decode = spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({
      language: "en",
      segments: [
        { text: "Folio, leave", start: 0, end: 0.4 },
        { text: "the browser open", start: 0.45, end: 1 },
        { text: "Folio, take notes", start: 2, end: 3 },
      ],
    }),
  );
  const query = mock(async () => ({ count: 1 }))
    .mockResolvedValueOnce({ count: 1 })
    .mockResolvedValueOnce({ count: 0 });
  const send = mock();
  const speech = transcription("meeting", mock(), send, query);
  try {
    speech.push({ who: "Google Meet", at: 0, pcm: Buffer.alloc(96000) });
    await speech.end();
    expect(send.mock.calls).toEqual([["Folio, take notes", 2000]]);
  } finally {
    decode.mockRestore();
  }
});

test("retries in order without repeating writes or waiting for desktop work", async () => {
  const sleep = spyOn(Bun, "sleep").mockResolvedValue();
  const requests = [];
  const decode = spyOn(globalThis, "fetch").mockImplementation(
    async (_, opts) => {
      const batch = opts.body[44];
      requests.push(batch);
      if (requests.length === 1) throw Error("Disconnected");
      if (requests.length === 2) return new Response(null, { status: 503 });
      return Response.json({
        language: "en",
        segments: [{ text: "Batch " + batch, start: 0.1, end: 0.9 }],
      });
    },
  );
  const action = Promise.withResolvers();
  const send = mock(() => action.promise);
  const query = mock(async () => ({ count: 1 }));
  const error = mock();
  const speech = transcription("meeting", error, send, query);
  try {
    for (const batch of [1, 2]) {
      speech.push({
        who: "A",
        at: batch * 1000,
        pcm: Buffer.alloc(32000, batch),
      });
      speech.flush("A");
    }
    await speech.end();
    expect(requests).toEqual([1, 1, 1, 2]);
    expect(query).toHaveBeenCalledTimes(2);
    expect(send.mock.calls).toEqual([
      ["Batch 1", 1100],
      ["Batch 2", 2100],
    ]);
    expect(error).not.toHaveBeenCalled();
  } finally {
    action.resolve();
    decode.mockRestore();
    sleep.mockRestore();
  }
});

test("a capture gap preserves both fragments and resumes commands at a pause within recovered audio", async () => {
  const desktopSpeech = mock(async (wav) => ({
    language: "en",
    segments: {
      1: [{ text: "Folio, leave", start: 11, end: 12 }],
      2: [{ text: "the browser", start: 0, end: 1 }],
      3: [
        { text: "open", start: 0, end: 0.5 },
        { text: "Folio, take notes", start: 2, end: 3 },
      ],
    }[wav[44]],
  }));
  const who = "Google Meet";
  const query = mock(async () => ({ count: 1 }));
  const send = mock();
  const error = mock();
  const speech = transcription("meeting", error, send, query, { desktopSpeech });
  // A full window is already queued and a partial window still buffered.
  speech.push({ who, at: 0, pcm: Buffer.alloc(384000, 1) });
  speech.push({ who, at: 12000, pcm: Buffer.alloc(32000, 2) });
  speech.gap(who);
  speech.push({ who, at: 33000, pcm: Buffer.alloc(655360, 3) });
  await speech.end();
  expect(desktopSpeech.mock.calls.map(([wav]) => wav.length - 44)).toEqual([
    384000, 32000, 655360,
  ]);
  expect(query.mock.calls.map((call) => [call[3], call[5]])).toEqual([
    ["Folio, leave", 11000],
    ["the browser", 12000],
    ["open", 33000],
    ["Folio, take notes", 35000],
  ]);
  expect(send.mock.calls).toEqual([["Folio, take notes", 35000]]);
  expect(error).not.toHaveBeenCalled();
});

test("a quiet poll immediately after a gap allows the next spoken request", async () => {
  const desktopSpeech = async () => ({
    language: "en",
    segments: [{ text: "Folio, share screen", start: 0, end: 1 }],
  });
  const who = "Google Meet";
  const send = mock();
  const query = mock(async () => ({ count: 1 }));
  const speech = transcription("meeting", mock(), send, query, { desktopSpeech });
  speech.gap(who);
  speech.flush(who);
  speech.push({ who, at: 30000, pcm: Buffer.alloc(32000) });
  await speech.end();
  expect(send.mock.calls).toEqual([["Folio, share screen", 30000]]);
});

test("a speech outage marks gaps, suppresses incomplete speech and resumes after a pause", async () => {
  const sleep = spyOn(Bun, "sleep").mockResolvedValue();
  const requests = [];
  const decode = spyOn(globalThis, "fetch").mockImplementation(
    async (_, opts) => {
      const batch = opts.body[44];
      requests.push(batch);
      if (batch === 2) return new Response(null, { status: 429 });
      if (batch === 4) return new Response(null, { status: 422 });
      return Response.json({
        language: "en",
        segments:
          batch === 1
            ? [{ text: "Folio, leave", start: 11, end: 12 }]
            : [
                { text: "open", start: 0, end: 0.5 },
                { text: "Folio, take notes", start: 2, end: 3 },
              ],
      });
    },
  );
  const query = mock(async () => ({ count: 1 }));
  const send = mock();
  const error = mock();
  const speech = transcription("meeting", error, send, query);
  try {
    for (const batch of [1, 2, 3, 4])
      speech.push({
        who: "A",
        at: (batch - 1) * 12000,
        pcm: Buffer.alloc(384000, batch),
      });
    await speech.end();
    expect(requests).toEqual([1, 2, 2, 2, 3, 4]);
    expect(query).toHaveBeenCalledTimes(3);
    expect(error).toHaveBeenCalledTimes(2);
    expect(send.mock.calls).toEqual([["Folio, take notes", 26000]]);
  } finally {
    decode.mockRestore();
    sleep.mockRestore();
  }
});

test("speech split across Whisper segments and full windows arrives once at silence", async () => {
  const decode = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(
      Response.json({
        language: "en",
        segments: [
          { text: "Folio,", start: 11.1, end: 11.5 },
          { text: "leave", start: 11.6, end: 12 },
        ],
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        language: "en",
        segments: [{ text: "the browser open", start: 0, end: 0.85 }],
      }),
    );
  const saved = Promise.withResolvers();
  const query = mock(async () => {
    if (query.mock.calls.length === 2) saved.resolve();
    return { count: 1 };
  });
  const send = mock();
  const speech = transcription("meeting", mock(), send, query);
  try {
    const who = "Google Meet";
    speech.push({ who, at: 0, pcm: Buffer.alloc(384000) });
    await saved.promise;
    await Bun.sleep(0);
    expect(send).not.toHaveBeenCalled();
    speech.push({ who, at: 12000, pcm: Buffer.alloc(32000) });
    await speech.flush(who);
    speech.flush(who);
    await speech.end();
    expect(query.mock.calls.map((call) => call[5])).toEqual([
      11100, 11600, 12000,
    ]);
    expect(send.mock.calls).toEqual([["Folio, leave the browser open", 11100]]);
  } finally {
    decode.mockRestore();
  }
});

test("Meet sends a spoken request past five seconds to Whisper intact at the first pause", async () => {
  const text = "Hey Folio, add a line to the document and save it.";
  const decode = spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({
      language: "en",
      segments: [{ text, start: 0, end: 5.27 }],
    }),
  );
  const send = mock();
  const speech = transcription("meeting", mock(), send, async () => ({
    count: 1,
  }));
  try {
    const who = "Google Meet";
    speech.push({ who, at: 0, pcm: Buffer.alloc(160000) });
    speech.push({ who, at: 5000, pcm: Buffer.alloc(8640) });
    await speech.flush(who);
    expect(decode).toHaveBeenCalledTimes(1);
    expect(decode.mock.calls[0][1].body.readUInt32LE(40)).toBe(168640);
    expect(send.mock.calls).toEqual([[text, 0]]);
    await speech.end();
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    decode.mockRestore();
  }
});

test("a gap inside one window and silence at its exact end separate utterances", async () => {
  const decode = spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({
      language: "en",
      segments: [
        { text: "Hello", start: 0, end: 2 },
        { text: "Folio, take notes", start: 10.5, end: 12 },
      ],
    }),
  );
  const send = mock();
  const speech = transcription("meeting", mock(), send, async () => ({
    count: 1,
  }));
  try {
    speech.push({ who: "A", at: 0, pcm: Buffer.alloc(384000) });
    await speech.flush("A");
    expect(send.mock.calls).toEqual([
      ["Hello", 0],
      ["Folio, take notes", 10500],
    ]);
  } finally {
    decode.mockRestore();
  }
});

test("a failed audio write discards the partial utterance and preserves the next one", async () => {
  const decode = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(
      Response.json({
        language: "en",
        segments: [
          { text: "Folio, leave", start: 0, end: 0.4 },
          { text: "it open", start: 0.5, end: 0.8 },
        ],
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        language: "en",
        segments: [{ text: "Next", start: 0, end: 1 }],
      }),
    );
  const query = mock(async () => ({ count: 1 }))
    .mockResolvedValueOnce({ count: 1 })
    .mockRejectedValueOnce(Error("DB unavailable"));
  const send = mock();
  const error = mock();
  const speech = transcription("meeting", error, send, query);
  try {
    speech.push({ who: "A", at: 0, pcm: Buffer.alloc(32000) });
    speech.flush("A");
    speech.push({ who: "A", at: 3000, pcm: Buffer.alloc(32000) });
    await speech.end();
    expect(error).toHaveBeenCalledTimes(1);
    expect(send.mock.calls).toEqual([["Next", 3000]]);
  } finally {
    decode.mockRestore();
  }
});
