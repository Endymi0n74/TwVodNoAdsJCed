#!/usr/bin/env node
'use strict';

/**
 * Tests de scripts/extract-release-notes.js.
 *
 * Usage : node scripts/extract-release-notes.test.js
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { normalizeVersion, extractReleaseNotes, buildReleaseBody } = require('./extract-release-notes.js');

const ROOT = path.resolve(__dirname, '..');
const CHANGELOG = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8');
const PACKAGE_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

let passed = 0;
let failed = 0;

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('   ✔ ' + name);
    } catch (err) {
        failed++;
        console.error('   ✘ ' + name + ' — ' + err.message);
    }
}

console.log('\n▶ extract-release-notes');

check('normalizeVersion retire le préfixe v', () => {
    assert.strictEqual(normalizeVersion('v1.1.11'), '1.1.11');
    assert.strictEqual(normalizeVersion('1.1.11'), '1.1.11');
    assert.strictEqual(normalizeVersion(''), '');
});

check('section de la version courante (package.json) présente et non vide', () => {
    const notes = extractReleaseNotes(CHANGELOG, PACKAGE_VERSION);
    assert(notes.startsWith('## v' + PACKAGE_VERSION), 'titre attendu');
    assert(notes.split('\n').length > 1, 'au moins une ligne de contenu');
});

check('extraction v1.1.11 : contient la section et pas la suivante', () => {
    const notes = extractReleaseNotes(CHANGELOG, '1.1.11');
    assert(notes.includes('## v1.1.11'));
    assert(notes.includes('removeAdSlotMarkers'));
    assert(!notes.includes('## v1.1.10'));
});

check('extraction v1.1.10 avec préfixe v', () => {
    const notes = extractReleaseNotes(CHANGELOG, 'v1.1.10');
    assert(notes.startsWith('## v1.1.10'));
    assert(!notes.includes('## v1.1.11'));
    assert(!notes.includes('## v1.1.9'));
});

check('collision de version : 1.1.1 ne prend pas la section 1.1.10', () => {
    const text = '## v1.1.10\n- note 1.1.10\n\n## v1.1.1\n- note 1.1.1\n';
    const notes = extractReleaseNotes(text, '1.1.1');
    assert(notes.includes('- note 1.1.1'));
    assert(!notes.includes('note 1.1.10'));
});

check('fins de ligne CRLF gérées', () => {
    const text = '## v2.0.0\r\n- note\r\n\r\n## v1.0.0\r\n- ancienne\r\n';
    const notes = extractReleaseNotes(text, '2.0.0');
    assert.strictEqual(notes, '## v2.0.0\n- note');
});

check('version absente → erreur', () => {
    assert.throws(() => extractReleaseNotes(CHANGELOG, '9.9.9'), /introuvable/);
});

check('version vide → erreur', () => {
    assert.throws(() => extractReleaseNotes(CHANGELOG, ''), /Version manquante/);
});

check('section vide (titre seul) → erreur', () => {
    const text = '## v3.0.1\n\n\n## v3.0.0\n- old\n';
    assert.throws(() => extractReleaseNotes(text, '3.0.1'), /vide/);
});

check('corps avec tag précédent + dépôt → lien Full Changelog', () => {
    const body = buildReleaseBody(CHANGELOG, '1.1.11', 'v1.1.10', 'Endymi0n74/TwVodNoAdsJCed');
    assert(body.includes('**Full Changelog**: https://github.com/Endymi0n74/TwVodNoAdsJCed/compare/v1.1.10...v1.1.11'));
    assert(body.endsWith('\n'));
});

check('corps sans tag précédent → pas de lien Full Changelog', () => {
    const body = buildReleaseBody(CHANGELOG, '1.1.11');
    assert(!body.includes('Full Changelog'));
    assert(body.endsWith('\n'));
});

check('tag précédent sans dépôt → erreur', () => {
    assert.throws(() => buildReleaseBody(CHANGELOG, '1.1.11', 'v1.1.10', ''), /Dépôt GitHub manquant/);
});

console.log('\nRésultat : ' + passed + ' assertions OK, ' + failed + ' échec(s)');
process.exit(failed ? 1 : 0);
