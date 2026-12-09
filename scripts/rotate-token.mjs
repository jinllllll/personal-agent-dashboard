// Rotates the agent token: writes a new one to ~/.agent-hub/token. The hub, the sidecars and Atlas all read that file,
// so they move to the new token by themselves; the previous one keeps working for an hour. Signed-in browsers stay
// signed in: their sessions don't depend on the token.
//   npm run rotate-token
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { hubHome } from "../hub/config.mjs";
import { tokenFingerprint } from "../hub/hublog.mjs";

const file = path.join(hubHome(), "token");
let before = null;
try {
  before = fs.readFileSync(file, "utf8").trim() || null;
} catch {}
const next = crypto.randomBytes(32).toString("base64url");
fs.mkdirSync(path.dirname(file), { recursive: true });
const tmp = `${file}.${process.pid}.tmp`;
fs.writeFileSync(tmp, `${next}\n`, { mode: 0o600 });
fs.renameSync(tmp, file);
console.log(`Agent token rotated: ${before ? `${tokenFingerprint(before)} -> ` : ""}${tokenFingerprint(next)}. The previous one works for another hour.`);
