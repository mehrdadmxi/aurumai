import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const rulesText = fs.readFileSync(new URL('./firestore.rules', import.meta.url), 'utf8');

test('firestore.rules includes default-deny catch-all, rules_version 2, and email_verified checks', () => {
  assert.match(rulesText, /rules_version\s*=\s*'2'/);
  assert.match(rulesText, /match \/\{document=\*\*\} \{\s*allow read, write: if false;/);
  assert.match(rulesText, /request\.auth\.token\.email_verified == true/);
  assert.match(rulesText, /isValidId\(id\)/);
});

test('firestore.rules enforces PII isolation, email anti-spoofing, https photoURL, and anti-enumeration', () => {
  assert.match(
    rulesText,
    /allow get: if isValidId\(userId\) && \(\(isVerifiedUser\(\) && isOwner\(userId\)\) \|\| isAdmin\(\)\);/
  );
  assert.match(rulesText, /match \/users\/\{userId\}[\s\S]*allow list: if false;/);
  assert.match(rulesText, /isAuthenticEmail\(incoming\(\), userId\)/);
  assert.match(rulesText, /data\.photoURL\.matches\('\^https:\/\/\.\+'\)/);
  assert.match(rulesText, /incoming\(\)\.tier == 'FREE'/);
  assert.match(rulesText, /incoming\(\)\.tier == existing\(\)\.tier/);
});

test('firestore.rules bounds reportPayload, validates SignalStatus enum, and secures analyses list/writes', () => {
  assert.match(rulesText, /isValidSignalStatus\(data\.signalStatus\)/);
  assert.match(rulesText, /isValidReportPayload\(data\.reportPayload, analysisId, data\)/);
  assert.match(rulesText, /payload\.keys\(\)\.size\(\) <= 21/);
  assert.match(rulesText, /!\(existing\(\)\.analysisStatus in \['rejected', 'failed'\]\)/);
  assert.match(
    rulesText,
    /allow list: if isVerifiedUser\(\)\s*&& userId == request\.auth\.uid\s*&& resource\.data\.userId == request\.auth\.uid;/
  );
  assert.match(rulesText, /match \/admins\/\{adminId\}[\s\S]*allow list, create, update, delete: if false;/);
});
