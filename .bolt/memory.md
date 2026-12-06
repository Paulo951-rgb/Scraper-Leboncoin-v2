# Project memory

## Product intent & audience

- « Vendra » : application de bureau Windows (Electron) — outil de scraping Leboncoin avec analyse : statistiques, carte, suivi d'évolution des prix avec rapprochement de produits.
- 100 % local : pas de cloud ni d'IA, base SQLite native, zéro dépendance superflue.
- Utilisateur francophone ; niveau confirmé, attend code de qualité.

## Brand personality & voice

- Ton conversationnel et amical ; réponses en français.
- L'utilisateur apprécie les retours francs et honnêtes (points forts comme points d'attention), pas seulement des compliments.

## Visual design & UX direction

- Pas encore de direction visuelle définie ; produit desktop, orienté fonctionnalité/robustesse plutôt qu'esthétique à ce stade.

## Decisions, constraints & rationale

- Stack : Electron. Téléchargement du binaire échoue dans cet environnement (réseau restreint) — cause environnementale.
- Architecture défensive : gestion d'erreurs structurée (codes, disjoncteur), reprise de capture, sessions anti-bot, sécurité soignée (anti-SSRF, échappement HTML, clés chiffrées). Conformité Leboncoin documentée dans LEGAL.md.
- **Contraintes impératives réaffirmées à l'entrée en Build** : travailler exclusivement sur la branche `fix/restore-scraping-stability-v010` ; ne jamais toucher `main` ni le tag `v.0.1.0` ; une étape à la fois, tests ciblés puis suite complète après chaque étape ; en cas d'échec, s'arrêter et diagnostiquer ; ne rien pousser/publier sans autorisation explicite ; ne pas présenter les tests sur fixtures comme des tests réels ; ne contourner aucune protection Leboncoin ; rapport final exigé (fichiers, commits locaux, tests, fonctionnalités préservées, régressions).
- **Plan technique validé par l'utilisateur, Build mode autorisé.** Quatre précisions du plan :
  1. Profil Défaut : ne pas supprimer une requête de détail quand un champ effectivement demandé est manquant — décision basée sur les champs sélectionnés et leur état réel.
  2. Profil Personnalisé : vérifier les correspondances noms internes ↔ noms d'export, notamment `nombreAvis` ↔ `vendeurNbAvis` ; aucun champ demandé oublié.
  3. `blockBackoffMaxMs` = plafond atteint par le backoff exponentiel après blocage (403/429). Protection centralisée contre toute réduction arbitraire, plafonné à 45 s.
  4. Vérifier les résultats réels du pipeline sur fixtures : champs exportés, requêtes de détail, refus HTTP, déclenchements du disjoncteur.
- Étapes planifiées : (1) `clampBlockBackoffMs` dans `config/scraping.js` + câblage pipeline + tests valeurs nulles/absentes/négatives/faibles/énormes ; (2) `needsDetail` asservi aux champs du profil (clés internes et export) ; (3) assouplir `stealthProfile.js` (retrait dissimulation, identité réelle cohérente, détections honnêtes) + adapter tests `[58]`/`[61]` ; (4) rapport final.
- **Audit comparatif v0.1.0 (conclu)** : la v0.1.0 n'est pas plus fiable (écrasement du HAR en reprise, validation post-CAPTCHA insuffisante, faux CAPTCHA via marqueurs génériques, fenêtre de résolution stérile, presets agressifs). Conservation du moteur actuel ; ne pas restaurer le commit historique `c76310e`.
- Différences actuelles acceptées avec réserve, à confirmer en Build : pré-check, empreinte navigateur, plafonds de débit centralisés, enrichissement élargi.
- **Contrainte d'environnement constatée** : la suite de tests complète dépasse la limite de temps du run (attentes réelles de backoff, section `[41]` : 10 × `waitAfter` avec montée jusqu'à 45 s ≈ plusieurs minutes). Exécuter par sections ciblées ; sur la machine de l'utilisateur, la suite passe en référence.
- Le clone GitHub à `d93d07f` = `main` est identique au projet (vérifié par diff) ; le clone est purgé entre les tours, à recréer si besoin.
- Si le clonage GitHub échoue, l'utilisateur fournira l'archive complète de la release v0.1.0.

## Open questions & assumptions

- Politique d'enrichissement (réglage utilisateur « complet/descriptions seules » vs politique fixe) : mesures de volume de requêtes à produire.
- Maintenabilité de la complexité défensive à surveiller.
- Usage final et positionnement vis-à-vis de la conformité Leboncoin à clarifier.
- Étape 3 (stealthProfile) à mener après les étapes 1–2 ; attendre l'éventuel « continue » de l'utilisateur si le flux est interrompu en cours d'étapes.
- Procédure de test réel à faible volume à préparer : l'utilisateur l'exécutera sur son PC et transmettra les résultats.