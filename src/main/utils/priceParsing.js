'use strict';

/**
 * Normalise un prix textuel vers un nombre.
 *
 * Tolère les formats français (« 1 250 € », « 1.299,99 € ») et les nombres
 * déjà typés. Renvoie NaN si aucune valeur exploitable n'est présente.
 *
 * Utilisé uniquement par les lectures d'historique (jobs, évolution des prix) :
 * le pipeline de scraping conserve ses propres extracteurs.
 * @param {string|number|null|undefined} raw
 * @returns {number} prix fini, ou NaN
 */
function parsePriceString(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN;
  if (raw == null) return NaN;
  const normalized = String(raw)
    .replace(/\s/g, '')
    .replace(/\./g, '')
    .replace(',', '.')
    .replace(/[^\d.-]/g, '');
  if (normalized === '' || normalized === '-' || normalized === '.') return NaN;
  return parseFloat(normalized);
}

module.exports = { parsePriceString };
