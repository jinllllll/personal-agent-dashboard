import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { BACKLOG_MAX, createStreams } from "../hub/sse.mjs";

/** A response that buffers what it's written until `flush()`, like a socket whose browser stopped reading. */
function fakeResponse() {
  const res = new EventEmitter();
  res.written = [];
  res.writableLength = 0;
  res.writableNeedDrain = false;
  res.destroyed = false;
  res.write = (chunk) => {
    res.written.push(chunk);
    res.writableLength += chunk.length;
    return !res.writableNeedDrain;
  };
  res.destroy = () => {
    res.destroyed = true;
  };
  res.flush = () => {
    res.writableLength = 0;
    res.writableNeedDrain = false;
    res.emit("drain");
  };
  return res;
}

test("a stream that stops reading gets the latest state once it drains, not every state it missed", () => {
  let latest = "s3";
  const streams = createStreams({ latest: () => latest });
  const stuck = fakeResponse();
  const reading = fakeResponse();
  streams.add(stuck, { kind: "you" });
  streams.add(reading, { kind: "agent" });
  streams.send("state", "s1");
  assert.deepEqual(stuck.written, ["event: state\ndata: s1\n\n"]);

  // Backed up: nothing more is written to it (states and ticks alike), and it's noted that it missed a state.
  stuck.writableNeedDrain = true;
  for (const [event, data] of [["state", "s2"], ["tick", "t1"], ["state", "s3"]]) streams.send(event, data);
  assert.equal(stuck.written.length, 1);
  assert.deepEqual(streams.backlog()[0], { bytes: "event: state\ndata: s1\n\n".length, missed: true });
  assert.deepEqual(reading.written.slice(1), ["event: state\ndata: s2\n\n", "event: tick\ndata: t1\n\n", "event: state\ndata: s3\n\n"]);

  // Drained: the latest state, once.
  stuck.flush();
  assert.deepEqual(stuck.written.slice(1), ["event: state\ndata: s3\n\n"]);
  stuck.flush();
  assert.equal(stuck.written.length, 2);
  latest = "s4";
  streams.send("state", "s4");
  assert.equal(stuck.written.at(-1), "event: state\ndata: s4\n\n");

  // One that still grows past the cap is let go (EventSource reconnects), and a closed one is forgotten.
  stuck.writableNeedDrain = true;
  stuck.writableLength = BACKLOG_MAX + 1;
  streams.send("tick", "t2");
  assert.deepEqual([stuck.destroyed, streams.size], [true, 1]);
  reading.emit("close");
  assert.equal(streams.size, 0);
});
