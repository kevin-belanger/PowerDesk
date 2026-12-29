# PowerDesk — 0.1.0

Prototype de bureau Web pour valider l'installation et le cycle de mise à jour.

## Prérequis

- Linux avec Docker et Docker Compose v2.
- Git pour les mises à jour.

## Installation

```sh
sh powerdesk install
```

PowerDesk est accessible localement sur http://127.0.0.1:8085. Pour un VPS, lancer depuis son propre poste :

```sh
ssh -N -L 8085:127.0.0.1:8085 utilisateur@IP_DU_VPS
```

Puis ouvrir http://127.0.0.1:8085 dans le navigateur. Le prototype n'a pas encore de connexion utilisateur ; ne pas exposer directement sur Internet. Un reverse proxy avec authentification et HTTPS peut aussi être utilisé.

## Mise à jour

```sh
sh powerdesk update
```

Le script récupère le code avec Git puis recrée uniquement le service PowerDesk. Il n'exécute aucune compilation, aucun npm install et aucun docker build. L'image publique Node.js 24 Alpine est téléchargée au premier démarrage si absente. Les données restent dans `./data`.

Le port peut être personnalisé dans un fichier `.env` (`POWERDESK_PORT=8086`). L'adresse d'écoute par défaut est 127.0.0.1. Ne la changer que derrière une protection adaptée.

## Fonctions du prototype

- Bureau avec fenêtres déplaçables, minimisables et redimensionnables.
- Informations réelles sur le processus serveur via une API.
- Bloc-notes à persistance côté serveur.
- Écran À propos et commandes de déploiement.

Il n'y a pas encore de terminal SSH, de gestionnaire d'agents IA, de connexion par abonnement, d'auto-mise à jour Web, ni de gestionnaire de clés. Aucun accès au socket Docker n'est nécessaire pour cette version.

## Développement sans Docker

```sh
node app/server.mjs
```

Ouvrir http://localhost:8080. Node.js 24 recommandé.

## Tests

```sh
node --test tests/server.test.mjs
```

Le prototype évite volontairement les dépendances npm et une chaîne de compilation afin de valider le déploiement avant de décider du framework final.
