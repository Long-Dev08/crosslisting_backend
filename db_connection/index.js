"use strict"
require('dotenv').config();

const options = {
  multipleStatements: true,
  host: process.env.DB_HOST,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  connectionLimit: 5000,
  charset: 'utf8mb4',
  waitForConnections: true
};
const mysql = require('mysql2');
const pool = mysql.createPool(options);

exports.pool = pool;
exports.promisePool = pool.promise();