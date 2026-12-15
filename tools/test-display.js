'use strict';
// Windows that tests open go on the monitor the Claude app is on, not on the main monitor (the user's rule).
//   claudeDisplayPoint()  the centre of that monitor's work area, in physical screen pixels, as "x,y"
//                         ('' when no Claude window is found, e.g. a test run from a terminal: then nothing moves)
// Electron copies a test starts get it as SVV_TEST_WINDOW_AT, and electron/main.js opens its window there.
// SVV_TEST_WINDOW_AT set by hand ("x,y") wins over the lookup.
const { execFileSync } = require('child_process');

function claudeDisplayPoint() {
  if (/^-?\d+,-?\d+$/.test(process.env.SVV_TEST_WINDOW_AT || '')) return process.env.SVV_TEST_WINDOW_AT;
  // DPI-aware first, so the numbers are real pixels on every monitor (main.js turns them into Electron's units)
  const ps = "Add-Type -Name D -Namespace SvvTest -MemberDefinition '[DllImport(\"user32.dll\")] public static extern bool SetProcessDPIAware();'; " +
    '[void][SvvTest.D]::SetProcessDPIAware(); Add-Type -AssemblyName System.Windows.Forms; ' +
    "$p = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.ProcessName -eq 'claude' } | Select-Object -First 1; " +
    "if ($p) { $b = [System.Windows.Forms.Screen]::FromHandle($p.MainWindowHandle).WorkingArea; '{0},{1}' -f [int]($b.X + $b.Width / 2), [int]($b.Y + $b.Height / 2) }";
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 20000 }).trim();
    return /^-?\d+,-?\d+$/.test(out) ? out : '';
  } catch { return ''; }
}

module.exports = { claudeDisplayPoint };

if (require.main === module) console.log(claudeDisplayPoint() || '(no Claude window found)');
