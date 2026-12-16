#!/usr/bin/env node
'use strict';

/**
 * Tests de la source unique de version (fichier VERSION).
 *
 * Usage : node scripts/version.test.js
 */

const assert = require('assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const VERSION = read('VERSION').trim();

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

/**
 * Crée une copie temporaire minimale du projet pour exécuter build.js.
 *
 * @returns {string} Chemin du dossier temporaire
 */
function makeTempProject() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'twvod-version-test-'));
    fs.copyFileSync(path.join(ROOT, 'build.js'), path.join(tmp, 'build.js'));
    fs.copyFileSync(path.join(ROOT, 'VERSION'), path.join(tmp, 'VERSION'));
    fs.cpSync(path.join(ROOT, 'src'), path.join(tmp, 'src'), { recursive: true });
    return tmp;
}

/**
 * Exécute build.js dans un dossier temporaire.
 *
 * @param {string} cwd - Dossier du projet temporaire
 * @returns {{status: number, stdout: string, stderr: string}} Résultat
 */
function runBuild(cwd) {
    try {
        const stdout = execFileSync(process.execPath, [path.join(cwd, 'build.js')], {
            cwd,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe']
        });
        return { status: 0, stdout, stderr: '' };
    } catch (err) {
        return {
            status: typeof err.status === 'number' ? err.status : 1,
            stdout: String(err.stdout || ''),
            stderr: String(err.stderr || '')
        };
    }
}

console.log('\n▶ version (source unique)');

check('VERSION contient une version X.Y.Z', () => {
    assert.match(VERSION, /^\d+\.\d+\.\d+$/);
});

check('package.json ne duplique plus la version', () => {
    const pkg = JSON.parse(read('package.json'));
    assert.strictEqual(pkg.version, undefined);
});

check('package-lock.json ne duplique plus la version', () => {
    const lock = JSON.parse(read('package-lock.json'));
    assert.strictEqual(lock.version, undefined);
    assert.strictEqual(lock.packages[''].version, undefined);
});

check('src/main.js utilise le placeholder injecté par build.js', () => {
    const main = read('src/main.js');
    assert(main.includes("const ourScriptVersion = '__SCRIPT_VERSION__';"));
    assert(!/const ourScriptVersion = '\d/.test(main));
});

check('build.js injecte VERSION dans @version et ourScriptVersion', () => {
    const tmp = makeTempProject();
    try {
        const result = runBuild(tmp);
        assert.strictEqual(result.status, 0, result.stderr);
        const out = fs.readFileSync(path.join(tmp, 'combined', 'twitch-combined.user.js'), 'utf8');
        assert(out.includes('// @version      ' + VERSION));
        assert(out.includes("const ourScriptVersion = '" + VERSION + "';"));
        assert(!out.includes('__SCRIPT_VERSION__'));
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

check('build.js échoue si VERSION est invalide', () => {
    const tmp = makeTempProject();
    try {
        fs.writeFileSync(path.join(tmp, 'VERSION'), 'pas-une-version\n', 'utf8');
        const result = runBuild(tmp);
        assert.notStrictEqual(result.status, 0);
        assert.match(result.stderr, /Version invalide/);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

check('build.js échoue si VERSION est absent', () => {
    const tmp = makeTempProject();
    try {
        fs.rmSync(path.join(tmp, 'VERSION'));
        const result = runBuild(tmp);
        assert.notStrictEqual(result.status, 0);
        assert.match(result.stderr, /Fichier VERSION introuvable/);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

check('build.js échoue si le placeholder est absent de src/main.js', () => {
    const tmp = makeTempProject();
    try {
        const mainPath = path.join(tmp, 'src', 'main.js');
        const main = fs.readFileSync(mainPath, 'utf8').replace('__SCRIPT_VERSION__', '0.0.0');
        fs.writeFileSync(mainPath, main, 'utf8');
        const result = runBuild(tmp);
        assert.notStrictEqual(result.status, 0);
        assert.match(result.stderr, /Placeholder de version introuvable/);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

check('combined/twitch-combined.user.js porte la version de VERSION', () => {
    const out = read('combined/twitch-combined.user.js');
    assert(out.includes('// @version      ' + VERSION));
    assert(out.includes("const ourScriptVersion = '" + VERSION + "';"));
    assert(!out.includes('__SCRIPT_VERSION__'));
});

check('README badges de version dynamiques (plus de version en dur)', () => {
    for (const file of ['README.md', 'README.en.md']) {
        const text = read(file);
        assert(
            text.includes('img.shields.io/github/v/release/Endymi0n74/TwVodNoAdsJCed'),
            file + ' : badge dynamique attendu'
        );
        assert(!/img\.shields\.io\/badge\/version-/.test(text), file + ' : badge statique encore présent');
    }
});

console.log('\nRésultat : ' + passed + ' assertions OK, ' + failed + ' échec(s)');
process.exit(failed ? 1 : 0);
