'use strict';

/**
 * Empreinte client cohérente — IDENTITÉ RÉELLE DU NAVIGATEUR (décision validée).
 *
 * POURQUOI CE MODULE
 * ------------------
 * Après décision explicite de l'utilisateur (assouplissement), ce module ne
 * cherche PLUS à masquer l'automatisation. Il se limite à :
 *   1. annoncer une identité HONNÊTE : User-Agent aligné sur la version RÉELLE
 *      du Chromium embarqué (l'ancien UA périmé mentait sur le moteur) ;
 *   2. envoyer les en-têtes qu'un vrai Chrome émet toujours (Sec-CH-UA,
 *      Accept-Language, Sec-Fetch-*, Referer) — leur absence est un signal
 *      d'automatisation trivial, leur présence est de la simple cohérence ;
 *   3. une locale/fuseau/viewport réalistes (fr-FR, Europe/Paris) ;
 *   4. DÉTECTER honnêtement les refus (CloudFront, « Accès temporairement
 *      restreint », CAPTCHA, HTTP nu) pour arrêter proprement au lieu de boucler.
 *
 * CE QUI A ÉTÉ RETIRÉ (dissimulation, décision validée)
 * ----------------------------------------------------
 *   - le script d'init (webdriver=false forcé, plugins factices, window.chrome
 *     artificiel, permissions patchées, userAgentData installé, WebGL falsifié) ;
 *   - le retrait de `--enable-automation` et les args anti-détection
 *     (`AutomationControlled`, `--disable-infobars`) — le navigateur se présente
 *     comme ce qu'il est ;
 *   - toute autre mesure de masquage. En contrepartie, si le site classe le
 *     client comme robot, la détection (`detectCloudFrontBlock`,
 *     `detectRestrictionPage`, taxonomie `_detectAccessBlock`) le signale
 *     honnêtement et l'app s'arrête proprement.
 *
 * Aucune dépendance `electron` : importable par le pipeline forké.
 */

const fs = require('fs');
const path = require('path');

// ─────────────────────────────────────────────────────────────────────────────
// Version réelle du moteur Chromium embarqué (source de vérité de l'empreinte)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Lit la version majeure du Chromium réellement embarqué depuis `browsers.json`
 * de playwright-core. Aligner l'UA annoncé sur le moteur réel supprime
 * l'incohérence UA ↔ comportement.
 * @returns {string|null}
 */
function resolveChromiumMajorVersion() {
  try {
    const coreEntry = require.resolve('playwright-core');
    const browsersJson = path.join(path.dirname(coreEntry), 'browsers.json');
    const data = JSON.parse(fs.readFileSync(browsersJson, 'utf8'));
    const entry = (data.browsers || []).find((b) => b.name === 'chromium');
    if (entry && entry.browserVersion) return String(entry.browserVersion).split('.')[0];
  } catch { /* repli ci-dessous */ }
  return null;
}

const CHROMIUM_MAJOR = resolveChromiumMajorVersion();

function majorFromUserAgent(ua) {
  const m = /Chrome\/(\d+)/.exec(String(ua || ''));
  return m ? m[1] : null;
}

function platformFromUserAgent(ua) {
  const s = String(ua || '');
  if (/Windows NT/.test(s)) return { ch: 'Windows' };
  if (/Macintosh/.test(s)) return { ch: 'macOS' };
  return { ch: 'Linux' };
}

// ─────────────────────────────────────────────────────────────────────────────
// En-têtes client
// ─────────────────────────────────────────────────────────────────────────────

const ACCEPT_NAVIGATION = 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8';
const ACCEPT_LANGUAGE = 'fr-FR,fr;q=0.9,en;q=0.8';

/**
 * Construit l'empreinte cohérente à partir d'un User-Agent (lequel doit être
 * celui réellement émis par le contexte Playwright).
 * @param {string} [userAgent]
 * @returns {{userAgent:string, majorVersion:string, platform:string,
 *   locale:string, timezoneId:string, viewport:{width:number,height:number},
 *   secChUa:string, extraHTTPHeaders:Object}}
 */
function createStealthProfile(userAgent) {
  const ua = String(userAgent || '').trim();
  const major = majorFromUserAgent(ua) || CHROMIUM_MAJOR || '125';
  const plat = platformFromUserAgent(ua);
  const brands = [
    { brand: 'Chromium', version: major },
    { brand: 'Google Chrome', version: major },
    { brand: 'Not:A-Brand', version: '24' },
  ];
  const secChUa = brands.map((b) => `"${b.brand}";v="${b.version}"`).join(', ');

  return {
    userAgent: ua,
    majorVersion: major,
    platform: plat.ch,
    locale: 'fr-FR',
    timezoneId: 'Europe/Paris',
    viewport: { width: 1366, height: 850 },
    secChUa,
    // En-têtes envoyés sur TOUTE requête du contexte (navigation + sous-ressources).
    // On ne fixe PAS User-Agent ici (géré par contextOptions.userAgent), ni
    // Accept-Encoding (géré par Playwright), ni `Accept` : l'imposer globalement
    // ferait renvoyer du HTML aux appels XHR/API JSON de la page de recherche.
    extraHTTPHeaders: {
      'Accept-Language': ACCEPT_LANGUAGE,
      'Sec-CH-UA': secChUa,
      'Sec-CH-UA-Mobile': '?0',
      'Sec-CH-UA-Platform': `"${plat.ch}"`,
      'Upgrade-Insecure-Requests': '1',
    },
  };
}

/**
 * En-têtes explicites pour un fetch de page de détail (enrichissement). Un vrai
 * navigateur émet `Sec-Fetch-*` et un `Referer` ; un fetch « nu » ne les envoie
 * pas. On reproduit la requête d'un clic réel — de la cohérence, pas du masquage.
 * @param {object} [profile]
 * @returns {Object}
 */
function clientHeadersFor(profile) {
  const p = profile || createStealthProfile();
  return {
    'Accept': ACCEPT_NAVIGATION,
    'Accept-Language': ACCEPT_LANGUAGE,
    'Sec-CH-UA': p.secChUa,
    'Sec-CH-UA-Mobile': '?0',
    'Sec-CH-UA-Platform': `"${p.platform}"`,
    'Upgrade-Insecure-Requests': '1',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'same-origin',
    'Sec-Fetch-User': '?1',
    'Referer': 'https://www.leboncoin.fr/',
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Détection de la page de refus CloudFront / anti-bot (soft-block 200)
// ─────────────────────────────────────────────────────────────────────────────

// Marqueurs spécifiques de la page CloudFront « Request blocked ». Insensibles à
// la casse. Un marqueur suffit à classer la page comme refus d'accès, MÊME si le
// code HTTP est 200 (CloudFront sert souvent sa page d'erreur en 200/403).
const CLOUDFRONT_BLOCK_MARKERS = [
  'request blocked',
  'the request could not be satisfied',
  'generated by cloudfront',
  'cloudfront',
];

// Marqueurs de défi / refus plus larges (Datadome, Cloudflare, Arkose).
const ACCESS_BLOCK_MARKERS = [
  'captcha-delivery',
  'geo.captcha-delivery',
  'datadome',
  'unusual traffic',
  'are you human',
  'verify you are human',
  'checking your browser',
  'enable javascript and cookies to continue',
  'access denied',
];

// Marqueurs de la page officielle « Accès temporairement restreint » de
// Leboncoin. Page LÉGITIME (HTTP 200, pas un CAPTCHA) : la résolution d'un défi
// humain n'y change RIEN. NB : on n'utilise QUE des marqueurs DISTINCTIFS de
// CETTE page — les formules génériques (« vitesse surhumaine », « robot »)
// apparaissent aussi sur les pages de CAPTCHA → ne pas les inclure.
const RESTRICTION_MARKERS = [
  'accès temporairement restreint',
  'acces temporairement restreint',
  'pourquoi ce blocage',
  'comportement du navigateur nous a intrigué',
  'comportement du navigateur nous a intrigue',
  'un robot est sur le même réseau',
  'un robot est sur le meme reseau',
];

/**
 * Détecte la page officielle « Accès temporairement restreint » de Leboncoin.
 * Ce n'est PAS un CAPTCHA : aucun défi à résoudre. Classée refus durable pour
 * arrêter proprement.
 * @param {string} html
 * @returns {{restricted:boolean, marker:string|null}}
 */
function detectRestrictionPage(html) {
  const text = String(html || '').toLowerCase();
  if (!text) return { restricted: false, marker: null };
  const marker = RESTRICTION_MARKERS.find((m) => text.includes(m));
  return { restricted: !!marker, marker: marker || null };
}

/**
 * Identifiants `data-test-id` EXACTS des cartes d'annonces Leboncoin. Jamais de
 * correspondance par sous-chaîne : `[data-test-id*="ad"]` matcherait `header`,
 * `advertisement`… et ferait passer une page de restriction pour une page de
 * résultats (faux négatif de détection).
 */
const AD_CARD_TEST_IDS = [
  'ad',
  'adcard',
  'ad-card',
  'aditem',
  'ad-item',
  'listing',
  'listing-card',
  'searchresultsad',
  'search-results-ad',
];

/**
 * Compte les cartes d'annonces RÉELLES dans un HTML : un lien de détail
 * `/ad/<id>` OU un `data-test-id` de carte EXACT (borné par des guillemets).
 * @param {string} html
 * @returns {number}
 */
function countAdCards(html) {
  const text = String(html || '');
  if (!text) return 0;
  const adLinks = text.match(/href\s*=\s*["'][^"']*\/ad\/[^"']*["']/gi);
  const linkCount = adLinks ? adLinks.length : 0;
  let idCount = 0;
  for (const id of AD_CARD_TEST_IDS) {
    const re = new RegExp(`data-test-id\\s*=\\s*["']${id.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')}["']`, 'gi');
    const m = text.match(re);
    if (m) idCount += m.length;
  }
  return linkCount + idCount;
}

/**
 * Indique si un contenu HTML ressemble à une VRAIE page de résultats Leboncoin.
 * Exige au moins une carte d'annonce réelle ET l'absence de marqueur de
 * restriction. Sert à confirmer qu'un accès est réellement rétabli.
 * @param {string} html
 * @returns {boolean}
 */
function looksLikeResultsPage(html) {
  const text = String(html || '');
  if (!text) return false;
  if (detectRestrictionPage(text).restricted) return false;
  return countAdCards(text) > 0;
}

/**
 * Détecte une page de refus CloudFront à partir de son HTML (ou texte).
 * @param {string} html
 * @returns {{blocked:boolean, marker:string|null, provider:string|null}}
 */
function detectCloudFrontBlock(html) {
  const text = String(html || '').toLowerCase();
  if (!text) return { blocked: false, marker: null, provider: null };
  const cf = CLOUDFRONT_BLOCK_MARKERS.find((m) => text.includes(m));
  if (cf) {
    // « cloudfront » seul est ambigu (peut apparaître dans du contenu légitime) :
    // on exige un marqueur fort, ou le couple « blocked/error » + cloudfront.
    const strong = cf !== 'cloudfront'
      || /(403|error|blocked|denied)/.test(text);
    if (strong) return { blocked: true, marker: cf, provider: 'cloudfront' };
  }
  const other = ACCESS_BLOCK_MARKERS.find((m) => text.includes(m));
  if (other) return { blocked: true, marker: other, provider: 'anti-bot' };
  return { blocked: false, marker: null, provider: null };
}

// ─────────────────────────────────────────────────────────────────────────────
// Options de lancement Chromium (identité réelle — plus de durcissement)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Arguments Chromium ajoutés au lancement. Arguments BENINS de stabilité
 * uniquement (pas de masquage d'automatisation) :
 *   - `--no-first-run`, `--no-default-browser-check` → évitent des écrans de
 *     première expérience inutiles dans une app kiosque ;
 *   - AUCUN argument de dissimulation : le navigateur se présente tel quel
 *     (`--enable-automation` de Playwright reste en place, `navigator.webdriver`
 *     vaut donc `true` — c'est assumé, décision validée).
 */
const LAUNCH_ARGS_EXTRA = Object.freeze([
  '--no-first-run',
  '--no-default-browser-check',
]);

/**
 * Construit les options de lancement, cohérentes entre la capture (harCapturer)
 * et l'enrichissement (pipeline). `channel: 'chromium'` est REQUIS : sans lui,
 * Playwright résoudrait un « headless shell » non embarqué et le lancement
 * échouerait (l'app n'embarque que le Chromium complet).
 * @param {boolean} headless
 * @param {string|null} [proxyUrl]
 * @returns {{headless:boolean, channel:string, args:string[], proxy?:{server:string}}}
 */
function launchOptionsFor(headless, proxyUrl) {
  const opts = {
    headless,
    channel: 'chromium',
    args: [...LAUNCH_ARGS_EXTRA],
  };
  if (proxyUrl) opts.proxy = { server: proxyUrl };
  return opts;
}

module.exports = {
  resolveChromiumMajorVersion,
  createStealthProfile,
  clientHeadersFor,
  detectCloudFrontBlock,
  detectRestrictionPage,
  looksLikeResultsPage,
  countAdCards,
  AD_CARD_TEST_IDS,
  launchOptionsFor,
  LAUNCH_ARGS_EXTRA,
  applyStealthToContext,
  CLOUDFRONT_BLOCK_MARKERS,
  ACCESS_BLOCK_MARKERS,
  RESTRICTION_MARKERS,
  ACCEPT_LANGUAGE,
  ACCEPT_NAVIGATION,
};

/**
 * Applique l'empreinte à un contexte Playwright : en-têtes client uniquement
 * (le script d'init de dissimulation a été retiré, décision validée).
 * Best-effort : ne jette jamais.
 * @param {import('playwright').BrowserContext} ctx
 * @param {object} [profile]
 * @returns {Promise<object>} le profil appliqué
 */
async function applyStealthToContext(ctx, profile) {
  const p = profile || createStealthProfile();
  try { await ctx.setExtraHTTPHeaders(p.extraHTTPHeaders); } catch (e) { /* best-effort */ }
  return p;
}
