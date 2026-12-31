const { Pool } = require('pg');
const path = require('path');
const { watchPool } = require('./utils/dbConnection');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const pool = watchPool(new Pool({
    user: process.env.DB_USER || 'uver_user',
    host: process.env.DB_HOST || 'localhost',
    database: process.env.DB_NAME || 'uver_app_db',
    password: process.env.DB_PASSWORD,
    port: process.env.DB_PORT || 5432,
}));

module.exports = {
    query: (text, params) => pool.query(text, params),
    pool,
};
