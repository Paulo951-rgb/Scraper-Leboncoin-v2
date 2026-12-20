'use strict';

/**
 * priceHistoryDbJson — implémentation de secours de la base historique sans
 * SQLite. Le runtime stable (Electron 28 / Node 18) ne fournit pas
 * `node:sqlite` : cette classe expose la MÊME interface que `PriceHistoryDb`
 * (méthodes de haut niveau uniquement) en persistant un instantané JSON dans
 * `BASE_OUT_DIR`. Aucune dépendance externe, aucun module natif.
 *
 * Les objets renvoyés utilisent les mêmes noms de colonnes que la version
 * SQLite (snake_case) afin que le moteur historique soit identique dans les
 * deux modes.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SCHEMA_VERSION = 3;
const TABLES = [
  'ads', 'products', 'ad_product_links', 'observations',
  'aliases', 'ad_corrections', 'product_aliases_index', 'stats_cache',
];

function emptyState() {
  const s = {};
  for (const t of TABLES) s[t] = [];
  return s;
}

function clone(v) { return JSON.parse(JSON.stringify(v)); }

class PriceHistoryDbJson {
  constructor(filePath) {
    this.path = filePath;
    this._closed = false;
    this._inTx = false;
    this._state = this._load();
  }

  static open(dbPath) {
    const rawPath = String(dbPath);
    const filePath = /\.json$/i.test(rawPath) ? rawPath : rawPath.replace(/\.sqlite$/i, '') + '.json';
    const inst = new PriceHistoryDbJson(filePath);
    inst._save();
    return inst;
  }

  _load() {
    if (fs.existsSync(this.path)) {
      try {
        const raw = JSON.parse(fs.readFileSync(this.path, 'utf8'));
        const state = emptyState();
        for (const t of TABLES) {
          if (Array.isArray(raw && raw[t])) state[t] = raw[t];
        }
        return state;
      } catch {
        // Ne JAMAIS écraser silencieusement un historique illisible : on le
        // conserve à côté avant de repartir d'un état vide.
        try {
          const backup = `${this.path}.corrupt-${Date.now()}`;
          fs.renameSync(this.path, backup);
          console.warn(`[priceHistoryDbJson] fichier illisible conservé : ${backup}`);
        } catch (backupErr) {
          console.warn('[priceHistoryDbJson] sauvegarde du fichier illisible impossible :', backupErr.message);
        }
      }
    }
    return emptyState();
  }

  _save() {
    if (this._inTx) return;
    this._persistNow();
  }

  _persistNow() {
    // Une écriture ratée doit remonter : la façade transforme l'erreur en
    // résultat `{ok:false}` au lieu de laisser croire que l'historique est
    // enregistré. La transaction annule alors l'état en mémoire.
    fs.mkdirSync(path.dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this._state), 'utf8');
    fs.renameSync(tmp, this.path);
  }

  _nextId(table) {
    let max = 0;
    for (const row of this._state[table]) if (row.id > max) max = row.id;
    return max + 1;
  }

  schemaVersion() { return SCHEMA_VERSION; }

  transaction(fn) {
    if (this._inTx) return fn();
    const snapshot = clone(this._state);
    this._inTx = true;
    try {
      const result = fn();
      this._inTx = false;
      this._persistNow();
      return result;
    } catch (err) {
      this._state = snapshot;
      this._inTx = false;
      throw err;
    }
  }

  close() {
    if (this._closed) return;
    try { this._persistNow(); } catch (err) {
      console.warn('[priceHistoryDbJson] écriture finale impossible :', err.message);
    }
    this._closed = true;
  }

  // ─── Annonces ──────────────────────────────────────────────────────────────

  upsertAd(ad, nowIso) {
    const sourceId = ad.sourceId != null && String(ad.sourceId).trim() !== '' ? String(ad.sourceId) : null;
    const urlHash = ad.url ? crypto.createHash('sha256').update(String(ad.url)).digest('hex') : null;
    const rows = this._state.ads;
    let existing = null;
    if (sourceId) existing = rows.find((r) => r.source_id === sourceId) || null;
    if (!existing && urlHash) existing = rows.find((r) => r.url_hash === urlHash) || null;
    const featuresJson = ad.features ? JSON.stringify(ad.features) : null;

    if (existing) {
      const co = (next, cur) => (next != null && next !== '' ? next : cur);
      existing.url = co(ad.url, existing.url);
      existing.title = co(ad.title, existing.title);
      existing.description = co(ad.description, existing.description);
      existing.currency = co(ad.currency, existing.currency);
      existing.condition = co(ad.condition, existing.condition);
      existing.offer_type = co(ad.offerType, existing.offer_type);
      existing.family = co(ad.family, existing.family);
      existing.brand = co(ad.brand, existing.brand);
      existing.reference = co(ad.reference, existing.reference);
      existing.features_json = featuresJson != null ? featuresJson : existing.features_json;
      existing.last_seen = nowIso;
      existing.updated_at = nowIso;
      this._save();
      return existing.id;
    }

    const row = {
      id: this._nextId('ads'), source_id: sourceId, url: ad.url || null, url_hash: urlHash,
      title: ad.title || null, description: ad.description || null, currency: ad.currency || 'EUR',
      first_seen: nowIso, last_seen: nowIso, latest_price: null, latest_price_at: null,
      condition: ad.condition || null, offer_type: ad.offerType || null, family: ad.family || null,
      brand: ad.brand || null, reference: ad.reference || null, availability: 'observed',
      features_json: featuresJson, quality_json: null, created_at: nowIso, updated_at: nowIso,
    };
    rows.push(row);
    this._save();
    return row.id;
  }

  getAd(adId) { return this._state.ads.find((r) => r.id === adId); }

  getAdBySourceId(sourceId) { return this._state.ads.find((r) => r.source_id === String(sourceId)); }

  touchAd(adId, nowIso, availability) {
    const row = this.getAd(adId);
    if (!row) return;
    row.last_seen = nowIso;
    row.updated_at = nowIso;
    if (availability) row.availability = availability;
    this._save();
  }

  setAdLatestPrice(adId, price, atIso) {
    const row = this.getAd(adId);
    if (!row) return;
    row.latest_price = price;
    row.latest_price_at = atIso;
    this._save();
  }

  setAdQuality(adId, quality) {
    const row = this.getAd(adId);
    if (!row) return;
    row.quality_json = JSON.stringify(quality);
    this._save();
  }

  listAds({ limit = 100, offset = 0 } = {}) {
    return this._state.ads
      .slice()
      .sort((a, b) => String(b.last_seen).localeCompare(String(a.last_seen)))
      .slice(offset, offset + limit);
  }

  countAds() { return this._state.ads.length; }

  // ─── Produits ──────────────────────────────────────────────────────────────

  getProductByKey(canonicalKey) { return this._state.products.find((r) => r.canonical_key === canonicalKey); }

  getProduct(productId) { return this._state.products.find((r) => r.id === productId); }

  insertProduct(product, nowIso) {
    const row = {
      id: this._nextId('products'), canonical_key: product.canonicalKey,
      reference: product.reference || null, brand: product.brand || null,
      family: product.family || null, label: product.label || null,
      units_json: product.units ? JSON.stringify(product.units) : null,
      title_tokens: product.titleTokens ? JSON.stringify(product.titleTokens) : null,
      status: product.status || 'provisional', rules_version: product.rulesVersion || 1,
      provenance: product.provenance || null, created_at: nowIso, updated_at: nowIso,
    };
    this._state.products.push(row);
    this._save();
    return row.id;
  }

  updateProduct(productId, patch, nowIso) {
    const row = this.getProduct(productId);
    if (!row) return;
    const map = {
      reference: 'reference', brand: 'brand', family: 'family', label: 'label', status: 'status',
      provenance: 'provenance', rulesVersion: 'rules_version', units: 'units_json', titleTokens: 'title_tokens',
    };
    for (const [k, v] of Object.entries(patch || {})) {
      const col = map[k];
      if (!col) continue;
      row[col] = (typeof v === 'object' && v !== null) ? JSON.stringify(v) : v;
    }
    row.updated_at = nowIso;
    this._save();
  }

  listProducts({ limit = 200, offset = 0, family = null, q = null } = {}) {
    let rows = this._state.products.slice();
    if (family) rows = rows.filter((r) => r.family === family);
    if (q) {
      const needle = String(q).toLowerCase();
      rows = rows.filter((r) =>
        (r.label && String(r.label).toLowerCase().includes(needle)) ||
        (r.reference && String(r.reference).toLowerCase().includes(needle)));
    }
    rows.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
    return rows.slice(offset, offset + limit);
  }

  countProducts() { return this._state.products.length; }

  listFamilies() {
    const set = new Set();
    for (const r of this._state.products) {
      if (r.family != null && r.family !== '') set.add(r.family);
    }
    return Array.from(set).sort();
  }

  // ─── Liens annonce ↔ produit ───────────────────────────────────────────────

  upsertLink(link) {
    const rows = this._state.ad_product_links;
    const existing = rows.find((r) => r.ad_id === link.adId);
    const payload = {
      product_id: link.productId || null,
      decision: link.decision,
      link_status: link.linkStatus || 'auto',
      score: link.score ?? null,
      reasons_json: link.reasons ? JSON.stringify(link.reasons) : null,
      contradictions_json: link.contradictions ? JSON.stringify(link.contradictions) : null,
      candidates_json: link.candidates ? JSON.stringify(link.candidates) : null,
      algorithm_version: link.algorithmVersion || 1,
      decided_at: link.decidedAt,
    };
    if (existing) {
      Object.assign(existing, payload);
      this._save();
      return existing.id;
    }
    const row = { id: this._nextId('ad_product_links'), ad_id: link.adId, ...payload };
    rows.push(row);
    this._save();
    return row.id;
  }

  getLink(adId) { return this._state.ad_product_links.find((r) => r.ad_id === adId); }

  listLinksByProduct(productId, { statuses = null } = {}) {
    let rows = this._state.ad_product_links.filter((r) => r.product_id === productId);
    if (Array.isArray(statuses) && statuses.length) rows = rows.filter((r) => statuses.includes(r.link_status));
    return rows;
  }

  listPendingLinks({ limit = 100, offset = 0 } = {}) {
    const adsById = new Map(this._state.ads.map((a) => [a.id, a]));
    return this._state.ad_product_links
      .filter((l) => l.link_status === 'pending' || l.link_status === 'rejected')
      .sort((a, b) => String(b.decided_at).localeCompare(String(a.decided_at)))
      .slice(offset, offset + limit)
      .map((l) => {
        const a = adsById.get(l.ad_id) || {};
        return { ...l, ad_title: a.title, ad_url: a.url, ad_reference: a.reference, ad_family: a.family };
      });
  }

  countPendingLinks() {
    return this._state.ad_product_links.filter((l) => l.link_status === 'pending' || l.link_status === 'rejected').length;
  }

  // ─── Observations ──────────────────────────────────────────────────────────

  getLastObservation(adId) {
    return this._state.observations
      .filter((r) => r.ad_id === adId)
      .sort((a, b) => String(b.observed_at).localeCompare(String(a.observed_at)) || (b.id - a.id))[0];
  }

  insertObservation(obs) {
    const row = {
      id: this._nextId('observations'), ad_id: obs.adId, observed_at: obs.observedAt,
      price: obs.price ?? null, currency: obs.currency || 'EUR', condition: obs.condition || null,
      offer_type: obs.offerType || null, availability: obs.availability || null,
      source_job: obs.sourceJob || null,
      features_json: obs.features ? JSON.stringify(obs.features) : null,
      price_valid: obs.priceValid === false ? 0 : 1, price_reason: obs.priceReason || null,
      flags_json: obs.flags ? JSON.stringify(obs.flags) : null,
      origin: obs.origin === 'imported' ? 'imported' : 'live',
    };
    this._state.observations.push(row);
    this._save();
    return row.id;
  }

  listObservations(adId) {
    return this._state.observations
      .filter((r) => r.ad_id === adId)
      .sort((a, b) => String(a.observed_at).localeCompare(String(b.observed_at)) || (a.id - b.id));
  }

  countObservations() { return this._state.observations.length; }

  // ─── Alias ─────────────────────────────────────────────────────────────────

  addAlias(productId, alias, normalized, source, confidence, nowIso) {
    if (!normalized) return;
    const rows = this._state.aliases;
    const existing = rows.find((r) => r.product_id === productId && r.normalized === normalized);
    if (existing) {
      const nextConf = Math.max(Number(existing.confidence) || 0, Number(confidence) || 0);
      existing.confidence = nextConf || null;
      if (source === 'manual') existing.source = 'manual';
    } else {
      rows.push({
        id: this._nextId('aliases'), product_id: productId, alias, normalized,
        source: source || 'observed', confidence: confidence ?? null, created_at: nowIso,
      });
    }
    const idx = this._state.product_aliases_index;
    if (!idx.find((r) => r.normalized === normalized)) {
      idx.push({ normalized, product_id: productId, created_at: nowIso });
    }
    this._save();
  }

  listAliases(productId) {
    return this._state.aliases
      .filter((r) => r.product_id === productId)
      .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  }

  findProductIdByAlias(normalized) {
    const r = this._state.product_aliases_index.find((x) => x.normalized === normalized);
    return r ? r.product_id : null;
  }

  // ─── Corrections manuelles ─────────────────────────────────────────────────

  addCorrection(correction) {
    const row = {
      id: this._nextId('ad_corrections'), ad_id: correction.adId, action: correction.action,
      from_product_id: correction.fromProductId ?? null, to_product_id: correction.toProductId ?? null,
      note: correction.note || null, created_at: correction.createdAt,
    };
    this._state.ad_corrections.push(row);
    this._save();
    return row.id;
  }

  listCorrections(adId = null) {
    let rows = this._state.ad_corrections.slice();
    if (adId != null) {
      return rows.filter((r) => r.ad_id === adId).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    }
    return rows.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))).slice(0, 500);
  }

  manuallyLinkedAdIds() {
    return new Set(this._state.ad_product_links.filter((r) => r.link_status === 'manual').map((r) => r.ad_id));
  }

  // ─── Cache de statistiques ─────────────────────────────────────────────────

  getStatsCache(cacheKey) { return this._state.stats_cache.find((r) => r.cache_key === cacheKey); }

  putStatsCache(cacheKey, productId, payload, algorithmVersion, nowIso) {
    const rows = this._state.stats_cache;
    const existing = rows.find((r) => r.cache_key === cacheKey);
    if (existing) {
      existing.payload_json = JSON.stringify(payload);
      existing.computed_at = nowIso;
      existing.algorithm_version = algorithmVersion || 1;
    } else {
      rows.push({
        id: this._nextId('stats_cache'), cache_key: cacheKey, product_id: productId ?? null,
        payload_json: JSON.stringify(payload), computed_at: nowIso, algorithm_version: algorithmVersion || 1,
      });
    }
    this._save();
  }

  invalidateStatsCache(productId = null) {
    if (productId == null) this._state.stats_cache = [];
    else this._state.stats_cache = this._state.stats_cache.filter((r) => !(r.product_id === productId || r.product_id == null));
    this._save();
  }
}

module.exports = { PriceHistoryDbJson };
