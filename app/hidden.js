// Runs a program with no window, and doesn't wait for it: what Agent Hub's Start menu entry and its Task Scheduler
// tasks run, so that starting the hub (a console program) never opens a terminal window.
//   wscript.exe //B //Nologo //E:jscript hidden.js <program> [arguments...]
// With no arguments it does nothing, which `npm run setup` uses to check that Windows Script Host works here. Each
// argument is quoted the way the program's C runtime reads it back (backslashes doubled before a quote).
function quote(s) {
  if (s !== "" && !/[\s"]/.test(s)) return s;
  var out = '"', slashes = 0, i, j, ch;
  for (i = 0; i < s.length; i++) {
    ch = s.charAt(i);
    if (ch === "\\") {
      slashes++;
      continue;
    }
    for (j = 0; j < (ch === '"' ? slashes * 2 + 1 : slashes); j++) out += "\\";
    out += ch;
    slashes = 0;
  }
  for (j = 0; j < slashes * 2; j++) out += "\\";
  return out + '"';
}
var args = WScript.Arguments;
if (args.length > 0) {
  var parts = [];
  for (var i = 0; i < args.length; i++) parts.push(quote(args(i)));
  new ActiveXObject("WScript.Shell").Run(parts.join(" "), 0, false);
}
