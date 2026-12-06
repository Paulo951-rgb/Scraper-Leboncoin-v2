# Project memory

## Product intent & audience

- « Vendra » : application de bureau Windows (Electron) — outil de scraping Leboncoin avec analyse : statistiques, carte, suivi d'évolution des prix avec rapprochement de produits.
- 100 % local : pas de cloud ni d'IA, base SQLite native, zéro dépendance superplue.
- Utilisateur francophone ; niveau confirmé, attend code de qualité.

## Brand personality & voice

- Ton conversationnel et amical ; réponses en français.
- Retours francs et honnêtes appréciés (points forts comme points d'attention), pas seulement des compliments.

## Visual design & UX direction

- Pas de direction visuelle définie ; produit desktop orienté fonctionnalité/robustesse.

## Decisions, constraints & rationale

- Stack : Electron. Téléchargement du binaire échoue dans cet environnement (réseau restreint) — cause environnementale.
- Architecture défensive : gestion d'erreurs structurée (codes, disjoncteur), reprise de capture, sessions anti-bot, sécurité soignée (anti-SSRF, échappement HTML, clés chiffrées). Conformité Leboncoin documentée dans LEGAL.md.
- **Changement de consigne (override utilisateur)** : l'utilisateur souhaite désormais pousser toutes les modifications directement sur `main` du dépôt actuel (abandon explicite de la contrainte initiale « branche dédiée, ne pas toucher main »). Ne jamais toucher `v.0.1.0` reste en vigueur. Procédure indiquée : intégration GitHub de Bolt (login → lier le dépôt Vendra existant → vérifier branche `main` cochée) ; Bolt commite/pousse automatiquement l'état courant sur `main`, et sync toutes les 30 s. En attente de confirmation que l'utilisateur a effectué la liaison (connexion GitHub requise de son côté).
- **Plan validé (4 étapes)** : (1) `clampBlockBackoffMs` plafond 45 s dans `config/scraping.js` ; (2) `needsDetail` asservi aux champs du profil ; (3) assouplir `stealthProfile.js` + adapter tests `[58]`/`[61]` ; (4) rapport final. Étape 1 terminée (2041 tests OK). Étape 2 en cours.
- **Étape 2 — état** : `detailFieldsNeeded` implémenté, logique validée. Corrections de tests : argument `policy` sur requêtes, mapping `deliveryType` ↔ booléens internes `livraison`/`mainPropre` (2 corrections code, code initial incorrect), profil Défaut peut demander la page de détail quand `mainPropre` absent des listes de recherche ; attente ajustée : `deliveryType` seul → 2/3 requêtes de détail ; ajout d'une assertion `deliveryType` manquante. **Reste** : corriger les chemins de require (2 corrigés, `base` comme racine, pas `./src`), relancer, puis suite complète (~7 min).
- Précisions du plan : ne pas supprimer une requête de détail quand un champ demandé manque ; vérifier `nombreAvis` ↔ `vendeurNbAvis` ; `blockBackoffMaxMs` plafond 45 s ; vérifier résultats réels du pipeline sur fixtures.
- **Audit v0.1.0 (conclu)** : v0.1.0 moins fiable (écrasement HAR, validation post-CAPTCHA insuffisante, faux CAPTCHA, presets agressifs). Moteur actuel conservé ; ne pas restaurer `c76310e`. Différences acceptées avec réserve, à confirmer en Build.
- **Environnement** : suite complète dépasse le time-limit du run (backoffs réels, section `[41]`) → exécuter par sections ciblées ; suite de référence sur la machine de l'utilisateur. Budget d'édition limité.
- Clone GitHub à `d93d07f` = `main`, identique au projet ; clone purgé entre les tours, à recréer si besoin. Sinon, l'utilisateur fournira l'archive de la release v0.1.0.

## Open questions & assumptions

- L'utilisateur a-t-il terminé la liaison GitHub et le push sur `main` ? CI Windows (build installeur) attendue comme vérification finale.
- Politique d'enrichissement (« complet/descriptions seules » vs fixe) : mesures de volume de requêtes à produire.
- Maintenabilité de la complexité défensive à surveiller.
- Conformité Leboncoin / usage final à clarifier.
- Étape 3 (stealthProfile) après étapes 1–2 ; attendre « continue » si le flux est interrompu.
- Procédure de test réel à faible volume à préparer : l'utilisateur l'exécutera sur son PC et transmettra les résultats.