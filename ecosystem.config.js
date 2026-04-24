module.exports = [
  {
    name: 'nexuschat-chat',
    script: '/var/www/nexuschat/api-chat/chat-api.js',
    instances: 1,
    exec_mode: 'fork',
    env: {
      NODE_ENV: 'production',
      PORT: 3001
    },
    env_file: '/var/www/nexuschat/api-chat/.env.chat',
    error_file: '/var/log/nexuschat-chat-error.log',
    out_file: '/var/log/nexuschat-chat-out.log',
    log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
    watch: false,
    ignore_watch: ['node_modules', 'logs'],
    max_memory_restart: '200M',
    autorestart: true,
    max_restarts: 10,
    min_uptime: '10s'
  },
  {
    name: 'nexuschat-admin',
    script: '/var/www/nexuschat/api-admin/admin-api.js',
    instances: 1,
    exec_mode: 'fork',
    env: {
      NODE_ENV: 'production',
      PORT: 3002
    },
    env_file: '/var/www/nexuschat/api-admin/.env.admin',
    error_file: '/var/log/nexuschat-admin-error.log',
    out_file: '/var/log/nexuschat-admin-out.log',
    log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
    watch: false,
    ignore_watch: ['node_modules', 'logs'],
    max_memory_restart: '200M',
    autorestart: true,
    max_restarts: 10,
    min_uptime: '10s'
  }
];
