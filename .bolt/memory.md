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

- Stack : Electron. Téléchargement du binaire Electron échoue dans cet environnement (réseau restreint) — cause environnementale, pas un bug du code.
- Architecture défensive : gestion d'erreurs structurée (codes d'erreurs, disjoncteur), reprise de capture, sessions anti-bot avec validation objective ; sécurité soignée (anti-SSRF, échappement HTML, clés chiffrées). Conformité Leboncoin documentée dans LEGAL.md.
- **Mode audit en cours (demande explicite de l'utilisateur)** : aucun fichier modifié avant présentation et validation du rapport d'audit ; attendre autorisation explicite avant de passer en Build mode.
- **Contraintes de travail fixées par l'utilisateur** : ne jamais travailler directement sur `main`, ne jamais modifier le tag `v.0.1.0` ; ne restaurer un ancien comportement que si un problème technique est démontré ; préserver interface, fonctionnalités, exports et améliorations récentes fonctionnelles ; ne jamais présenter un test simulé comme un test réel.
- Si le clonage GitHub échoue, l'utilisateur fournira l'archive complète de la release v0.1.0.
- **Conclusions de l'audit comparatif (v0.1.0 vs actuel)** : la v0.1.0 n'est pas plus fiable ; défauts démontrés en elle-même — écrasement du HAR en reprise après blocage, validation d'accès post-CAPTCHA insuffisante (session empoisonnée possible), faux CAPTCHA via marqueurs génériques (« robot »), fenêtre de résolution stérile pour tout refus (403/429), presets agressifs (concurrence 25, délais 50 ms). Recommandation : conservation du moteur actuel, restauration quasi nulle.
- Le commit historique `c76310e` (restauration ancien moteur) incluait ces défauts ; ne pas le restaurer.
- Différences actuelles acceptées avec réserve à confirmer en Build : pré-check (jusqu'à 3 navigations + sonde), empreinte navigateur cohérente, plafonds de débit centralisés, enrichissement élargi (annonces avec champ manquant → plus de requêtes de détail).

## Open questions & assumptions

- Maintenabilité de la complexité défensive à surveiller.
- Usage final et positionnement vis-à-vis de la conformité Leboncoin à clarifier.
- À confirmer en phase Build (lecture croisée, sans modification) : chemin nominal du pré-check = 1 navigation + 1 sonde max ; zéro requête de détail pour une annonce déjà complète ; aucun contournement possible des plafonds de débit depuis les réglages sauvegardés.
- En attente de la réponse utilisateur : validation de la conclusion de l'audit, et choix de politique d'enrichissement (réglage utilisateur « complet/descriptions seules » vs politique fixe) selon la mesure du volume de requêtes.
- Procédure de test réel à faible volume à préparer : l'utilisateur l'exécutera sur son PC et transmettra les résultats.