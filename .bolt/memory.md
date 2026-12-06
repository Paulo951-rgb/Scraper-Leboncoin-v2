# Project memory

## Product intent & audience

- « Vendra » : application de bureau Windows (Electron) — outil de scraping Leboncoin avec analyse : statistiques, carte, suivi d'évolution des prix avec rapprochement de produits.
- 100 % local : pas de cloud ni d'IA, base SQLite native, zéro dépendance superflue.
- Utilisateur francophone ; niveau confirmé, attend code de qualité.

## Brand personality & voice

- Ton conversationnel et amical ; réponses en français.
- L'utilisateur apprécie les retours francs et honnêtes (points forts comme points d'attention), pas seulement des compliments.

## Visual design & UX direction

- Pas de direction visuelle définie ; produit desktop orienté fonctionnalité/robustesse.

## Decisions, constraints & rationale

- Stack : Electron. Téléchargement du binaire échoue dans cet environnement (réseau restreint) — cause environnementale.
- Architecture défensive : gestion d'erreurs structurée (codes, disjoncteur), reprise de capture, sessions anti-bot, sécurité soignée (anti-SSRF, échappement HTML, clés chiffrées). Conformité Leboncoin documentée dans LEGAL.md.
- **Contraintes impératives (Build)** : branche `fix/restore-scraping-stability-v010` uniquement ; ne jamais toucher `main` ni `v.0.1.0` ; une étape à la fois, tests ciblés puis suite complète ; en cas d'échec s'arrêter et diagnostiquer ; rien de poussé/publié sans autorisation explicite ; ne pas présenter les tests sur fixtures comme réels ; ne pas contourner les protections Leboncoin ; rapport final exigé (fichiers, commits locaux, tests, fonctionnalités préservées, régressions).
- **Plan validé (4 étapes)** : (1) `clampBlockBackoffMs` plafond 45 s dans `config/scraping.js` ; (2) `needsDetail` asservi aux champs du profil ; (3) assouplir `stealthProfile.js` + adapter tests `[58]`/`[61]` ; (4) rapport final. Étape 1 terminée (suite complète : 2041 réussis, 0 échoués). Étape 2 en cours.
- **Étape 2 — état détaillé** : implémentation de `detailFieldsNeeded` faite, validation de logique OK. Corrections de tests : requêtes avec argument `policy`, mapping `deliveryType` ↔ booléens internes `livraison`/`mainPropre` (2 corrections code, le code initial était incorrect), `mainPropre` absent des listes de recherche → le profil Défaut doit pouvoir demander la page de détail (précision n°1 du plan) ; attente ajustée : `deliveryType` seul → 2/3 requêtes de détail. Ajout d'une assertion `deliveryType` qui manquait au fichier de test. **Reste** : corriger les chemins de require dans les sections de test (`base` comme racine, pas `./src` — deux requires corrigés, relance en attente), puis lancer la suite complète (~7 min).
- Précisions du plan : ne pas supprimer une requête de détail quand un champ demandé manque (profil Défaut, basé sur champs sélectionnés et état réel) ; vérifier correspondances noms internes ↔ export (`nombreAvis` ↔ `vendeurNbAvis`) ; `blockBackoffMaxMs` plafond 45 s, protection centralisée contre réduction arbitraire ; vérifier résultats réels du pipeline sur fixtures.
- **Audit v0.1.0 (conclu)** : la v0.1.0 n'est pas plus fiable (écrasement HAR, validation post-CAPTCHA insuffisante, faux CAPTCHA, presets agressifs). Moteur actuel conservé ; ne pas restaurer `c76310e`. Différences actuelles acceptées avec réserve, à confirmer en Build.
- **Environnement** : suite complète dépasse le time-limit du run (backoffs réels, section `[41]`) → exécuter par sections ciblées ; suite de référence sur la machine de l'utilisateur. Budget d'édition limité : valider syntaxe/logique par exécution directe si besoin.
- Clone GitHub à `d93d07f` = `main`, identique au projet (vérifié par diff) ; clone purgé entre les tours, à recréer si besoin. Sinon, l'utilisateur fournira l'archive de la release v0.1.0.

## Open questions & assumptions

- Politique d'enrichissement (« complet/descriptions seules » vs fixe) : mesures de volume de requêtes à produire.
- Maintenabilité de la complexité défensive à surveiller.
- Usage final et conformité Leboncoin à clarifier.
- Étape 3 (stealthProfile) après étapes 1–2 ; attendre « continue » si le flux est interrompu.
- Procédure de test réel à faible volume à préparer : l'utilisateur l'exécutera sur son PC et transmettra les résultats.