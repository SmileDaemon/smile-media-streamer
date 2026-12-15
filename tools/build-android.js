'use strict';
// Builds the Android companion app (android/) into apk/SmileVideoViewer.apk, which the server offers at /android/.
// No Gradle: it runs the Android SDK's own tools directly (aapt2 → javac → d8 → zipalign → apksigner).
//
//   node tools/build-android.js          (or: npm run android)
//
// Needs a JDK (17+) and the Android SDK with a platform (android-34 or newer) and build-tools. The SDK is found in
// ANDROID_HOME, ANDROID_SDK_ROOT, or %LOCALAPPDATA%\Android\Sdk. The app is signed with android/signing/release.keystore,
// made on the first build. Keep that file: phones only accept updates signed with the same key.
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'android');
const OUT = path.join(SRC, 'build');
const DEST = path.join(ROOT, 'apk');
const MIN_SDK = 24, TARGET_SDK = 34;

const fail = msg => { console.error('\n' + msg); process.exit(1); };
const log = msg => console.log('• ' + msg);
function run(cmd, args, opts = {}) {
  try { return execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', ...opts }); }
  catch (e) { fail(`${path.basename(cmd)} failed:\n${((e.stdout || '') + (e.stderr || '')) || e.message}`); }
}
const exe = name => process.platform === 'win32' ? name + '.exe' : name;
function files(dir, ext, out = []) {
  for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, f.name);
    if (f.isDirectory()) files(p, ext, out); else if (p.endsWith(ext)) out.push(p);
  }
  return out;
}

// ---- find the tools ----
const sdk = [path.join(SRC, 'sdk'), process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk'),
  path.join(os.homedir(), 'Android', 'Sdk'), path.join(os.homedir(), 'Library', 'Android', 'sdk')].find(d => d && fs.existsSync(path.join(d, 'platforms')));
if (!sdk) fail('Android SDK not found. Install it (see android/README.md) or set ANDROID_HOME.');
const newest = (dir, re) => (fs.existsSync(dir) ? fs.readdirSync(dir) : []).filter(n => re.test(n))
  .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0];
const platform = newest(path.join(sdk, 'platforms'), /^android-\d+$/);
if (!platform || +platform.split('-')[1] < TARGET_SDK) fail(`The Android SDK needs platforms;android-${TARGET_SDK} or newer.`);
const androidJar = path.join(sdk, 'platforms', platform, 'android.jar');
const btVer = newest(path.join(sdk, 'build-tools'), /^\d+\.\d+\.\d+/);
if (!btVer) fail('The Android SDK has no build-tools.');
const bt = path.join(sdk, 'build-tools', btVer);

const jdk = [process.env.JAVA_HOME, 'C:\\Program Files\\Java\\jdk-17', 'C:\\Program Files\\Java\\latest']
  .find(d => d && fs.existsSync(path.join(d, 'bin', exe('javac'))));
const jbin = n => jdk ? path.join(jdk, 'bin', exe(n)) : n;

// ---- version, from package.json, plus a build number so a rebuild of the same version still reaches phones as an
// update: 0.5.0, 3rd build → versionCode 2050003 (versionName 0.5.0); 1.0.0, 1st build → 3000001 ----
// The 2,000,000 is there because the numbers went back from 1.x to 0.x on 2026-12-14 (not fully released yet) after
// phones already had 1.4.0 (up to 1040019). Android refuses an update with a lower versionCode, so never lower it.
const VERSION_CODE_BASE = 2000000;
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const [maj, min, pat] = pkg.version.split('.').map(n => parseInt(n, 10) || 0);
let build = 1;
try { const prev = JSON.parse(fs.readFileSync(path.join(DEST, 'version.json'), 'utf8')); if (prev.version === pkg.version) build = Math.min(99, (prev.build || 1) + 1); } catch {}
const versionCode = VERSION_CODE_BASE + (maj * 10000 + min * 100 + pat) * 100 + build;
log(`Smile Media Streamer for Android ${pkg.version} (${versionCode}): ${platform}, build-tools ${btVer}`);

// ---- signing key (made once, then kept) ----
const signDir = path.join(SRC, 'signing');
const ks = path.join(signDir, 'release.keystore'), ksInfo = path.join(signDir, 'signing.json');
if (!fs.existsSync(ks)) {
  fs.mkdirSync(signDir, { recursive: true });
  const pass = crypto.randomBytes(18).toString('base64url');
  run(jbin('keytool'), ['-genkeypair', '-keystore', ks, '-storetype', 'PKCS12', '-alias', 'svv', '-keyalg', 'RSA', '-keysize', '2048',
    '-validity', '10000', '-storepass', pass, '-keypass', pass, '-dname', 'CN=Smile Video Viewer, O=Smile Video Viewer']);
  fs.writeFileSync(ksInfo, JSON.stringify({ alias: 'svv', password: pass }, null, 2));
  log('Made a new signing key in android/signing/ (back it up: updates must be signed with it)');
}
const sign = JSON.parse(fs.readFileSync(ksInfo, 'utf8'));

// ---- clean build folder; stage resources (the launcher icon is the app's own icon) ----
fs.rmSync(OUT, { recursive: true, force: true });
const res = path.join(OUT, 'res');
fs.cpSync(path.join(SRC, 'res'), res, { recursive: true });
const icon = [path.join(ROOT, 'public', 'icon-512.png'), path.join(ROOT, 'public', 'icon-192.png'), path.join(ROOT, 'electron', 'icon.png')]
  .find(f => fs.existsSync(f));
fs.mkdirSync(path.join(res, 'mipmap-xxxhdpi'), { recursive: true });
fs.copyFileSync(icon, path.join(res, 'mipmap-xxxhdpi', 'ic_launcher.png'));

// ---- 1. resources ----
log('Compiling resources');
const aapt2 = path.join(bt, exe('aapt2'));
const flat = path.join(OUT, 'res.zip'), gen = path.join(OUT, 'gen'), base = path.join(OUT, 'base.apk');
run(aapt2, ['compile', '--dir', res, '-o', flat]);
fs.mkdirSync(gen, { recursive: true });
run(aapt2, ['link', '-o', base, '-I', androidJar, '--manifest', path.join(SRC, 'AndroidManifest.xml'), '--java', gen,
  '--min-sdk-version', String(MIN_SDK), '--target-sdk-version', String(TARGET_SDK),
  '--version-code', String(versionCode), '--version-name', pkg.version, flat]);

// ---- 2. Java → classes → dex ----
log('Compiling Java');
const classes = path.join(OUT, 'classes');
fs.mkdirSync(classes, { recursive: true });
run(jbin('javac'), ['-source', '8', '-target', '8', '-bootclasspath', androidJar, '-classpath', path.join(bt, 'core-lambda-stubs.jar'), '-encoding', 'UTF-8', '-Xlint:-options', '-nowarn',
  '-d', classes, ...files(path.join(SRC, 'src'), '.java'), ...files(gen, '.java')]);
log('Converting to dex');
const dexDir = path.join(OUT, 'dex');
fs.mkdirSync(dexDir, { recursive: true });
run(jbin('java'), ['-cp', path.join(bt, 'lib', 'd8.jar'), 'com.android.tools.r8.D8', '--release', '--min-api', String(MIN_SDK),
  '--lib', androidJar, '--output', dexDir, ...files(classes, '.class')]);

// ---- 3. package, align, sign ----
log('Packaging and signing');
run(jbin('jar'), ['--update', '--no-manifest', '--file', base, '-C', dexDir, 'classes.dex']);
const aligned = path.join(OUT, 'aligned.apk'), signed = path.join(OUT, 'SmileVideoViewer.apk');
run(path.join(bt, exe('zipalign')), ['-f', '-p', '4', base, aligned]);
const apksigner = ['-jar', path.join(bt, 'lib', 'apksigner.jar')];
run(jbin('java'), [...apksigner, 'sign', '--ks', ks, '--ks-key-alias', sign.alias, '--ks-pass', `pass:${sign.password}`,
  '--key-pass', `pass:${sign.password}`, '--min-sdk-version', String(MIN_SDK), '--out', signed, aligned]);
run(jbin('java'), [...apksigner, 'verify', '--min-sdk-version', String(MIN_SDK), signed]);

// ---- 4. publish next to the server ----
fs.mkdirSync(DEST, { recursive: true });
for (const f of fs.readdirSync(DEST)) if (/\.apk$/i.test(f)) fs.rmSync(path.join(DEST, f));
fs.copyFileSync(signed, path.join(DEST, 'SmileVideoViewer.apk'));
const size = fs.statSync(signed).size;
fs.writeFileSync(path.join(DEST, 'version.json'), JSON.stringify({ version: pkg.version, build, versionCode, file: 'SmileVideoViewer.apk', size,
  built: new Date().toISOString() }, null, 2));
fs.rmSync(OUT, { recursive: true, force: true });
console.log(`\nDone: apk/SmileVideoViewer.apk (${(size / 1e6).toFixed(2)} MB). Phones get it at <server address>/android/`);
