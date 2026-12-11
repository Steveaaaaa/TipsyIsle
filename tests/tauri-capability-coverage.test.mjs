import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

// An app-manifest command with no capability grant is refused at runtime with
// "Command <name> not allowed by ACL", which blocks the app before it renders.
const buildRs = fs.readFileSync('src-tauri/build.rs', 'utf8');
const mainCapability = JSON.parse(fs.readFileSync('src-tauri/capabilities/main.json', 'utf8'));

const declared = [...buildRs.matchAll(/"([a-z][a-z0-9_]*)"/g)].map(match => match[1]);
const granted = new Set(mainCapability.permissions.filter(permission => typeof permission === 'string'));
const permissionFor = command => `allow-${command.replace(/_/g, '-')}`;

test('build.rs declares at least one app command', () => {
    assert.ok(declared.length > 0, 'no commands parsed from build.rs');
});

test('every app command declared in build.rs is granted by the main capability', () => {
    const missing = declared.filter(command => !granted.has(permissionFor(command)));
    assert.deepEqual(missing, [], `commands with no capability grant: ${missing.join(', ')}`);
});

test('the main capability grants nothing the app manifest does not declare', () => {
    const undeclared = [...granted]
        .filter(permission => permission.startsWith('allow-tipsy-'))
        .filter(permission => !declared.some(command => permissionFor(command) === permission));
    assert.deepEqual(undeclared, [], `stale grants: ${undeclared.join(', ')}`);
});
