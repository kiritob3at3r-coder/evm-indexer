# Set up EVM Indexer locally

The root package writes indexed events to MongoDB. The separate `api` package reads the same database. Extra analytics services live in `services`.

## Prerequisites
- Node.js and npm; a fresh local MongoDB instance.
- An RPC for a test chain you control. Pick a recent testnet start block rather than scanning from genesis.

## Run the indexer
From the repository root:
```sh
npm ci
cp .env.example .env
```
Set `CHAIN`, `RPC_URL`, `START_BLOCK` and `MONGODB_URI` in the local copy. Give `MONGODB_URI` a new, empty database name. Then:
```sh
npm start
```

## Run the read API
In a second terminal at the repository root:
```sh
cd api
npm ci
cp .env.example .env
```
Set the same `CHAIN` and `MONGODB_URI`. Choose a local `PORT` and set your own `API_KEYS` if you enable authentication. Run `npm start` and use the listener URL from its output. For deployment, run the two commands as separate services, keep MongoDB private, and set repository-independent environment values through your host. Avoid running repair or backfill scripts until you have a separate database and have reviewed their intended changes. The optional chart-fingerprint scanner and Telegram bot were held back and aren't part of this setup.

For optional contract source lookup, set ETHERSCAN_API_KEY in the read API environment; no service key is bundled.
