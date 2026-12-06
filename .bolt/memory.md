# Project memory

## Product intent & audience

- « Vendra » : application de bureau Windows (Electron) — outil de scraping Leboncoin avec analyse : statistiques, carte, suivi d'évolution des prix avec rapprochement de produits.
- 100 % local : pas de cloud ni d'IA, base SQLite native, zéro dépendance superflue.
- Utilisateur francophone ; ce n'est pas un débutant, code de niveau confirmé.

## Brand personality & voice

- Ton conversationnel et amical ; réponses en français.
- L'utilisateur apprécie les retours francs et honnêtes (points forts comme points d'attention), pas seulement des compliments.

## Visual design & UX direction

- Pas encore de direction visuelle définie ; produit desktop, orienté fonctionnalité/robustesse plutôt qu'esthétique à ce stade.

## Decisions, constraints & rationale

- Stack : Electron. Téléchargement du binaire Electron échoue dans cet environnement (« fetch failed », réseau restreint) — cause environnementale, pas un bug du code.
- Architecture défensive poussée : gestion d'erreurs structurée (codes d'erreurs, disjoncteur), reprise de capture page par page, sessions anti-bot avec validation objective.
- Correctifs de bugs subtils (prix « 1 250 € » mal parsés, pages CloudFront servies en 200).
- Sécurité soignée : protections anti-SSRF, échappement HTML, validation des chemins, clés chiffrées.
- Conformité juridique documentée dans un LEGAL.md (scraping Leboncoin = ToS interdits, site combat activement : captchas, blocages).
- Documentation de maintenance fournie : AGENTS.md (volumineux, trace chaque régression).

## Open questions & assumptions

- La complexité défensive s'accumule : maintenabilité à surveiller sur le long terme.
- Usage final de l'utilisateur et positionnement vis-à-vis de la conformité Leboncoin à clarifier.
- Directions d'évolution souhaitées (UI, nouvelles sources, export ?) non précisées.