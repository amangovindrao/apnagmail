// Single-instance PM2 config (do NOT use cluster mode, to prevent duplicate IMAP IDLE workers).
module.exports = {
  apps: [
    {
      name: 'apna-gmail',
      script: 'server/index.ts',
      args: '--prod',
      interpreter: 'node',
      interpreter_args: '--import tsx --env-file-if-exists=/etc/apna-gmail/apna-gmail.env',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_restarts: 10,
      restart_delay: 5000,
      env: {
        NODE_ENV: 'production',
        HOST: '127.0.0.1',
        PORT: '8787',
      },
    },
  ],
};
