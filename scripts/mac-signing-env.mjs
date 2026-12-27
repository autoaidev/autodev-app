#!/usr/bin/env node
// Decide macOS code-signing env for scripts/build-mac.sh and CI.
//
// electron-builder treats CSC_IDENTITY_AUTO_DISCOVERY=false as "do not sign",
// and it then ignores CSC_LINK (electron-userland/electron-builder#7515). Set
// that variable only when no Developer ID secrets are present. When they are
// present, leave auto-discovery unset so CSC_LINK is imported and used.
//
// --shell prints `export` lines for eval. Secrets already in the environment
// are not reprinted. Status lines are MAC_SIGN_STATUS and MAC_NOTARIZE_STATUS.

const die = (m) => {
  process.stderr.write(`mac-signing-env: ${m}\n`);
  process.exit(1);
};

const present = (name) => {
  const v = process.env[name];
  return typeof v === 'string' && v.length > 0;
};

const link = present('CSC_LINK');
const password = present('CSC_KEY_PASSWORD');
if (link !== password) {
  die('CSC_LINK and CSC_KEY_PASSWORD must both be set, or both be absent');
}

const apple = ['APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID'].filter(present);
if (apple.length > 0 && apple.length < 3) {
  die('APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, and APPLE_TEAM_ID must all be set to notarize, or all be absent');
}
if (apple.length === 3 && !link) {
  die('notarization secrets are set but CSC_LINK is not — notarization requires a signed app');
}

const signed = link;
const notarized = signed && apple.length === 3;
const status = signed ? 'signed' : 'unsigned';
const notarizeStatus = notarized ? 'notarized' : 'skipped';

if (process.argv.includes('--shell')) {
  const lines = [
    `export MAC_SIGN_STATUS=${status}`,
    `export MAC_NOTARIZE_STATUS=${notarizeStatus}`,
  ];
  // GitHub Actions sets an absent secret to an empty string. electron-builder
  // treats CSC_LINK="" as a certificate path (the project directory) and the
  // unsigned build then throws before auto-discovery is consulted. Unset the
  // empty variables. On the signed path, also unset CSC_IDENTITY_AUTO_DISCOVERY
  // — electron-builder ignores CSC_LINK while that variable is the string "false".
  if (signed) {
    lines.push('unset CSC_IDENTITY_AUTO_DISCOVERY');
  } else {
    lines.push('unset CSC_LINK');
    lines.push('unset CSC_KEY_PASSWORD');
    lines.push('export CSC_IDENTITY_AUTO_DISCOVERY=false');
  }
  if (!notarized) {
    lines.push('unset APPLE_ID');
    lines.push('unset APPLE_APP_SPECIFIC_PASSWORD');
    lines.push('unset APPLE_TEAM_ID');
  }
  process.stdout.write(`${lines.join('\n')}\n`);
} else {
  process.stdout.write(`MAC_SIGN_STATUS=${status}\nMAC_NOTARIZE_STATUS=${notarizeStatus}\n`);
  process.stdout.write(signed ? 'CSC_IDENTITY_AUTO_DISCOVERY=unset\n' : 'CSC_IDENTITY_AUTO_DISCOVERY=false\n');
}
