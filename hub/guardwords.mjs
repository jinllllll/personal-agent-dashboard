// The jury's keyword guard (0.15), on its own so the reducer can check what agents say as it arrives. Pure, no imports.

// Words that keep an item with the user whatever the jury calls it: what it does can't be taken back, or speaks for them.
// A common prefix doesn't hide one: redeploy, resend, automerge, autoapprove, unmerge.
const NEVER_WORDS = /\b(?:re|auto|un)?(?:merg(?:e|es|ed|ing)|approv(?:e|es|ed|ing|al)|deploy\w*|prod|production|send|sends|sending|sent|delet(?:e|es|ed|ing|ion)|archiv(?:e|es|ed|ing)|forc(?:e|es|ed|ing)|force-push\w*)\b/i;
// Anything that proves the user is there (a sign-in, a code, a key) is theirs alone.
const PRESENCE_WORDS = /\b(?:re|auto|un)?(?:sign(?:-| )?in|log(?:-| )?in|mfa|2fa|two-factor|one-time (?:code|password)|verification code|device code|passkey|captcha|authenticat\w*|security key|biometric|windows hello)\b/i;

/**
 * The words in a value, for the guard: its strings, keys and numbers, one per line. A form's schema or values read
 * this way, not as JSON, whose escapes ("\nmerge") would glue a word to a letter.
 */
export function guardText(value, max = 50_000) {
  const out = [];
  let size = 0;
  const walk = (v, depth) => {
    if (size > max || depth > 12 || v == null) return;
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      const s = String(v);
      out.push(s);
      size += s.length + 1;
      return;
    }
    if (Array.isArray(v)) {
      for (const x of v) walk(x, depth + 1);
      return;
    }
    if (typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        out.push(k);
        size += k.length + 1;
        walk(x, depth + 1);
      }
    }
  };
  walk(value, 0);
  return out.join("\n");
}

/**
 * Why some text keeps an item with the user (a word that proves they're there, or one that can't be taken back), or
 * null. Identifiers count as words too: delete_branch, autoMerge and prod2 read as "delete branch", "auto Merge" and
 * "prod 2".
 */
export function heldBy(text) {
  const t = String(text ?? "");
  const split = t.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_+/g, " ").replace(/([A-Za-z])(\d)/g, "$1 $2").replace(/(\d)([A-Za-z])/g, "$1 $2");
  const presence = PRESENCE_WORDS.exec(t) || PRESENCE_WORDS.exec(split);
  if (presence) return `it mentions "${presence[0]}", which only you can do`;
  const word = NEVER_WORDS.exec(t) || NEVER_WORDS.exec(split);
  return word ? `it mentions "${word[0]}"` : null;
}

/**
 * Why a text the sidecar or the hub cut short keeps an item with the user, or null. A cut text ends in "…", and the
 * guard can't read what was cut off.
 */
export function cutShort(...texts) {
  return texts.some((t) => typeof t === "string" && t.trimEnd().endsWith("…")) ? "it's longer than the hub keeps, so it can't be checked whole" : null;
}
