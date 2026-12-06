#!/usr/bin/env node
/* =========================================================================
 * leboncoin-pipeline.js (Batching In-Page + Exit Propre)
 *
 * Codes de sortie (contrat avec pipelineRunner.js) :
 *   0 → succès (au moins une annonce écrite)
 *   1 → erreur fatale (exception non gérée : HAR illisible, etc.)
 *   2 → échec explicite « aucune donnée exploitable » (HAR vide, 0 annonce)
 * =========================================================================
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { sleep, atomicWriteFileSync, cleanText } = require('../../utils/helpers');
const { summarizeAds, summarizeHarEntries, truncate, formatBytes, formatMs, describeError } = require('../../utils/diagnostics');
const { getRandomUserAgent } = require('./userAgents');
const {
  createStealthProfile,
  applyStealthToContext,
  clientHeadersFor,
  detectCloudFrontBlock,
  detectRestrictionPage,
  launchOptionsFor,
} = require('./stealthProfile');
const { writeWithChecksum } = require('../../utils/integrity');
const { AdaptiveRateLimiter } = require('../../utils/rateLimiter');
const adFields = require('./adFields');
const { ErrorCodes, createError } = require('./errorCodes');
const { filterAdByFields, toReadableBlock } = require('../exporting/exportFields');
const { DEFAULT_PROFILE_FIELDS } = require('../exporting/dataProfiles');
const { PIPELINE_DEFAULTS, getScrapingPolicy, clampConcurrency, clampBlockBackoffMs, BLOCK_THRESHOLD, BACKOFF } = require('../../config/scraping');
const { CircuitBreaker } = require('./circuitBreaker');
const { NetworkJournal } = require('./networkJournal');
const { getJobSessionPathFromResults, getGlobalSessionPath, isSessionRestricted } = require('./sessionPaths');
const { isSafeFetchDestination } = require('../../utils/urlSecurity');

// Valeurs par défaut du pipeline, centralisées dans config/scraping.js.
const DEFAULTS = Object.freeze({ ...PIPELINE_DEFAULTS });

class CliError extends Error {}

function parseArgs(argv) {
  const opts = { ...DEFAULTS };
  const positional = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '--concurrency':
        argv[++i]; // Ignorer silencieusement si transmis par un ancien script
        break;
      case '--fresh':
        opts.fresh = true;
        break;
      case '--headless':
        opts.headless = true;
        break;
      case '--no-desc':
        opts.noDesc = true;
        break;
      case '--limit':
        opts.limit = parseInt(argv[++i], 10);
        break;
      case '--out':
        opts.outDir = argv[++i];
        break;
      case '--speed':
        // Mode de vitesse (moyen / rapide / ultra-rapide). Un mode inconnu est
        // normalisé vers « moyen » par getScrapingPolicy (repli sûr).
        opts.speed = argv[++i];
        break;
      case '--user-agent':
        opts.userAgent = argv[++i];
        break;
      case '--profile-id':
        // 'default' | 'maximum' | 'custom'
        opts.profileId = argv[++i];
        break;
      case '--base-out-dir':
        // BASE_OUT_DIR transmis par le main process : le pipeline forké n'a pas
        // accès à `electron`/`app`, donc il ne peut pas importer config/constants.
        // Ce chemin lui sert à localiser la session globale (global-session.json).
        opts.baseOutDir = argv[++i];
        break;
        case '--profile-fields':
          // Liste de clés séparées par des virgules. Liste concrète de champs à
          // exporter, déjà résolue par le main process selon le profil.
          {
            const raw = argv[++i];
            opts.profileFields = raw ? String(raw).split(',').map((s) => s.trim()).filter(Boolean) : null;
          }
          break;
        case '--no-seller-data':
          opts.includeSellerData = false;
          break;
      default:
        if (a.startsWith('--')) throw new CliError(`Option inconnue : ${a}`);
        positional.push(a);
    }
  }

  if (!positional[0]) throw new CliError('Le chemin du fichier .har est requis.');
  opts.harPath = positional[0];
  return opts;
}

function loadHar(harPath, logger) {
  if (!fs.existsSync(harPath)) {
    if (logger) logger.error(`[loadHar] Fichier HAR introuvable : ${harPath}`);
    throw new Error(`Fichier HAR introuvable : ${harPath}`);
  }
  const stat = fs.statSync(harPath);
  if (logger) logger.debug(`[loadHar] Lecture du fichier : ${harPath} (${formatBytes(stat.size)})`);

  let raw = fs.readFileSync(harPath, 'utf8');
  if (logger) logger.debug(`[loadHar] Fichier lu en mémoire : ${formatBytes(raw.length)} de texte`);

  let har;
  try {
    har = JSON.parse(raw);
  } catch (err) {
    if (logger) logger.error(`[loadHar] JSON invalide dans le fichier HAR : ${err.message}`);
    throw err;
  }
  // 🟢 OPTIMISATION MÉMOIRE : Libérer immédiatement le tampon texte de 220 Mo de la RAM
  raw = null;

  if (!har || !har.log) {
    if (logger) logger.error(`[loadHar] Structure HAR invalide : pas de propriété "log". Clés présentes : ${Object.keys(har || {}).join(', ') || '(aucune)'}`);
    return [];
  }
  const entries = har.log.entries || [];
  if (logger) logger.debug(`[loadHar] ${entries.length} entrée(s) HAR trouvées. ${summarizeHarEntries(entries)}`);
  return entries;
}

function getJsonResponses(entries, logger) {
  const jsonResponses = [];
  const IGNORED = /image|font\/|css|javascript|octet-stream|svg|video|audio/i;

  const stats = { total: entries.length, parsed: 0, noBody: 0, ignoredMime: 0, notJson: 0, nextDataFound: 0, parseError: 0, errorStatus: 0 };

  for (const entry of entries) {
    const res = entry.response;
    if (!res || !res.content) {
      stats.noBody++;
      continue;
    }
    if (typeof res.status === 'number' && res.status >= 400) {
      stats.errorStatus++;
      if (logger) logger.debug(`[getJsonResponses] Entrée en erreur HTTP ${res.status} ignorée : ${truncate(entry.request?.url, 80)}`);
      continue;
    }
    if (IGNORED.test(res.content.mimeType || '') && !res.content.mimeType.includes('json')) {
      stats.ignoredMime++;
      continue;
    }

    let text = res.content.text;
    if (!text) {
      stats.noBody++;
      continue;
    }

    if (res.content.encoding === 'base64') {
      try {
        text = Buffer.from(text, 'base64').toString('utf8');
      } catch {
        stats.parseError++;
        continue;
      }
    }

    const trimmed = text.trim();
    if (!(trimmed.startsWith('{') || trimmed.startsWith('['))) {
      // Tentative d'extraction __NEXT_DATA__ depuis du HTML
      const match = trimmed.match(/<script\s+id="__NEXT_DATA__"\s+type="application\/json">\s*([\s\S]*?)\s*<\/script>/i);
      if (match && match[1]) {
        try {
          jsonResponses.push({ url: entry.request?.url || '', data: JSON.parse(match[1]) });
          stats.nextDataFound++;
          stats.parsed++;
        } catch {
          stats.parseError++;
          if (logger) logger.debug(`[getJsonResponses] __NEXT_DATA__ JSON invalide dans : ${truncate(entry.request?.url, 80)}`);
        }
      } else {
        stats.notJson++;
      }
      continue;
    }

    try {
      jsonResponses.push({ url: entry.request?.url || '', data: JSON.parse(trimmed) });
      stats.parsed++;
    } catch {
      stats.parseError++;
    }
  }

  if (logger) {
    logger.debug(`[getJsonResponses] Stats extraction : ${stats.parsed} JSON parsés | ${stats.nextDataFound} via __NEXT_DATA__ | ${stats.ignoredMime} ignorés (mime) | ${stats.notJson} non-JSON | ${stats.noBody} sans corps | ${stats.errorStatus} en erreur HTTP | ${stats.parseError} erreurs de parsing`);
    if (jsonResponses.length > 0) {
      logger.debug(`[getJsonResponses] URLs JSON captées : ${jsonResponses.slice(0, 5).map((r) => truncate(r.url, 60)).join(' | ')}${jsonResponses.length > 5 ? ` (+${jsonResponses.length - 5} autres)` : ''}`);
    }
  }
  return jsonResponses;
}

function looksLikeAd(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  const hasId = 'list_id' in obj || ('id' in obj && typeof obj.id !== 'object');
  const hasTitle = 'subject' in obj || 'title' in obj;
  const hasPriceOrUrl = 'price' in obj || 'url' in obj;
  return hasId && hasTitle && hasPriceOrUrl;
}

function findAdsIterative(root, logger) {
  const found = [];
  const seen = new Set();
  const stack = [root];
  let visited = 0;

  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    if (seen.has(node)) continue;
    seen.add(node);

    visited++;
    if (visited > 500000) {
      if (logger) logger.warn(`[findAdsIterative] Limite de parcours atteinte (500000 nœuds) — arret pour éviter une boucle infinie.`);
      break;
    }

    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) stack.push(node[i]);
      continue;
    }

    if (looksLikeAd(node)) found.push(node);

    for (const key of Object.keys(node)) stack.push(node[key]);
  }

  if (logger) logger.debug(`[findAdsIterative] ${visited} nœud(s) parcouru(s), ${found.length} objet(s) ressemblant à une annonce détecté(s).`);
  return found;
}

// Allowlist des domaines autorisés pour les fetches in-page (descriptions).
// Les URLs proviennent du HAR Leboncoin : ce sont des annonces Leboncoin ou
// leurs CDN d'images. Toute URL hors allowlist est rejetée pour éviter le SSRF.
const ALLOWED_FETCH_HOSTS = [
  'leboncoin.fr', 'www.leboncoin.fr',
  'leboncoin.com', 'www.leboncoin.com',
  'leboncoindirect.com', 'www.leboncoindirect.com',
];

/**
 * Analyse l'en-tête `Retry-After` (RFC 9110) et renvoie le délai en millisecondes.
 * Accepte soit un nombre de secondes, soit une date HTTP.
 * @param {string|null|undefined} headerValue
 * @returns {number|null} délai en ms (>= 0), ou null si absent/invalide.
 */
function parseRetryAfterMs(headerValue) {
  if (headerValue == null || headerValue === '') return null;
  const s = String(headerValue).trim();
  // Forme « delta-seconds »
  if (/^\d+$/.test(s)) {
    const secs = parseInt(s, 10);
    return Number.isFinite(secs) ? Math.min(secs, 24 * 3600) * 1000 : null;
  }
  // Forme date HTTP (ex. « Wed, 21 Oct 2026 07:28:00 GMT »)
  const dateMs = Date.parse(s);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, Math.min(dateMs - Date.now(), 24 * 3600 * 1000));
  }
  return null;
}

/**
 * Calcule la concurrence effective après un lot bloqué (403/429).
 * Fonction PURE (testable sans navigateur) : la concurrence ne peut que
 * DIMINUER et jamais descendre sous 1. Un 429 (limitation de débit) réduit de
 * moitié, un 403 (accès refusé) réduit de 25 %. Elle n'est jamais relevée.
 * @param {number} current concurrence effective actuelle
 * @param {{is429?:boolean}} [info]
 * @returns {number} concurrence à appliquer au lot suivant
 */
function nextConcurrencyAfterBlock(current, info = {}) {
  const cur = Number.isFinite(current) && current >= 1 ? Math.floor(current) : 1;
  const factor = info.is429 ? 0.5 : 0.75;
  return Math.max(1, Math.floor(cur * factor));
}

function isFetchUrlAllowed(urlStr) {
  try {
    const u = new URL(urlStr);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    if (ALLOWED_FETCH_HOSTS.includes(host)) return true;
    // Allow sous-domaines explicites de leboncoin (ex: img.leboncoin.fr)
    for (const allowed of ALLOWED_FETCH_HOSTS) {
      if (host === allowed || host.endsWith('.' + allowed)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Détecte proactivement un changement de structure Leboncoin en analysant
 * les clés présentes dans les objets bruts. Si Leboncoin renomme ou supprime
 * des champs clés (list_id, subject, price, body, location), le scraper
 * continuera à fonctionner mais perdra silencieusement des données.
 *
 * Cette fonction vérifie la présence des champs critiques sur un échantillon
 * d'objets bruts et émet un avertissement explicite si un champ clé manque
 * sur une proportion significative d'annonces.
 *
 * @param {Array} rawAds - objets bruts extraits du HAR (avant normalisation)
 * @param {object} logger - logger du pipeline
 * @returns {object} { warnings: string[], missingFields: string[] }
 */
function detectStructureChanges(rawAds, logger) {
  const result = { warnings: [], missingFields: [] };
  if (!Array.isArray(rawAds) || rawAds.length === 0) return result;

  // Champs critiques attendus dans chaque objet annonce Leboncoin brut.
  // Si un de ces champs disparaît, c'est un signal fort que Leboncoin a
  // changé sa structure JSON.
  const CRITICAL_FIELDS = [
    { key: 'list_id', alternatives: ['id', 'ad_id'], label: 'identifiant' },
    { key: 'subject', alternatives: ['title', 'name'], label: 'titre' },
    { key: 'price', alternatives: [], label: 'prix' },
    { key: 'body', alternatives: ['description', 'text'], label: 'description' },
    { key: 'location', alternatives: [], label: 'localisation' },
  ];

  const sample = rawAds.slice(0, Math.min(rawAds.length, 50));
  const sampleSize = sample.length;

  for (const field of CRITICAL_FIELDS) {
    const missingCount = sample.filter((ad) => {
      if (!ad || typeof ad !== 'object') return true;
      if (ad[field.key] != null) return false;
      for (const alt of field.alternatives) {
        if (ad[alt] != null) return false;
      }
      return true;
    }).length;

    const missingRatio = missingCount / sampleSize;
    // Seuil : si >70% des annonces manquent un champ critique, c'est un
    // changement de structure probable (pas juste une annonce incomplète).
    if (missingRatio > 0.7) {
      const msg = `Champ "${field.key}" (${field.label}) absent sur ${missingCount}/${sampleSize} annonces (${Math.round(missingRatio * 100)}%) — Leboncoin a peut-être modifié sa structure JSON.`;
      const err = createError('STRUCTURE_FIELD_MISSING', msg, { field: field.key, label: field.label, missingCount, sampleSize });
      result.warnings.push(msg);
      result.missingFields.push(field.key);
      result.errors = result.errors || [];
      result.errors.push(err);
      if (logger) logger.warn(`[detectStructureChanges] [${err.code}] ${msg}`);
    }
  }

  if (result.warnings.length > 0 && logger) {
    const structureErr = createError('STRUCTURE_CHANGED', `${result.warnings.length} champ(s) critique(s) potentiellement modifié(s) par Leboncoin. Le scraper continue mais certaines données peuvent être incomplètes. Vérifiez les extracteurs dans adFields.js si le problème persiste.`, { missingFields: result.missingFields });
    result.errors = result.errors || [];
    result.errors.push(structureErr);
    logger.warn(`[detectStructureChanges] [${structureErr.code}] ${structureErr.message}`);
  }

  return result;
}

// Note : les wrappers extractDeliveryInfo et extractSellerRating ont été
// supprimés car la structure plate expose directement livraison, mainPropre,
// vendeurNom, vendeurNote, etc. via normalizeAd().

/**
 * Normalise une annonce brute Leboncoin en structure PLATE et SIMPLE.
 *
 * Structure v3 (SCRAPING PUR, indépendant de l'IA) :
 *   id, title, url, prix,
 *   city, zipcode,
 *   vendeurNom, vendeurType, vendeurId, vendeurNote, vendeurUrlProfil,
 *   livraison, mainPropre,
 *   likes,
 *   datePublication, dateScraping,
 *   etat,
 *   photosCount, photosUrls,
 *   description
 *
 * L'IA peut ensuite enrichir cette structure avec ses propres champs
 * (adAnalysis, marketAnalysis) SANS JAMAIS scraper Leboncoin elle-même.
 */
function normalizeAd(raw) {
  const id = adFields.firstDefined(raw.list_id, raw.id, raw.ad_id);
  const title = adFields.firstDefined(raw.subject, raw.title, raw.name);

  // Collecte les erreurs d'extraction pour diagnostic par-annonce.
  const extractionErrors = [];
  const onError = (err) => {
    extractionErrors.push({
      code: err.code,
      message: err.message,
      timestamp: new Date().toISOString(),
    });
  };

  const description = adFields.extractDescription(raw, { onError });
  const url = adFields.firstDefined(raw.url, id ? `https://www.leboncoin.fr/ad/${id}.htm` : null);

  const city = adFields.firstDefined(raw.location?.city, raw.location?.city_label, raw.city);
  const zipcode = adFields.firstDefined(raw.location?.zipcode, raw.location?.zip_code);

  const seller = adFields.extractSeller(raw, { onError });
  const transaction = adFields.extractTransaction(raw);
  const dates = adFields.extractDates(raw, { onError });
  const prix = adFields.extractPrice(raw, { onError });
  const likes = adFields.extractLikes(raw);
  const photos = adFields.extractPhotos(raw, { onError });
  const etat = adFields.extractCondition(raw);

  const scrapedAt = new Date().toISOString();

  // Détecte les annonces vides (ni id ni titre) — code AD_EMPTY.
  if (!id && !title) {
    extractionErrors.push(createError('AD_EMPTY', 'Annonce vide : ni id ni titre trouvé'));
  }

  return {
    id: id != null ? String(id) : null,
    title: title || null,
    url: url || null,
    prix,
    city: city || null,
    zipcode: zipcode || null,
    // Alias « métier » de la localisation, écrits EN PLUS de city/zipcode.
    // Le modèle reste city/zipcode (compatibilité ascendante) mais l'export
    // JSON et l'interface (explorateur, fiche, carte) lisent ville/codePostal
    // de façon cohérente : sans ces alias, la ville s'affichait « Inconnue »
    // alors que la donnée était bien extraite.
    ville: city || null,
    codePostal: zipcode || null,

    vendeurNom: seller.nom,
    vendeurType: seller.type,
    vendeurId: seller.id,
    vendeurNote: seller.note,
    nombreAvis: seller.nombreAvis,
    vendeurUrlProfil: seller.urlProfil,

    livraison: transaction.livraison,
    mainPropre: transaction.mainPropre,
    deliveryType: adFields.computeDeliveryType(transaction.livraison, transaction.mainPropre),

    likes,

    datePublication: dates.publication,
    dateScraping: scrapedAt,

    etat,

    photosCount: raw && raw.images != null ? photos.count : null,
    photosUrls: raw && raw.images != null ? photos.urls : null,

    description,

    // Erreurs d'extraction collectées pour diagnostic (par-annonce).
    extractionErrors,

    // Objet brut Leboncoin : conservé en mémoire car mergeDuplicates s'en sert
    // pour garder la version la plus riche, et la résolution de description
    // l'utilise. N'est JAMAIS exporté (stripInternalFields le retire).
    raw,
  };
}

// Fusionne deux annonces en préservant les valeurs non-nulles : on ne remplace
// JAMAIS un champ déjà renseigné (non-null) par une valeur null provenant de
// l'autre version. Évite de perdre un champ (ex. note vendeur, deliveryType)
// extrait sur une page quand l'autre occurrence de l'annonce ne le contient pas.
function mergeKeepingNonNull(existing, incoming) {
  const merged = { ...existing, ...incoming };
  // « Vide » = null/undefined MAIS AUSSI un tableau vide (ex. photosUrls=[]).
  // Un tableau vide est une absence de données, pas une valeur : le traiter
  // comme non-null faisait écraser une liste de photos déjà extraite par []
  // provenant d'une occurrence moins riche de la même annonce (perte de données).
  const isEmpty = (v) => v == null || (Array.isArray(v) && v.length === 0);
  for (const key of Object.keys(merged)) {
    if (!isEmpty(existing[key]) && isEmpty(incoming[key])) {
      merged[key] = existing[key];
    }
  }
  // raw : garde l'objet brut le plus riche (celui avec le plus de clés).
  // Si égalité, on garde existing.raw (première occurrence).
  const existingKeys = existing.raw && typeof existing.raw === 'object' ? Object.keys(existing.raw).length : 0;
  const incomingKeys = incoming.raw && typeof incoming.raw === 'object' ? Object.keys(incoming.raw).length : 0;
  merged.raw = incomingKeys > existingKeys ? incoming.raw : existing.raw;

  // deliveryType est DÉRIVÉ de (livraison, mainPropre). Après fusion, les deux
  // booléens peuvent provenir de deux occurrences différentes (ex. livraison
  // d'une liste + main propre d'une page de détail) : recalculer l'unifié évite
  // un deliveryType périmé (ex. « livraison » alors que les_deux est vrai).
  // On ne touche pas à deliveryType si aucun des deux booléens n'est présent
  // (annonce sans info de transaction → on préserve l'existant).
  if (merged.livraison != null || merged.mainPropre != null) {
    merged.deliveryType = adFields.computeDeliveryType(merged.livraison, merged.mainPropre);
  }
  return merged;
}

function parseHtmlDescription(html, adId) {
  if (!html) return { description: null, livraison: null, mainPropre: null, note: null, etat: null, nombreAvis: null, urlProfil: null, vendeurNom: null, vendeurType: null, vendeurId: null };
  const match = html.match(/<script\s+id="__NEXT_DATA__"\s+type="application\/json">\s*([\s\S]*?)\s*<\/script>/i);
  if (match && match[1]) {
    try {
      const nextData = JSON.parse(match[1]);
      const found = findAdsIterative(nextData);
      // Rapprochement STRICT sur l'ID demandé : l'ancien repli `found[0]`
      // attribuait la description/le vendeur d'une AUTRE annonce lorsque l'ID
      // cherché était absent de la page (page de détail d'une annonce supprimée,
      // redirection, structure inattendue). C'était une corruption silencieuse :
      // une annonce recevait les données d'une autre. On ne renvoie donc RIEN
      // (champs null) si l'ID attendu est fourni mais introuvable ; le repli
      // `found[0]` n'est conservé que pour un appel sans identifiant.
      const wanted = adId != null ? String(adId) : null;
      const target = wanted
        ? found.find((c) => String(c.list_id || c.id) === wanted)
        : found[0];
      if (!target) {
        return { description: null, livraison: null, mainPropre: null, note: null, etat: null, nombreAvis: null, urlProfil: null, vendeurNom: null, vendeurType: null, vendeurId: null };
      }
      const body = target?.body || target?.description;
      const descriptionText = (typeof body === 'string') ? body : (body && typeof body.text === 'string' ? body.text : null);

      const transaction = target ? adFields.extractTransaction(target) : null;
      const seller = target ? adFields.extractSeller(target) : null;
      const etat = target ? adFields.extractCondition(target) : null;

      // La page de détail expose des données vendeur plus riches que la liste
      // de recherche (note, nombre d'avis, URL du profil). On les remonte
      // TOUTES : auparavant seule `note` était extraite, donc nombreAvis /
      // vendeurUrlProfil restaient null même quand le détail les contenait.
      return {
        description: descriptionText ? cleanText(descriptionText) : null,
        livraison: transaction ? transaction.livraison : null,
        mainPropre: transaction ? transaction.mainPropre : null,
        note: seller ? seller.note : null,
        nombreAvis: seller ? seller.nombreAvis : null,
        urlProfil: seller ? seller.urlProfil : null,
        vendeurNom: seller ? seller.nom : null,
        vendeurType: seller ? seller.type : null,
        vendeurId: seller ? seller.id : null,
        etat,
      };
    } catch { /* Ignorer */ }
  }
  return { description: null, livraison: null, mainPropre: null, note: null, etat: null, nombreAvis: null, urlProfil: null, vendeurNom: null, vendeurType: null, vendeurId: null };
}

// Applique les champs extraits d'une page de détail à une annonce SANS écraser
// une valeur déjà renseignée (non-nulle) par une valeur absente. Recalcule
// `deliveryType` dès qu'un des deux booléens de transaction a été touché.
// Fonction PURE (mutation de `ad` uniquement) → testable sans navigateur.
// Renvoie true si au moins un champ a été complété.
function applyDetailFields(ad, parsed) {
  let enriched = false;
  const fill = (key, val) => { if (val != null && ad[key] == null) { ad[key] = val; enriched = true; } };
  fill('livraison', parsed.livraison);
  fill('mainPropre', parsed.mainPropre);
  fill('vendeurNote', parsed.note);
  fill('nombreAvis', parsed.nombreAvis);
  fill('vendeurUrlProfil', parsed.urlProfil);
  fill('vendeurNom', parsed.vendeurNom);
  fill('vendeurType', parsed.vendeurType);
  fill('vendeurId', parsed.vendeurId);
  if (parsed.etat && !ad.etat) { ad.etat = parsed.etat; enriched = true; }
  if (parsed.livraison != null || parsed.mainPropre != null) {
    ad.deliveryType = adFields.computeDeliveryType(ad.livraison, ad.mainPropre);
  }
  return enriched;
}

function mergeDuplicates(ads, logger) {
  const byId = new Map();
  let noIdCount = 0;
  let dupCount = 0;
  for (const ad of ads) {
    if (!ad.id) {
      noIdCount++;
      continue;
    }
    if (byId.has(ad.id)) {
      const existing = byId.get(ad.id);
      const merged = mergeKeepingNonNull(existing, ad);
      byId.set(ad.id, merged);
      dupCount++;
    } else {
      byId.set(ad.id, ad);
    }
  }
  if (logger) logger.debug(`[mergeDuplicates] ${ads.length} annonce(s) en entrée | ${noIdCount} sans ID (ignorées) | ${dupCount} doublon(s) fusionné(s) | ${byId.size} unique(s) en sortie.`);
  return [...byId.values()];
}

// -------------------------------------------------------------------------
// ENRICHISSEMENT DES DESCRIPTIONS BATCHING IN-PAGE
// -------------------------------------------------------------------------

// Champs du modèle fournis UNIQUEMENT par la page de détail (jamais par la
// liste de recherche, mesuré sur fixtures). Une annonce ne justifie une
// requête de détail que pour l'un d'eux, ET seulement s'il est demandé.
const DETAIL_ONLY_MODEL_KEYS = ['vendeurNote', 'nombreAvis', 'vendeurUrlProfil', 'etat', 'livraison', 'mainPropre'];

/**
 * Résout la liste des champs demandés par le profil de données transmis au
 * pipeline (opts.profileId / opts.profileFields / opts.includeSellerData).
 * Retourne les clés du MODÈLE (normalizeAd) : les clés d'export sans homonyme
 * sont traduites via MODEL_KEY_FOR_EXPORT (`vendeurNbAvis` → `nombreAvis`).
 * @param {{profileId?:string, profileFields?:string[]|null, includeSellerData?:boolean}} opts
 * @returns {string[]} clés de modèle demandées
 */
function computeRequestedFields(opts) {
  const { getProfileFields } = require('../exporting/dataProfiles');
  const { MODEL_KEY_FOR_EXPORT, SELLER_FIELD_KEYS } = require('../exporting/exportFields');
  let fields = getProfileFields(opts.profileId || 'default', opts.profileFields || null);
  if (opts.includeSellerData === false) {
    fields = fields.filter((k) => !SELLER_FIELD_KEYS.has(k));
  }
  const resolved = new Set();
  for (const key of fields) {
    resolved.add(MODEL_KEY_FOR_EXPORT[key] || key);
  }
  return [...resolved];
}

/**
 * Renvoie la sous-liste des champs demandés qui ne proviennent QUE de la page
 * de détail. Fonction PURE (testable sans navigateur).
 * @param {string[]} requestedFields clés de modèle demandées
 * @returns {string[]}
 */
function detailFieldsNeeded(requestedFields) {
  const requested = new Set(requestedFields || []);
  const needed = new Set();
  for (const k of DETAIL_ONLY_MODEL_KEYS) {
    if (requested.has(k)) needed.add(k);
  }
  // `deliveryType` (clé d'export) est calculé à partir des DEUX booléens
  // internes `livraison`/`mainPropre` : demander deliveryType = demander la paire.
  if (requested.has('deliveryType')) {
    needed.add('livraison');
    needed.add('mainPropre');
  }
  return [...needed];
}

class DescriptionEnricher {
  constructor(opts, logger) {
    this.opts = opts;
    this.logger = logger;
    // Disjoncteur explicite : remplace les compteurs dispersés
    // (consecutiveBlocks/shouldStopAll). États normal→slowed→blocked→stopped.
    this.circuit = new CircuitBreaker({ blockThreshold: BLOCK_THRESHOLD });
    // Journal réseau structuré (compteurs objectifs pour report.json).
    this.journal = opts.journal || new NetworkJournal();
    // 🛑 FIX : UA FIXE pour toute la durée de l'enrichissement. Avant,
    // getRandomUserAgent() était appelé dans createStealthContext → UA différent
    // à chaque recyclage de contexte (tous les 200 produits). Le UA choisi ici
    // peut être fourni par HarCapturer (opts.userAgent) pour garantir la cohérence
    // d'empreinte avec la phase de capture (mêmes cookies + même UA → 403 évité).
    this._userAgent = opts.userAgent || getRandomUserAgent();
    // Empreinte client cohérente (UA ↔ Sec-CH-UA ↔ JS) partagée par tous les
    // contextes d'enrichissement ET utilisée pour les fetch de page de détail.
    this._profile = createStealthProfile(this._userAgent);
    // Annulation coopérative : le PipelineRunner envoie SIGINT au sous-processus.
    // Sans ce drapeau, Node quittait immédiatement (pas de handler SIGINT) →
    // les checkpoints d'enrichissement n'étaient pas rejoués. On intercepte le
    // signal pour terminer proprement la boucle et écrire les résultats partiels.
    this.cancelled = false;
    this._onSigint = () => {
      this.cancelled = true;
      // markCancelled (et non state='stopped' direct) : distingue une annulation
      // d'un blocage d'accès → stopInfo() reste null, pas d'exit code 3/4 ni de
      // « succès partiel » mensonger.
      this.circuit.markCancelled();
      this.logger.warn('⏹️ SIGINT reçu — arrêt de l\'enrichissement, sauvegarde des données partielles.');
    };
    process.once('SIGINT', this._onSigint);
    // Rate limiting adaptatif : ajuste dynamiquement les délais selon les
    // signaux du serveur (latence, 429/403, erreurs réseau). `baseDelayMs` est le
    // délai de BASE (= enrichMinDelayMs du preset, jamais 50-200 ms) ; le backoff
    // après blocage monte base × 2^N jusqu'à `blockBackoffMaxMs` (plafond élevé,
    // ex. 45 s) pour réellement freiner une rafale de 403/429.
    this.rateLimiter = new AdaptiveRateLimiter({
      baseDelayMs: opts.minDelayMs || 800,
      maxDelayMs: opts.maxDelayMs || 8000,
      blockMaxDelayMs: opts.blockBackoffMaxMs || opts.maxDelayMs || 8000,
      slowThresholdMs: 3000,
      logger,
    });
  }

  async fetchBatchInPage(page, batchItems) {
    // Filtre préventif : ne passe au navigateur que les URLs autorisées.
    // Si une URL est rejetée, elle est marquée comme erreur immédiatement.
    const safeItems = [];
    for (const item of batchItems) {
      if (isFetchUrlAllowed(item.url)) {
        safeItems.push(item);
      } else {
        this.logger.warn(`[DescriptionEnricher] URL bloquée (SSRF) : ${truncate(item.url, 80)}`);
      }
    }

    const sequential = this.opts.sequential === true;
    const fetchTimeoutMs = this.opts.fetchTimeoutMs || 15000;
    // En-têtes client crédibles (Accept, Accept-Language, Sec-CH-UA, Sec-Fetch-*,
    // Referer). Un fetch « nu » (sans ces en-têtes) est un signal de robot que
    // CloudFront/anti-bot exploite ; on reproduit la requête d'un vrai clic.
    const headers = clientHeadersFor(this._profile);
    return await page.evaluate(async ({ items, seq, timeoutMs, headers }) => {
      const results = {};
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

      async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const res = await fetch(url, { ...options, signal: controller.signal });
          return res;
        } catch (err) {
          if (err && err.name === 'AbortError') throw new Error(`fetch timeout (${timeoutMs}ms)`);
          throw err;
        } finally {
          clearTimeout(timer);
        }
      }

      if (seq) {
        for (let idx = 0; idx < items.length; idx++) {
          const item = items[idx];
          try {
            // Double vérification côté navigateur (défense en profondeur).
            const u = new URL(item.url);
            if (u.protocol !== 'http:' && u.protocol !== 'https:') {
              results[item.id] = { error: 'BLOCKED_URL' };
              continue;
            }
            const res = await fetchWithTimeout(item.url, { headers }, timeoutMs);
            if (!res.ok) {
              if (res.status === 403) {
                results[item.id] = { error: 'BLOCKED_403', status: 403 };
              } else if (res.status === 429) {
                // On remonte l'en-tête Retry-After tel quel : il sera interprété
                // par le main process (parseRetryAfterMs) qui applique une pause
                // inter-batch. Le délai n'est PAS appliqué côté navigateur pour
                // ne pas bloquer la page pendant plusieurs minutes.
                results[item.id] = { error: 'BLOCKED_429', status: 429, retryAfter: res.headers.get('retry-after') };
              } else {
                results[item.id] = { error: 'HTTP_' + res.status, status: res.status };
              }
            } else {
              const html = await res.text();
              results[item.id] = { html };
            }
          } catch (e) {
            results[item.id] = { error: e.message };
          }
          // indexOf() était O(n) → boucle O(n²) sur de gros lots ; l'index
          // courant remplace ce parcours (Thème 7 perf).
          if (idx < items.length - 1) {
            await sleep(800 + Math.random() * 1000);
          }
        }
      } else {
        const promises = items.map(async (item) => {
          try {
            const u = new URL(item.url);
            if (u.protocol !== 'http:' && u.protocol !== 'https:') {
              results[item.id] = { error: 'BLOCKED_URL' };
              return;
            }
            const res = await fetchWithTimeout(item.url, { headers }, timeoutMs);
            if (!res.ok) {
              if (res.status === 403) {
                results[item.id] = { error: 'BLOCKED_403', status: 403 };
              } else if (res.status === 429) {
                results[item.id] = { error: 'BLOCKED_429', status: 429, retryAfter: res.headers.get('retry-after') };
              } else {
                results[item.id] = { error: 'HTTP_' + res.status, status: res.status };
              }
            } else {
              const html = await res.text();
              results[item.id] = { html };
            }
          } catch (e) {
            results[item.id] = { error: e.message };
          }
        });
        await Promise.all(promises);
      }
      return results;
    }, { items: safeItems, seq: sequential, timeoutMs: fetchTimeoutMs, headers });
  }

  parseHtmlDescription(html, adId) {
    return parseHtmlDescription(html, adId);
  }

  async enrichAll(ads, writeOutputs) {
    // Cibles de l'enrichissement : toute annonce dont un champ DEMANDÉ par le
    // profil de données peut être amélioré via sa page de détail.
    //
    // Politique par profil (validée) :
    //   - Défaut : les champs du profil viennent tous de la liste de recherche.
    //     Seule la description peut y manquer → au plus une requête de détail
    //     par annonce sans description, JAMAIS pour les données vendeur/état.
    //   - Maximum : toutes les clés → les champs de détail (note vendeur, nombre
    //     d'avis, URL du profil, état, livraison, main propre) justifient une
    //     requête de détail dès qu'ils sont null.
    //   - Personnalisé : asservi aux champs réellement cochés. Les clés d'export
    //     sont traduites vers les clés du modèle via MODEL_KEY_FOR_EXPORT
    //     (`vendeurNbAvis` → `nombreAvis`) : aucun champ demandé n'est oublié.
    // L'exclusion « Données vendeur » (includeSellerData=false) retire les champs
    // vendeur des champs demandés (cohérent avec filterAdByFields).
    const requestedFields = computeRequestedFields(this.opts);
    const detailFieldNeeds = detailFieldsNeeded(requestedFields);
    const wantsDescription = requestedFields.includes('description');
    const needsDetail = (a) => {
      for (const f of detailFieldNeeds) {
        if (a[f] == null) return true;
      }
      return false;
    };
    const targets = ads.filter((a) => a.url && ((wantsDescription && !a.description) || needsDetail(a)));
    const noUrlCount = ads.filter((a) => !a.url).length;
    const alreadyHasDesc = ads.filter((a) => a.description).length;
    if (targets.length === 0) {
      this.logger.info('Toutes les annonces ont déjà une description !');
      this.logger.debug(`[DescriptionEnricher] Rien à faire : ${alreadyHasDesc} avec description, ${noUrlCount} sans URL.`);
      return;
    }

    this.logger.info(`\nExtraction des descriptions pour ${targets.length} annonce(s) (mode rapide parallèle)...`);
    this.logger.debug(`[DescriptionEnricher] Cibles : ${targets.length} | déjà avec description : ${alreadyHasDesc} | sans URL : ${noUrlCount} | concurrency : ${this.opts.concurrency || 10} | headless : ${this.opts.headless}`);

    const { chromium } = require('playwright');
    this.logger.debug(`[DescriptionEnricher] Lancement Chromium (headless=${this.opts.headless})...`);
    const t0Launch = Date.now();
    // Options durcies partagées (cf. stealthProfile.launchOptionsFor) :
    // `channel: 'chromium'` (Chromium complet embarqué) + `ignoreDefaultArgs`
    // retire `--enable-automation` (navigator.webdriver forcé côté moteur) +
    // args anti-détection. Même empreinte de lancement que la capture HAR.
    const browser = await chromium.launch(launchOptionsFor(this.opts.headless, null));
    this.logger.debug(`[DescriptionEnricher] Chromium lancé en ${formatMs(Date.now() - t0Launch)}.`);

    // Résolution de session centralisée (sessionPaths.js) : la session globale
    // (BASE_OUT_DIR/global-session.json) est prioritaire, sinon la session locale
    // du job (<jobDir>/session-state.json). Le chemin global est transmis par le
    // main process via --base-out-dir (le pipeline forké n'a pas accès à electron).
    const jobDir = path.dirname(this.opts.outDir); // outDir = <jobDir>/results
    const statePath = getJobSessionPathFromResults(this.opts.outDir);
    const baseOutDir = this.opts.baseOutDir || path.dirname(path.dirname(jobDir));
    const globalStatePath = getGlobalSessionPath(baseOutDir);

    const createStealthContext = async () => {
      const contextOptions = {
        userAgent: this._userAgent,
        locale: this._profile.locale,
        timezoneId: this._profile.timezoneId,
        viewport: { ...this._profile.viewport },
      };

      const sessionToUse = (fs.existsSync(globalStatePath) && !isSessionRestricted(baseOutDir)) ? globalStatePath : (fs.existsSync(statePath) ? statePath : null);
      if (sessionToUse) {
        contextOptions.storageState = sessionToUse;
        this.logger.debug(`[DescriptionEnricher] Session utilisée : ${sessionToUse}`);
      } else {
        if (fs.existsSync(globalStatePath) && isSessionRestricted(baseOutDir)) {
          this.logger.warn('[DescriptionEnricher] Session globale marquée RESTREINTE — non réutilisée (contexte vierge).');
        }
        this.logger.debug(`[DescriptionEnricher] Aucune session exploitable (ni ${path.basename(globalStatePath)}, ni ${path.basename(statePath)}) — contexte vierge.`);
      }

      const ctx = await browser.newContext(contextOptions);

      // Empreinte client cohérente : en-têtes Sec-CH-UA/Accept-Language + script
      // d'init anti-détection. Appliquée AVANT la création de la page pour que le
      // script d'init couvre la toute première navigation. Sans cela, le contexte
      // d'enrichissement se présentait comme un robot (webdriver, plugins vides,
      // pas de client hints) et se faisait bloquer (403 CloudFront) après
      // quelques dizaines de pages.
      await applyStealthToContext(ctx, this._profile);

      const p = await ctx.newPage();

      await p.route('**/*', (route) => {
        if (['image', 'media', 'font', 'stylesheet'].includes(route.request().resourceType())) {
          return route.abort();
        }
        // Défense en profondeur (anti-SSRF) : bloque toute sous-requête vers une
        // destination structurellement dangereuse (IP privée/locale, schéma
        // exotique) avant qu'elle ne quitte la machine.
        const reqUrl = route.request().url();
        if (!/^(data|blob|about|devtools|chrome|chrome-extension):/.test(reqUrl)) {
          let checkUrl = reqUrl;
          if (reqUrl.startsWith('ws://')) checkUrl = 'http://' + reqUrl.slice(5);
          else if (reqUrl.startsWith('wss://')) checkUrl = 'https://' + reqUrl.slice(6);
          const dest = isSafeFetchDestination(checkUrl);
          if (!dest.safe) {
            this.logger.warn(`[security] Sous-requête bloquée (${dest.reason}) : ${truncate(reqUrl, 100)}`);
            return route.abort();
          }
        }
        return route.continue();
      });

      const t0Goto = Date.now();
      await p.goto('https://www.leboncoin.fr', { waitUntil: 'domcontentloaded', timeout: 20000 }).catch((e) => {
        this.logger.warn(`[DescriptionEnricher] Navigation initiale vers leboncoin.fr échouée : ${e.message} — le contexte reste toutefois utilisable pour les fetch in-page.`);
      });
      this.logger.debug(`[DescriptionEnricher] Page d'accueil chargée en ${formatMs(Date.now() - t0Goto)}.`);
      await sleep(1500);
      return { ctx, p };
    };

    let setup;
    let context;
    let page;
    try {
      setup = await createStealthContext();
      context = setup.ctx;
      page = setup.p;

    let done = 0;
    let successCount = 0;
    let notFoundCount = 0;
    let httpErrorCount = 0;
    let blockedCount = 0;
    let rateLimitedCount = 0;
    // Délai minimal imposé par le serveur (Retry-After) à respecter avant toute
    // nouvelle requête. Appliqué comme pause inter-batch, en plus du délai
    // adaptatif : jamais de reprise avant le délai indiqué par le serveur.
    let pendingRetryAfterMs = 0;
    // Concurrence effective : démarre au maximum autorisé (politique du mode
    // choisi, bornée à MAX_CONCURRENCY = 20) et peut être RÉDUITE temporairement
    // en cas de blocage. Elle n'est jamais relevée au-dessus du maximum. La
    // boucle est pilotée par un curseur (`cursor`) plutôt que par `i += concurrency`
    // : réduire la taille de lot en cours de route ne réindexe donc pas les
    // annonces déjà traitées.
    const maxConcurrency = this.opts.concurrency || 10;
    let effectiveConcurrency = maxConcurrency;
    let cursor = 0;
    let batchIndex = 0;

    while (cursor < targets.length) {
      if (this.circuit.shouldStop() || this.cancelled) {
        this.logger.debug(`[DescriptionEnricher] Arrêt demandé (circuit=${this.circuit.state}, cancelled=${this.cancelled}) — sortie de la boucle à ${done}/${targets.length}.`);
        break;
      }

      const batch = targets.slice(cursor, cursor + effectiveConcurrency);
      cursor += batch.length;
      const batchItems = batch.map((a) => ({ id: a.id, url: a.url }));
      batchIndex++;
      this.logger.debug(`[DescriptionEnricher] Batch ${batchIndex} : ${batch.length} annonce(s) (concurrence effective ${effectiveConcurrency}) — IDs [${batchItems.map((b) => b.id).join(', ')}]`);

      const t0Batch = Date.now();
      const results = await this.fetchBatchInPage(page, batchItems);
      this.logger.debug(`[DescriptionEnricher] Batch ${batchIndex} terminé en ${formatMs(Date.now() - t0Batch)} — ${Object.keys(results).length}/${batch.length} réponses.`);

      for (const ad of batch) {
        done++;
        const res = results[ad.id];

        if (res && res.html) {
          // Page de refus CloudFront servie en HTTP 200 : ce n'est PAS une page de
          // détail valide. On la classe comme un blocage d'accès (compté + circuit)
          // au lieu de la traiter comme une description introuvable.
          const cfBlock = detectCloudFrontBlock(res.html);
          if (cfBlock.blocked) {
            blockedCount++;
            this.journal.recordBlock(ad.url, 403);
            const cfErr = createError(ErrorCodes.HTTP_ACCESS_REFUSED,
              `Page de refus ${cfBlock.provider} (marqueur « ${cfBlock.marker} ») sur ${ad.id}`,
              { adId: ad.id, url: ad.url, provider: cfBlock.provider, marker: cfBlock.marker });
            this.logger.warn(`🛑 [${done}/${targets.length}] [${cfErr.code}] ${cfErr.message}`);
            const mustStop = this.circuit.recordBlock(403, ErrorCodes.HTTP_403);
            if (mustStop) {
              this.logger.warn('\n🛑 Blocage détecté. Arrêt préventif.');
              break;
            }
            continue;
          }
          // Page « Accès temporairement restreint » servie en HTTP 200 : refus
          // DURABLE (pas un défi). On l'arrête immédiatement (circuit → stopped)
          // sans la compter comme une description introuvable.
          const restriction = detectRestrictionPage(res.html);
          if (restriction.restricted) {
            blockedCount++;
            this.journal.recordBlock(ad.url, 403);
            const restrErr = createError(ErrorCodes.ACCESS_RESTRICTED,
              `Accès restreint par le site (marqueur « ${restriction.marker} ») sur ${ad.id}`,
              { adId: ad.id, url: ad.url, marker: restriction.marker });
            this.logger.warn(`🛑 [${done}/${targets.length}] [${restrErr.code}] ${restrErr.message}`);
            this.circuit.recordBlock(403, ErrorCodes.ACCESS_RESTRICTED);
            this.logger.warn('\n🛑 Accès restreint par le site. Arrêt préventif de l\'enrichissement.');
            break;
          }
          const parsed = this.parseHtmlDescription(res.html, ad.id);
          // Enrichissement des champs extraits de la page de détail, sans jamais
          // écraser une valeur déjà renseignée (voir applyDetailFields).
          const enriched = applyDetailFields(ad, parsed);

          if (parsed.description) {
            const text = String(parsed.description);
            ad.description = text;
            successCount++;
            this.circuit.recordSuccess();
            this.journal.recordDetailRequest();
            this.logger.info(`✅ [${done}/${targets.length}] ${(ad.title || '').slice(0, 50)}`);
          } else if (enriched) {
            successCount++;
            this.circuit.recordSuccess();
            this.journal.recordDetailRequest();
            this.logger.info(`✅ [${done}/${targets.length}] ${(ad.title || '').slice(0, 50)} (attributs enrichis, description absente)`);
          } else {
            notFoundCount++;
            this.logger.warn(`⚠️ [${done}/${targets.length}] Description non trouvée sur ${ad.id}`);
            this.logger.debug(`[DescriptionEnricher] HTML reçu (${formatBytes(res.html.length)}) mais pas de __NEXT_DATA__ ou pas de body pour l'ID ${ad.id}.`);
          }
        } else if (res && (res.error === 'BLOCKED_403' || res.error === 'BLOCKED_429')) {
          const is429 = res.error === 'BLOCKED_429';
          const httpStatus = is429 ? 429 : 403;
          blockedCount++;
          if (is429) {
            rateLimitedCount++;
            this.journal.recordBlock(ad.url, 429);
            // Retry-After : pause inter-batch (max avec le délai adaptatif),
            // appliquée APRÈS le traitement du lot. On ne relance jamais avant
            // le délai indiqué par le serveur.
            const ra = parseRetryAfterMs(res.retryAfter);
            if (ra != null && ra > pendingRetryAfterMs) {
              pendingRetryAfterMs = ra;
              this.logger.warn(`⏳ Retry-After reçu (HTTP 429) : pause de ${Math.round(ra / 1000)}s avant toute nouvelle requête.`);
            }
          } else {
            this.journal.recordBlock(ad.url, 403);
          }
          const blockCode = is429 ? ErrorCodes.HTTP_429 : ErrorCodes.HTTP_403;
          const blockErr = createError(blockCode, `${is429 ? 'Requête limitée (HTTP 429)' : 'Bloqué (HTTP 403)'} sur ${ad.id} — ${truncate(ad.url, 60)}`, { adId: ad.id, url: ad.url, httpStatus });
          this.logger.warn(`🛑 [${done}/${targets.length}] [${blockErr.code}] ${is429 ? 'Requête limitée (HTTP 429)' : 'Bloqué (HTTP 403)'} sur ${ad.id} — ${truncate(ad.url, 60)}`);
          const mustStop = this.circuit.recordBlock(httpStatus, blockCode);
          if (mustStop) {
            this.logger.warn('\n🛑 Blocage détecté. Arrêt préventif.');
            this.logger.debug(`[DescriptionEnricher] Raison arrêt : ${this.circuit.consecutiveBlocks} blocages consécutifs (seuil=${this.circuit.blockThreshold}). ${blockedCount} blocages au total.`);
            break;
          }
        } else if (res && res.error && res.error.startsWith('HTTP_')) {
          httpErrorCount++;
          this.circuit.recordError();
          this.journal.recordError();
          const httpStatus = parseInt(res.error.replace('HTTP_', ''), 10);
          const httpCode = httpStatus === 404 ? ErrorCodes.HTTP_404 : httpStatus >= 500 ? ErrorCodes.HTTP_500 : ErrorCodes.HTTP_UNKNOWN;
          const httpErr = createError(httpCode, `HTTP ${httpStatus} sur ${ad.id}`, { adId: ad.id, httpStatus });
          this.logger.warn(`⚠️ [${done}/${targets.length}] [${httpErr.code}] HTTP ${httpStatus} sur ${ad.id}`);
        } else if (res && res.error) {
          httpErrorCount++;
          this.circuit.recordError();
          this.journal.recordError();
          const fetchErr = createError(ErrorCodes.NET_CONNECTION_FAILED, `Erreur fetch sur ${ad.id} : ${res.error}`, { adId: ad.id, error: res.error });
          this.logger.warn(`⚠️ [${done}/${targets.length}] [${fetchErr.code}] Erreur fetch sur ${ad.id} : ${res.error}`);
        } else {
          httpErrorCount++;
          this.circuit.recordError();
          this.journal.recordError();
          this.logger.warn(`⚠️ [${done}/${targets.length}] Aucune réponse reçue pour ${ad.id}`);
        }
      }

      if (done % 10 === 0) writeOutputs(ads);
      // Rate limiting adaptatif : on signale le résultat du batch au limiteur
      // qui ajuste dynamiquement le délai (backoff exponentiel si blocage,
      // accélération si succès rapides). Remplace le randomDelay fixe.
      const batchDuration = Date.now() - t0Batch;
      const batchHas403 = batch.some((ad) => results[ad.id]?.error === 'BLOCKED_403');
      const batchHas429 = batch.some((ad) => results[ad.id]?.error === 'BLOCKED_429');
      const batchHadBlock = batchHas403 || batchHas429;
      const batchHadError = batch.some((ad) => {
        const e = results[ad.id]?.error;
        return e && e !== 'BLOCKED_403' && e !== 'BLOCKED_429' && !e.startsWith('HTTP_');
      });
      // Réduction ADAPTATIVE de la concurrence : dès qu'un blocage est observé
      // (403/429), on réduit la taille des lots suivants pour freiner la cadence
      // sans interrompre le job. La concurrence ne remonte JAMAIS au-dessus du
      // maximum et le backoff temporel est déjà géré par le rate limiter.
      if (batchHas429 || batchHas403) {
        const next = nextConcurrencyAfterBlock(effectiveConcurrency, { is429: batchHas429 });
        if (next < effectiveConcurrency) {
          this.logger.warn(`🐢 ${batchHas429 ? 'Limitation de débit (429)' : 'Accès refusé (403)'} : concurrence réduite ${effectiveConcurrency} → ${next} pour la suite.`);
          effectiveConcurrency = next;
        }
      }

      if (batchHadBlock) {
        await this.rateLimiter.waitAfter({ durationMs: batchDuration, blocked: true, status: batchHas429 ? 429 : 403 });
      } else if (batchHadError) {
        await this.rateLimiter.waitAfter({ durationMs: batchDuration, error: true });
      } else {
        await this.rateLimiter.waitAfter({ durationMs: batchDuration });
      }

      // Respect strict de Retry-After (429) : pause inter-batch AU MOINS égale
      // au délai demandé par le serveur, en plus du délai adaptatif ci-dessus.
      // On ne reprend jamais avant l'échéance indiquée par le serveur.
      if (pendingRetryAfterMs > 0) {
        this.logger.warn(`⏳ Pause inter-batch imposée par le serveur (Retry-After) : ${Math.round(pendingRetryAfterMs / 1000)}s.`);
        await sleep(pendingRetryAfterMs);
        pendingRetryAfterMs = 0;
      }

      if (done > 0 && done % this.opts.recycleContextEvery === 0 && cursor < targets.length) {
        this.logger.info(`🔄 Purge mémoire RAM (${done} items)...`);
        // Sauvegarde préventive AVANT le recyclage : si createStealthContext()
        // échoue pendant le recyclage (contexte Playwright instable après un
        // long run), on ne perd pas les descriptions déjà récupérées depuis le
        // dernier writeOutputs.
        writeOutputs(ads);
        await page.close().catch(() => {});
        await context.close().catch(() => {});
        await sleep(1000);
        try {
          setup = await createStealthContext();
          context = setup.ctx;
          page = setup.p;
        } catch (recycleErr) {
          // Recyclage impossible : on ne peut pas continuer à enrichir (le
          // navigateur est dans un état instable). On sauvegarde ce qu'on a et
          // on sort proprement plutôt que de crasher et perdre le job entier.
          this.logger.warn(`🛑 Recyclage contexte échoué : ${recycleErr.message} — arrêt de l'enrichissement, données sauvegardées.`);
          this.logger.debug(`[DescriptionEnricher] Détail échec recyclage : ${describeError(recycleErr)}`);
          context = null;
          page = null;
          break;
        }
      }
    }

    writeOutputs(ads);
    this.logger.info(`Session terminée : ${successCount}/${targets.length} récupérées.`);
    const stop = this.circuit.stopInfo();
    this.logger.debug(`[DescriptionEnricher] Bilan final : ${successCount} réussies | ${notFoundCount} sans description trouvée | ${blockedCount} bloquées (403/429) dont ${rateLimitedCount} limitées (429) | ${httpErrorCount} autres erreurs HTTP/fetch | circuit=${this.circuit.state}${stop ? ` (raison=${stop.reason}, HTTP ${stop.status || '?'})` : ''}.`);
    // Signal d'arrêt STRUCTURÉ (machine-lisible) : permet au main process de
    // rapporter un succès partiel SANS heuristique de texte fragile. Format
    // stable : « [STOP_REASON] code=... status=... reason=... ».
    if (stop) {
      const code = stop.code || (stop.status === 429 ? 'HTTP_429' : 'HTTP_403');
      this.logger.warn(`[STOP_REASON] code=${code} status=${stop.status || ''} reason=${stop.reason} consecutiveBlocks=${stop.consecutiveBlocks}`);
    }
    return { circuit: this.circuit.snapshot(), stopInfo: stop };
    } finally {
      process.removeListener('SIGINT', this._onSigint);
      // Garanti la fermeture du navigateur/contexte/page même en cas d'erreur
      // (ex. createStealthContext ou fetchBatchInPage lance) — sinon Chromium
      // restait orphan (processus zombie) et la RAM/sockets fuyaient.
      await page?.close().catch(() => {});
      await context?.close().catch(() => {});
      await browser.close().catch(() => {});
    }
  }
}

// -------------------------------------------------------------------------
// EXPORTATION DES FICHIERS
// -------------------------------------------------------------------------

function _fmtDate(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return null;
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

// toReadableBlock : importé depuis services/exporting/exportFields (supporte
// le mode Défaut / Personnalisé). L'ancienne implémentation locale a été
// supprimée pour éviter le shadowing.

function writeOutputsFactory(outDir, opts) {
  const jsonPath = path.join(outDir, 'annonces.json');
  const txtPath = path.join(outDir, 'annonces.txt');

  // Détermine la liste effective de champs à exporter selon le profil.
  // - profileId='default'  → DEFAULT_PROFILE_FIELDS (champs essentiels).
  // - profileId='maximum'  → toutes les clés (ALL_FIELD_KEYS).
  // - profileId='custom'   → uniquement opts.profileFields (validés).
  // - opts.profileFields=null/[] en custom → fallback sur les essentiels.
  function _resolveFields() {
    if (opts.profileId === 'custom') {
      if (Array.isArray(opts.profileFields) && opts.profileFields.length > 0) {
        return opts.profileFields;
      }
      // Mode custom mais aucun champ fourni → on garde au moins les essentiels
      // (id + title + prix + url + description) plutôt qu'un fichier vide.
      return ['id', 'title', 'url', 'prix', 'description'];
    }
    if (opts.profileId === 'maximum') {
      return null; // null = toutes les clés (profil Maximum)
    }
    // Profil Défaut : on restreint aux champs essentiels.
    return DEFAULT_PROFILE_FIELDS;
  }

  const exportOptions = opts.includeSellerData === false ? { excludeSellerData: true } : {};

  // Champs internes au pipeline : nécessaires en mémoire (mergeDuplicates se sert
  // de `raw` pour garder la version la plus riche), mais ils ne doivent JAMAIS
  // être écrits dans annonces.json/txt. `raw` est l'objet brut Leboncoin complet
  // (jusqu'à plusieurs Ko par annonce, avec des données non prévues au modèle) et
  // `extractionErrors` est un détail de diagnostic interne. En profil Maximum,
  // filterAdByFields renvoie l'objet tel quel (fields=null) → ces champs
  // fuiteraient sans ce nettoyage. `livraison`/`mainPropre` sont les deux
  // booléens internes unifiés en `deliveryType` : la convention du modèle impose
  // qu'ils n'apparaissent plus dans les exports. Aucun consommateur (renderer,
  // historique, stats) ne les lit.
  const INTERNAL_AD_FIELDS = ['raw', 'extractionErrors', 'livraison', 'mainPropre'];

  function stripInternalFields(ad) {
    if (!ad || typeof ad !== 'object') return ad;
    let copy = ad;
    for (const k of INTERNAL_AD_FIELDS) {
      if (k in copy) {
        if (copy === ad) copy = { ...ad };
        delete copy[k];
      }
    }
    return copy;
  }

  return function writeOutputs(ads) {
    for (const ad of ads) {
      if (ad && typeof ad === 'object') {
        if (!ad.dateScraping) ad.dateScraping = new Date().toISOString();
      }
    }
    const fields = _resolveFields();
    // Nettoie les champs internes AVANT tout filtrage/écriture. En profil Maximum
    // (fields=null) les annonces sont écrites telles quelles, donc ce nettoyage
    // est le seul rempart contre la fuite de `raw`/`extractionErrors`.
    const cleanAds = ads.map(stripInternalFields);
    // JSON : on filtre chaque annonce pour respecter strictement le profil
    // (seuls les champs sélectionnés sont conservés en clair). fields=null
    // signifie « toutes les clés » (profil Maximum) → objet tel quel.
    const jsonAds = fields ? cleanAds.map((a) => filterAdByFields(a, fields, exportOptions)) : cleanAds;
    writeWithChecksum(jsonPath, jsonAds, null, 2);
    atomicWriteFileSync(txtPath, cleanAds.map((a, i) => toReadableBlock(a, i, fields, exportOptions)).join('\n'));
    // Méta-données d'export (profil + liste de champs).
    const meta = {
      version: 2,
      profileId: opts.profileId || 'default',
      fields: fields || null,
      includeSellerData: opts.includeSellerData !== false,
      generatedAt: new Date().toISOString(),
    };
    writeWithChecksum(path.join(outDir, 'export-meta.json'), meta, null, 2);
  };
}

module.exports = { detectStructureChanges, normalizeAd, looksLikeAd, parseHtmlDescription, findAdsIterative, mergeKeepingNonNull, applyDetailFields, parseRetryAfterMs, isFetchUrlAllowed, nextConcurrencyAfterBlock, computeRequestedFields, detailFieldsNeeded };

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Erreur CLI : ${err.message}`);
    // Exit code 1 (erreur) : le PipelineRunner doit savoir que le pipeline a
    // échoué, sinon il voit code 0 et croit que tout s'est bien passé.
    throw err;
  }

  // Politique de scraping (config/scraping.js) : source unique de vérité, choisie
  // par le mode de vitesse transmis par le main process (`--speed`). Par défaut,
  // mode « moyen » (prudent). Un mode inconnu retombe sur « moyen ». La
  // concurrence est bornée à MAX_CONCURRENCY (20) et le délai d'enrichissement
  // est au moins égal à `enrichMinDelayMs` du preset (jamais 50-200 ms).
  const policy = getScrapingPolicy(opts.speed);
  opts.concurrency = clampConcurrency(policy.concurrency);
  opts.minDelayMs = policy.enrichMinDelayMs;
  opts.maxDelayMs = policy.enrichMaxDelayMs;
  // Plafond du backoff d'enrichissement après blocage : centralisé et BORNÉ par
  // clampBlockBackoffMs (plancher = enrichMinDelayMs, plafond = 45 s). Un paramètre
  // externe absolu, nul, négatif ou minuscule ne peut JAMAIS réduire le délai de
  // sécurité ; une valeur excessive est ramenée au plafond.
  opts.blockBackoffMaxMs = clampBlockBackoffMs(opts.blockBackoffMaxMs, policy);
  opts.speed = policy.mode;
  opts.sequential = false;

  const ts = () => new Date().toLocaleTimeString();
  const logger = {
    debug: (msg) => console.log(`[${ts()}] [DEBUG] ${msg}`),
    info: (msg) => console.log(`[${ts()}] [INFO] ${msg}`),
    warn: (msg) => console.log(`\x1b[33m[${ts()}] [WARN] ${msg}\x1b[0m`),
    error: (msg) => console.log(`\x1b[31m[${ts()}] [ERROR] ${msg}\x1b[0m`),
  };

  // Journal réseau structuré (compteurs objectifs pour report.json) + rapport
  // de job (durées par phase, compteurs, codes d'erreur, pages réussies/échouées).
  const journal = new NetworkJournal();
  const t0Main = Date.now();
  const report = {
    schemaVersion: 1,
    generatedAt: null,
    harPath: opts.harPath,
    outDir: opts.outDir,
    speed: policy.mode,
    profileId: opts.profileId || 'default',
    phases: {},
    counts: {},
    circuit: null,
    circuitStop: null,
    journal: null,
    performance: null,
    exitCode: 0,
  };
  function writeReport() {
    report.generatedAt = new Date().toISOString();
    report.journal = journal.snapshot();
    try {
      writeWithChecksum(path.join(opts.outDir, 'report.json'), report, null, 2);
    } catch (e) {
      logger.warn(`[main] Écriture report.json échouée : ${e.message}`);
    }
  }

  logger.info(`=== Pipeline Leboncoin (Mode: ${policy.label} — concurrence=${opts.concurrency}, délai pages=${policy.minPageDelayMs}-${policy.maxPageDelayMs}ms) ===`);
  logger.debug(`[main] Options : harPath=${opts.harPath} | outDir=${opts.outDir} | headless=${opts.headless}  noDesc=${opts.noDesc} | limit=${opts.limit ?? '(aucun)'} | fresh=${opts.fresh} | mode=${policy.mode} | concurrency=${opts.concurrency} | minDelay=${opts.minDelayMs} | maxDelay=${opts.maxDelayMs} | profileId=${opts.profileId || 'default'} | profileFields=${opts.profileFields ? `[${opts.profileFields.join(', ')}]` : '(selon profil)'} | includeSellerData=${opts.includeSellerData}`);

  const writeOutputs = writeOutputsFactory(opts.outDir, opts);
  const jsonPath = path.join(opts.outDir, 'annonces.json');

  let ads;
  if (fs.existsSync(jsonPath) && !opts.fresh) {
    logger.info('annonces.json existant trouvé -> Reprise automatique.');
    logger.debug(`[main] Reprise depuis : ${jsonPath}`);
    try {
      ads = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    } catch (err) {
      logger.error(`[main] annonces.json corrompu (${err.message}) -> re-scraping complet.`);
      ads = null;
    }
    if (ads) logger.debug(`[main] ${summarizeAds(ads)}`);
  } else {
    logger.debug(`[main] Étape 1/3 : Chargement du HAR depuis ${opts.harPath}`);
    const entries = loadHar(opts.harPath, logger);

    logger.debug(`[main] Étape 2/3 : Extraction des réponses JSON depuis ${entries.length} entrée(s) HAR`);
    const jsonResponses = getJsonResponses(entries, logger);

    if (jsonResponses.length === 0) {
      const parseErr = createError('PARSE_NO_ADS', 'Aucune réponse JSON exploitable trouvée dans le HAR');
      logger.error(`[${parseErr.code}] Aucune réponse JSON exploitable trouvée dans le HAR.`);
      logger.warn(`[main] Causes possibles : (1) Leboncoin a bloqué la recherche (captcha/403) durant la capture HAR ; (2) structure du HAR différente de celle attendue ; (3) le fichier HAR est vide ou corrompu.`);
      logger.debug(`[main] Diagnostic : ${summarizeHarEntries(entries)}`);
      // Exit code 2 : échec explicite « aucune donnée exploitable ». Distinct de
      // 0 (succès) et 1 (erreur fatale) pour que PipelineRunner ne présente PAS
      // un run vide comme un succès complet.
      process.exitCode = 2;
      report.exitCode = 2;
      report.counts = { harEntries: entries.length, jsonResponses: 0, rawAds: 0, normalized: 0, unique: 0 };
      report.phases = { parseMs: Date.now() - t0Main };
      writeReport();
      return;
    }

    logger.debug(`[main] Étape 3/3 : Recherche d'annonces dans ${jsonResponses.length} réponse(s) JSON`);
    const rawAds = [];
    let responseWithAds = 0;
    for (const r of jsonResponses) {
      const found = findAdsIterative(r.data, logger);
      if (found.length > 0) responseWithAds++;
      for (const f of found) rawAds.push(f);
    }
    logger.debug(`[main] ${rawAds.length} objet(s) annonce brut(s) trouvé(s) dans ${responseWithAds}/${jsonResponses.length} réponse(s) JSON.`);

    if (rawAds.length === 0) {
      const noAdsErr = createError('PARSE_NO_ADS', 'Aucun objet annonce trouvé dans les réponses JSON (les données HAR ne contiennent pas le format attendu)');
      logger.warn(`[${noAdsErr.code}] Aucun objet annonce trouvé dans les réponses JSON (les données HAR ne contiennent pas le format attendu).`);
      logger.debug(`[main] Cela peut arriver si Leboncoin a changé sa structure JSON ou si la capture HAR a intercepté une page d'erreur au lieu des résultats de recherche.`);
    } else {
      detectStructureChanges(rawAds, logger);
    }

    const beforeFilter = rawAds.length;
    const normalized = rawAds.map(normalizeAd).filter((a) => a.id || a.title);
    const filteredOut = beforeFilter - normalized.length;
    if (filteredOut > 0) {
      const emptyErr = createError('AD_EMPTY', `${filteredOut} objet(s) sans ID ni titre supprimé(s) après normalisation (${beforeFilter} → ${normalized.length})`);
      logger.debug(`[main] [${emptyErr.code}] ${emptyErr.message}`);
    }

    ads = mergeDuplicates(normalized, logger);

    if (ads.length === 0) {
      const emptyErr = createError('PARSE_NO_ADS', '0 annonce extraite de ce HAR');
      logger.error(`[${emptyErr.code}] 0 annonce extraite de ce HAR.`);
      logger.warn(`[main] Récapitulatif diagnostic : ${entries.length} entrées HAR | ${jsonResponses.length} JSON parsés | ${rawAds.length} annonces brutes | ${normalized.length} après normalisation | 0 après déduplication.`);
      logger.warn(`[main] Causes probables : page de recherche non chargée, réponse réseau absente, données reçues mais ne contenant pas d'annonces, ou filtre ayant tout supprimé.`);
      process.exitCode = 2;
      report.exitCode = 2;
      report.counts = { harEntries: entries.length, jsonResponses: jsonResponses.length, rawAds: rawAds.length, normalized: normalized.length, unique: 0 };
      report.phases = { parseMs: Date.now() - t0Main };
      writeReport();
      return;
    }

    writeOutputs(ads);
    logger.info(`Étape HAR -> Annonces terminée : ${ads.length} annonces extraites.`);
    // Métriques structurées (compteurs cohérents pour le résumé de session) :
    // annonces brutes → normalisées → uniques après déduplication.
    logger.info(`[METRICS] ${ads.length} annonces extraites uniques (${normalized.length} normalisées, ${Math.max(0, normalized.length - ads.length)} doublons fusionnés).`);
    const dtLivraison = ads.filter((a) => a.deliveryType === 'livraison').length;
    const dtMainPropre = ads.filter((a) => a.deliveryType === 'main_propre').length;
    const dtLesDeux = ads.filter((a) => a.deliveryType === 'les_deux').length;
    const dtAucun = ads.filter((a) => a.deliveryType === 'aucun').length;
    const dtInconnu = ads.filter((a) => a.deliveryType === 'inconnu' || !a.deliveryType).length;
    logger.debug(`[main] ${summarizeAds(ads)}`);
    logger.debug(`[main] Type de remise : ${dtLivraison} livraison | ${dtMainPropre} main_propre | ${dtLesDeux} les_deux | ${dtAucun} aucun | ${dtInconnu} inconnu.`);
  }

  if (opts.limit) {
    logger.debug(`[main] Application de la limite : ${ads.length} → ${Math.min(opts.limit, ads.length)} annonces.`);
    ads = ads.slice(0, opts.limit);
  }

  if (!opts.noDesc) {
    logger.debug(`[main] Lancement de l'enrichissement des descriptions...`);
    const t0Enrich = Date.now();
    // Le journal réseau est partagé avec l'enrichisseur (requêtes de détail).
    const enricher = new DescriptionEnricher({ ...opts, journal }, logger);
    const enrichResult = await enricher.enrichAll(ads, writeOutputs);
    report.phases.enrichMs = Date.now() - t0Enrich;
    if (enrichResult) {
      report.circuit = enrichResult.circuit;
      report.circuitStop = enrichResult.stopInfo;
      // Code de sortie STRUCTURÉ : 3 = accès refusé (403), 4 = débit limité
      // (429). Le PipelineRunner les classe déjà (HTTP_ACCESS_REFUSED /
      // HTTP_RATE_LIMITED) → le main process peut rapporter un succès partiel
      // honnête sans heuristique de texte.
      if (enrichResult.stopInfo) {
        process.exitCode = enrichResult.stopInfo.status === 429 ? 4 : 3;
      }
    }
  } else {
    logger.debug(`[main] Enrichissement des descriptions ignoré (option --no-desc).`);
  }

  writeOutputs(ads);
  report.counts = {
    ...(report.counts || {}),
    ads: ads.length,
    descriptions: ads.filter((a) => a.description).length,
  };
  report.exitCode = process.exitCode || 0;

  // Mesures de performance reproductibles (comparaison avant/après) : durée
  // totale, débit d'annonces/minute, durée moyenne par annonce, pic mémoire.
  // Ces valeurs sont OBSERVÉES, jamais estimées.
  const totalMs = Date.now() - t0Main;
  const rssMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
  report.performance = {
    totalMs,
    adsProcessed: ads.length,
    adsPerMinute: totalMs > 0 ? Math.round((ads.length * 60000) / totalMs) : null,
    avgMsPerAd: ads.length > 0 ? Math.round(totalMs / ads.length) : null,
    peakRssMb: rssMb,
  };

  writeReport();
  logger.info('\n✅ Opération terminée avec succès.');
  logger.debug(`[main] Bilan final : ${summarizeAds(ads)}`);
}

// Exécution CLI UNIQUEMENT si le fichier est lancé directement (ou forké).
// Sans cette garde, un simple `require('leboncoin-pipeline')` (tests, usage en
// bibliothèque) déclenchait main() → parseArgs sans .har → sortie code 1 et
// processus « planté » à l'import.
if (require.main === module) {
  main().catch((err) => {
    console.error('Erreur fatale :', err.stack || err.message);
    // Exit code 1 : le PipelineRunner doit savoir que le pipeline a échoué.
    process.exitCode = 1;
  });
}