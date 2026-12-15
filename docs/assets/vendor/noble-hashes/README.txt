@noble/hashes 1.8.0 (MIT, Paul Miller, https://github.com/paulmillr/noble-hashes): the files scrypt needs, copied from
the package's esm/ folder (node_modules/@noble/hashes, as installed for the desktop app's build tools). Two changes:
utils.js imports './crypto.js' instead of '@noble/hashes/crypto' (so it loads in a browser without a bundler), and the
"sourceMappingURL" lines are removed. Used only by ../../account.js, to stretch passwords on the account page with the
same scrypt settings as the app (scrypt N=32768, r=8, p=1, 32 bytes). License: LICENSE in this folder.
