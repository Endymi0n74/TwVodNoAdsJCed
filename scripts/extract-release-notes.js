#!/usr/bin/env node
'use strict';

/**
 * Extrait les notes de release d'une version depuis CHANGELOG.md.
 *
 * Usage :
 *   node scripts/extract-release-notes.js <version> [changelog] [previousTag] [repository]
 *
 * Exemple :
 *   node scripts/extract-release-notes.js 1.1.11 CHANGELOG.md v1.1.10 Endymi0n74/TwVodNoAdsJCed
 *
 * Sortie : section `## v<version>` du CHANGELOG, suivie si fournis de la ligne
 * `**Full Changelog**: https://github.com/<repository>/compare/<previousTag>...v<version>`.
 * Code de sortie 1 si la section est absente ou vide.
 */

const fs = require('fs');
const path = require('path');

/**
 * Normalise une version (retire un éventuel préfixe `v`).
 *
 * @param {string} version - Version brute
 * @returns {string} Version sans préfixe `v`
 */
function normalizeVersion(version) {
    return String(version || '').replace(/^v/i, '');
}

/**
 * Extrait la section d'une version du contenu de CHANGELOG.md.
 *
 * @param {string} changelogText - Contenu complet de CHANGELOG.md
 * @param {string} version - Version à extraire (avec ou sans préfixe `v`)
 * @returns {string} Section de la version, sans lignes vides finales
 * @throws {Error} Si la version est vide, si la section est absente ou si elle ne contient aucune note
 */
function extractReleaseNotes(changelogText, version) {
    const normalizedVersion = normalizeVersion(version);
    if (!normalizedVersion) {
        throw new Error('Version manquante');
    }
    const escapedVersion = normalizedVersion.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const headingPattern = new RegExp('^##\\s+v?' + escapedVersion + '(?:\\s|$)');
    const lines = String(changelogText).replace(/\r\n?/g, '\n').split('\n');
    const start = lines.findIndex((line) => headingPattern.test(line));
    if (start === -1) {
        throw new Error('Section "## v' + normalizedVersion + '" introuvable dans le CHANGELOG');
    }
    const section = [];
    for (let i = start; i < lines.length; i++) {
        if (i > start && /^##\s/.test(lines[i])) break;
        section.push(lines[i]);
    }
    while (section.length > 0 && section[section.length - 1].trim() === '') {
        section.pop();
    }
    const hasContent = section.slice(1).some((line) => line.trim() !== '');
    if (!hasContent) {
        throw new Error('Section "## v' + normalizedVersion + '" vide dans le CHANGELOG');
    }
    return section.join('\n');
}

/**
 * Construit le corps complet de la release GitHub.
 *
 * @param {string} changelogText - Contenu complet de CHANGELOG.md
 * @param {string} version - Version à extraire (avec ou sans préfixe `v`)
 * @param {string} [previousTag] - Tag précédent pour le lien de comparaison
 * @param {string} [repository] - Dépôt GitHub `owner/repo`
 * @returns {string} Corps de la release, terminé par un saut de ligne
 * @throws {Error} Si `previousTag` est fourni sans `repository`
 */
function buildReleaseBody(changelogText, version, previousTag, repository) {
    const normalizedVersion = normalizeVersion(version);
    const notes = extractReleaseNotes(changelogText, normalizedVersion);
    if (previousTag && !repository) {
        throw new Error('Dépôt GitHub manquant pour le lien Full Changelog');
    }
    if (previousTag && repository) {
        return (
            notes +
            '\n\n**Full Changelog**: https://github.com/' +
            repository +
            '/compare/' +
            previousTag +
            '...v' +
            normalizedVersion +
            '\n'
        );
    }
    return notes + '\n';
}

function main() {
    const args = process.argv.slice(2);
    const version = args[0];
    const changelogPath = args[1] || path.join(process.cwd(), 'CHANGELOG.md');
    const previousTag = args[2] || '';
    const repository = args[3] || '';
    if (!version) {
        console.error('Usage: node scripts/extract-release-notes.js <version> [changelog] [previousTag] [repository]');
        process.exit(1);
    }
    try {
        const changelogText = fs.readFileSync(changelogPath, 'utf8');
        process.stdout.write(buildReleaseBody(changelogText, version, previousTag, repository));
    } catch (err) {
        console.error(err.message);
        process.exit(1);
    }
}

if (require.main === module) {
    main();
}

module.exports = { normalizeVersion, extractReleaseNotes, buildReleaseBody };
