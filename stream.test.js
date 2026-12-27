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
  expect(action.mock.calls).toEqual([[line.text]]);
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
        { text: "Folio leave", start: 0.1 },
        { text: "Next sentence", start: 0.5 },
      ],
    }),
  );
  const query = mock(async () => ({ count: 1 })).mockResolvedValueOnce({
    count: 0,
  });
  const action = mock();
  const speech = transcription("meeting", mock(), action, query);
  try {
    speech.push({ who: "Google Meet", at: 1000, pcm: Buffer.alloc(8192) });
    await speech.end();
    expect(query.mock.calls[1].slice(2)).toEqual([
      "Google Meet",
      "Next sentence",
      "en",
      1500,
      "meeting",
    ]);
    expect(action.mock.calls).toEqual([["Next sentence"]]);
  } finally {
    recognize.mockRestore();
  }
});
