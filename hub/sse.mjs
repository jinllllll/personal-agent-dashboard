// The dashboard's server-sent event streams (/api/stream). Each "state" event is the whole page, so a browser that
// stops reading (a hidden or frozen tab) isn't written every state it misses: while its stream hasn't drained, the hub
// skips it and notes that it missed one, and once it drains it gets the latest state, once. Other events (the tick)
// are skipped meanwhile. That keeps what the hub holds for a stuck browser to about one state. Before 0.14.1 the hub
// wrote on regardless, and kept every missed state in memory until its heap ran out after a few hours.
// A stream that still grows past BACKLOG_MAX (it shouldn't) is closed; EventSource reconnects by itself.
export const BACKLOG_MAX = 8 * 1048576;

const frame = (event, data) => `event: ${event}\ndata: ${data}\n\n`;

/** `latest()` is the current state's JSON, sent to a stream that missed states once it drains. */
export function createStreams({ latest }) {
  const clients = new Map();

  function add(res, auth) {
    const c = { auth, missed: false };
    clients.set(res, c);
    res.on("drain", () => {
      if (!c.missed || !clients.has(res)) return;
      c.missed = false;
      res.write(frame("state", latest()));
    });
    res.on("close", () => clients.delete(res));
  }

  function send(event, data) {
    for (const [res, c] of clients) {
      if (res.writableNeedDrain) {
        if (event === "state") c.missed = true;
        if (res.writableLength > BACKLOG_MAX) {
          clients.delete(res);
          res.destroy();
        }
        continue;
      }
      res.write(frame(event, data));
    }
  }

  return {
    add,
    send,
    get size() {
      return clients.size;
    },
    /** Each stream with its auth, for closing the ones whose sign-in ended. */
    entries: () => [...clients].map(([res, c]) => [res, c.auth]),
    remove: (res) => clients.delete(res),
    /** What the hub holds for each stream, unsent: bytes, and whether it missed a state. */
    backlog: () => [...clients].map(([res, c]) => ({ bytes: res.writableLength, missed: c.missed })),
    clear: () => clients.clear(),
  };
}
