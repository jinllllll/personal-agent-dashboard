// Windows notifications for the planner's nudges, with no extra dependencies: Windows PowerShell 5.1 shows a WinRT
// toast. Everything that comes from data travels base64-encoded (the script itself through -EncodedCommand, the toast
// XML inside it), so nothing can break out of a string. Never put the hub token in a toast: a click opens the
// dashboard's URL in the default browser, which signs in on its own.
import { spawn } from "node:child_process";
import path from "node:path";

// PowerShell's own app ID: it's registered on every Windows install, so toasts show without a shortcut of our own.
export const TOAST_APP_ID = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe";
export const TOAST_GROUP = "agent-hub";

const esc = (s) =>
  String(s ?? "").replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]);
// Control characters aren't allowed in XML 1.0.
const clean = (s, max) => String(s ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").replace(/\s+/g, " ").trim().slice(0, max);
const safeLink = (link) => (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(link || "") ? link : null);

export function toastXml({ title, body, link }) {
  const url = safeLink(link);
  const open = url ? ` activationType="protocol" launch="${esc(url)}"` : "";
  const actions = url ? `<actions><action content="Open Agent Hub" activationType="protocol" arguments="${esc(url)}"/></actions>` : "";
  return `<toast${open}><visual><binding template="ToastGeneric"><text>${esc(clean(title, 120))}</text><text>${esc(clean(body, 300))}</text><text placement="attribution">Agent Hub</text></binding></visual>${actions}</toast>`;
}

export function toastScript({ title, body, link, tag }) {
  const xml = Buffer.from(toastXml({ title, body, link }), "utf8").toString("base64");
  const safeTag = clean(tag, 64).replace(/[^\w:.-]/g, "_") || "nudge";
  return [
    "$ErrorActionPreference = 'Stop'",
    "[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]",
    "[void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]",
    "$doc = New-Object Windows.Data.Xml.Dom.XmlDocument",
    `$doc.LoadXml([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${xml}')))`,
    "$toast = New-Object Windows.UI.Notifications.ToastNotification $doc",
    `$toast.Tag = '${safeTag}'`,
    `$toast.Group = '${TOAST_GROUP}'`,
    `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${TOAST_APP_ID}').Show($toast)`,
  ].join("\n");
}

/** Shows a Windows toast. Resolves when it's handed to Windows; rejects with the reason if it couldn't be. */
export function windowsToast(note, { timeoutMs = 15_000 } = {}) {
  return new Promise((resolve, reject) => {
    if (process.platform !== "win32") return reject(new Error("Windows notifications need Windows"));
    const exe = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const encoded = Buffer.from(toastScript(note), "utf16le").toString("base64");
    let child;
    try {
      child = spawn(exe, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-EncodedCommand", encoded], {
        windowsHide: true,
        stdio: ["ignore", "ignore", "pipe"],
      });
    } catch (err) {
      return reject(err);
    }
    let stderr = "";
    child.stderr.on("data", (d) => {
      if (stderr.length < 2000) stderr += d;
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("the notification timed out"));
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(stderr.replace(/\s+/g, " ").trim().slice(0, 300) || `powershell exited with ${code}`));
    });
  });
}
