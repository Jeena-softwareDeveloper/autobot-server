module.exports = {
  apps: [
    {
      name: 'jeenora-api',
      script: './dist/server.js',
      instances: 1,
      exec_mode: 'fork',
      max_memory_restart: '512M',
      node_args: '--max-old-space-size=448',
      kill_timeout: 12000,
      listen_timeout: 10000,
      env: {
        NODE_ENV: 'production'
      }
    }
  ]
};
