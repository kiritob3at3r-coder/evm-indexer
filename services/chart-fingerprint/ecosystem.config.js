/**
 * PM2 Ecosystem file for Chart Fingerprint subsystem.
 *
 * Process 1 (feature-bucketer-live): Continuous — tails swap stream, writes bucket features
 * Process 2 (feature-bucketer-backfill): One-shot — backfills historical tokens, exits when done
 * Process 3 (window-vectorizer): One-shot backfill or continuous live mode
 * Process 4 (cohort-stats-updater): Daily cron at 04:00 UTC
 * Process 5 (outcome-labeler): Daily cron at 05:00 UTC
 * Process 8 (token-scanner): Continuous — scans for high-potential tokens and sends TG alerts
 */
module.exports = {
  apps: [
    {
      name: 'cf-bucketer-live',
      script: './src/processes/bucketer-live.js',
      cwd: __dirname,
      instances: 1,
      autorestart: true,
      max_restarts: 10,
      restart_delay: 5000,
      watch: false,
      max_memory_restart: '1G',
      env: {
        NODE_ENV: 'production',
      },
      log_date_format: 'YYYY-MM-DD HH:mm:ss',
      error_file: './logs/bucketer-live-error.log',
      out_file: './logs/bucketer-live-out.log',
      merge_logs: true,
    },
    {
      name: 'cf-bucketer-backfill',
      script: './src/processes/bucketer-backfill.js',
      cwd: __dirname,
      instances: 1,
      autorestart: false, // exits when complete
      watch: false,
      max_memory_restart: '2G',
      env: {
        NODE_ENV: 'production',
        WORKER_COUNT: '8',
      },
      log_date_format: 'YYYY-MM-DD HH:mm:ss',
      error_file: './logs/backfill-error.log',
      out_file: './logs/backfill-out.log',
      merge_logs: true,
    },
    {
      name: 'cf-window-vectorizer',
      script: './src/processes/window-vectorizer.js',
      args: '--backfill',
      cwd: __dirname,
      instances: 1,
      autorestart: false, // exits when complete (backfill mode)
      watch: false,
      max_memory_restart: '2G',
      env: {
        NODE_ENV: 'production',
      },
      log_date_format: 'YYYY-MM-DD HH:mm:ss',
      error_file: './logs/vectorizer-error.log',
      out_file: './logs/vectorizer-out.log',
      merge_logs: true,
    },
    {
      name: 'cf-cohort-stats',
      script: './src/processes/cohort-stats-updater.js',
      cwd: __dirname,
      instances: 1,
      autorestart: false,
      cron_restart: '0 4 * * *', // daily at 04:00 UTC
      watch: false,
      max_memory_restart: '1G',
      env: {
        NODE_ENV: 'production',
      },
      log_date_format: 'YYYY-MM-DD HH:mm:ss',
      error_file: './logs/cohort-stats-error.log',
      out_file: './logs/cohort-stats-out.log',
      merge_logs: true,
    },
    {
      name: 'cf-outcome-labeler',
      script: './src/processes/outcome-labeler.js',
      cwd: __dirname,
      instances: 1,
      autorestart: false,
      cron_restart: '0 5 * * *', // daily at 05:00 UTC
      watch: false,
      max_memory_restart: '1G',
      env: {
        NODE_ENV: 'production',
      },
      log_date_format: 'YYYY-MM-DD HH:mm:ss',
      error_file: './logs/outcome-labeler-error.log',
      out_file: './logs/outcome-labeler-out.log',
      merge_logs: true,
    },
    {
      name: 'cf-tg-bot',
      script: './tg-bot/bot.js',
      cwd: __dirname,
      instances: 1,
      autorestart: true,
      max_restarts: 10,
      restart_delay: 5000,
      watch: false,
      max_memory_restart: '512M',
      env: {
        NODE_ENV: 'production',
      },
      log_date_format: 'YYYY-MM-DD HH:mm:ss',
      error_file: './logs/tg-bot-error.log',
      out_file: './logs/tg-bot-out.log',
      merge_logs: true,
    },
    {
      name: 'cf-analysis-api',
      script: './api/server.js',
      cwd: __dirname,
      instances: 1,
      autorestart: true,
      max_restarts: 10,
      restart_delay: 5000,
      watch: false,
      max_memory_restart: '512M',
      env: {
        NODE_ENV: 'production',
      },
      log_date_format: 'YYYY-MM-DD HH:mm:ss',
      error_file: './logs/api-error.log',
      out_file: './logs/api-out.log',
      merge_logs: true,
    },
    {
      name: 'cf-token-scanner',
      script: './src/processes/token-scanner.js',
      cwd: __dirname,
      instances: 1,
      autorestart: true,
      max_restarts: 10,
      restart_delay: 5000,
      watch: false,
      max_memory_restart: '512M',
      env: {
        NODE_ENV: 'production',
      },
      log_date_format: 'YYYY-MM-DD HH:mm:ss',
      error_file: './logs/scanner-error.log',
      out_file: './logs/scanner-out.log',
      merge_logs: true,
    },
  ],
};
