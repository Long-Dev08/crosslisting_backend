module.exports = {
    name: 'server',
    script: 'index.js',
    max_memory_restart: '4G',
    cron_restart: '0 10 * * *',
    restart_delay: 6000, 
    log_date_format: "YYYY-MM-DD HH:mm:ss", // log date format
}