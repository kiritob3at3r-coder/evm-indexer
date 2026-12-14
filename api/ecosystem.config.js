module.exports = {
  apps: [{
    name: 'evm-indexer-api',
    script: './src/index.js',
    cwd: '/home/arisedev/evmIndexer/api',
    env: { NODE_ENV: 'production', PORT: 4000 }
  }]
};
