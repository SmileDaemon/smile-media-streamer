'use strict';
// Always-on server mode (Settings → Other devices, admins, on this PC only): a Windows scheduled task starts the app
// as a server only (no window, no tray, `--server-only`) when Windows starts and when someone signs out, so the
// library keeps serving other devices while nobody is signed in to Windows.
//
// - The task runs as this Windows account, "whether the user is signed in or not". Windows needs the account's
//   password for that (it keeps it itself; DPAPI, which protects the app's data, also needs it). The password is
//   typed only into Windows' own credential dialog, in an elevated PowerShell that registers the task. The app
//   never sees it, never asks for it, never stores it.
// - Registering and removing need admin rights, so Windows shows its own UAC prompt.
// - Only one copy serves a data folder: electron/main.js hands over through electron/instance.js. A desktop copy
//   that starts while the server-only copy runs asks it to step aside (it saves and quits), and takes over; the
//   sign-out trigger starts the server-only copy again once the desktop copy has gone.
const { execFile, spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const TASK = 'Smile Media Streamer server';
const xmlText = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const psQuote = s => `'${String(s).replace(/'/g, "''")}'`;
const account = () => `${process.env.USERDOMAIN || process.env.COMPUTERNAME || '.'}\\${process.env.USERNAME || ''}`;
// what the task runs: the installed exe, or (from source) electron.exe with the project folder
function command({ exe, appPath, packaged }) {
  return { exe, args: (packaged ? [] : [appPath]).map(a => `"${a}"`).concat('--server-only').join(' '), dir: path.dirname(exe) };
}

// The task, as Task Scheduler XML. Triggers: Windows start (30 s later) and any sign-out (Winlogon event 7002).
// No time limit (the default stops a task after 3 days), runs on battery, a second start while it runs is ignored.
function taskXml({ exe, args, dir, user }) {
  const query = '<QueryList><Query Id="0" Path="Microsoft-Windows-Winlogon/Operational"><Select Path="Microsoft-Windows-Winlogon/Operational">*[System[(EventID=7002)]]</Select></Query></QueryList>';
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Keeps Smile Media Streamer serving other devices while nobody is signed in to Windows. Turn it off in the app: Settings, Other devices.</Description></RegistrationInfo>
  <Triggers>
    <BootTrigger><Enabled>true</Enabled><Delay>PT30S</Delay></BootTrigger>
    <EventTrigger><Enabled>true</Enabled><Delay>PT15S</Delay><Subscription>${xmlText(query)}</Subscription></EventTrigger>
  </Triggers>
  <Principals><Principal id="Author"><UserId>${xmlText(user)}</UserId><LogonType>Password</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <IdleSettings><StopOnIdleEnd>false</StopOnIdleEnd><RestartOnIdle>false</RestartOnIdle></IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
    <RestartOnFailure><Interval>PT1M</Interval><Count>3</Count></RestartOnFailure>
  </Settings>
  <Actions Context="Author"><Exec><Command>${xmlText(exe)}</Command><Arguments>${xmlText(args)}</Arguments><WorkingDirectory>${xmlText(dir)}</WorkingDirectory></Exec></Actions>
</Task>`;
}

// PowerShell run elevated. Exit codes: 0 done, 2 the credential dialog was cancelled, 1 failed (message in errFile).
function registerScript({ xml, user, errFile }) {
  return `$ErrorActionPreference = 'Stop'
try {
  $xml = @'
${xml}
'@
  $c = Get-Credential -UserName ${psQuote(user)} -Message 'Smile Media Streamer: Windows needs your Windows password to keep the app serving while nobody is signed in. Windows keeps it; the app never sees it.'
  if (-not $c) { exit 2 }
  Register-ScheduledTask -TaskName ${psQuote(TASK)} -Xml $xml -User $c.UserName -Password $c.GetNetworkCredential().Password -Force | Out-Null
  exit 0
} catch { [IO.File]::WriteAllText(${psQuote(errFile)}, [string]$_.Exception.Message); exit 1 }`;
}
function removeScript({ errFile }) {
  return `$ErrorActionPreference = 'Stop'
try {
  if (Get-ScheduledTask -TaskName ${psQuote(TASK)} -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName ${psQuote(TASK)} -Confirm:$false }
  exit 0
} catch { [IO.File]::WriteAllText(${psQuote(errFile)}, [string]$_.Exception.Message); exit 1 }`;
}
const encode = script => Buffer.from(script, 'utf16le').toString('base64');
// the outer, ordinary PowerShell starts the inner one elevated (UAC) and passes its exit code on; 3 = UAC declined
function elevatedLauncher(script) {
  return `try { $p = Start-Process -FilePath 'powershell.exe' -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList '-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand','${encode(script)}'; exit $p.ExitCode } catch { exit 3 }`;
}
const ps = () => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
function runElevated(script) {
  return new Promise(resolve => {
    execFile(ps(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encode(elevatedLauncher(script))],
      { windowsHide: true, timeout: 10 * 60 * 1000 }, err => resolve(err ? (typeof err.code === 'number' ? err.code : 1) : 0));
  });
}
// is the task there? true / false, or null when Windows won't say (then the remembered answer is used)
function query() {
  return new Promise(resolve => {
    execFile(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'schtasks.exe'), ['/Query', '/TN', TASK, '/FO', 'CSV', '/NH'],
      { windowsHide: true, timeout: 15000 }, (err, out, errOut) => {
        if (!err) return resolve(String(out).includes(TASK));
        resolve(/cannot find|not exist/i.test(String(errOut)) ? false : null);
      });
  });
}

// Start the registered task now (the desktop app quitting while someone stays signed in). The task belongs to this
// account, so no UAC. Resolves true when Windows started it; otherwise the next trigger (sign-out, restart) does.
// SVV_TEST_TASK_RUN (tools/test-server-mode.js only): start the server-only copy directly instead of the real task.
function startNow({ exe, appPath, packaged }) {
  if (process.env.SVV_TEST_TASK_RUN) {
    try { spawn(exe, [...(packaged ? [] : [appPath]), '--server-only'], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); return Promise.resolve(true); } catch { return Promise.resolve(false); }
  }
  return new Promise(resolve => execFile(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'schtasks.exe'), ['/Run', '/TN', TASK],
    { windowsHide: true, timeout: 10000 }, err => resolve(!err)));
}

// For electron/main.js. remember(on) / remembered() keep the last known answer in the data folder (window.json);
// paused() / setPaused() are "stopped from another device" (the background copy's off switch, see main.js).
function createServerMode({ exe, appPath, packaged, dataDir, remember, remembered, paused = () => false, setPaused = () => {} }) {
  const errFile = path.join(dataDir, 'server-mode-error.txt');
  const lastError = () => { try { const m = fs.readFileSync(errFile, 'utf8').slice(0, 300); fs.unlinkSync(errFile); return m; } catch { return ''; } };
  async function status() {
    if (process.platform !== 'win32') return { available: false };
    const q = await query(), task = q == null ? !!remembered() : q;
    return { available: true, on: task && !paused(), paused: task && !!paused(), user: process.env.USERNAME || '' };
  }
  async function set(on) {
    if (process.platform !== 'win32') return { ok: false, message: 'Only on Windows.' };
    try { fs.unlinkSync(errFile); } catch {}
    // already set up, only stopped from another device: switching it back on needs no Windows prompt
    if (on && paused() && (await query()) !== false) { setPaused(false); remember(true); return { ok: true, ...(await status()) }; }
    const code = on
      ? await runElevated(registerScript({ xml: taskXml({ ...command({ exe, appPath, packaged }), user: account() }), user: account(), errFile }))
      : await runElevated(removeScript({ errFile }));
    const err = lastError();
    if (code === 3) return { ok: false, message: 'Windows didn’t give permission (the admin prompt was declined).' };
    if (code === 2) return { ok: false, message: 'Cancelled: no password was given to Windows.' };
    if (code !== 0) return { ok: false, message: `Windows couldn’t ${on ? 'set it up' : 'remove it'}${err ? ': ' + err : '.'}` };
    remember(on); setPaused(false);
    return { ok: true, ...(await status()) };
  }
  return { status, set };
}

module.exports = { createServerMode, startNow, taskXml, registerScript, removeScript, elevatedLauncher, command, TASK };
