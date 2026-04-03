"use strict"
const _ = require('lodash');
const validator = require('validator');
const jwt = require('jsonwebtoken');
const fs = require('fs-extra');
const moment = require('moment-timezone');
const { pool, promisePool } = require('../db_connection');
const { HttpsProxyAgent } = require('https-proxy-agent');
const https = require('https');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const { Upload } = require('@aws-sdk/lib-storage');
const { GetObjectCommand, HeadObjectCommand, S3Client, ListObjectsV2Command, DeleteObjectsCommand, CopyObjectCommand } = require('@aws-sdk/client-s3');
const { promisify } = require('util');
const sizeOf = promisify(require('image-size'));
const axios = require('axios');
const convert = require('xml-js');
const ffmpeg = require('fluent-ffmpeg');
const Jimp = require('jimp');
const imagemin = require('imagemin');
const imageminJpegtran = require('imagemin-jpegtran');
const imageminPngquant = require('imagemin-pngquant');
const imageminMozjpeg = require('imagemin-mozjpeg');
const { 
  EBAY_SITE_ID, 
  MARKETS, 
  PROXYRACK_US_CITIES, 
  PROXYRACK_CA_CITIES, 
  PROXYRACK_GB_CITIES, 
  MERCARI_BRANDS, 
  SUBSCRIBE_STATUS, 
  RELISTING_FREE_TRIAL_PLANS, 
  DEPOP_SHIPPING_TYPE, 
  URLs, 
  PROXY_SERVICES,
  STORAGE_SERVICES
} = require('../consts');
const probe = require('probe-image-size');
const { Strings } = require("../strings");
const Downloader = require("nodejs-file-downloader");
const sharp = require('sharp');
const { auth, JWT } = require('google-auth-library');
const numjs = require('numjs');
const { compile } = require('html-to-text');
const { v4: uuidv4 } = require('uuid');
const { Redis } = require('ioredis');
const si = require("systeminformation");
const Bluebird = require('bluebird');
const Cryptr = require('cryptr');
const cryptr = new Cryptr(process.env.AWS_CRYPTR_KEY);
const cryptr2 = new Cryptr(process.env.B2_SECRET_KEY);
const pathModule = require('path');
const exec = require('child_process');
const { LRUCache } = require('lru-cache');

exports.generalCache = new LRUCache({
  max: 10000, // Maximum number of items to store in the cache
  ttl: 1000 * 60 * 30, // Time-to-live for each cache entry (30 minutes)
});


const s3 = new S3Client({
  region: "us-east-2",
  credentials: {
    accessKeyId: cryptr.decrypt(process.env.AWS_ACCESS_KEY),
    secretAccessKey: cryptr.decrypt(process.env.AWS_SECRET_ACCESS_KEY)
  }
});

// Create an S3 client for B2
const s3_b2 = new S3Client({
  endpoint: 'https://s3.eu-central-003.backblazeb2.com',
  region: 'eu-central-003',
  credentials: {
    accessKeyId: cryptr2.decrypt(process.env.B2_KEY_ID),
    secretAccessKey: cryptr2.decrypt(process.env.B2_APPLICATION_KEY)
  }
});

const config = {
  [STORAGE_SERVICES.aws]: {
    client: s3,
    bucket: process.env.S3_BUCKET_NAME,
  },
  [STORAGE_SERVICES.b2]: {
    client: s3_b2,
    bucket: process.env.B2_BUCKET_NAME,
  },
  // default is 'aws' for 'all'
  [STORAGE_SERVICES.all]: {
    client: s3,
    bucket: process.env.S3_BUCKET_NAME,
  },
};

axios.defaults.httpsAgent = new https.Agent({ rejectUnauthorized: false });

exports.validateRequestBody = (body, requiredFields) => {
  return new Promise((res) => {
    if (requiredFields.length > 0) {
      _.forEach(requiredFields, field => {
        if (body[field] === null || body[field] === undefined || body[field] === '') {
          res({ success: false, message: `${field} is required field`, error_field: field });
        }
        if (field === 'email' && !validator.isEmail(body[field])) {
          res({ success: false, message: Strings.invalidEmail, error_field: field });
        }
        if (field === 'countryCode' && !validator.isISO31661Alpha2(body[field])) {
          res({ success: false, message: Strings.invalidCountryCode, error_field: field });
        }
        if (field === 'postalCode' && body['countryCode'] && !validator.isPostalCode(body[field], body['countryCode'])) {
          res({ success: false, message: Strings.invalidPostalCode, error_field: field });
        }
      });
      res({ success: true });
    }
  });
}

exports.generateAccessToken = (user) => {
  return jwt.sign(user, process.env.ACCESS_TOKEN_SECRET, { expiresIn: '24h' });
}

exports.generateCookieString = (cookies) => {
  return _.join(_.map(cookies, c => `${c.name}=${c.value}`), '; ');
}

exports.mergeCookies = (originCookies, newCookies) => {
  const newCookieNames = _.map(newCookies, c => c.name);
  const mergedCookies = _.filter(originCookies, c => {
    if (_.includes(newCookieNames, c.name)) {
      return false;
    }
    return true;
  });
  return [...newCookies, ...mergedCookies];
}

exports.makeId = (length) => {
  let result = '';
  let characters = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
  let charactersLength = characters.length;
  for (let i = 0; i < length; i++) {
    result += characters.charAt(Math.floor(Math.random() * charactersLength));
  }
  return result;
}

exports.addMinutesToDate = (date, minutes) => {
  return new Date(date.getTime() + minutes * 60 * 1000);
}

exports.addDaysToDate = (date, days) => {
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
}

exports.dateDiffInDays = (date1, date2) => {
  const utc1 = Date.UTC(date1.getFullYear(), date1.getMonth(), date1.getDate(), date1.getHours(), date1.getMinutes(), date1.getSeconds());
  const utc2 = Date.UTC(date2.getFullYear(), date2.getMonth(), date2.getDate(), date2.getHours(), date2.getMinutes(), date2.getSeconds());
  return Math.floor((utc2 - utc1) / (1000 * 60 * 60 * 24));
}

exports.dateDiffInHours = (date1, date2) => {
  const utc1 = Date.UTC(date1.getFullYear(), date1.getMonth(), date1.getDate(), date1.getHours(), date1.getMinutes(), date1.getSeconds());
  const utc2 = Date.UTC(date2.getFullYear(), date2.getMonth(), date2.getDate(), date2.getHours(), date2.getMinutes(), date2.getSeconds());
  return Math.floor((utc2 - utc1) / (1000 * 60 * 60));
}

exports.dateDiffInMinutes = (date1, date2) => {
  const utc1 = Date.UTC(date1.getFullYear(), date1.getMonth(), date1.getDate(), date1.getHours(), date1.getMinutes(), date1.getSeconds());
  const utc2 = Date.UTC(date2.getFullYear(), date2.getMonth(), date2.getDate(), date2.getHours(), date2.getMinutes(), date2.getSeconds());
  return Math.floor((utc2 - utc1) / (1000 * 60));
}

exports.getESTDateString = () => {
  let ny_date_string = new Date().toLocaleString("en-US", { timeZone: "America/New_York" });
  let date_nz = new Date(ny_date_string);
  let year = date_nz.getFullYear();
  let month = ("0" + (date_nz.getMonth() + 1)).slice(-2);
  let date = ("0" + date_nz.getDate()).slice(-2);
  let date_yyyy_mm_dd = year + "-" + month + "-" + date;
  return date_yyyy_mm_dd;
}

exports.writeLog = async (username, message, type = 'date') => {
	const currentEST = this.getESTDateString();
	let folderPath = './logs';
	if ( type == 'date' ) {
	    folderPath = folderPath + '/' + currentEST;
	}
	if (!(await fs.exists(folderPath))){
	    await fs.mkdir(folderPath);
	}
	  
  const safeName = username
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '-')   // illegal + control chars
    .replace(/^\.+/, '')                       // no leading dots
    .replace(/[ .]+$/, '')                     // no trailing space/dot (Windows)
    .slice(0, 240);                            // keep under typical FS limits

	const path = folderPath + '/' + safeName + '.log';
	const currentTime = moment().tz('America/New_York').format('YYYY-MM-DD HH:mm:ss');
	try {
		if (await fs.exists(path)) {
      await fs.appendFile(path, currentTime + " - " + message + "\n\n");
		} else {
			await fs.writeFile(path, currentTime + " - " + message + "\n\n");
		}
	} catch(err) {
		console.error(err)
	}
}

exports.saveDepopFailedUserId = (userId) => {
  return new Promise((res) => {
    const sql = 'INSERT IGNORE INTO depop_db_migration_failed_users (userId) VALUES (?)';
    pool.query(sql, [userId], (err) => {
      if (err) throw err;
      res();
    });
  });
}

exports.getDepopMigrationFailed = (userId) => {
  return new Promise((res) => {
    const sql = 'SELECT userId FROM depop_db_migration_failed_users WHERE userId=?';
    pool.query(sql, [userId], (err, results) => {
      if (err) throw err;
      if(results.length > 0) {
        res(true);
      } else {
        res(false);
      }
    });
  });
}

exports.removeFailedUserId = (userId) => {
  return new Promise((res) => {
    const sql = 'DELETE FROM depop_db_migration_failed_users WHERE userId=?';
    pool.query(sql, [userId], (err) => {
      if (err) throw err;
      res();
    });
  });
}

exports.getHttpsProxyAgent = async (marketUserId, market) => {
  let tableName = market.toLowerCase() + '_accounts';
  let fields = '';
  let marketUserIdField = '';
  if (market === MARKETS.poshmark) {
    fields = 'proxy, area AS country'
    marketUserIdField = 'pmUserId';
  } else if (market === MARKETS.mercari) {
    fields = 'proxy';
    marketUserIdField = 'mcrUserId';
  } else if (market === MARKETS.depop) {
    fields = 'proxy, country';
    marketUserIdField = 'dpUserId';
  } else if (market === MARKETS.ebay) {
    fields = 'proxy, siteId AS country';
    marketUserIdField = 'ebayUserId';
  // } else if (market === MARKETS_NOT_SUPPORT.kidizen) {
  //   fields = 'proxy';
  //   marketUserIdField = 'kzUserId';
  } else if (market === MARKETS.grailed) {
    fields = 'proxy, country';
    marketUserIdField = 'gdUserId';
  // } else if (market === MARKETS_NOT_SUPPORT.vinted) {
  //   fields = 'proxy, country';
  //   marketUserIdField = 'vdUserId';
  } else if (market === MARKETS.etsy) {
    fields = 'proxy, country';
    marketUserIdField = 'etUserId';
  // } else if (market === MARKETS_NOT_SUPPORT.shopify) {
  //   fields = 'proxy, country';
  //   marketUserIdField = 'shUserId';
  } else if (market === MARKETS.whatnot) {
    fields = 'proxy, country';
    marketUserIdField = 'wnUserId';
  }
  let sql = `SELECT ${fields} FROM ${tableName} WHERE ${marketUserIdField}=?`;
  const [results] = await promisePool.query(sql, [marketUserId]);
  let proxy, country;
  if (results.length > 0) {
    proxy = results[0].proxy;
    country = results[0].country;
  }
  if (!country) {
    country = 'US';
  } else if (country == 0 || country == 'us') {
    country = 'US';
  } else if (country == 2 || country == 'ca') {
    country = 'CA';
  } else if (country == 3 || country == 'gb' || country == 'uk') {
    country = 'GB';
  }
  if (!proxy) {
    const resp = await axios.get(process.env.CROSSLISTING_AUTH_URL + "/getNewProxy", { 
      params: { 
        marketUserId, 
        marketUserIdField, 
        market, 
        country, 
        proxyService: market === MARKETS.depop ? PROXY_SERVICES.smart : null,
        skipBanned: market === MARKETS.depop ? true : null,
      } 
    })
    proxy = resp.data.data;
    if (!proxy) {
      return null;
    }
    sql = `UPDATE ${tableName} SET proxy=? WHERE ${marketUserIdField}=?`;
    await promisePool.query(sql, [proxy, marketUserId]);
  } 
  if (market === MARKETS.depop) {
    return this.convertProxyUriToObj(proxy);
  } else {
    return new HttpsProxyAgent(proxy, { timeout: 60000 });
  }
}

exports.banProxy = async(proxy) => {
  try {
    await axios.post(process.env.CROSSLISTING_AUTH_URL + "/banProxy", {proxy});
    console.log("banned proxy: ", proxy);
  } catch {
    console.log("failed to ban proxy: ", proxy);
  }
}

exports.updateProxy = async (marketUserId, market) => {
  let countryField;
  let marketUserIdField;
  const tableName = market.toLowerCase() + '_accounts';
  if (market === MARKETS.poshmark) {
    countryField = 'area AS country';
    marketUserIdField = 'pmUserId';
  } else if (market === MARKETS.mercari) {
    countryField = '*'
    marketUserIdField = 'mcrUserId';
  } else if (market === MARKETS.depop) {
    countryField = 'country';
    marketUserIdField = 'dpUserId';
  } else if (market === MARKETS.ebay) {
    countryField = 'siteId AS country';
    marketUserIdField = 'ebayUserId';
  // } else if (market === MARKETS_NOT_SUPPORT.kidizen) {
  //   countryField = '*';
  //   marketUserIdField = 'kzUserId';
  } else if (market === MARKETS.grailed) {
    countryField = 'country';
    marketUserIdField = 'gdUserId';
  // } else if (market === MARKETS_NOT_SUPPORT.vinted) {
  //   countryField = 'country';
  //   marketUserIdField = 'vdUserId';
  } else if (market === MARKETS.etsy) {
    countryField = 'country';
    marketUserIdField = 'etUserId';
  // } else if (market === MARKETS_NOT_SUPPORT.shopify) {
  //   countryField = 'country';
  //   marketUserIdField = 'shUserId';
  } else if (market === MARKETS.whatnot) {
    countryField = 'country';
    marketUserIdField = 'wnUserId';
  }

  let sql = `SELECT ${countryField} FROM ${tableName} WHERE ${marketUserIdField}=?`
  const [results] = await promisePool.query(sql, [marketUserId]);
  if (results.length === 0) return null;
  let { country } = results[0];
  if (!country) {
    country = 'US';
  } else if (country == 0 || country == 'us') {
    country = 'US';
  } else if (country == 2 || country == 'ca') {
    country = 'CA';
  } else if (country == 3 || country == 'gb' || country == 'uk') {
    country = 'GB';
  }
  const resp = await axios.get(process.env.CROSSLISTING_AUTH_URL + "/getNewProxy", { 
    params: { 
      marketUserId, 
      marketUserIdField, 
      market, 
      country, 
      proxyService: market === MARKETS.depop ? PROXY_SERVICES.smart : null,
      skipBanned: market === MARKETS.depop ? true : null,
    } 
  })
  const newProxy = resp.data.data;

  sql = `UPDATE ${tableName} SET proxy=? WHERE ${marketUserIdField}=?`;
  await promisePool.query(sql, [newProxy, marketUserId]);
  if (market === MARKETS.depop) {
    return this.convertProxyUriToObj(newProxy);
  } else {
    return new HttpsProxyAgent(newProxy, { timeout: 60 * 1000 });
  }
}

exports.getPremiumResidentialProxy = async (userId, marketCountry, market, forceCity = false) => {
  marketCountry = this.getCountryISO2(marketCountry);
  let sql = 'SELECT country, city FROM users WHERE id=?; ' + 
            'SELECT proxyPort FROM proxyrack_ports WHERE userId=? AND country=?; ' + 
            'SELECT proxyPort FROM proxyrack_ports WHERE userId IS NULL AND country IS NULL ORDER BY RAND() LIMIT 1';
  const [results] = await promisePool.query(sql, [userId, userId, marketCountry]);
  if (results[0].length === 0) {
    throw new Error(Strings.userNotFound);
  }
  const userCountry = results[0][0].country;
  const userCity = results[0][0].city;

  let proxyPort = results[1][0]?.proxyPort;
  if (!proxyPort) {
    if (!results[2][0]?.proxyPort) {
      throw new Error(Strings.noAvailableProxyPort);
    }
    proxyPort = results[2][0].proxyPort;
    sql = 'UPDATE proxyrack_ports SET userId=?, country=? WHERE proxyPort=?'
    pool.query(sql, [userId, marketCountry, proxyPort]);
  }
  
  if (marketCountry === userCountry && forceCity && userCity) {
    const proxy = this.getProxyRackProxy(marketCountry, userCity, proxyPort, market);
    const hasIP = await this.hasAvailableProxyIP(proxy);
    if (hasIP) {
      return proxy;
    }
  }
  
  return this.getProxyRackProxy(marketCountry, null, proxyPort, market);
}

exports.generateRandomNumber = (min, max) => Math.floor(Math.random() * (max - min) + min);

exports.waitInMilliSec = (milliSec) => {
	return new Promise((res) => {
	  const timeout = setTimeout(() => {
		  clearTimeout(timeout);
		  res();
	  }, milliSec);
	})
}

exports.checkFileExistence = async (key) => {
  try {
    const mode = process.env.STORAGE_SERVICE || STORAGE_SERVICES.aws;
    const { client, bucket } = config[mode] || {};
    if (!client || !bucket) {
      throw new Error(`Unsupported storage mode: ${mode}`);
    }

    await client.send(
      new HeadObjectCommand({
        Bucket: bucket,
        Key: 'public/' + key,
      })
    );
    return true;
  } catch (err) {
    return false;
  }
}

exports.getS3InventoryKey = (inventoryId, fileName = "") => `${process.env.SERVER_ID}/prod/inventory/${inventoryId}/${fileName}`

exports.getS3SignedUrl = async (key) => {
  try {
    const mode = process.env.STORAGE_SERVICE || STORAGE_SERVICES.aws;
    const { client, bucket } = config[mode] || {};
    if (!client || !bucket) {
      throw new Error(`Unsupported storage mode: ${mode}`);
    }

    const signedUrl = await getSignedUrl(client, new GetObjectCommand({
      Bucket: bucket,
      Key: 'public/' + key,
    }), {
      expiresIn: 60 * 60 * 24,
    });
    return signedUrl;
  } catch (e) {
    console.log(e);
    return null;
  }
}

exports.downloadFile = async (url, destDir, fileName, proxy = null) => {
  try {
    let params = {
      url,
      directory: destDir,
      fileName,
      cloneFiles: false,
      maxAttempts: 2
    }
    if (proxy) {
      params = {
        ...params,
        proxy
      }
    }
    const downloader = new Downloader(params)
    await downloader.download();
  } catch (e) {
    throw e;
  }
}

exports.uploadImageToS3_All = async (key, filePath, isImageFile = true, generateThumb = true) => {
  // Compress image when upload
  try {
    if (isImageFile) {
      const jpgFilePath = filePath.slice(0, filePath.lastIndexOf('.')) + "_converted.jpg";
      await sharp(filePath, { failOn: 'none', unlimited: true }).rotate().toFormat("jpeg", { quality: 95, mozjpeg: true }).resize(1024).toFile(jpgFilePath);
      await fs.rm(filePath);
      await fs.rename(jpgFilePath, filePath);
    } else {
      const fileExt = _.last(_.split(filePath, '.'));
      if (fileExt !== 'mp4' && fileExt !== 'MP4') {
        filePath = await new Promise((res) => {
          const destPath = filePath.replace(`.${fileExt}`, '.mp4');
          ffmpeg(filePath).toFormat('mp4').keepDAR().saveToFile(destPath).on("end", () => {
            res(destPath);
          }).on("error", (e) => {
            console.log("Converting err: ", e)
            res(filePath);
          })
        })
        // Commented by Jin: Do Not have to change key since already stored with original key in DB
        // if (filePath.includes(".mp4")) {
        //   key = key.replace(`.${fileExt}`, '.mp4');
        // }
      }
    }
  } catch (e) {
    console.error("===== Exeption in uploadImageToS3:", e)
    throw e;
  }

  const { client: aws, bucket: aws_bucket} = config[STORAGE_SERVICES.aws];
  const { client: b2, bucket: b2_bucket } = config[STORAGE_SERVICES.b2];

  const photo = await fs.readFile(filePath);
  let thumbFilePath, thumbPhoto;
  if (isImageFile && generateThumb) {
    const image = await Jimp.read(filePath);
    thumbFilePath = filePath.slice(0, filePath.lastIndexOf('.'));
    thumbFilePath = thumbFilePath + "_thumb.jpg";
    
    const maxWidth = 150;
    const maxHeight = 150;
    const { width, height } = image.bitmap;
    const scale = Math.min(maxWidth / width, maxHeight / height);
    await image.resize(Math.round(width * scale), Math.round(height * scale)).writeAsync(thumbFilePath);
    
    thumbPhoto = await fs.readFile(thumbFilePath);
  }
  // Upload to AWS =================================================================================
  //
  const originS3Params = {
    Bucket: aws_bucket,
    Key: 'public/' + key,
    Body: photo
  }

  const uploadPromises = []
  uploadPromises.push(new Promise(async (res, rej) => {
    try {
      await new Upload({
        client: aws,
        params: originS3Params,
      }).done()
      const fileName = _.last(_.split(filePath, "/"));
      return res(fileName);
    } catch (e) {
      console.log('===== upload to AWS:', e)
      return rej(e);
    }
  }));

  // Upload thumbnail images
  if (isImageFile && generateThumb) {
    const thumbS3Params = {
      Bucket: aws_bucket,
      Key: 'public/' + key.slice(0, key.lastIndexOf('.')) + "_thumb.jpg",
      Body: thumbPhoto
    }
    
    uploadPromises.push(new Promise(async (res, rej) => {
      try {
        await new Upload({
          client: aws,
          params: thumbS3Params,
        }).done();
        const thumbFileName = _.last(_.split(thumbFilePath, "/"));
        return res(thumbFileName);
      } catch (e) {
        return rej(e);
      }
    }));
  }
  //
  //===============================================================================================

  // Upload to B2 =================================================================================
  //
  const originS3Params_B2 = {
    Bucket: b2_bucket,
    Key: 'public/' + key,
    Body: photo
  }
  uploadPromises.push(new Promise(async (res, rej) => {
    try {
      await new Upload({
        client: b2,
        params: originS3Params_B2,
      }).done()
      const fileName = _.last(_.split(filePath, "/"));
      return res(fileName);
    } catch (e) {
      console.log('===== upload to B2:', e)
      return rej(e);
    }
  }));

  // Upload thumbnail images
  if (isImageFile && generateThumb) {
    const thumbS3Params_B2 = {
      Bucket: b2_bucket,
      Key: 'public/' + key.slice(0, key.lastIndexOf('.')) + "_thumb.jpg",
      Body: thumbPhoto
    }
    
    uploadPromises.push(new Promise(async (res, rej) => {
      try {
        await new Upload({
          client: b2,
          params: thumbS3Params_B2,
        }).done();
        const thumbFileName = _.last(_.split(thumbFilePath, "/"));
        return res(thumbFileName);
      } catch (e) {
        return rej(e);
      }
    }));
  }
  //
  //======================================================================

  try {
    const resp = await Promise.all(uploadPromises);
    // console.log("===== Upload assets resp:", resp);
    return resp;
  } catch (e) {
    console.error("===== Exeption in uploadImageToS3:", e)
    throw e;
  }
}

exports.uploadImageToS3 = async (key, filePath, isImageFile = true, generateThumb = true) => {
  const mode = process.env.STORAGE_SERVICE || STORAGE_SERVICES.aws;
  const { client, bucket } = config[mode] || {};
  if (!client || !bucket) {
    throw new Error(`Unsupported storage mode: ${mode}`);
  }

  // Compress image when upload
  try {
    if (isImageFile) {
      const jpgFilePath = filePath.slice(0, filePath.lastIndexOf('.')) + "_converted.jpg";
      await sharp(filePath, { failOn: 'none', unlimited: true }).rotate().toFormat("jpeg", { quality: 95, mozjpeg: true }).resize(1024).toFile(jpgFilePath);
      await fs.rm(filePath);
      await fs.rename(jpgFilePath, filePath);
    } else {
      const fileExt = _.last(_.split(filePath, '.'));
      if (fileExt !== 'mp4' && fileExt !== 'MP4') {
        filePath = await new Promise((res) => {
          const destPath = filePath.replace(`.${fileExt}`, '.mp4');
          ffmpeg(filePath).toFormat('mp4').keepDAR().saveToFile(destPath).on("end", () => {
            res(destPath);
          }).on("error", (e) => {
            console.log("Converting err: ", e)
            res(filePath);
          })
        })
        if (filePath.includes(".mp4")) {
          key = key.replace(`.${fileExt}`, '.mp4');
        }
      }
    }
  } catch (e) {
    console.error("===== Exeption in uploadImageToS3:", e)
    throw e;
  }

  const originS3Params = {
    Bucket: bucket,
    Key: 'public/' + key,
    Body: await fs.readFile(filePath)
  }

  const uploadPromises = []
  uploadPromises.push(new Promise(async (res, rej) => {
    // S3 ManagedUpload with callbacks are not supported in AWS SDK for JavaScript (v3).
    // Please convert to 'await client.upload(params, options).promise()', and re-run aws-sdk-js-codemod.
    try {
      await new Upload({
        client: client,
        params: originS3Params,
      }).done()
      const fileName = _.last(_.split(filePath, "/"));
      return res(fileName);
    } catch (e) {
      return rej(e);
    }
  }));

  // Upload thumbnail images
  if (isImageFile && generateThumb) {
    const image = await Jimp.read(filePath);
    let thumbFilePath = filePath.slice(0, filePath.lastIndexOf('.'));
    thumbFilePath = thumbFilePath + "_thumb.jpg";
    
    const maxWidth = 150;
    const maxHeight = 150;
    const { width, height } = image.bitmap;
    const scale = Math.min(maxWidth / width, maxHeight / height);
    await image.resize(Math.round(width * scale), Math.round(height * scale)).writeAsync(thumbFilePath);

    const thumbS3Params = {
      Bucket: bucket,
      Key: 'public/' + key.slice(0, key.lastIndexOf('.')) + "_thumb.jpg",
      Body: await fs.readFile(thumbFilePath)
    }
    
    uploadPromises.push(new Promise(async (res, rej) => {
      // S3 ManagedUpload with callbacks are not supported in AWS SDK for JavaScript (v3).
      // Please convert to 'await client.upload(params, options).promise()', and re-run aws-sdk-js-codemod.
      try {
        await new Upload({
          client: client,
          params: thumbS3Params,
        }).done();
        const thumbFileName = _.last(_.split(thumbFilePath, "/"));
        return res(thumbFileName);
      } catch (e) {
        return rej(e);
      }
    }));
  }
  try {
    return await Promise.all(uploadPromises);
  } catch (e) {
    console.error("===== Exeption in uploadImageToS3:", e)
    throw e;
  }
}

async function deleteFromStorage(client, bucket, key, providerName) {
  const prefix = `public/${key}`;
  const list = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix }));

  if (!list.KeyCount) {
    console.log(`[${providerName}] Nothing to delete for prefix: ${prefix}`);
    return { provider: providerName, deleted: 0 };
  }

  const params = {
    Bucket: bucket,
    Delete: {
      Objects: list.Contents.map(({ Key }) => ({ Key })),
      Quiet: false,
    },
  };

  const deleted = await client.send(new DeleteObjectsCommand(params));

  if (deleted.Errors?.length) {
    throw new Error(`[${providerName}] Failed to delete some objects: ${JSON.stringify(deleted.Errors)}`);
  }

  return { provider: providerName, deleted: deleted.Deleted?.length || 0 };
}

exports.deleteS3Folder_All = async (key) => {
  try {
    const { client: aws, bucket: awsBucket } = config[STORAGE_SERVICES.aws];
    const { client: b2, bucket: b2Bucket } = config[STORAGE_SERVICES.b2];

    // Run both deletions simultaneously
    const results = await Promise.allSettled([
      deleteFromStorage(aws, awsBucket, key, STORAGE_SERVICES.aws),
      deleteFromStorage(b2, b2Bucket, key, STORAGE_SERVICES.b2),
    ]);

    results.forEach((res) => {
      if (res.status === "fulfilled") {
        // console.log(`[SUCCESS] ${res.value.provider}: deleted ${res.value.deleted} objects`);
      } else {
        console.error(`[ERROR in deleting S3:] ${res.reason}`);
      }
    });

    return results;
  } catch (err) {
    console.error("Error deleting folder:", err);
    throw err;
  }
};

exports.deleteS3Folder = async (key) => {
  try {
    const mode = process.env.STORAGE_SERVICE || STORAGE_SERVICES.aws;
    const { client, bucket } = config[mode] || {};
    if (!client || !bucket) {
      throw new Error(`Unsupported storage mode: ${mode}`);
    }
    
    await deleteFromStorage(client, bucket, key, mode);
    return;
  } catch (e) {
    throw e;
  }
}

exports.getSubscriptionProductId = (priceId) => {
  const key = _.findKey(process.env, (e) => e === priceId);
  if (!key) {
    return null;
  }
  let productId = _.replace(key, "STRIPE_", "");
  if (productId.includes("OLD_SIDEKICK")) {
    productId = productId.replace("OLD_SIDEKICK", "POSH_SIDEKICK")
  }
  return productId;
}

exports.isOLDCLPlan = (productId) => {
  if (productId.includes("RELISTING_PRICE_ID") || productId.includes("CL_PRICE_ID") || productId.includes("MG_PRICE_ID")) {
    return true;
  }
  return false;
}

exports.getTotalCLCredits = (productId) => {
  if (!productId) {
    return 0;
  }
  if (productId.includes("POSH_SIDEKICK") || productId.includes("OLD_SIDEKICK")) {
    return 50;
  }
  if (productId.includes("SIDEKICK_BASIC")) {
    return 50;
  }
  if (productId.includes("SIDEKICK_SILVER")) {
    return 150;
  }
  if (productId.includes("SIDEKICK_GOLD")) {
    return 250;
  }
  if (productId.includes("SIDEKICK_PRO")) {
    return 500;
  }
  if (productId.includes("SIDEKICK_ENTERPRISE")) {
    return 1000;
  }
  if (productId.includes("CROSSLISTING_BASIC")) {
    return 100;
  }
  if (productId.includes("CROSSLISTING_SILVER")) {
    return 250;
  }
  if (productId.includes("CROSSLISTING_GOLD")) {
    return 500;
  }
  if (productId.includes("CROSSLISTING_PRO")) {
    return 750;
  }
  if (productId.includes("CROSSLISTING_ENTERPRISE")) {
    return 1000;
  }
  if (productId.includes("CL_PRICE_ID")) {
    return parseInt(_.last(productId.split("_")));
  }
  return 0;
}

exports.getCLRelistingCount = (productId) => {
  if (!productId) return 0;
  if (productId.includes("SIDEKICK_") || productId.includes("CL_PRICE_ID")) {
    return 10;
  }
  if (productId.includes("CROSSLISTING") || productId.includes("RELISTING_PRICE_ID")) {
    const relistingCount = _.last(_.split(productId, "_"));
    return parseInt(relistingCount);
  }
  if (productId.includes("AUTOMATION")) {
    return 20
  }
  return 0;
}

exports.isAvailableToCrosslist = async (userId, inventoryId) => {
  try {
    const sql = 'SELECT usedCount, totalCount FROM users WHERE id=?; SELECT isCounted FROM inventory WHERE id=?;'
    const [[credits, isCounted]] = await promisePool.query(sql, [userId, inventoryId])
    if (isCounted?.[0]?.isCounted) {
      return true;
    }
    if (credits?.[0]) {
      const { usedCount, totalCount } = credits[0];
      return usedCount < totalCount;
    }

    return false;
  }catch(e){
    console.log("======== Error in checking crosslisting availability:", e);
    return false;
  }
}

exports.isAvailableToMagiscript = (userId) => {
  return new Promise(res => {
    const sql = 'SELECT mgUsedCount, mgTotalCount FROM users WHERE id=?';
    pool.query(sql, [userId], (err, results) => {
      if (err) throw err;
      if (results.length === 0) return res(false);
      const { mgUsedCount, mgTotalCount } = results[0];
      const mgDailyLimit = 50;
      return res(mgUsedCount <= mgDailyLimit);
    });
  });
}

exports.resizeImage = async (filePath, destSize) => {
  let retryCount = 0;
  let savefilePath = filePath;
  if (!(await fs.exists(filePath))) {
    console.error("The file does not exist:::", filePath, Date.now());
    throw new Error(Strings.fileNotFound);
  }
  while(true) {
    let dimensions;
    try {
      dimensions = await sizeOf(filePath);
    } catch(e) {
      console.error("Resize Image err, Using prob.sync instead : ", e.message, { filePath });
      try{
        dimensions = probe.sync(await fs.readFile(filePath));
      }catch(err){
        console.error("Resize image err with Probe.sync", err.message);
      }
    }
    try {
      if (!dimensions) {
        if (retryCount > 2) {
          throw new Error(Strings.errOnImageSize);
        }
        retryCount ++;
        await this.waitInMilliSec(1000);
        continue;
      }
      // const image = await Jimp.read(fs.readFileSync(filePath));
      const image = await Jimp.read(filePath);
      let { width, height, orientation } = dimensions;
      let flipH = false;
      let flipV = false;
      let rotate = 0;
      if (orientation === 1) {
        flipH = false;
        flipV = false;
        rotate = 0;
      } else if (orientation === 2) {
        flipH = false;
        flipV = true;
        rotate = 0;
      } else if (orientation === 3) {
        flipH = false;
        flipV = false;
        rotate = 180;
      } else if (orientation === 4) {
        flipH = true;
        flipV = false;
        rotate = 0;
      } else if (orientation === 5) {
        flipH = false;
        flipV = true;
        rotate = 90;
      } else if (orientation === 6) {
        flipH = false;
        flipV = false;
        rotate = 90;
      } else if (orientation === 7) {
        flipH = true;
        flipV = false;
        rotate = 90;
      } else if (orientation === 8) {
        flipH = false;
        flipV = false;
        rotate = 270;
      }
      if (orientation >= 5) {
        const tempWidth = width;
        width = height;
        height = tempWidth;
      }
      
      const maxDimension = Math.max(width, height);
      const imgWorkPromises = [];
      if (maxDimension > destSize || orientation > 1) {
        let targetWidth, targetHeight;
        
        if (maxDimension > destSize) {
          targetWidth = Math.floor(width / maxDimension * destSize);
          targetHeight = Math.floor(height / maxDimension * destSize);
        } else {
          targetWidth = width;
          targetHeight = height;
        }
        // save square image with destSize as jpg
        imgWorkPromises.push(new Promise(async (res) => {
          const img_square = image.clone();
          const squareWidth = Math.max(targetWidth, targetHeight);
          img_square.contain(squareWidth, squareWidth).background(0xFFFFFFFF); //.flip(flipH, flipV).rotate(rotate);
          const squareFilePath = filePath.slice(0, filePath.lastIndexOf('.')) + "_square.jpg";
          await img_square.writeAsync(squareFilePath);
          res();
        }));

        imgWorkPromises.push(new Promise(async (res) => {
          // resize/flip/rotate image
          image.resize(targetWidth, targetHeight).background(0xFFFFFFFF).flip(flipH, flipV).rotate(rotate);
                  
          // save resized/flipped/rotated image as jpg
          savefilePath = filePath.slice(0, filePath.lastIndexOf('.'));
          savefilePath = savefilePath + ".jpg";
          await image.writeAsync(savefilePath);
          res();
        }))
      } else {
        if(image.getMIME() !== Jimp.MIME_JPEG){
          imgWorkPromises.push(new Promise(async (res) => {
            // save image as jpg
            savefilePath = filePath.slice(0, filePath.lastIndexOf('.'));
            savefilePath = savefilePath + ".jpg";
            await image.background(0xFFFFFFFF).writeAsync(savefilePath);
            res();
          }));
        }
        
        imgWorkPromises.push(new Promise(async (res) => {
          // save square image with destSize as jpg
          const img_square = image.clone();
          img_square.contain(maxDimension, maxDimension).background(0xFFFFFFFF);
          const squareFilePath = filePath.slice(0, filePath.lastIndexOf('.')) + "_square.jpg";
          await img_square.writeAsync(squareFilePath);
          res();
        }));
      }

      await Promise.all(imgWorkPromises);
      const savedfileName =  _.last(_.split(savefilePath, '/'));
      return savedfileName;
    } catch (e) {
      console.log(e, { filePath });
      if (retryCount > 2) {
        throw new Error(e.message);
      }
      retryCount ++;
      await this.waitInMilliSec(1000);
    }
  }
}

exports.isSidekickSubscriber = async (email) => {
  try {
    const params = {
      email
    }
    const url = process.env.SIDEKICK_SERVER_URL + '/isSidekickSubscriber';
    const resp = await axios.get(url, { params });
    return resp.data?.data?.isSubscribed;
    
  } catch(e) {
    return false;
  }
}

exports.compressImage = async (filePath, dest, min = 0.6, max = 0.8) => {
  try {
    await imagemin([filePath], { destination: dest, plugins: [imageminJpegtran(), imageminMozjpeg(), imageminPngquant({ quality: [min, max] })] });
  } catch (e) {
    console.log("Compress with Jimp");
    // Compress with Jimp
    const image = await Jimp.read(filePath)
    await image.quality(70).writeAsync(dest + "/" + _.last(_.split(filePath, "/")));
  }
}

exports.isSubscribedAnyPlan = async (userId, subscriptionTypes) => {
  const sql = 'SELECT id FROM subscriptions WHERE userId=? AND subscriptionType IN (?) AND status=?'
  const [results] = await promisePool.query(sql, [userId, subscriptionTypes, SUBSCRIBE_STATUS.active]);
  return results.length > 0
}

exports.isSubscriber = async (userId, type) => {
  const sql = 'SELECT id FROM subscriptions WHERE userId=? AND subscriptionType=? AND status=?'
  const [results] = await promisePool.query(sql, [userId, type, SUBSCRIBE_STATUS.active]);
  return results.length > 0;
}

exports.isTesterOrTrial = async (userId) => {
  const sql = 'SELECT isTester, isTrial FROM users WHERE id=?'
  const [results] = await promisePool.query(sql, [userId]);
  if (results.length === 0) return false;
  const { isTester, isTrial } = results[0];
  return !!isTester || !!isTrial;
}

exports.xml2json = (xmlData) => {
  return JSON.parse(
    convert.xml2json(
      xmlData, 
      { 
        compact: true, 
        ignoreAttributes: true, 
        ignoreInstruction: true, 
        ignoreDeclaration: true, 
        ignoreCdata: true,
        ignoreDoctype: true,
        ignoreComment: true,
        textFn: (value, parentElement) => {
          try {
            const pOpKeys = Object.keys(parentElement._parent);
            const keyNo = pOpKeys.length;
            const keyName = pOpKeys[keyNo - 1];
            const arrOfKey = parentElement._parent[keyName];
            const arrOfKeyLen = arrOfKey.length;
            if (arrOfKeyLen > 0) {
              const arr = arrOfKey;
              const arrIndex = arrOfKey.length - 1;
              arr[arrIndex] = value;
            } else {
              parentElement._parent[keyName] = value;
            }
          } catch (e) {}
        }
      }
    )
  )
}

exports.json2xml = (jsonData) => {
  const declaration = {
    "_declaration": {
      "_attributes": {
        "version":"1.0",
        "encoding":"utf-8"
      }
    }
  }
  const convertData = { ...declaration, ...jsonData };
  return convert.json2xml(convertData, { compact: true, spaces: 4, ignoreComment: true });
}

exports.sendFCM = async (userId, title, body, collapseKey, isImportant = false) => {
  let sql;
  const id = this.makeId(8);
  try {
    sql = 'SELECT fcmToken FROM users WHERE id=?'
    const [results] = await promisePool.query(sql, [userId]);
    if (results.length === 0) return;
    const { fcmToken } = results[0];
    if (!fcmToken) return;
    const serviceKey = await fs.readJSON('sidekick-tools-service-account.json');
    const firebaseProjectId = 'sidekick-cd870'
    if (!serviceKey) {
      throw new Error(Strings.invalidServiceKey)
    }
    const jwtClient = new JWT(serviceKey.client_email, null, serviceKey.private_key, ["https://www.googleapis.com/auth/firebase.messaging"], null);
    const tokens = await jwtClient.authorize();
    const accessToken = tokens.access_token;
    const headers = {
      "Authorization": "Bearer " + accessToken
    }
    const payload = {
      message: {
        token: fcmToken,
        notification: {
          title,
          body
        },
        data: {
          title,
          body,
          id
        },
        android: {
          collapseKey,
        },
        apns: {
          headers: {
            "apns-collapse-id": collapseKey
          }
        }
      }
    }
    axios.post(`https://fcm.googleapis.com/v1/projects/${firebaseProjectId}/messages:send`, payload, { headers }).catch(err => {
      console.log('Send FCM error: ', JSON.stringify(err.response.data), { payload, userId });
    })
  } catch (e) {
    console.log("Sending FCM err: ", e);
    throw e;
  } finally {
    sql = 'INSERT INTO alerts (id, title, body, userId, isImportant) VALUES (?, ?, ?, ?, ?)';
    pool.query(sql, [id, title, body, userId, isImportant]);
  }
}

exports.deleteUserDataQueries = (userId) => {
  const tables = ['alerts', 'alerts_last_seen', 'depop_accounts', 'poshmark_inventory', 'mercari_inventory', 
                  'depop_inventory', 'ebay_inventory', 'kidizen_inventory', 'grailed_inventory', 'vinted_inventory',
                  'etsy_inventory', 'shopify_inventory', 'whatnot_inventory', 'mercari_accounts', 'ebay_accounts',
                  'observers', 'poshmark_accounts', 'kidizen_accounts', 'grailed_accounts', 'vinted_accounts', 'etsy_accounts',
                  'shopify_accounts', 'whatnot_accounts', 'relisting_settings', 'relisting_blacklist', 'magiscriptor_info',
                  'magiscriptor_logs', 'magiscriptor_status', 'mercari_daily_stats', 'mercari_otl_logs', 'mercari_otl_settings',
                  'ebay_daily_stats', 'ebay_otl_logs', 'ebay_otl_settings', 'ebay_otl_items',
                  'poshmark_delist', 'publish_logs', 'relisting_logs', 'user_settings'];
  const delQueries = tables.map(table => `DELETE FROM ${table} WHERE userId=${userId}`);
  delQueries.push(`UPDATE proxies SET userId=NULL WHERE userId=${userId}`);
  return _.join(delQueries, ';');
}

exports.deleteAllInventories = async (userId) => {
  let sql = 'SELECT id FROM inventory WHERE userId=?'
  const [inventories] = await promisePool.query(sql, [userId]);
  if (inventories.length > 0) {
    await Bluebird.map(inventories, async ({ id }) => {
      return this.deleteInventory(id);
    }, { concurrency: 5 });
    sql = 'DELETE FROM inventory WHERE userId=?'
    pool.query(sql, [userId]);
  }
}

exports.deleteInventory = async (inventoryId) => {
  try {
    const deleteFn = process.env.STORAGE_SERVICE === STORAGE_SERVICES.all ? this.deleteS3Folder_All : this.deleteS3Folder;
    await deleteFn(process.env.SERVER_ID + '/' + process.env.S3_ENV + '/inventory/' + inventoryId + "/");
  } catch (e) {
    console.error("Delete S3 Inventory err: ", e, { inventoryId })
  }
  const sql = 'DELETE FROM inventory WHERE id=?;' +
    'DELETE FROM publish_logs WHERE inventoryId=?;' +
    'DELETE FROM poshmark_inventory WHERE inventoryId=?;' + 
    'DELETE FROM mercari_inventory WHERE inventoryId=?;' + 
    'DELETE FROM depop_inventory WHERE inventoryId=?;' + 
    'DELETE FROM ebay_inventory WHERE inventoryId=?;' + 
    'DELETE FROM whatnot_inventory WHERE inventoryId=?;' + 
    'DELETE FROM kidizen_inventory WHERE inventoryId=?;' + 
    'DELETE FROM grailed_inventory WHERE inventoryId=?;' + 
    'DELETE FROM vinted_inventory WHERE inventoryId=?;' +
    'DELETE FROM etsy_inventory WHERE inventoryId=?;' +
    'DELETE FROM shopify_inventory WHERE inventoryId=?;' + 
    'DELETE FROM relisting_blacklist WHERE inventoryId=?;' +
    'DELETE FROM listing_schedule WHERE inventoryId=?;' +
    'DELETE FROM poshmark_delist WHERE inventoryId=?;'
  await promisePool.query(sql, Array(sql.split(";").length - 1).fill(inventoryId));
  fs.rm('public/assets/inventory/' + inventoryId, { recursive: true, force: true })
  return inventoryId;
}

exports.getEbayCategoryTableName = (siteId) => {
  if (siteId == EBAY_SITE_ID.CA) {
    return 'ebay_categories_ca';
  } else if (siteId == EBAY_SITE_ID.UK) {
    return 'ebay_categories_gb';
  }
  return 'ebay_categories_us';
}

exports.getEbayCategoryConditionsTableName = (siteId) => {
  if (siteId == EBAY_SITE_ID.CA) {
    return 'ebay_category_conditions_ca';
  } else if (siteId == EBAY_SITE_ID.UK) {
    return 'ebay_category_conditions_gb';
  }
  return 'ebay_category_conditions_us';
}

exports.getEbayMarketplaceId = (siteId) => {
  if (siteId == EBAY_SITE_ID.CA) {
    return 'EBAY_CA';
  } else if(siteId == EBAY_SITE_ID.UK) {
    return 'EBAY_GB';
  }
  return 'EBAY_US';
}

exports.getEbayContentLanguage = (siteId) => {
  if (siteId === EBAY_SITE_ID.CA) {
    return 'en-CA';
  } else if (siteId === EBAY_SITE_ID.UK) {
    return 'en-GB';
  }
  return 'en-US';
}

exports.getMercariRelistFile = (mcrUserId) => 'public/relists/mercari/' + mcrUserId + '.json';
exports.getMercariFutureRelistFile = (mcrUserId) => 'public/futureRelists/mercari/' + mcrUserId + '.json';
exports.getMercariDuplicatedIdFile = () => 'public/relists/mercari/duplicated_ids.json';
exports.getMercariBlockedFile = (mcrUserId) => 'public/relists/mercari/' + mcrUserId + '_blocked.json';
exports.getDepopRelistFile = (dpUserId) => 'public/relists/depop/' + dpUserId + '.json';
exports.getDepopFutureRelistFile = (dpUserId) => 'public/futureRelists/depop/' + dpUserId + '.json';
exports.getDepopDuplicatedIdFile = () => 'public/relists/depop/duplicated_ids.json';
exports.getDepopBlockedFile = (dpUserId) => 'public/relists/depop/' + dpUserId + '_blocked.json';
exports.getEbayRelistFile = (ebayUserId) => 'public/relists/ebay/' + ebayUserId + '.json';
exports.getEbayFutureRelistFile = (ebayUserId) => 'public/futureRelists/ebay/' + ebayUserId + '.json';
exports.getEbayBlockedFile = (ebayUserId) => 'public/relists/ebay/' + ebayUserId + '_blocked.json';
exports.getGrailedRelistFile = (gdUserId) => 'public/relists/grailed/' + gdUserId + '.json';
exports.getGrailedFutureRelistFile = (gdUserId) => 'public/futureRelists/grailed/' + gdUserId + '.json';
exports.getGrailedDuplicatedIdFile = () => 'public/relists/grailed/duplicated_ids.json';
exports.getGrailedBlockedFile = (gdUserId) => 'public/relists/grailed/' + gdUserId + '_blocked.json';
exports.getKidizenFutureRelistFile = (kzUserId) => 'public/relists/kidizen/' + kzUserId + '.json';
exports.getKidizenDuplicatedIdFile = () => 'public/relists/kidizen/duplicated_ids.json';
exports.getKidizenBlockedFile = (kzUserId) => 'public/relists/kidizen/' + kzUserId + '_blocked.json';
exports.getEtsyRelistFile = (etUserId) => 'public/relists/etsy/' + etUserId + '.json';
exports.getEtsyFutureRelistFile = (etUserId) => 'public/futureRelists/etsy/' + etUserId + '.json';
exports.getEtsyDuplicatedIdFile = () => 'public/relists/etsy/duplicated_ids.json';
exports.getEtsyBlockedFile = (etUserId) => 'public/relists/etsy/' + etUserId + '_blocked.json';
exports.getWhatnotRelistFile = (wnUserId) => 'public/relists/whatnot/' + wnUserId + '.json';
exports.getWhatnotFutureRelistFile = (wnUserId) => 'public/futureRelists/whatnot/' + wnUserId + '.json';
exports.getWhatnotBlockedFile = (wnUserId) => 'public/relists/whatnot/' + wnUserId + '_blocked.json';
exports.getWhatnotDuplicatedIdFile = () => 'public/relists/whatnot/duplicated_ids.json';

exports.getPoshmarkDelistFailedFile = () => 'public/delist/poshmark_delist_failed_items.json';
exports.getMercariDelistFailedFile = () => 'public/delist/mercari_delist_failed_items.json';
exports.getDepopDelistFailedFile = () => 'public/delist/depop_delist_failed_items.json';
exports.getEbayDelistFailedFile = () => 'public/delist/ebay_delist_failed_items.json';
exports.getGrailedDelistFailedFile = () => 'public/delist/grailed_delist_failed_items.json';
exports.getVintedDelistFailedFile = () => 'public/delist/vinted_delist_failed_items.json';
exports.getEtsyDelistFailedFile = () => 'public/delist/etsy_delist_failed_items.json';
exports.getWhatnotDelistFailedFile = () => 'public/delist/whatnot_delist_failed_items.json';

exports.getWhatnotFollowFile = (wnUsername) => `public/follows/wn_${wnUsername}.json`;
exports.getWhatnotUnfollowFile = (wnUsername) => `public/unfollows/wn_${wnUsername}.json`;

exports.readJsonFromFile = async (file, logFileName, funcName) => {
  let retry = 0
  if(await fs.exists(file)){
    while (retry < 5) {
      try{
        return await fs.readJson(file)
      } catch (e){
        retry++
        if(retry >= 5) {
          this.writeLog(logFileName, `File reading error in ${funcName}: ${e}`)
          fs.remove(file, async(err) => {
            if (err) this.writeLog(logFileName, `File removing error in ${funcName}: ${e}`)
          })
        }
      }
    }
  }
}

exports.writeJsonToFile = async(file, objToWrite, logFileName, funcName) => {
  let retry = 0
  while (retry < 5) {
    try{
      await fs.ensureFile(file)
      await fs.writeJSON(file, objToWrite)
      return true
    } catch (e){
      retry++
      if(retry >= 5) {
        if (logFileName && funcName) {
          this.writeLog(logFileName, `File writing error in ${funcName}: ${e}`)
        }
        return false
      }
    }
  }
}

exports.isInRelistingTrial = async (sCusId) => {
  return new Promise((res) => {
    let sql = 'SELECT relistingTrialEnded FROM users WHERE sCusId=?; SELECT createdAt FROM subscriptions WHERE customerId=? AND subscriptionType IN (?) AND status=?'
    pool.query(sql, [sCusId, sCusId, RELISTING_FREE_TRIAL_PLANS, SUBSCRIBE_STATUS.active], (err, results) => {
      if (err) throw err;
      if (results[0].length === 0) return res(false);
      const { relistingTrialEnded } = results[0][0];
      if (!relistingTrialEnded) return res(true);

      if (results[1].length === 0){
        return res(false);
      } else {
        return res(true);
      }
    });
  });
}

exports.getRandomSmartProxy = async (country = 'US') => {
  country = country.toUpperCase()
  const proxies = (await this.redis.get(`proxies:${country}`)).split(/\r?\n/);
  return proxies[Math.floor(Math.random() * (proxies.length - 1))]
}

exports.getRandomProxyAgent = async (country = "US") => {
  country = country.toUpperCase()
  let proxies = await this.redis.get(`proxies:${country}`);
  if (!proxies) {
    proxies = await fs.readFile(`./${country}-proxies.txt`, 'utf-8')
    await this.redis.set(`proxies:${country}`, proxies);
  }
  proxies = proxies.split(/\r?\n/);
  return new HttpsProxyAgent(proxies[Math.floor(Math.random() * (proxies.length - 1))], { timeout: 60000 });
}

exports.updatePublishLog = (inventoryId, successMarket, failedMarket) => {
  let sql = 'SELECT targetMarkets, successMarkets, failedMarkets FROM publish_logs WHERE inventoryId=?; SELECT userId, isCounted FROM inventory WHERE id=?'
  pool.query(sql, [inventoryId, inventoryId], (err, results) => {
    if (err) throw e;
    if (results[0].length === 0) return;
    if (results[1].length === 0) {
      sql = 'DELETE FROM publish_logs WHERE inventoryId=?'
      pool.query(sql, [inventoryId]);
      return;
    }
    let { targetMarkets, successMarkets, failedMarkets } = results[0][0];
    const { userId, isCounted } = results[1][0];
    targetMarkets = JSON.parse(targetMarkets);
    successMarkets = successMarkets ? JSON.parse(successMarkets) : [];
    failedMarkets = failedMarkets ? JSON.parse(failedMarkets) : [];
    if (successMarket) {
      successMarkets.push(successMarket);
      failedMarkets = failedMarkets.filter(m => m.market !== successMarket)
    } else if (failedMarket) {
      const index = failedMarkets.findIndex(m => m.market === failedMarket.market)
      if (index !== -1) {
        failedMarkets[index] = failedMarket;
      } else {
        failedMarkets.push(failedMarket);
      }
    }
    const workedMarkets = [...successMarkets, ...failedMarkets.map(f => f.market)];
    const notWorkedMarket = targetMarkets.find(t => !workedMarkets.includes(t));
    let queryParams = [];
    if (!notWorkedMarket) {
      sql = 'UPDATE publish_logs SET isPublishing=0, successMarkets=?, failedMarkets=?, finishedAt=? WHERE inventoryId=?;'
      queryParams = [JSON.stringify(_.uniq(successMarkets)), JSON.stringify(failedMarkets), Date.now() / 1000, inventoryId]
      if (!isCounted && successMarket) {
        sql = sql + 'UPDATE inventory SET isPublishing=0, isCounted=1 WHERE id=?; UPDATE users SET usedCount=usedCount+1 WHERE id=?;'
        queryParams = [...queryParams, inventoryId, userId];
      } else {
        sql = sql + 'UPDATE inventory SET isPublishing=0 WHERE id=?;'
        queryParams = [...queryParams, inventoryId];
      }
    } else {
      sql = 'UPDATE publish_logs SET successMarkets=?, failedMarkets=? WHERE inventoryId=?;'
      queryParams = [JSON.stringify(_.uniq(successMarkets)), JSON.stringify(failedMarkets), inventoryId];
      if (!isCounted && successMarket) {
        sql = sql + 'UPDATE inventory SET isCounted=1 WHERE id=?; UPDATE users SET usedCount=usedCount+1 WHERE id=?; '
        queryParams = [...queryParams, inventoryId, userId]
      }
    }
    if (successMarket === `${MARKETS.whatnot}_ca`) {
      sql = sql + 'UPDATE whatnot_accounts SET dailyLimit=dailyLimit-1 WHERE userId=? AND country=?'
      queryParams = [...queryParams, userId, 'ca']
    }
    pool.query(sql, queryParams, (err) => {
      if (err) throw err;
    })
  });
}

exports.solveCaptchaToken = async (task) => {
  let requestId, captchaToken;
  try {
    requestId = await this.getCaptchaRequestId(URLs.CAPTCHA.ANTI.createTask, {
      clientKey: process.env.ANTI_CAPTCHA_API_KEY,
      task
    })
    if (requestId) {
      await this.waitInMilliSec(10000);
      captchaToken = await this.getCaptchaToken(URLs.CAPTCHA.ANTI.getTaskResult, {
        clientKey: process.env.ANTI_CAPTCHA_API_KEY,
        taskId: requestId
      })
    }
  } catch (e) {
    console.log("Anti captcha err: ", e);
  }
  if (captchaToken) return captchaToken;
  // Retry with 2 captcha as backup
  console.log("Using 2 captcha as backup")
  try {
    requestId = await this.getCaptchaRequestId(URLs.CAPTCHA.TWO.createTask, {
      clientKey: process.env.TWO_CAPTCHA_API_KEY,
      task
    })
    if (requestId) {
      await this.waitInMilliSec(10000);
      captchaToken = await this.getCaptchaToken(URLs.CAPTCHA.TWO.getTaskResult, {
        clientKey: process.env.TWO_CAPTCHA_API_KEY,
        taskId: requestId
      })
    }
    if (!captchaToken) {
      throw new Error("Something went wrong. Please try again later.")
    }
    return captchaToken;
  } catch (e) {
    throw e;
  }
}

exports.getCaptchaRequestId = async (url, params, retryCount = 0) => {
  while(true) {
    try {
      const httpsAgent = await this.getRandomProxyAgent('US');
      const resp = await axios.post(url, params, { httpsAgent });
      const { taskId } = resp.data;
      return taskId;
    } catch (e) {
      if (e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT' || e.code === "ERR_BAD_RESPONSE") {
        if (retryCount >= 5) {
          throw e;
        }
        await this.waitInMilliSec(1000);
        retryCount ++;
        continue;
      }
      throw e;
    }
  }
}

exports.getCaptchaToken = async (url, params, returnFullResp = false) => {
  let retryCount = 0;
  while (true) {
    try {
      const httpsAgent = await this.getRandomProxyAgent('US');
      const resp = await axios.post(url, params, { httpsAgent });
      const { status, solution, errorCode, errorDescription } = resp.data;
      console.log(status, solution, errorCode, errorDescription)
      if (errorCode) {
        if(returnFullResp) this.writeLog("vinted_captcha", errorDescription)
        retryCount = 5;
        throw new Error(errorCode);
      }
      if (status === 'ready') {
        if(returnFullResp) return solution
        return solution.gRecaptchaResponse;
      } else {
        await this.waitInMilliSec(3000);
        continue;
      }
    } catch (e) {
      if (retryCount >= 5) {
        throw e;
      }
      await this.waitInMilliSec(3000);
      retryCount ++;
      continue;
    }
  }
}

exports.getProxyRackProxy = (country = 'US', city = null, port = 9000, session = null, refreshMinutes = 43200, autoReplace = true, protocol = 'https') => {
  country = this.getCountryISO2(country);
  let proxyUsername = process.env.PROXYRACK_USERNAME + '-country-' + country;
  if (!!city) {
    let isCityExist = false;
    if (country === 'US') {
      isCityExist = PROXYRACK_US_CITIES.includes(city);
    } else if (country === 'CA') {
      isCityExist = PROXYRACK_CA_CITIES.includes(city);
    } else if (country === 'GB') {
      isCityExist = PROXYRACK_GB_CITIES.includes(city);
    }
    if (isCityExist) {
      proxyUsername = proxyUsername + '-city-' + city.replace(/\s/g, "");
    }
  }
  proxyUsername = proxyUsername + '-timeoutSeconds-60-proxyUptime-2m-refreshMinutes-' + refreshMinutes + '-autoReplace-' + autoReplace;
  if (session) {
    proxyUsername = proxyUsername + '-session-' + session.toLowerCase()
  }
  const proxyPassword = process.env.PROXYRACK_PASSWORD;
  const PROXY_RACK_DNS = 'premium.residential.proxyrack.net';
  const proxy = {
    protocol,
    host: PROXY_RACK_DNS,
    port,
    auth: {
      username: proxyUsername,
      password: proxyPassword
    }
  }
  return proxy;
}

exports.getCountryISO2 = (area) => {
  let countryIOS2 = area;
  if (!area) {
    countryIOS2 = 'US';
  } else if (area == 0 || area == 'us') {
    countryIOS2 = 'US';
  } else if (area == 2 || area == 'ca') {
    countryIOS2 = 'CA';
  } else if (area == 3 || area == 'gb' || area == 'uk') {
    countryIOS2 = 'GB';
  }
  return countryIOS2;
}

exports.getCurrencyCodeFromArea = (area) => {
  let lowerdArea = area.toLowerCase();
  let currencyCode;
  if (!lowerdArea) {
    currencyCode = 'USD';
  } else if (lowerdArea == 0 || lowerdArea == 'us') {
    currencyCode = 'USD';
  } else if (lowerdArea == 2 || lowerdArea == 'ca') {
    currencyCode = 'CAD';
  } else if (lowerdArea == 3 || lowerdArea == 'gb' || lowerdArea == 'uk') {
    currencyCode = 'GBP';
  }
  return currencyCode;
}

exports.releaseProxyRack = async (oldProxy) => {
  if (!oldProxy) {
    return;
  }
  let retryCount = 0;
  while(true) {
    try {
      const proxy = {
        protocol: 'https',
        host: 'premium.residential.proxyrack.net',
        port: oldProxy.port,
        auth: {
          username: oldProxy.auth?.username ?? process.env.PROXYRACK_USERNAME,
          password: process.env.PROXYRACK_PASSWORD
        }
      }
      await axios.get('http://api.proxyrack.net/release', { proxy });
      break;
    } catch (e) {
      if (retryCount > 5) {
        break;
      }
      retryCount ++;
      console.log("Release proxy port failed: ", e.message, oldProxy.port);
      await this.waitInMilliSec(5000);
    }
  }
}

exports.getObserverQueryFromMarketId = (obId, userId, obMarketId, newMarketId, area, obMarketIdName, observerAtName) => {
  const marketIdObj = !!obMarketId ? JSON.parse(obMarketId) : { us: null, ca: null, uk: null };
  if(!!obId) {
    if (newMarketId) {
      marketIdObj[area] = newMarketId
    }
    return `UPDATE observers SET ${obMarketIdName}='${JSON.stringify(marketIdObj)}' WHERE id='${obId}';`
  } else {
    if (newMarketId) {
      marketIdObj[area] = newMarketId;
    }
    return `INSERT INTO observers (userId, ${obMarketIdName}, ${observerAtName}) VALUES ('${userId}', '${JSON.stringify(marketIdObj)}', NOW()) ON DUPLICATE KEY UPDATE ${obMarketIdName}='${JSON.stringify(marketIdObj)}';`
  }
}

exports.getUpdateObserverQueryFromOldMarketId = (obId, obMarketId, newMarketId, oldMarketId, obMarketIdName) => {
  if(!!obId) {
    const marketIdObj = !!obMarketId ? JSON.parse(obMarketId) : { us: null, ca: null, uk: null };
    const area = Object.entries(marketIdObj).find(([key, value]) => value === oldMarketId)?.[0]
    if(!area) return ""
    marketIdObj[area] = newMarketId
    return `UPDATE observers SET ${obMarketIdName}='${JSON.stringify(marketIdObj)}' WHERE id='${obId}';`
  } else {
    return ""
  }
}

exports.getCurrencySymbol = (currencyName) => {
  if (currencyName === 'GBP') {
      return '£';
  } else if (currencyName === 'CAD') {
      return 'C$';
  }
  return '$';
}

exports.getPoshmarkPublishPayloadFromData = (inventoryData) => {
  const { itemDetails, categories, sizes, prices, additionalDetails } = inventoryData;
  const { title, description, brand, nwt, addToBoutique, tags, primaryColor, secondaryColor } = itemDetails;
  let colors = [];
  if (primaryColor) {
      colors = [_.upperFirst(primaryColor)];
  }
  if (secondaryColor) {
      colors = [...colors, _.upperFirst(secondaryColor)];
  }
  let condition;
  if (nwt === "nwt" && addToBoutique === "yes") {
      condition = "ret";
  } else {
      condition = nwt;
  }

  const { department, category, subCategory } = categories;
  const { sizeObj, sizeSystem, sizeSetTags } = sizes;
  const { listingPrice, originPrice, discount, currency } = prices;
  const { sku, costPrice, otherInfo, inventoryStatus } = additionalDetails;

  let seller_private_info = {};
  if (sku) {
      seller_private_info["sku"] = sku;
  }
  if (costPrice) {
      seller_private_info["cost_price_amount"] = {
          currency_code: currency,
          currency_symbol: this.getCurrencySymbol(currency),
          val: costPrice
      };
  }
  if (otherInfo) {
      seller_private_info["other_info"] = otherInfo;
  }

  let postPayload = {
      title,
      description,
      catalog: { department, category, category_features: subCategory ? [subCategory] : [] },
      colors: colors,
      inventory: {
          size_quantities: [{ 
              quantity_available: 1,
              quantity_sold: 0,
              seller_inventory_private_info: {},
              size_id: sizeObj?.id,
              size_obj: sizeObj,
              size_set_tags: sizeSetTags
          }],
          size_quantity_revision: 0,
          status: inventoryStatus
      },
      original_price_amount: {
          currency_code: currency,
          currency_symbol: this.getCurrencySymbol(currency),
          val: originPrice
      },
      price_amount: {
          currency_code: currency,
          currency_symbol: this.getCurrencySymbol(currency),
          val: listingPrice
      },
      seller_private_info,
      seller_shipping_discount: {
          id: discount
      },
      style_tags: _.take(_.compact(_.split(_.replace(tags, / /g, ""), ",")), 3),
  };
  
  if (brand) {
      postPayload = {
          ...postPayload,
          brand
      };
  }
  if (condition) {
      postPayload = {
          ...postPayload,
          condition
      };
  }
  return postPayload;
}

exports.getMercariPublishPayloadFromData = (inventoryData) => {
  const { itemDetails, categories, size, shippingInfo, prices } = inventoryData;
  let { title, description, brand, noBrand, condition, tags, color } = itemDetails;
  let brandId;
  if (!noBrand) {
      const index = _.findIndex(MERCARI_BRANDS, b => b.name?.toLowerCase() === brand?.toLowerCase());
      if (index !== -1) {
        brandId = MERCARI_BRANDS[index].id;
      }
  }
  let { sndSubCategory, customFieldValues } = categories;        
  if (!shippingInfo) {
    return null;
  }
  let { shipFrom, delivery, local, payer, shippingLabel, shippingMethod, suggestedLabel } = shippingInfo; 
  let { listingPrice, enableSmartPricing, floorPrice, salesFee } = prices;
  
  let params = {
      name: title,
      description
  };
  
  if (!noBrand) {
      params = { ...params, brandId };
  }
  
  if (enableSmartPricing) {
      params = { ...params, isAutoPriceDrop: true };
  }

  if (delivery === "mercari_shipping") {
      const { packageWeight, packageDimensions } = shippingInfo;
      const shippingPackageWeight = parseInt(packageWeight.lb) * 16 + (packageWeight.oz ? parseInt(packageWeight.oz) : 0);
      params = {
          ...params,
          localDeliveryPartnerIds: [],
          shippingClassIds: [shippingLabel],
          shippingPayerId: payer,
          suggestedShippingClassIds: [suggestedLabel],
          shippingPackageWeight,
          shippingWeightUnit: "OUNCE"
      };
      if (packageDimensions.length || packageDimensions.width || packageDimensions.height) {
          params = {
              ...params,
              shippingDimensionUnit: "INCH"
          };
          if (packageDimensions.length) {
              params = {
                  ...params,
                  shippingPackageLength: parseInt(packageDimensions.length)
              };
          }
          if (packageDimensions.width) {
              params = {
                  ...params,
                  shippingPackageWidth: parseInt(packageDimensions.width)
              };
          }
          if (packageDimensions.height) {
              params = {
                  ...params,
                  shippingPackageHeight: parseInt(packageDimensions.height)
              };
          }
      }
  } else if (delivery === "mercari_local") {
      params = {
          ...params,
          shippingClassIds: [],
          isShippingSoyo: true,
          shippingPayerId: 1,
          suggestedShippingClassIds: [suggestedLabel],
          localDeliveryPartnerIds: [local],
          localDeliveryPayerId: 1
      };
  } else if (delivery === "mercari_local_shipping") {
      const { packageWeight, packageDimensions } = shippingInfo;
      const shippingPackageWeight = parseInt(packageWeight.lb) * 16 + (packageWeight.oz ? parseInt(packageWeight.oz) : 0);
      params = {
          ...params,
          localDeliveryPartnerIds: [local],
          localDeliveryPayerId: 1,
          shippingClassIds: [shippingLabel],
          shippingPayerId: payer,
          suggestedShippingClassIds: [suggestedLabel],
          shippingPackageWeight,
          shippingWeightUnit: "OUNCE",
          shippingDimensionUnit: "INCH",
      };
      if (packageDimensions.length || packageDimensions.width || packageDimensions.height) {
          if (packageDimensions.length) {
              params = {
                  ...params,
                  shippingPackageLength: parseInt(packageDimensions.length)
              };
          }
          if (packageDimensions.width) {
              params = {
                  ...params,
                  shippingPackageWidth: parseInt(packageDimensions.width)
              };
          }
          if (packageDimensions.height) {
              params = {
                  ...params,
                  shippingPackageHeight: parseInt(packageDimensions.height)
              };
          }
      }
  } else if (delivery === "ship_on_your_own") {
      params = {
          ...params,
          localDeliveryPartnerIds: [],
          localDeliveryPayerId: 1,
          shippingClassIds: [0],
          shippingPayerId: 2,
          suggestedShippingClassIds: [suggestedLabel]
      };
  }

  tags = _.take(_.compact(_.split(_.replace(tags, / /g, ""), ",")), 3);
  if (tags && tags.length > 0) {
      params = {
          ...params,
          tags
      };
  }
  if (size) {
      params = {
          ...params,
          sizeId: size
      };
  }

  if (customFieldValues?.length > 0) {
      params = {
          ...params,
          metadataValueId: _.last(_.compact(customFieldValues))
      };
  }

  return {
      ...params,
      conditionId: condition,
      delivery,
      colorId: color,
      categoryId: sndSubCategory,
      price: listingPrice * 100, //make usd to cent
      salesFee: salesFee,
      zipCode: shipFrom,
      minPriceForAutoPriceDrop: parseInt(floorPrice) * 100
  }
}

exports.getDepopPublishPayloadFromData = (inventoryData) => {
  const { description, categories, brandCond, enhances, locationShipping } = inventoryData;
  return {
      description,
      ...categories,
      ...brandCond,
      ...enhances,
      ...locationShipping
  };
}

exports.getEbayPublishPayloadFromData = (inventoryData) => {
  let {
      productDetails,
      productAspects,
      cateAndConds,
      packageWeightAndSize,
      shippingLocation,
      businessPolicies,
      pricingInfo,
      bestOfferTerms
  } = inventoryData;

  const { categoryId, condition, conditionValue, conditionDescription } = cateAndConds;
  const { dimensions, weight } = packageWeightAndSize;

  packageWeightAndSize = null;
  if (dimensions.length && dimensions.width && dimensions.height) {
    packageWeightAndSize = {};
    packageWeightAndSize['dimensions'] = {
      height: parseInt(dimensions.height),
      length: parseInt(dimensions.length),
      width: parseInt(dimensions.width),
    }
  }
  if ((weight.lb && parseInt(weight.lb)) || (weight.oz && parseInt(weight.oz))) {
    if (!packageWeightAndSize) {
      packageWeightAndSize = {};
    }
    packageWeightAndSize['weight'] = {
      value: 16 * (parseInt(weight.lb) ? parseInt(weight.lb) : 0) + (parseInt(weight.oz) ? parseInt(weight.oz) : 0),
      majorValue: parseInt(weight.lb) ? parseInt(weight.lb) : 0,
      minorValue: parseInt(weight.oz) ? parseInt(weight.oz) : 0,
    }
  }
  
  const postPayloads = {
      condition,
      conditionValue,
      conditionDescription,
      product: {
          ...productDetails,
          aspects: productAspects,
      },
      shippingLocation,
      categoryId,
      listingPolicies: {
          bestOfferTerms,
          ...businessPolicies
      },
      ...pricingInfo
  }
  if (packageWeightAndSize) {
      postPayloads.packageWeightAndSize = packageWeightAndSize;
  }

  return postPayloads;
}

exports.getKidizenPublishPayloadFromData = (inventoryData) => {
  const {
      itemDetails,
      categories,
      prices,
      additionalDetails
  } = inventoryData;

  const { title, description, condition } = itemDetails;
  const { category, subCategory, brand, size, gender } = categories;
  const { listingPrice, estimateWeightAndShipping } = prices;
  const { bundleOnly, excludeFromDiscount } = additionalDetails;

  let postPayload = {
      title,
      description,
      condition,
      category,
      subCategory,
      size,
      gender,
      listingPrice: listingPrice * 100,
      estimatedWeight: estimateWeightAndShipping?.weight,
      shippingAmount: parseFloat(estimateWeightAndShipping?.shipping ?? "0") * 100,
      bundleOnly: bundleOnly ? "1" : "0",
      excludeFromDiscount: excludeFromDiscount ? "1" : "0"
  };

  if(brand) {
      postPayload = {
          ...postPayload,
          brand
      }
  }

  return postPayload;
}

exports.getGrailedPublishPayloadFromData = (inventoryData) => {
  const {      
      itemDetails,
      categories,
      prices,
      additionalDetails,
      shippingLabelType,
  } = inventoryData;
  let { title, description, color, condition, tags } = itemDetails;
  const { subCategory, size, exactSize, brands, measurementsOptions, selectedUnitIndex } = categories;
  const { listingPrice, acceptOffers, smartPricing, floorPrice } = prices;
  const { shippingAddress, offerFreeShipping, shippingRegions, countryCode } = additionalDetails;
  const shipping = {}
  shippingRegions.forEach(({value: {code, amount, enabled}}) => (shipping[code] = {amount: Number.isNaN(parseInt(amount)) ? "" : parseInt(amount), enabled}))
  if(!Array.isArray(tags)){
      tags = tags.split(",")
      tags = tags.map(tag => tag.trim())
  }

  let postPayload = {
      title,
      description,
      condition,
      color,
      categoryPath: subCategory,
      size,
      exactSize,
      brands: _.compact(brands.map((brand) => brand.value)),
      price: listingPrice,
      makeOffer: acceptOffers,
      smartPricing,
      shippingAddressId: shippingAddress,
      offerFreeShipping,
      labelType: shippingLabelType,
      shipping,
      countryCode,
  };

  if(tags && tags.length > 0) {
      postPayload = {
          ...postPayload,
          tags,
      }
  }

  if(measurementsOptions) {
      postPayload = {
          ...postPayload,
          measurements: _.compact(measurementsOptions.map(({id, value}) => {
              if(value && id) {
                  const intValue = parseInt(value)
                  return {inches: selectedUnitIndex === 0 ? intValue : (intValue / 2.54).toFixed(2), measurement_type_id: id}
              }
              return null;
          })),
      }
  }

  if(smartPricing) {
      postPayload = {
          ...postPayload,
          minimumPrice: floorPrice,
      }
  }
  return postPayload;
}

exports.getVintedPublishPayloadFromData = (area, inventoryData) => {
  const {
      itemDetails,
      categories,
      prices,
      csrfToken
  } = inventoryData;
  const { title, description } = itemDetails;
  const { 
    category, 
    size, 
    brand, 
    isbn, 
    length, 
    width, 
    colors, 
    gameRating, 
    packageSize, 
    isCustomPackage, 
    domesticShipping, 
    internationalShipping, 
    condition, 
    materials, 
    unisex, 
    isUnisex, 
    biddingEnabled 
  } = categories;
  const { listingPrice } = prices;
  let postPayload;
  if (area === 'ca') {
    postPayload = {
      title,
      description,
      categoryId: category,
      colorIds: colors,
      condition,
      isUnisex,
      parcelTypeId: packageSize,
      price: parseInt(listingPrice) * 100,
      sizeIds: size,
      brand,
      biddingEnabled,
      tags: []
    }
  } else {
    postPayload = {
      title,
      description,
      category,
      size,
      brand,
      isbn,
      length,
      width,
      colors,
      gameRating,
      packageSize,
      condition,
      materials,
      listingPrice,
      unisex: isUnisex ? unisex : null,
      csrfToken
    };
    
    if(isCustomPackage) {
      postPayload = {
          ...postPayload,
          domesticShipping,
          internationalShipping
      }
    }
  }

  return postPayload;
}

exports.getEtsyPublishPayloadFromData = (inventoryData) => {
  const {
    itemDetails,
    categories,
    prices,
    additionalDetails
  } = inventoryData;

  let postPayload = {
      ...itemDetails,
      ...categories,
      ...prices,
      ...additionalDetails,
  };
  return postPayload
}

exports.getShopifyPublishPayloadFromData = (inventoryData) => {
  const {
    itemDetails,
    categories,
    prices,
    additionalDetails
  } = inventoryData;

  let postPayload = {
      ...itemDetails,
      ...categories,
      ...prices,
      ...additionalDetails,
  };
  return postPayload
}

exports.getWhatnotPublishVariablesFromData = (inventoryData) => {
  const {
    productDetails,
    categories,
    productAttributes,
    shippingProfile,
    hazmatType,
    pricingInfo,
    costPerItem,
    sku
  } = inventoryData;

  const variables = {
    categoryId: categories.id,
    costPerItem,
    description: productDetails.description,
    hazmatType,
    isPartialSave: false,
    isQuickAdd: false,
    listIndividually: false,
    price: pricingInfo.price,
    productAttributeValues: productAttributes,
    quantity: 1,
    reservedForSalesChannel: pricingInfo.reservedForSalesChannel,
    salesChannels: pricingInfo.salesChannels.map(c => ({ id: c.id, type: c.type })),
    shippingProfileId: shippingProfile.id,
    sku,
    title: productDetails.title,
    transactionProps: pricingInfo.transactionProps,
    transactionType: pricingInfo.transactionType,
    uuid: uuidv4(),
    weight: null
  }

  return variables;
}

exports.getMarketUserId = (userId, market, area) => {
  return new Promise((res) => {
    const tableName = market.toLowerCase() + '_accounts';
    let marketUserIdField = '';
    let countryField = '';
    let sql, queryParams;
    if (market === MARKETS.poshmark) {
      marketUserIdField = 'pmUserId';
      countryField = 'area'
    } else if (market === MARKETS.mercari) {
      marketUserIdField = 'mcrUserId';
    } else if (market === MARKETS.depop) {
      marketUserIdField = 'dpUserId';
      countryField = 'country'
    } else if (market === MARKETS.ebay) {
      marketUserIdField = 'ebayUserId';
      countryField = 'siteId'
      area = 0;
      if (area === 'ca' || area === 'CA') {
        area = 2;
      } else if (area === 'gb' || area === 'GB' || area === 'uk' || area === 'UK') {
        area = 3;
      }
    } else if (market === MARKETS.grailed) {
      marketUserIdField = 'gdUserId';
      countryField = 'country'
    // } else if (market === MARKETS_NOT_SUPPORT.kidizen) {
    //   marketUserIdField = 'kzUserId';
    // } else if (market === MARKETS_NOT_SUPPORT.vinted) {
    //   marketUserIdField = 'vdUserId';
    //   countryField = 'country'
    } else if (market === MARKETS.etsy) {
      marketUserIdField = 'etUserId';
      countryField = 'country'
    // } else if (market === MARKETS_NOT_SUPPORT.shopify) {
    //   marketUserIdField = 'shUserId';
    //   countryField = 'country'
    } else if (market === MARKETS.whatnot) {
      marketUserIdField = 'wnUserId';
      countryField = 'country'
    }
    if (market === MARKETS.mercari) {
      sql = `SELECT ${marketUserIdField} FROM ${tableName} WHERE userId=?`
      queryParams = [userId];
    } else {
      sql = `SELECT ${marketUserIdField} FROM ${tableName} WHERE userId=? AND ${countryField}=?`
      queryParams = [userId, area];
    }
    pool.query(sql, queryParams, (err, results) => {
      if (err) throw err;
      return res(results[0]?.[marketUserIdField])
    })
  })
}

exports.safeJsonStringify = (obj, indent = 2) => {
  let cache = [];
  const retVal = JSON.stringify(
    obj,
    (key, value) =>
      typeof value === "object" && value !== null
        ? cache.includes(value)
          ? undefined // Duplicate reference found, discard key
          : cache.push(value) && value // Store value in our collection
        : value,
    indent
  );
  cache = null;
  return retVal;
};

exports.getMarketAreaFromUrl = async (url) => {
    try {
        const area = {
            com: 'us',
            ca: 'ca',
            uk: 'gb'
        };
        //.com = US, .ca = Canada, .uk = UK
        const urlObject = new URL(url);
        const domain = urlObject.hostname.split('.');
        const domainExt = domain[domain.length - 1]
        const marketArea = area[domainExt] ?? "us";
        return marketArea;
    } catch (e) {
        return "us";
    }    
}

var sockets = new Map();
exports.addSocket = (userId, socket) => {
  try {
    userId = userId.toString();
    if (sockets.has(userId)) {
      let oldSocket = this.getSocketByUserId(userId);
      oldSocket.removeAllListeners();
      oldSocket = null;
      this.removeSocket(userId);
    }

    sockets.set(userId, socket);
  } catch {}
}

exports.removeSocket = (userId) => {
  sockets.delete(userId)
}

exports.getSocketByUserId = (userId) => {
  try {
    return sockets.get(userId.toString());
  } catch {
    return null;
  }
}

exports.getRandomSocket = () => {
  try {
    const entries = Array.from(sockets.entries());
    if(entries.length === 0) {
      return null;
    }
    const randomIndex = Math.floor(Math.random() * entries.length);
    return entries[randomIndex][1];
  } catch {
    return null;
  }
}

exports.axiosFromFrontend = (options, userId, timeout = 10000) => {
  return new Promise((resolve, reject) => {
    const socket = (typeof userId === 'string' || typeof userId === 'number') ? this.getSocketByUserId(userId) : userId; ///  the userId field could be either user id, or socket instance
    if(!socket) {
      reject(new Error('No socket found'));
      return;
    }
    const requestId = Math.random().toString(36).substring(2) + new Date().getTime().toString(36);
    const eventId = "apiResponse_" + requestId;

    const responseHandler = ({req, res, success}) => {
      if (req === requestId) {
        try {
          this.writeLog(`tunnel_system`, `UserId: ${socket.handshake.query.userId}  URL: ${options.url}  Result: ${success ? 'Success' : JSON.stringify(res)}`);
        } catch {}
        socket.off(eventId, responseHandler);
        if(success) {
          resolve(res);
        } else {
          reject(res);
        }
      }
    };

    socket.on(eventId, responseHandler);
    socket.emit('apiRequest', {...options, _requestId: requestId});
    setTimeout(() => {
      socket.off(eventId, responseHandler);
      reject(new Error("Timeout waiting for response"));
    }, timeout);
  });
}

exports.haveSameElements = (arr1, arr2) => {
    const uniqueElements1 = new Set(arr1);
    const uniqueElements2 = new Set(arr2);
    if (uniqueElements1.size > uniqueElements2.size) {
        return false;
    }

    for (let elem of uniqueElements1) {
        if (!uniqueElements2.has(elem)) {
            return false;
        }
    }

    return true;
}

exports.hasAvailableProxyIP = async (proxy) => {
  try {
    const url = 'https://api.ipify.org/?format=json';
    await axios.get(url, { proxy });
    return true;
  } catch (e) {
    if (e.response?.status === 562) { // 562 Proxy Not Found
      return false;
    }
    return true;
  }
}

exports.removeInvisibleSpace = (str) => {
  return str.replace(/[\u00A0\u1680​\u180e\u2000-\u2009\u200a​\u200b​\u202f\u205f​\u3000]/g, ' ').replace('𝅺', ' ').replace(/  /g, ' ');
}


exports.getPlatformFees = (market, area, soldPrice, ebayCategory = null) => {
  if (!soldPrice) return null;
  if (market === MARKETS.poshmark) {
      /**
       * seller fee is $1, $2 or $3 based on the order price plus 5.99% of the order total. 
       * under $15 = $1
       * $15 to under $50 = $2
       * $50 and over $3
       * The order total includes order price, shipping and taxes (where applicable). 
       */
      const sellerFee = soldPrice * (5.99 / 100);
      let fixedFee = 0;
      if (soldPrice < 15) {
        fixedFee = 1;
      } else if (soldPrice >= 15 && soldPrice < 50) {
        fixedFee = 2;
      } else {
        fixedFee = 3;
      }
      return (sellerFee + fixedFee);
  } else  if (market === MARKETS.mercari) {
      /**
       * Mercari charges 10% of the item price plus a payment processing fee of 2.9% of the completed sale price. 
       * In addition, there is also a flat 50-cent charge per sale
       * https://www.mercari.com/us/help_center/article/169/
       */
      return (soldPrice * 0.1) + (soldPrice * 0.029) + 0.5; //1.4 + .406 + .5
  } else if (market === MARKETS.depop) {
      /**
       * When you sell on Depop, you are charged a 10% fee on the total transaction amount, including shipping costs. 
       * You are also charged a transaction fee on Depop.  If you are in the US, the standard transaction fee for 
       * Depop Payments is 3.3% of the total sale plus a 45-cent flat fee for each transaction 
       * and the standard PayPal fee is 3.49% of the total sale plus a 49-cent flat fee.  
       * https://depophelp.zendesk.com/hc/en-gb/articles/360001791127-Depop-fees-and-charges
       * 
       * Depop removed the Depop selling fee (10% of total sale price) from July 15 2024 for all newly listed items.
       */
     
      if (area === "us") {
          //10% + 3.3% + 45-cent
          return (soldPrice * 0.033) + 0.45;
      } else if (area === "gb") {
           //10% + 3.3% + £0.30
          return (soldPrice * 0.029) + 0.30;
      } 
  // } else if (market === MARKETS_NOT_SUPPORT.kidizen) {
  //     /**
  //      * Kidizen charges a 12% transaction fee of the total listing price of all items in the order, plus a 50-cent charge per order. 
  //      * If you purchase the shipping label through Kidizen, you are not charged a 12% fee on the actual shipping label cost. 
  //      * https://about.kidizen.com/fee/
  //      */
  //     return (soldPrice * 0.12) + 0.50;
  } else if (market === MARKETS.grailed) {
      /**
       * They charge a 9% commission fee of the total sale.  In addition to the commission fee, 
       * there is a payment processing fee for transactions made with Grailed Payments or PayPal.  
       * For US domestic payments, there is a payment processing fee of 3.49% of the total sale plus a 49-cent flat fee for each transaction.
       */
      return (soldPrice * 0.09) + (soldPrice * 0.0349) + 0.49;
  } else if (market === MARKETS.etsy) {
      /**
       * Etsy is unique in that they charge 20 cents to list an item.  
       * This 20-cent fee is charged when you first publish your item on Etsy and then is charged again every 4 months.  
       * When you make a sale on Etsy, you will be charged a transaction fee of 6.5% of the price you display for each listing plus the amount you charge for shipping and gift wrapping.   
       * There is also a payment processing fee and it is based on the total amount of the sale, including tax and shipping.  
       * Payment processing fees vary based on the location of your bank account.  
       * As a seller, if your bank account is located in the U.S., your payment processing fee will be 3% of the total sale price plus a 25-cent fee per order. 
       */
      if (area === "us") {
        return 0.2 + (soldPrice * 0.065) + (soldPrice * 0.03) + 0.25;
      } else {
        return 0.2 + (soldPrice * 0.065) + 0.25;
      }      
  } else if (market === MARKETS.ebay) {
      /**
       * eBay is the largest and most vast selling platform, so their fee structure is a little more involved than other platforms.
       * Right now, we’ll just focus on the Final Value Fee for most categories.  
       * This fee will range between 13.25% and 15% of the total amount of each sale plus 30 cents per order.
       */
      
      /**
       * Books & Magazines Movies & TV (except Movie NFTs) Music (except Vinyl Records and Music NFTs categories)
       * 14.95% on total amount of the sale up to $7,500 calculated per item
       * 2.35% on the portion of the sale over $7,500
       */
      if ((ebayCategory?.name?.includes('Books & Magazines') || ebayCategory?.name?.includes('Movies & TV') || ebayCategory?.name?.includes('Music')) 
          && (!ebayCategory?.name?.includes('Movie NFTs') || ebayCategory?.name?.includes('Vinyl Records and Music NFTs'))) {
          return (soldPrice > 7500 ? ((7500 * 0.1495) + ((soldPrice - 7500) * 0.0235)) : (soldPrice * 0.1495)) + 0.30;
      }
      /**
       * Coins & Paper Money > Bullion
       * 13.25% if total amount of the sale is $7,500 or less, calculated per item
       * 7% if total amount of the sale is over $7,500, calculated per item
       */
       else if (ebayCategory?.id === 39482) {
          return (soldPrice > 7500 ? ((7500 * 0.1325) + ((soldPrice - 7500) * 0.07)) : (soldPrice * 0.1325)) + 0.30;
      }
      //Clothing, Shoes & Accessories > Women > Women's Bags & Handbags  = 15% for items below $2,000 & 9% if above $2,000
      else if (ebayCategory?.id === 169291) {
          return (soldPrice > 2000 ? ((2000 * 0.15) + ((soldPrice - 2000) * 0.09)) : (soldPrice * 0.15)) + 0.30;
      }
      //Jewelry & Watches (except Watches, Parts & Accessories) = 15% for items below $5,000 & 9% if above $5,000
      else if (ebayCategory?.id !== 260324 && ebayCategory?.name?.includes('Jewelry & Watches')){
          return (soldPrice > 5000 ? ((5000 * 0.15) + ((soldPrice - 5000) * 0.09)) : (soldPrice * 0.15)) + 0.30;
      }
      //Jewelry & Watches > Watches, Parts & Accessories = 15% for items below $1,000 & 6.5% if above $1,000-%7500 and 3% for over %7500
      else if (ebayCategory?.id === 260324 && ebayCategory?.name?.includes('Jewelry & Watches')) {
          if (soldPrice > 7500) {
              return ((soldPrice - 7500) * 0.03) + ((soldPrice - 1000) * 0.065) + (1000 * 0.15) + 0.30;
          } else if (soldPrice <= 7500 && soldPrice > 1000) {
              return ((soldPrice - 1000) * 0.065) + (1000 * 0.15) + 0.30;
          } else {
              return (soldPrice * 0.15) + 0.30;
          }
      }
      /**
       * Art > Art NFTs
       * Select Collectibles categories:
       * Emerging NFTs
       * Non-Sport Trading Cards > Non-Sport Trading Card NFTs
       * Movies & TV > Movie NFTs
       * Music > Music NFTs
       * Sports Mem, Cards & Fan Shop > Sports Trading Cards > Sport Trading Card NFTs
       * Toys & Hobbies > Collectible Card Games > CCG NFTs
       * 5% on total amount of sale
       * [262051, 262050, 262052, 262053, 262054, 262055, 262056]
       */
      else if (_.includes([262051, 262050, 262052, 262053, 262054, 262055, 262056], ebayCategory?.id)) {
          return  (soldPrice * 0.05) + 0.30;
      }
      /**
       * Select Business & Industrial categories:
       * Heavy Equipment Parts & Attachments > Heavy Equipment
       * Printing & Graphic Arts > Commercial Printing Presses
       * Restaurant & Food Service > Food Trucks, Trailers & Carts
       * 3% on total amount of the sale up to $15,000 calculated per item
       * 0.5% on the portion of the sale over $15,000
       * [177641, 26247, 67145]
       */
      else if (_.includes([177641, 26247, 67145], ebayCategory?.id)) {
          return (soldPrice > 15000 ? ((15000 * 0.03) + ((soldPrice - 15000) * 0.005)) : (soldPrice * 0.03)) + 0.30;
      }
      /**
       * Musical Instruments & Gear > Guitars & Basses
       * 6.35% on total amount of the sale up to $7,500 calculated per item
       * 2.35% on the portion of the sale over $7,500
       */
      else if (ebayCategory?.id === 3858) {
          return (soldPrice > 7500 ? ((7500 * 0.0635) + ((soldPrice - 7500) * 0.0235)) : (soldPrice * 0.0635)) + 0.30;
      }
      /**
       * Select Clothing, Shoes & Accessories categories:
       * Men > Men's Shoes > Athletic Shoes
       * Women > Women's Shoes > Athletic Shoes
       * 8% if total amount of the sale is $150 or more. The $0.30 per order is not charged
       * 13.25% if total amount of the sale is less than $150
       * [95672, 15709]
       */
      else if (_.includes([95672, 15709], ebayCategory?.id)) {
          return (soldPrice > 150 ? (soldPrice * 0.08) : (soldPrice * 0.1325) + 0.30);
      }
      else {
          /**
           * Most categories, including Trading Cards, Collectible Card Games, and eBay Motors > Parts & Accessories, 
           * Automotive Tools & Supplies, and Safety & Security Accessories. 
           * For vehicles, see our Motors fees.
           */
          return (soldPrice > 7500 ? ((7500 * 0.1325) + ((soldPrice - 7500) * 0.0235)) : (soldPrice * 0.1325)) + 0.30;
      }
  // } else if (market === MARKETS_NOT_SUPPORT.shopify){
  //     /**
  //      * Depends on store monthly subscription
  //      */
  //     return null;
  } else {
      /**
       * Vinted has no seller/platform fees
       */
      return null;
  }
}

exports.moveFolderInS3 = async (oldKey) => {
  try {
    const list = await s3.send(new ListObjectsV2Command({
      Bucket: process.env.S3_BUCKET_NAME,
      Prefix: oldKey
    }))
    if (!list.KeyCount) {
      return;
    }
    await Promise.all(list.Contents.map(({ Key }) => {
      const params = {
        Bucket: process.env.S3_BUCKET_NAME,
        CopySource: process.env.S3_BUCKET_NAME + '/' + Key,
        Key: Key.replace("public/", 'public/' + process.env.SERVER_ID + '/')
      }
      return s3.send(new CopyObjectCommand(params))
    }))
    await s3.send(new DeleteObjectsCommand({
      Bucket: process.env.S3_BUCKET_NAME,
      Delete: {
        Objects: list.Contents.map((item) => ({ Key: item.Key })),
        Quiet: false
      }
    }))
    console.log("Moved: ", oldKey);
  } catch (e) {
    return;
  }
}

exports.getMostFrequentElement = (arr) => { 
  let maxcount = 0; 
  let element_having_max_freq; 
  const length = arr.length;
  for (let i = 0; i < length; i++) { 
      let count = 0; 
      for (let j = 0; j < length; j++) { 
          if (arr[i] == arr[j]) 
              count++; 
      } 

      if (count > maxcount) { 
          maxcount = count; 
          element_having_max_freq = arr[i]; 
      } 
  } 

  return element_having_max_freq; 
} 

exports.convertUKColorToUS = (colorName) => {
  if (colorName === 'Grey') {
    return 'Gray';
  }
  return colorName;
}

exports.getAvgEmbeddingFromPhotos = async (base64Datas) => {
  // Calc mean embedding vector of photos
  const client = auth.fromJSON(await fs.readJSON('google-service-account.json'));
  client.scopes = ['https://www.googleapis.com/auth/cloud-platform'];
  
  const embeddingPromises = base64Datas.map(async base64Data => new Promise(async (res) => { 
    const embeddingUrl = 'https://us-central1-aiplatform.googleapis.com/v1/projects/gen-lang-client-0571743101/locations/us-central1/publishers/google/models/multimodalembedding@001:predict';
    const embeddingParams = {
      instances: [
        {
          image: {
            bytesBase64Encoded: base64Data
          }
        }
      ],
      parameters: {
        dimension: 512
      }
    }
    const embeddingResp = await client.request({ url: embeddingUrl, method: 'POST', data: embeddingParams });
    const embedding = embeddingResp.data.predictions[0].imageEmbedding;
    res(embedding);
  }))
  const results = await Promise.allSettled(embeddingPromises);
  const embeddings = [];
  results.forEach(result => {
    if (result.status === 'fulfilled') {
      embeddings.push(result.value);
    }
  });

  // Calc avg embedding
  const avgEmbedding = numjs.divide(_.drop(embeddings).reduce((prev, cur) => numjs.add(prev, cur).selection.data, embeddings[0]), embeddings.length).selection.data;
  return avgEmbedding;
}

exports.getUserIdFromEmail = async (email) => {
  const [results] = await promisePool.query('SELECT id AS userId FROM users WHERE email=?', [email])
  return results[0]?.userId;
}

exports.getPrimaryConditionFromPoshmarkCondition = (nwt) => {
  let conditionId = null;
  if (nwt) { // 1: New With Tags / Box, 4: Pre-Owned
    if (nwt === "nwt") {
        conditionId = 1;
    } else if (nwt === "not_nwt") {
        conditionId = 4;
    }
  }
  return conditionId;
}

exports.getPrimaryConditionFromDepopCondition = (dpConditionId) => {
  let conditionId = null;
  if (dpConditionId) {
    if (dpConditionId === "brand_new") {
        conditionId = 1;
    } else if (dpConditionId === "used_excellent") {
        conditionId = 2;
    } else if (dpConditionId === "used_like_new") {
        conditionId = 3;
    } else if (dpConditionId === "used_good") {
        conditionId = 4;
    } else if (dpConditionId === "used_fair") {
        conditionId = 5;
    }
  }
  return conditionId;
}

exports.getPrimaryConditionFromEbayCondition = (ebConditionId) => {
  let conditionId = null;
  if (ebConditionId === "1000") {
      conditionId = 1;
  } else if (ebConditionId === "1500") {
      conditionId = 2;
  } else if (ebConditionId === "1750") {
      conditionId = 3;
  } else if (ebConditionId === "3000" || ebConditionId === "4000" || ebConditionId === "5000") {
      conditionId = 4;
  } else if (ebConditionId === "6000" || ebConditionId === "7000") {
      conditionId = 5;
  }
  return conditionId;
}

exports.getPrimaryConditionFromKidizenCondition = (kdConditionId) => {
  let conditionId = null;
  if (kdConditionId === 0) {
      conditionId = 1;
  } else if (kdConditionId === 1) {
      conditionId = 2;
  } else if (kdConditionId === 2 || kdConditionId === 3 || kdConditionId === 4) {
      conditionId = 4;
  } else if (kdConditionId === 5) {
      conditionId = 5;
  }
  return conditionId;
}

exports.getPrimaryConditionFromGrailedCondition = (gdCondition) => {
  let conditionId = null;
  if (gdCondition === "is_new") {
      conditionId = 1;
  } else if (gdCondition === "is_gently_used") {
      conditionId = 4;
  } else if (gdCondition === "is_used") {
      conditionId = 4;
  } else if (gdCondition === "is_worn") {
      conditionId = 5;
  }
  return conditionId;
}

exports.getPrimaryConditionFromVintedCondition = (vdConditionId) => {
  let conditionId = null;
  if( vdConditionId === 6){
      conditionId = 1
  } else { 
      conditionId = vdConditionId + 1;
  }
  return conditionId;
}

exports.processItemFromPoshmark = async (item) => {
  let assets = _.map([item.cover_shot, ...item.pictures], (pic) => ({
    uri_large: pic.url_large,
    uri: pic.url_small,
    type: pic.content_type,
  }));
  if (item.videos?.length > 0) {
    const video = item.videos[0];
    assets.splice(1, 0, {
      fileName: video.filename,
      key: video.id,
      uri: video.media.video_media_content["720p"],
      type: "video",
    });
  }
  const {title, description, brand, condition, shipping_discount_type} = item;
  const tags = _.join(item.style_tags, ",");

  var primaryColor, secondaryColor;
  if (item.colors && item.colors.length > 0) {
      primaryColor = _.toLower(item.colors[0].name);
      if (item.colors.length > 1) {
          secondaryColor = _.toLower(item.colors[1].name);
      }
  }
  
  const listingPrice = item.price_amount.val;
  const originPrice = item.original_price_amount.val;
  const currency = item.price_amount.currency_code;

  // data for poshmark_inventory
  const itemDetails =  { title, description, brand, nwt:condition, addToBoutique: condition === "ret" ? "yes" : "no", tags, primaryColor, secondaryColor };
  const categories = {
    department: item.catalog?.department, 
    category: item.catalog?.category, 
    subCategory: item.catalog?.category_features[0],
    departmentLabel: item.catalog?.department_obj?.display, 
    categoryLabel: item.catalog?.category_obj?.display, 
    subCategoryLabel: item.catalog?.category_feature_objs?.[0]?.display
  };         
  const sizes = {
    sizeSystem: item.inventory?.size_quantities?.[0].size_system, 
    sizeSetTags: item.inventory?.size_quantities?.[0].size_set_tags, 
    sizeObj: item.inventory?.size_quantities?.[0].size_obj
  };
  const prices = { listingPrice, originPrice, discount: shipping_discount_type, currency } ;
  const additionalDetails = {
    sku: item.seller_private_info?.sku ?? "", 
    costPrice: item.seller_private_info?.cost_price_amount?.val ?? "", 
    otherInfo: item.seller_private_info?.other_info ?? "", 
    inventoryStatus: item.inventory?.status
  };
  const size_quantity_revision = item.inventory?.size_quantity_revision;

  const market_data = {      
    itemDetails,
    categories,
    sizes,
    prices,
    additionalDetails,
    size_quantity_revision
  };

  const inventory_data = {
      itemId: item.id,
      assets,
      primaryDetails: {
          title: market_data?.itemDetails?.title,
          description: market_data?.itemDetails?.description,
          brand: market_data?.itemDetails?.brand,
          condition: this.getPrimaryConditionFromPoshmarkCondition(market_data?.itemDetails?.nwt),
          primaryColor: market_data?.itemDetails?.primaryColor,
          secondaryColor: market_data?.itemDetails?.secondaryColor,
          listingPrice: market_data?.prices?.listingPrice,
          originPrice: market_data?.prices?.originPrice, 
          currency: market_data?.prices?.currency
      },
      secondaryDetails:{
          costPrice: market_data?.additionalDetails?.costPrice,
          sku: market_data?.additionalDetails?.sku,
          upc: null,
          rnNumber: null,
          tags: market_data?.itemDetails?.tags,
          internalNotes: market_data?.additionalDetails?.otherInfo
      },
  };

  return { market_data, inventory_data };

};

exports.processItemFromMercari = async (itemInfo) => {
  const MERCARI_COLOR_ITEMS = [
      { value: 1, label: "Black", hexCode: "#000000" },
      { value: 2, label: "Grey", hexCode: "#959595" },
      { value: 3, label: "White", hexCode: "#FFFFFF" },
      { value: 4, label: "Beige", hexCode: "#F3EADE" },
      { value: 5, label: "Red", hexCode: "#EB4826" },
      { value: 6, label: "Pink", hexCode: "#EB88E3" },
      { value: 7, label: "Purple", hexCode: "#8F38F6" },
      { value: 8, label: "Blue", hexCode: "#0047BB" },
      { value: 9, label: "Green", hexCode: "#73DA5F" },
      { value: 10, label: "Yellow", hexCode: "#F9D949" },
      { value: 11, label: "Orange", hexCode: "#F3A93B" },
      { value: 12, label: "Brown", hexCode: "#654241" },
      { value: 13, label: "Gold", hexCode: "#F2E491" },
      { value: 14, label: "Silver", hexCode: "#C3C6CB" }
  ];

  const assets = _.map(itemInfo.assets, ass => ({ uri_large: ass.imageUrl, uri: ass.thumbnail, type: "image/jpeg" }));
  const { title, description, brand, condition, tags, size, colorId, shippingInfo } = itemInfo.itemDetails;
  let mercariImportedColor = MERCARI_COLOR_ITEMS.find(itr =>itr.value === colorId)?.label?.toLowerCase();
  if(mercariImportedColor==="grey"){
      mercariImportedColor='gray'
  } else if(mercariImportedColor==="beige"){
      mercariImportedColor='tan'
  }
  const { listingPrice, originPrice, floorPrice, smartPricing, currency } = itemInfo.prices;
  
  const primaryCate = itemInfo.itemDetails?.categories?.find(c => c.level === 0);
  const sub1Cate = itemInfo.itemDetails?.categories.find(c => c.level === 1);
  const sub2Cate = itemInfo.itemDetails?.categories.find(c => c.level === 2);

  // data for mercari_inventory
  const itemDetails = {title, description, brand, tags, condition:condition?.id, color:colorId, colorLabel: mercariImportedColor};
  const categories = {
      category: primaryCate?.itemCategoryHierarchyId, 
      subCategory: sub1Cate?.itemCategoryHierarchyId, 
      sndSubCategory: sub2Cate?.itemCategoryHierarchyId,
      categoryLabel: primaryCate?.name, 
      subCategoryLabel: sub1Cate?.name, 
      sndSubCategoryLabel: sub2Cate?.name, 
      customFieldValues:null 
  };
  const itemSize = {
      sizeId: size?.id,
      sizeName: size?.sizeName
  }
  const prices = {listingPrice, originPrice, floorPrice, smartPricing, currency};
          
  var market_data = {
      itemDetails,
      categories,
      size:itemSize,
      shippingInfo,
      prices
  };

  const inventory_data = {
      itemId: itemInfo.id,
      assets,
      primaryDetails: {
          title: market_data?.itemDetails?.title,
          description: market_data?.itemDetails?.description,
          brand: market_data?.itemDetails?.brand,
          condition: market_data?.itemDetails?.condition,
          primaryColor: market_data?.itemDetails?.colorLabel,
          secondaryColor: null,
          listingPrice: market_data?.prices?.listingPrice,
          originPrice: market_data?.prices?.originPrice,
          currency: market_data?.prices?.currency
      },
      secondaryDetails:{
          costPrice:null,
          sku: null,
          upc: null,
          rnNumber: null,
          tags: market_data?.itemDetails?.tags,
          internalNotes: null
      },
  };
    
  return { market_data, inventory_data };
}

exports.processItemFromDepop = async (itemInfo) => {
  const assets = _.map(itemInfo.pictures_data, pic => {
    const picFormats = Object.values(pic.formats);
    const widthArr = picFormats.map(p => p.width);
    const maxWidth = Math.max(...widthArr);
    const minWidth = Math.min(...widthArr);
    const maxWidthPic = picFormats.find(p => p.width === maxWidth).url;
    const minWidthPic = picFormats.find(p => p.width === minWidth).url;
    return ({ uri_large: maxWidthPic, uri: minWidthPic, type: "image/jpeg" })
  });

  const { 
    description, 
    brand, 
    condition, 
    size, 
    quantity, 
    colour, 
    source, 
    age, 
    style, 
    price_amount, 
    price_currency, 
    national_shipping_cost, 
    international_shipping_cost,
    product_type, 
    group, 
    gender, 
    is_kids, 
    address, 
    shipping_methods: shippingMethods
  } = itemInfo;
  const subCategoryVal = product_type;
  const prmCategoryVal = group;
  const departmentVal = is_kids ? "kidswear" 
    :((gender === "female") ? "womenswear" 
      :((gender === "male") ? "menswear" : "everything-else"));

  const currency = price_currency;
  const cityVal = address.includes(",") ? _.join(_.dropRight(address?.split(", ")), ", ") : null;

  // depop_inventory data
  const categories = {
      departmentVal: departmentVal,
      prmCateVal: prmCategoryVal,
      subCateVal: subCategoryVal,
      sizeVal: size?.id,
      sizeLabel: size?.text,
      quantityVal: quantity
  };
  const brandCond = {
      brand,
      condition
  };
  const enhances = {
      colour,
      source,
      age,
      style,
  };
  let locationShipping = { 
      priceAmount: price_amount, 
      shippingPrice: national_shipping_cost, 
      currency, 
      cityVal,
      worldWideShipping: !!international_shipping_cost,
      wwShippingPrice: international_shipping_cost
  }; //complete this later  
  if (shippingMethods?.length > 0) {
      locationShipping = {
          ...locationShipping,
          shippingTypeVal: DEPOP_SHIPPING_TYPE.depop,
          addrProvidersVal: `${shippingMethods[0].ship_from}`,
          parcelSizeVal: shippingMethods[0].parcel_size
      }
  } else {
    locationShipping = {
        ...locationShipping,
        shippingTypeVal: DEPOP_SHIPPING_TYPE.other,
    }
  }
  const market_data = {
      itemId: itemInfo.id,
      description,
      categories,
      brandCond,
      enhances,
      locationShipping
  };

  const inventory_data = {
      itemId: itemInfo.id,
      assets,
      primaryDetails: {
          // title: market_data?.categories?.subCateVal?.replace(/-/g, " "),
          title: _.truncate(market_data?.description.split(/[.!?]/)[0].trim(), { length: 100, omission:"" }), //get first 100 letters from first sentence in description
          description: market_data?.description,
          brand: market_data?.brandCond?.brand,
          condition: this.getPrimaryConditionFromDepopCondition(market_data?.brandCond?.condition),
          primaryColor: market_data?.enhances?.colour?.[0],
          secondaryColor: market_data?.enhances?.colour?.[1],
          listingPrice: market_data?.locationShipping?.priceAmount,
          originPrice: 0,
          currency: market_data?.locationShipping?.currency
      },
      secondaryDetails:{
          costPrice:null,
          sku:null,
          upc: null,
          rnNumber: null,
          tags:"",
          internalNotes: null
      },
  };
      
  return { market_data, inventory_data };
}

const convertDesc = compile({ 
  wordwrap: false, 
  selectors: [
    { selector: 'img', format: 'skip' },
    { selector: 'a', format: 'skip' }
  ] 
});

const EBAY_CONDITION_ENUM = {
  "1000": "NEW",
  "2750": "LIKE_NEW",
  "1500": "NEW_OTHER",
  "1750": "NEW_WITH_DEFECTS",
  "2000": "CERTIFIED_REFURBISHED",
  "2010": "EXCELLENT_REFURBISHED",
  "2020": "VERY_GOOD_REFURBISHED",
  "2030": "GOOD_REFURBISHED",
  "2500": "SELLER_REFURBISHED",
  "3000": "USED_EXCELLENT",
  "4000": "USED_VERY_GOOD",
  "5000": "USED_GOOD",
  "6000": "USED_ACCEPTABLE",
  "7000": "FOR_PARTS_OR_NOT_WORKING",
  "2990": "PRE_OWNED_EXCELLENT",
  "3010": "PRE_OWNED_FAIR",
}

exports.processItemFromEbay = async (itemData) => {
  let itemInfo = { 
    description: _.trim(convertDesc(itemData.Description)), 
    id: itemData.ItemID, 
    sellingStatus: itemData.SellingStatus, 
    shippingPackageDetails: itemData.ShippingPackageDetails,
    title: itemData.Title,
    postalCode: itemData.PostalCode,
    pictureURLs: _.map(_.flatten([itemData.PictureDetails.PictureURL]), p => p.includes("$_1.JPG") ? _.replace(p, '$_1.JPG', '$_32.JPG') : _.replace(p, '$_12.JPG', '$_32.JPG')),
    itemSpecifics: itemData.ItemSpecifics?.NameValueList ?? [],
    conditionId: itemData.ConditionID,
    conditionLabel: itemData.ConditionDisplayName,
    categoryId: itemData.PrimaryCategory.CategoryID,
    currency: itemData.Currency,
    sku: itemData.SKU,
    shippingDetails: itemData.ShippingDetails,
    categoryLabel: itemData.PrimaryCategory.CategoryName,
    upc: itemData.ProductListingDetails?.UPC, 
    sellerProfiles: itemData.SellerProfiles,
    listingType: itemData.ListingType,
    listingDuration: itemData.ListingDuration,
    startPrice: itemData.StartPrice,
    buyItNowPrice: itemData.BuyItNowPrice,
    reservedPrice: itemData.ReservePrice,
    bestOfferDetails: itemData.BestOfferDetails, 
    listingDetails: itemData.ListingDetails,
    videoURL: itemData.videoURL
  }

  let assets = _.map(itemInfo.pictureURLs, pic => ({ uri_large: pic, uri: pic, type: "image/jpeg" }));
  if (itemInfo.videoURL) {
      const fileName = _.last(_.split(itemInfo.videoURL, '/'));
      assets.splice(1, 0, { uri: itemInfo.videoURL, type: 'video', fileName });
  }

  const { description, sellingStatus, shippingPackageDetails, title, postalCode, itemSpecifics, conditionId, categoryId, categoryLabel, currency } = itemInfo;
  
  let color, brand, size;
  if(itemSpecifics.constructor === Array){
      color = _.lowerFirst(itemSpecifics.find(i => i.Name === "Color")?.Value);
      if(color === "beige"){
          color = "tan";
      }
      brand = itemSpecifics.find(i => i.Name === "Brand")?.Value;
      size = itemSpecifics.find(i => i.Name === "Size")?.Value;
  }else{
      if(itemSpecifics?.Name === "Brand"){ 
          brand = itemSpecifics?.Value;
      }else if(itemSpecifics?.Name === "Size"){ 
          size = itemSpecifics?.Value;
      } else if(itemSpecifics?.Name === "Color"){
          color = _.lowerFirst(itemSpecifics?.Value);
          if(color === "beige"){
              color = "tan";
          }
      }
  }
  
  // ebay_inventory data
  const productDetails = {
      title, 
      description, 
      sku : itemInfo.sku, 
      upc: itemInfo.upc,
  };
  let productAspects = {};
  if(itemSpecifics.constructor === Array){
      itemSpecifics.forEach( item => {
          if(item.Value.constructor === Array) {   
              productAspects[item.Name] = item.Value; 
          } else {
              productAspects[item.Name] = [item.Value]; 
          }
      });
  } else {
      productAspects[itemSpecifics.Name] = itemSpecifics?.Value; 
  }
  const cateAndConds = {
      categoryId: parseInt(categoryId),
      categoryLabel: categoryLabel?.replaceAll(":", ">"),
      condition: EBAY_CONDITION_ENUM[conditionId],
      conditionValue: conditionId,
      brand,
      color,
      size
  };
  const packageWeightAndSize= {
      dimensions:{
          length: shippingPackageDetails?.PackageLength ?? "", 
          width: shippingPackageDetails?.PackageLength ?? "", 
          height: shippingPackageDetails?.PackageDepth ?? ""
      }, 
      weight:{ 
          lb: shippingPackageDetails?.WeightMajor ?? "", 
          oz: shippingPackageDetails?.WeightMinor ?? "",
      }
  };
  const shippingLocation = postalCode;
  const businessPolicies = {
      fulfillmentPolicyId: itemInfo.sellerProfiles?.SellerShippingProfile?.ShippingProfileID,
      paymentPolicyId: itemInfo.sellerProfiles?.SellerPaymentProfile?.PaymentProfileID,
      returnPolicyId: itemInfo.sellerProfiles?.SellerReturnProfile?.ReturnProfileID
  };
  const pricingFormat = (itemInfo.listingType === "FixedPriceItem") ? "FIXED_PRICE" : "AUCTION" ;
  const bestOfferTerms = {
      bestOfferEnabled: !!itemInfo.bestOfferDetails?.BestOfferEnabled? JSON.parse(itemInfo.bestOfferDetails?.BestOfferEnabled ) : false,
      autoAcceptPrice: { value: itemInfo.listingDetails?.BestOfferAutoAcceptPrice?? null},
      autoDeclinePrice: { value: itemInfo.listingDetails?.MinimumBestOfferPrice?? null},
  };
  const pricingInfo = {
      format: pricingFormat,
      listingDuration: itemInfo.listingDuration,
      pricingSummary: {
          price: { value: itemInfo.listingDetails?.BuyItNowAvailable === "true" ? itemInfo.listingDetails?.ConvertedBuyItNowPrice : itemInfo.listingDetails?.ConvertedStartPrice },
          auctionStartPrice: { value: itemInfo.startPrice},
          auctionReservePrice: { value: itemInfo.reservedPrice },
          currency
      }
  };
  const market_data = {
    productDetails,
    productAspects,
    cateAndConds,
    packageWeightAndSize,
    shippingLocation,
    businessPolicies,
    pricingFormat,
    pricingInfo,
    bestOfferTerms
  }

  const inventory_data = {
      itemId: itemInfo.id,
      assets,
      primaryDetails: {
          title: market_data?.productDetails?.title,
          description: market_data?.productDetails?.description,
          brand: market_data?.cateAndConds?.brand,
          condition: this.getPrimaryConditionFromEbayCondition(market_data?.cateAndConds?.conditionValue),
          primaryColor: market_data?.cateAndConds?.color,
          secondaryColor: null,
          listingPrice: market_data?.pricingInfo?.pricingSummary?.price?.value,
          originPrice:0,
          currency: market_data?.pricingInfo?.pricingSummary?.currency
      },
      secondaryDetails:{
          costPrice: null,
          sku: market_data?.productDetails?.sku, 
          upc: market_data?.productDetails?.upc,
          rnNumber: null,
          tags:"",
          internalNotes: null
      },
  };

  return { market_data, inventory_data };
}

exports.processItemFromKidizen = async (itemInfo) => {
  const KIDIZEN_WEIGHT_SHIPPING = [
    { label: "Micro (Under 4 oz)", value: {weight: "4", shipping: "4.75"}},
    { label: "Small (Under 8 oz)", value: {weight: "8", shipping: "5.15"}},
    { label: "Medium (Under 12 oz)", value: {weight: "12", shipping: "6.15"}},
    { label: "Large (Under 16 oz)", value: {weight: "16", shipping: "7.15"}},
    { label: "Extra Large (Under 5 lbs)", value: {weight: "80", shipping: "9.50"}},
    { label: "XX-Large (Under 10 lbs)", value: {weight: "160", shipping: "12.95"}},
    { label: "Jumbo (Under 20 lbs)", value: {weight: "320", shipping: "15.95"}},
    { label: "Flat Rate Envelope\n(Padded, approx. 12x9)", value: {weight: "1000", shipping: "10.60"}},
  ]

  let assets = _.map(itemInfo.photos, pic => ({ uri_large: pic, uri: pic, type: "image/jpeg" }));
  const { id, title, description, category, categoryLabel, subCategory, subCategoryLabel, gender, genderLabel, size, sizeLabel, brand, brandProfileId, brandLabel, condition, conditionLabel, price, shippingAmount, bundleOnly, excludeFromDiscount, currency } = itemInfo;

  const market_data = { 
    assets, 
    itemDetails: { 
      title, 
      description, 
      condition,
      conditionLabel
    }, 
    categories: { 
      size,
      sizeLabel, 
      gender,
      genderLabel, 
      category,
      categoryLabel,
      subCategory,
      subCategoryLabel,
      brand,
      brandProfileId,
      brandLabel,
    }, 
    prices: { 
      listingPrice: price, 
      includeShipping: shippingAmount == 0,
      estimateWeightAndShipping: shippingAmount == 0 ? null : KIDIZEN_WEIGHT_SHIPPING.find(it => it.value.shipping == shippingAmount)?.value,
      currency
    }, 
    additionalDetails: { 
      bundleOnly, 
      excludeFromDiscount 
    }
  }
  
  const inventory_data = {
      itemId: itemInfo.id,
      assets,
      primaryDetails: {
          title: market_data?.itemDetails?.title,
          description: market_data?.itemDetails.description,
          brand: market_data?.categories?.brandLabel,
          condition: this.getPrimaryConditionFromKidizenCondition(market_data?.itemDetails?.condition),
          primaryColor: null,
          secondaryColor: null,
          listingPrice: market_data?.prices?.listingPrice,
          originPrice: 0, 
          currency: market_data?.prices?.currency
      },
      secondaryDetails:{
          costPrice: null,
          sku: null,
          upc: null,
          rnNumber: null,
          tags: null,
          internalNotes: null
      },
  };
  
  return { market_data, inventory_data };
}

exports.processItemFromGrailed = async (itemInfo) => {
  let assets = _.map(itemInfo.photos, pic => ({ uri_large: pic, uri: pic, type: "image/jpeg" }));
  const { title, description, size, exact_size, pretty_size, price, department, category, subCategoryLabel, subCategory, photos, brands, brandLabel, makeOffer, minimum_price, currency, condition, colors, tags, measurements, shipping_label, shipping, return_address, countryOfOrigin } = itemInfo;
  const market_data = { 
    assets, 
    itemDetails: { 
        title, 
        description, 
        condition, 
        tags: tags.join(","), 
        color: colors[0], 
        countryOfOrigin: countryOfOrigin
    }, 
    categories: { 
        department,
        category,
        subCategory,  
        subCategoryLabel,     
        size : exact_size != null ? size : null,
        exact_size,
        pretty_size,
        brands: brands.map((brand)=>({label:brand.name, value:brand})),
        brandLabel,
        measurementsOptions: measurements.map((measurement) => ({ label: "", value: measurement.inches?.toString(), id: measurement.measurement_type_id })), 
        selectedUnitIndex: 0
    }, 
    prices: { 
        listingPrice: price?.toString(), 
        acceptOffers: makeOffer,
        smartPricing: minimum_price != null ? true : false,
        floorPrice: minimum_price?.toString(),
        currency: currency 
    }, 
    additionalDetails: { 
        shippingAddress: return_address.id,
        shippingLabel: shipping_label?.seller_price,
        offerFreeShipping: shipping_label?.free_shipping ?? false, 
        shippingRegions: Object.entries(shipping).map(([key, value]) => ({ label: key, value: {...value, code: key, amount: value.amount.toString()} }))
    } 
  }

  const inventory_data = {
      itemId: itemInfo.id,
      assets,
      primaryDetails: {
          title: market_data?.itemDetails?.title,
          description: market_data?.itemDetails?.description,
          brand: market_data?.categories?.brandLabel,
          condition: this.getPrimaryConditionFromGrailedCondition(market_data?.itemDetails?.condition),
          primaryColor: market_data?.itemDetails?.color,
          secondaryColor: null,
          listingPrice: market_data?.prices?.listingPrice,
          originPrice: 0, 
          currency : market_data?.prices?.currency
      },
      secondaryDetails:{
          costPrice:null,
          sku: null,
          upc: null,
          rnNumber: null,
          tags: market_data?.itemDetails?.tags,
          internalNotes: null
      },
  };
      
  return { market_data, inventory_data };
}

exports.processItemFromVinted = async (itemInfo) => {
  let assets = _.map(itemInfo.photos, pic => ({ uri_large: pic, uri: pic, type: "image/jpeg" }));
  const { title, description, category, categoryLabel, size, sizeLabel, brand, brandLabel,isbn, length, width, colors, colorLabels, gameRating, packageSize, condition, conditionLabel, materials, price, currency, isUnisex, domesticShipping, internationalShipping } = itemInfo;
  const market_data = { 
    assets, 
      itemDetails: { 
        title, 
        description
      }, 
      categories: { 
        category, 
        categoryLabel, 
        size, 
        sizeLabel,
        brand, 
        brandLabel,
        isbn, 
        length, 
        width, 
        colors, 
        colorLabels, 
        gameRating, 
        packageSize, 
        condition, 
        conditionLabel, 
        materials, 
        isUnisex, 
        domesticShipping, 
        internationalShipping 
      }, 
      prices: { 
        listingPrice: price,
        currency
      } 
  }

  const inventory_data = {
      itemId: itemInfo.id,
      assets,
      primaryDetails: {
          title: market_data?.itemDetails?.title,
          description: market_data?.itemDetails?.description,
          brand: market_data?.categories?.brandLabel,
          condition: this.getPrimaryConditionFromVintedCondition(market_data?.categories?.condition),
          primaryColor: market_data?.categories?.colorLabels?.[0],
          secondaryColor: market_data?.categories?.colorLabels?.[1],
          listingPrice: market_data?.prices?.listingPrice,
          originPrice: 0, 
          currency: market_data?.prices?.currency
      },
      secondaryDetails:{
          costPrice:null,
          sku: null,
          upc: null,
          rnNumber: null,
          tags: null,
          internalNotes: null
      },
  };
      
  return { market_data, inventory_data };
}

exports.processItemFromEtsy = async (itemInfo) => {
  let assets = _.map(itemInfo.photos, pic => ({ uri_large: pic, uri: pic, type: "image/jpeg" }));
  const {
    title, 
    description, 
    price, 
    category,
    categoryId,
    categoryPath,
    tags, 
    materials,
    currency
  } = itemInfo;

  const market_data = { 
    assets, 
    itemDetails: { title, description, tags, materials }, 
    categories: { category: { label: category, value: categoryId, fullPath: categoryPath } }, 
    prices: { listingPrice: price, currency}
  }

  const inventory_data = {
      itemId: itemInfo.id,
      assets,
      primaryDetails: {
          title: market_data?.itemDetails?.title,
          description: market_data?.itemDetails?.description,
          listingPrice: market_data?.prices?.listingPrice,
          originPrice: 0, 
          currency: market_data?.prices?.currency
      },
      secondaryDetails:{
          costPrice:null,
          sku: null,
          upc: null,
          rnNumber: null,
          tags: null,
          internalNotes: null
      },
  };
      
  return { market_data, inventory_data };
}

exports.processItemFromShopify = (itemInfo) => {
  let assets = _.map(itemInfo.media.nodes, pic => ({ 
    uri_large: pic.preview.image?.url, 
    uri: pic.preview.image?.url, 
    type: pic.mediaContentType === 'IMAGE' ? "image/jpeg" : "video"
  }));

  const {
    title, 
    description, 
    variants,
    category,
    collections,
    metafields,
    productType,
    resourcePublications,
    tracksInventory,
    handle,
    currencyCode,
    tags,
    vendor
  } = itemInfo;
  const colorField = metafields.nodes.find(m => m.key === 'color-pattern');
  let primaryColor = colorField?.jsonValue[0]?.displayName;
  let secondaryColor = colorField?.jsonValue[1]?.displayName;
  const market_data = { 
    assets, 
    itemDetails: { 
        title, 
        description,
        primaryColor,
        secondaryColor
    }, 
    categories: { 
        category, 
        metafields: metafields.nodes,
    }, 
    prices: { 
        listingPrice: variants.nodes[0].price, 
        itemCost: variants.nodes[0].inventoryItem.unitCost?.amount,
        compareAtPrice: variants.nodes[0].compareAtPrice,
        currency: currencyCode,
        chargeTax: variants.nodes[0].taxable,
    },
    additionalDetails: {
        weight: variants.nodes[0].inventoryItem.measurement.weight?.value, 
        unit: variants.nodes[0].inventoryItem.measurement.weight?.unit, 
        slug: handle,
        sku: variants.nodes[0].sku, 
        tags: tags.join(","),
        barcode: variants.nodes[0].barcode, 
        isPhysical: variants.nodes[0].inventoryItem.requiresShipping,
        countryOfOrigin: variants.nodes[0].inventoryItem.countryCodeOfOrigin,
        hsCode: variants.nodes[0].inventoryItem.harmonizedSystemCode,
        productType,
        trackQuantity: !!tracksInventory,
        continueSelling: variants.nodes[0].inventoryPolicy === 'CONTINUE',
        vendor,
        collections: collections.nodes?.map(c => c.id),
        publications: resourcePublications.nodes?.map(node => node.publication.id)
    } 
  }

  const inventory_data = {
      itemId: itemInfo.id,
      assets,
      primaryDetails: {
        title: market_data?.itemDetails?.title,
        description: market_data?.itemDetails?.description,
        listingPrice: market_data?.prices?.listingPrice,
        originPrice: 0, 
        currency: market_data?.prices?.currency,
        primaryColor: market_data.itemDetails?.primaryColor,
        secondaryColor: market_data.itemDetails?.secondaryColor
      },
      secondaryDetails:{
          costPrice: market_data?.prices?.itemCost,
          sku: market_data.additionalDetails.sku,
          upc: null,
          rnNumber: null,
          tags: market_data.additionalDetails.tags,
          internalNotes: null
      },
      slug: market_data.additionalDetails.slug
  };
      
  return { market_data, inventory_data };
}

exports.processItemFromWhatnot = async (itemInfo, shippingProfiles, categoryDetails) => {
  let assets = _.map(itemInfo.images, (img) => ({
    uri_large: img.url,
    uri: img.url,
    type: 'image/jpeg'
  }));
  if (itemInfo.videos?.length > 0) {
    const video = itemInfo.videos[0];
    const fileName = _.last(_.split(video.url, '/'));
    assets.splice(1, 0, {
        fileName,
        uri: video.url,
        key: video.id,
        type: 'video'
    })
  }

  const { 
    title, 
    description, 
    category, 
    listingAttributeValues, 
    transactionType,
    transactionProps,
    product,
    price,
    salesChannels,
    reservedForSalesChannel,
    sku,
    costPerItem
  } = itemInfo;
  
  const categories = {
    id: category.id,
    label: category.label,
    canCreateListing: categoryDetails.canCreateListing,
    fullPath: categoryDetails.fullPath,
    leafCategory: categoryDetails.leafCategory,
    hazmatType: categoryDetails.hazmatType
  }

  const brand = listingAttributeValues?.find(attr => attr.attribute?.label === 'Brand')?.value;
  const color = listingAttributeValues?.find(attr => attr.attribute?.label === 'Color' || attr.attribute?.label === 'Colorway')?.value;
  const size = listingAttributeValues?.find(attr => attr.attribute?.label === 'Size')?.value;
  const condition = listingAttributeValues.find(attr => attr.attribute?.label === 'Condition')?.value;
  const extraData = {
      color: color ?? null,
      size: size ?? null,
      condition: condition ?? null,
      brand: brand ?? null
  }

  const productDetails = {
      title,
      description,
  }

  const productAttributes = listingAttributeValues?.map(attr => ({ id: attr.attribute.id, value: attr.value }));

  const shippingProfile = {
      id: product.shippingProfile?.id,
      label: shippingProfiles?.find(sP => sP.id === product.shippingProfile?.id)?.name
  }
  const hazmatType = product.hazmatType;

  if (transactionProps) {
      delete transactionProps["__typename"];
      if (transactionProps.auction) {
          delete transactionProps.auction["__typename"];
      }
  }
  if (costPerItem) {
      delete costPerItem["__typename"];
  }
  if (price) {
      delete price["__typename"];
  }
  const pricingInfo = {
      transactionType,
      price,
      salesChannels: salesChannels.map(s => ({ id: s.channelId, type: s.type })),
      reservedForSalesChannel,
      transactionProps,
  }

  const market_data = {
    productDetails,
    categories,
    extraData,
    productAttributes,
    shippingProfile,
    hazmatType,
    pricingInfo,
    costPerItem,
    sku
  }

  const inventory_data = {
    itemId: itemInfo.id,
    assets,
    primaryDetails: {
      title: market_data?.productDetails?.title,
      description: market_data?.productDetails?.description,
      brand: market_data?.extraData?.brand,
      // condition: getPrimaryConditionFromWhatnotCondition(market_data?.extraData?.condition),
      primaryColor: market_data?.extraData?.color,
      secondaryColor: null,
      listingPrice: `${(market_data?.pricingInfo?.price?.amount ?? 0) / 100}`,
      originPrice: "0",
      currency: market_data?.pricingInfo?.price?.currency
    },
    secondaryDetails: {
      costPrice: `${(market_data?.costPerItem?.amount ?? 0) / 100}`,
      sku: market_data?.sku,
    },
  };

  return { market_data, inventory_data };
}

exports.getMercariDailyStats = async (mcrUserId, datetimeInEST) => {
  let sql = "SELECT * FROM mercari_daily_stats WHERE mcrUserId=? AND DATE(CONVERT_TZ(createdAt, 'UTC', 'America/New_York'))=?";
  const [results] = await promisePool.query(sql, [mcrUserId, datetimeInEST]);
  if (results.length === 0) {
    return null;
  } else {
    return results[0];
  }
}

exports.convertProxyUriToObj = (proxy) => {
  const [proxyAuth, proxyUri] = proxy.replace("http://", "").split("@")
  const [proxyUsername, proxyPass] = proxyAuth.split(":");
  const [proxyHost, proxyPort] = proxyUri.split(":");
  return {
    protocol: 'http',
    host: proxyHost,
    port: parseInt(proxyPort),
    auth: {
      username: proxyUsername,
      password: proxyPass
    }
  }
}

exports.convertProxyObjToUri = (proxy) => {
  if(!proxy) {
    return "";
  }
  proxy = {...proxy};
  if(proxy.proxy) {
    proxy = proxy.proxy;
  }
  if(proxy.auth &&typeof proxy.auth !== 'string') {
    proxy.auth = `${proxy.auth.username}:${proxy.auth.password}`
  }
  return `http://${proxy.auth}@${proxy.host}:${proxy.port}`;
}

exports.getNetworkStatus = async () => {
  let netPrevStats = await si.networkStats();
  await this.waitInMilliSec(1000);
  let netNewStats = await si.networkStats();
  const downSpeed = (netNewStats[0].rx_bytes - netPrevStats[0].rx_bytes) / 1000;
  const upSpeed = (netNewStats[0].tx_bytes - netPrevStats[0].tx_bytes) / 1000;
  return { downSpeed: `${downSpeed} KB / sec`, upSpeed: `${upSpeed} KB / sec` };
}

exports.getMemoryStatus = async () => {
  const memStats = await si.mem();
  const totalInMB = memStats.total / (1000 * 1000);
  const availInMB = memStats.available / (1000 * 1000);
  return { availMem: `${availInMB} MB`, totalMem: `${totalInMB} MB` }
}

exports.getCpuStatus = async () => {
  const curLoad = await si.currentLoad();
  return { currentCpuLoad: `${Math.floor(curLoad.currentLoad)} %` }
}

exports.getUserLocalDate = async (userId) => {
  const sql = 'SELECT timezone FROM users WHERE id=?'
  const [users] = await promisePool.query(sql, [userId]);
  let timezone = users[0]?.timezone;
  if (!timezone) {
    timezone = 'America/New_York';
  }
  return moment().tz(timezone).format("YYYY-MM-DD")
}

exports.redis = new Redis()

exports.backupDBintoSql = async () => {
  try {
    const password = process.env.DB_PASSWORD;
    const user = process.env.DB_USER;
    const database = process.env.DB_NAME;
    const serverIndex = process.env.SERVER_ID;
    const fileName = `cl_server_${serverIndex}.sql`;
    const dateToday = new Date().toISOString().split('T')[0]; // Format: YYYY-MM-DD
    const backupDir = pathModule.join(__dirname, 'db_backups', dateToday);
    fs.mkdirSync(backupDir, { recursive: true });

    const dumpCommand = `mysqldump -u ${user} -p${password} ${database} > ${pathModule.join(backupDir, fileName)}`;
    const REMOTE_USER = "auth";
    const REMOTE_DIR = `~/db_backups/${dateToday}`;

    // Wrap exec.exec in a Promise
    const execPromise = (command) => {
      return new Promise((resolve, reject) => {
        exec.exec(command, (error, stdout, stderr) => {
          if (error) {
            reject(error);
          } else if (stderr && !stderr.includes('Using a password on the command line interface can be insecure.')) {
            reject(new Error(stderr));
          } else {
            resolve(stdout);
          }
        });
      });
    };

    // Run the dump command
    await execPromise(dumpCommand);
    console.log(`Database backup created successfully.`);

    // Create remote directory
    const remoteDirCommand = `ssh ${REMOTE_USER} "mkdir -p ${REMOTE_DIR}"`;
    await execPromise(remoteDirCommand);
    console.log(`Remote directory created successfully.`);

    // Copy the backup file to the remote server
    const scpCommand = `scp ${pathModule.join(backupDir, fileName)} ${REMOTE_USER}:${REMOTE_DIR}`;
    await execPromise(scpCommand);
    console.log(`Backup file copied to remote server successfully.`);

    //add a removal of the local backup folders and files leaving only the last 2 latest folders with .sql files
    // Remove local backup folders and files, keeping only the last 2 latest folders with .sql files
    const backupBaseDir = pathModule.join(__dirname, 'db_backups');
    const allBackupFolders = fs.readdirSync(backupBaseDir)
      .filter((folder) => fs.lstatSync(pathModule.join(backupBaseDir, folder)).isDirectory())
      .sort((a, b) => new Date(a) - new Date(b)); // Sort folders by date

    // If there are more than 2 folders, remove the older ones
    while (allBackupFolders.length > 2) {
      const folderToRemove = allBackupFolders.shift(); // Get the oldest folder
      const folderPath = pathModule.join(backupBaseDir, folderToRemove);
      fs.rmSync(folderPath, { recursive: true, force: true });
      console.log(`Removed old backup folder: ${folderPath}`);
    }

    return
  } catch (error) {
    console.error(`Error in backupDBintoSql: ${error.message}`);
    return
  }
};

exports.getDuplicates = (array, key) => {
  const keyArray = array.map((item) => JSON.stringify(item[key]));
  const duplicated = keyArray.filter((item, index) => keyArray.indexOf(item) !== index);
  return duplicated;
};

exports.parseProgressData = (data) => {
  const results = [];
  const dataString = data.toString();
  
  const lines = dataString.split('\n').filter(line => line.trim());
  
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      results.push(parsed);
    } catch (e) {
      // If parsing fails, try to extract valid JSON from the line
      // This handles cases where JSON objects might be concatenated
      const jsonMatches = line.match(/\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}/g);
      if (jsonMatches) {
        for (const match of jsonMatches) {
          try {
            const parsed = JSON.parse(match);
            results.push(parsed);
          } catch (parseError) {
            //hide parse error
            //console.error('Error parsing individual JSON match:', parseError.message);
          }
        }
      } else {
        //hide parse error
        //console.error('Error parsing progress data line:', e.message, 'Line:', line);
      }
    }
  }
  
  return results;
};

const pausedAccountsDecrypter = (data) => {
  const cryptr = new Cryptr(process.env.PWD_SECRET_KEY);
  try {
    const decryptedData = data.map((account) => {
      const decrypted = cryptr.decrypt(account.encryptedData);
      return JSON.parse(decrypted);
    });
    return decryptedData
  } catch (error) {
    console.error("===== pausedAccountsDecrypter error:", error);
    throw new Error("Decryption failed");
  }
}

const extractDetails = (data, market) => {
  switch (market) {
    case MARKETS.mercari:
      let { userId, name } = data
      return { userId, username: name, area: 'us' }
    case MARKETS.ebay:
      return { userId: data.userId, username: data.ebayUsername, area: data.country || 'us' }
    case MARKETS.grailed:
      return { userId: data.userId, username: data.gdUsername, area: data.country || 'us' }
    case MARKETS.etsy:
      return { userId: data.userId, username: data.etUsername, area: data.country || 'us' }
    case MARKETS.depop:
      return { userId: data.userId, username: data.username, area: data.country || 'us' }
    case MARKETS.whatnot:
      return { userId: data.userId, username: data.wnUsername, area: data.country || 'us' }
    case MARKETS.poshmark:
      return { userId: data.userId, username: data.username || data.pmUsername, area: data.area || 'us' }
    default:
      return data
  }
}

exports.saveToPausedAccount = async (account, market) => {
  try {
    const { userId, area, username } = extractDetails(account, market);

    const cryptr = new Cryptr(process.env.PWD_SECRET_KEY);
  
    const payload = {
      encryptedData: cryptr.encrypt(JSON.stringify(account)),
      origin: `cl_${process.env.SERVER_URL}`,
      username,
      country: area,
      userId,
      market
    }
  
    const authServerUrl = 'https://dev-auth.crosslisting.com/savePausedAccount'
    const response = await axios.post(authServerUrl, payload)
    let { data } = response.data

    data = pausedAccountsDecrypter(data)

    // this.generalCache.set(`pausedAccount:${userId}`, data)
    
    return data
  } catch (error) {
    console.error("===== saveToPausedAccount error:", error);
    let message = error?.response?.data?.message || error.message || 'Unknown error'
    throw new Error(message)
  }
}

exports.deletePausedAccount = async (account, market) => {
  try {
    const { userId, area, username } = extractDetails(account, market);

    const payload = {
      origin: `cl_${process.env.SERVER_URL}`,
      username: username,
      country: area,
      userId
    }

    const authServerUrl = 'https://dev-auth.crosslisting.com/deletePausedAccount'
    const response = await axios.post(authServerUrl, payload)
    let { data } = response.data

    data = pausedAccountsDecrypter(data)

    // this.generalCache.set(`pausedAccount:${userId}`, data)

    return data
  } catch (error) {
    let message = error?.response?.data?.message || error.message || 'Unknown error'
    throw new Error(message)
  }
}


exports.getAllPausedAccounts = async (userId, market) => {
  try {

    // const cache = this.generalCache.get(`pausedAccount:${userId}`)


    // if (cache) {
    //   return cache
    // }
  
    const payload = {
      userId, origin: `cl_${process.env.SERVER_URL}`
    }
  
    const authServerUrl = 'https://dev-auth.crosslisting.com/getAllPausedAccounts'

    const response = await axios.get(authServerUrl, {
      params: payload
    })

    let { data } = response.data

    if (market && data) {
      data = data.filter(acc => acc.market === market)
    }

    data = pausedAccountsDecrypter(data)

    // if (!market) {
    //   this.generalCache.set(`pausedAccount:${userId}`, data)
    // }

    return data
  } catch (error) {
    let message = error?.response?.data?.message || error.message || 'Unknown error'
    throw new Error(message)
  }
}

exports.pausedAccountSafetyFilter = (market, data) => {
  switch (market) {
    case MARKETS.poshmark:
      let datas =  data.map(acc => { 
        const { area, email, fullname:fullName, isExpired, pmUserId, userImg, username } = acc
        return { area, email, fullName, isExpired, pmUserId, userImg, username, origin: 'pause' }  
      })
      //remove datas without pmUserId or username
      datas = datas.filter(acc => acc.pmUserId && acc.username)
      return datas
    case MARKETS.mercari:
      let mercariDatas = data.map(acc => {
        const { mcrUserId, name, photo, ivCode, email, isExpired } = acc
        return { mcrUserId, name, photo, ivCode, email, isExpired, origin: 'pause' }
      })
      //remove mercariDatas without mcrUserId or name
      mercariDatas = mercariDatas.filter(acc => acc.mcrUserId && acc.name)
      return mercariDatas
    case MARKETS.ebay:
      let ebayDatas = data.map(acc => {
        const { id, ebayUserId, ebayUsername, siteId, refreshToken, isExpired } = acc
        return { id, ebayUserId, ebayUsername, siteId, refreshToken, isExpired, origin: 'pause' }
      })
      //remove ebayDatas without ebayUserId or ebayUsername
      ebayDatas = ebayDatas.filter(acc => acc.ebayUserId && acc.ebayUsername)
      return ebayDatas
    case MARKETS.grailed:
      let grailedDatas = data.map(acc => {
        const { id, gdUserId, gdUsername, email, img, country, isExpired } = acc
        return { id, gdUserId, gdUsername, email, img, country, isExpired, origin: 'pause' }
      })
      //remove grailedDatas without gdUserId or gdUsername
      grailedDatas = grailedDatas.filter(acc => acc.gdUserId && acc.gdUsername)
      return grailedDatas
    case MARKETS.etsy:
      let etsyDatas = data.map(acc => {
        const { id, etUserId, etUsername, email, img, country, isExpired } = acc
        return { id, etUserId, etUsername, email, img, country, isExpired, origin: 'pause' }
      })
      //remove etsyDatas without etUserId or etUsername
      etsyDatas = etsyDatas.filter(acc => acc.etUserId && acc.etUsername)
      return etsyDatas

    case MARKETS.depop:
      let depopDatas = data.map(acc => {
        const { dpUserId, username, country, firstName, lastName, token, isExpired } = acc
        return { dpUserId, username, country, firstName, lastName, token, isExpired, origin: 'pause' }
      })
      //remove depopDatas without dpUserId or username
      depopDatas = depopDatas.filter(acc => acc.dpUserId && acc.username)
      return depopDatas
    case MARKETS.whatnot:
      let whatnotDatas = data.map(acc => {
        const { wnUserId, wnUsername, email, img, country, isExpired } = acc
        return { wnUserId, wnUsername, email, img, country, isExpired, origin: 'pause' }
      })
      //remove whatnotDatas without wnUserId or wnUsername
      whatnotDatas = whatnotDatas.filter(acc => acc.wnUserId && acc.wnUsername)
      return whatnotDatas
    default:
      return []
  }
}

const createKey = (userId, market, username) => {
  return `pausedAccount_${userId}_${market}_${username}`;
}

exports.getStatusAutomation = async (userId, market, username) => {
  const automationMarkets = [MARKETS.ebay, MARKETS.mercari, MARKETS.depop, MARKETS.whatnot];
  if (!automationMarkets.includes(market)) {
    throw new Error(`Market ${market} not supported for automation.`);
  }
  userId = Number(userId);
  const key = createKey(userId, market, username);
  const status = await this.redis.get(key);
  return status === 'true' || status === null;
}

exports.updateStatusAutomation = async (userId, market, username, status) => {
  const automationMarkets = [MARKETS.ebay, MARKETS.mercari, MARKETS.depop, MARKETS.whatnot];
  if (!automationMarkets.includes(market)) {
    throw new Error(`Market ${market} not supported for automation.`);
  }
  userId = Number(userId);
  const key = createKey(userId, market, username);
  await this.redis.set(key, status ? 'true' : 'false');
}

exports.getWhiteListedIPs = () => {
  const ips = process.env.WHITELISTED_IPS;
  if (!ips) {
    return [];
  }
  return ips.split(',').map(ip => ip.trim());
}

exports.authenticateWhiteListedIPs = (req, res, next) => {
  const ipAddr = req.headers["x-forwarded-for"] || req.connection.remoteAddress;
  //console.log('Incoming request from IP:', ipAddr, 'x-forwarded-for:', req.headers["x-forwarded-for"], 'remoteAddress:', req.connection.remoteAddress);
  const whiteListedIPs = this.getWhiteListedIPs();

  if (whiteListedIPs.length === 0) {
    console.error('No whitelisted IPs set, allowing all requests');
    return res.status(403).json({ success: false, message: "Internal Error" });
  }

  if (!whiteListedIPs.includes(ipAddr)) {
    console.error('===== Unauthorized IP access attempt from:', ipAddr);
    console.error('===== Request Details:', {
      targetUrl: req.originalUrl,
      ipAddr: req.headers["x-forwarded-for"], 
      remoteAddress: req.connection.remoteAddress
    });
    return res.status(401).json({ success: false, message: "Request Denied" });
  }

  console.log('Authorized IP access from:', ipAddr);
  next();
}


exports.authenticateToken = (req, res, next) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1]; // Bearer TOKEN
  const originalUrl = req.originalUrl || '';

  const ipAddr = req.headers["x-forwarded-for"] || req.connection.remoteAddress;
  //console.log('Incoming request from IP:', ipAddr, 'x-forwarded-for:', req.headers["x-forwarded-for"], 'remoteAddress:', req.connection.remoteAddress);
  const whiteListedIPs = this.getWhiteListedIPs();

  if (whiteListedIPs.length > 0 && whiteListedIPs.includes(ipAddr)) {
    console.log('Authorized IP access from whitelisted IP:', ipAddr, 'URL:', originalUrl);
    return next();
  }

  if (!token) {
    console.error(`IP ${ipAddr} | URL: ${originalUrl} | No token provided for user access`);
    return res.status(401).json({ success: false, message: "Please update your app to the newest version" });
  };

  jwt.verify(token, process.env.ACCESS_TOKEN_SECRET, async (err, user) => {
    if (err) {
      if (err.name === "TokenExpiredError") {
        console.error(`IP ${ipAddr} | URL: ${originalUrl} | Token expired for user access`);
        return res.status(401).json({ success: false, message: "Please log in again." });
      }
      console.error(`IP ${ipAddr} | URL: ${originalUrl} | Invalid token for user access:`, err.message);
      return res.status(403).json({ success: false, message: "Please log back into Sidekick Tools." });
    }
    req.user = user; // Attach payload to request
    
    // --- Extract the JWT email claim robustly ---
    const tokenEmailRaw = (user && (user.email)) || '';
    const tokenEmail = String(tokenEmailRaw).trim().toLowerCase();
    console.log(`IP ${ipAddr} | URL: ${originalUrl} | User access by:`, tokenEmail || '[no-email-in-token]');

    // --- Extract userEmail parameter from request (params, body, query) ---
    const paramEmailRaw = (req.params && req.params.userEmail) || (req.body && req.body.userEmail) || (req.query && req.query.userEmail) || '';
    const paramUserId = (req.params && req.params.userId) || (req.body && req.body.userId) || (req.query && req.query.userId) || '';
    let paramEmail = String(paramEmailRaw).trim().toLowerCase();

    // If caller provided a userEmail or userId, enforce it matches the JWT email
    if (paramEmail) {
      if (!tokenEmail) {
        console.error(`IP ${ipAddr} | URL: ${originalUrl} | Request supplied userEmail='${paramEmail}', but token has no email claim.`);
        return res.status(403).json({ success: false, message: "Token missing email claim." });
      }

      if (paramEmail !== tokenEmail) {
        console.error(`IP ${ipAddr} | URL: ${originalUrl} | Email mismatch: request='${paramEmail}' token='${tokenEmail}'`);
        return res.status(403).json({ success: false, message: "You are not authorized to access this resource." });
      }
    }
    if (paramUserId) {
      const sql = 'SELECT email FROM users WHERE id=?';
      const [results] = await promisePool.query(sql, [paramUserId]);
      if (results.length === 0) {
        console.error(`IP ${ipAddr} | URL: ${originalUrl} | Request supplied userId='${paramUserId}', but there is no user with the userId.`);
        return res.status(403).json({ success: false, message: "Token missing email claim." });
      }
      const { email } = results[0];
      paramEmail = String(email).trim().toLowerCase();
      
      if (paramEmail !== tokenEmail) {
        console.error(`IP ${ipAddr} | URL: ${originalUrl} | Email mismatch: request='${paramEmail}' token='${tokenEmail}'`);
        return res.status(403).json({ success: false, message: "You are not authorized to access this resource." });
      }
    }

    // If all good, continue
    // console.log(`Authorized Token:', IP: ${ipAddr}, URL: ${originalUrl}`, {paramEmailRaw, paramUserId});
    next();
  });
}

exports.logDisconnectAccount = async (req, userId, market) => {
  const actor = req.headers["x-forwarded-for"] || req.connection.remoteAddress;
  await this.writeLog('account_disconnect', JSON.stringify({
    userId,
    actor, 
    market,
  }));
}