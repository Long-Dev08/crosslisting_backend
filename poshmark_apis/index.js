"use strict"
const utils = require('../utils');
const axios = require('axios');
const { pool, promisePool } = require('../db_connection');
const setCookie = require('set-cookie-parser');
const puppeteer = require('puppeteer-extra');
const Cryptr = require('cryptr');
const _ = require('lodash');
const HtmlParser = require('node-html-parser');
const fs = require('fs-extra');
const FormData = require('form-data');
const { LISTING_STATUS, POSHMARK_ERROS, MARKETS, IMAGE_EXTENSIONS, VIDEO_EXTENSIONS, SUBSCRIBE_TYPES, URLs, UPLOAD_ASSETS_LIMIT, PUBLISHING_TYPE, POSHMARK_DELIST_OPTION } = require('../consts');
const moment = require('moment-timezone');
const https = require('https');
const { Strings } = require('../strings');
const stealth = require('puppeteer-extra-plugin-stealth')()
const { fetch, Agent } = require('undici');
const {createHTTP2Adapter} = require ('axios-http2-adapter');
const http2 = require('http2-wrapper');

puppeteer.use(stealth);
axios.defaults.httpsAgent = new https.Agent({ rejectUnauthorized: false });
axios.defaults.maxContentLength = Infinity;

const h2Adapter = createHTTP2Adapter({
  agent: new http2.Agent(),
  force: true
});

const axiosH2 = axios.create({
  // adapter: process.env.SERVER_URL === "https://app-dev-server.crosslisting.com" ? h2Adapter : undefined
});

exports.getCookieFromSnare = (url, httpsAgent) => {
  return new Promise(async (res, rej) => {
    try {
      //// get cookie by using Axios
      //
      // const resp = await axiosH2.get(url, { httpsAgent });
      // const cookie = resp.headers['set-cookie'];
      // res(cookie[0]);
      //
      //////////////////////////////

      //// get cookies by using undici fetch 
      //
      const agent = new Agent({
        connect: { agent: httpsAgent },
      });
      const resp = await fetch(url, {
        dispatcher: agent,
        method: 'GET',
      });
      const cookies = typeof resp.headers.getSetCookie === 'function'
        ? resp.headers.getSetCookie()
        : [resp.headers.get('set-cookie')].filter(Boolean);
      res(cookies[0]);
      //
      ///////////////////////////////////////
    } catch(e) {
      rej(e);
    }
  });
}

exports.loginPoshmark_api = async (req, res) => {
  const validateRes = await utils.validateRequestBody(req.body, ['username', 'password']);
  if (!validateRes.success) {
    return res.status(400).json(validateRes);
  }
  let { userId, username, password, area, saveToPause } = req.body;
  if (area === 'gb') {
    return res.status(400).json({ success: false, message: Strings.pmUKClosed })
  }
  username = _.lowerFirst(_.trim(username));
  if (_.startsWith(username, '@', 0)) {
    username = _.trimStart(username, '@');
  }
  let sql = 'SELECT * FROM poshmark_accounts WHERE (userId=? AND area=?) OR (username=? AND area=?) OR (email=? AND area=?); ' + 
            'SELECT email AS userEmail, city FROM users WHERE id=?; ' + 
            'SELECT id, pmUserId FROM observers WHERE userId=?';
  pool.query(sql, [userId, area, username, area, username, area, userId, userId], async (err, results) => {
    if (err) throw err;
    try {
      if (results[0].length > 0 && !saveToPause) {
        return res.status(400).json({ success: false, message: `Your Poshmark account(${results[0][0].username}) is already linked.` })
      }
      const { userEmail, city }  = results[1][0];
      const { ui, cookie } = await this.loginPoshmark(null, userId, city, username, password, area, null, 0, saveToPause);
      // Run poshmark sales observer

      if (!saveToPause) {
        sql = utils.getObserverQueryFromMarketId(results[2]?.[0]?.id, userId, results[2]?.[0]?.pmUserId, ui.uid, area, "pmUserId", "pmObservedAt");
        pool.query(sql, [], (err, result) => {
          if (err) throw err;
        });
      }

      axiosH2.get(process.env.CROSSLISTING_AUTH_URL + '/getServerUrls', { params: { userEmail } }).then(resp => {
        const pskServerUrl = resp.data.data?.pskServerUrl;
        if (pskServerUrl) {
          axiosH2.put(pskServerUrl + 'linkedPoshAcc', { email: userEmail, poshInfo: { ...ui, area, cookie, password } }).catch(e => {
            console.log("Update PSK server with Poshmark account failed: ", e, { pskServerUrl, userEmail });
          })
        }
      }).catch(() => {});
      

      return res.json({ success: true, data: ui });
    } catch(e) {
      console.log(e.response?.data ?? e, { method: 'loginPoshmark_api' })
      utils.writeLog('PM_' + username, utils.safeJsonStringify(e.response?.data ?? { message: e.message }) + JSON.stringify({ method: 'loginPoshmark_api', username, password }));
      return res.status(400).json({ success: false, message: e.message, payload: e.payload });
    }
  });
}

exports.sendPoshmarkVerifyCode = async (req, res) => {
  const validateRes = await utils.validateRequestBody(req.body, ['username', 'password', 'otp', 'request_token']);
  if (!validateRes.success) {
    return res.status(400).json(validateRes);
  }
  let { userId, username, password, otp, request_token, area, saveToPause } = req.body;
  username = _.lowerFirst(_.trim(username));
  if (_.startsWith(username, '@', 0)) {
    username = _.trimStart(username, '@');
  }
  let sql = 'SELECT * FROM poshmark_accounts WHERE (userId=? AND area=?) OR (username=? AND area=?) OR (email=? AND area=?); ' + 
            'SELECT email AS userEmail, city FROM users WHERE id=?; ' + 
            'SELECT id, pmUserId FROM observers WHERE userId=?';
  pool.query(sql, [userId, area, username, area, username, area, userId, userId], async (err, results) => {
    if (err) throw err;
    try {
      if (results[0].length > 0 && !saveToPause) {
        return res.status(400).json({ success: false, message: `Your Poshmark account(${results[0][0].username}) is already linked to another user.` })
      }
      const { userEmail, city }  = results[1][0];

      // get entry token
      const entry_token = await this.getEntryToken(otp, request_token, area);

      // login to Poshmark
      const { ui, cookie } = await this.loginPoshmark(null, userId, city, username, password, area, entry_token, 0, saveToPause);
      
      // Run poshmark sales observer
      if (!saveToPause) {
        sql = utils.getObserverQueryFromMarketId(results[2]?.[0]?.id, userId, results[2]?.[0]?.pmUserId, ui.uid, area, "pmUserId", "pmObservedAt");
        pool.query(sql, [], (err, result) => {
          if (err) throw err;
        });
  
      }

      if (!saveToPause) {
        axiosH2.get(process.env.CROSSLISTING_AUTH_URL + '/getServerUrls', { params: { userEmail } }).then(resp => {
          const pskServerUrl = resp.data.data?.pskServerUrl;
          if (pskServerUrl) {
            axiosH2.put(pskServerUrl + 'linkedPoshAcc', { email: userEmail, poshInfo: { ...ui, area, cookie, password } }).catch(e => {
              console.log("Update PSK server with Poshmark account failed: ", e, { pskServerUrl, userEmail });
            })
          }
        }).catch(() => {});
      }

      return res.json({ success: true, data: ui });
    } catch(e) {
      console.log(e.response?.data ?? e, { method: 'loginPoshmark_api' })
      utils.writeLog('PM_' + username, utils.safeJsonStringify(e.response?.data ?? { message: e.message }) + JSON.stringify({ method: 'loginPoshmark_api', username, password }));
      return res.status(400).json({ success: false, message: e.message, payload: e.payload });
    }
  });
}

exports.getEntryToken = async (otp, request_token, area) => {
  let retryCount = 0;
  let httpsAgent = await utils.getHttpsProxyAgent(null, MARKETS.poshmark);
  while(true) {
    try {
      let hostDomain = this.getHostDomain(area);
      const headers = {
        'Accept': 'application/json',
        'Accept-Encoding': 'gzip, compress, deflate, br',
        // 'Cookie': cookie,
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/92.0.4515.159 Safari/537.36',
        'Content-Type': 'application/json',
        'Origin': hostDomain,
        'Referer': hostDomain + '/login'
      };
      
      const entryUrl = hostDomain + '/vm-rest/auth/entry_tokens?pm_version=' + process.env.POSHMARK_VERSION;
      const params = { 
        "otp": otp,
        "request_token": request_token
      }
      const resp = await axiosH2.post(entryUrl, params, { headers, httpsAgent });
      const {error, data} = resp.data;
      // console.log("===== getEntryToken resp:", {error, data})
      if (error){
        const { errorType } = error;
        throw (new Error(errorType));
      }
      return data.entry_token;
    } catch(e) {
      console.log(e.response?.data ?? e, { method: "loginPoshmark" })
      if (e.response?.status === 403 || e.response?.status === 404 || e.response?.status === 407 || e.response?.status === 503 || e.response?.status === 562 || e.response?.status === 565 ||
          e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
        if (retryCount >= 5) {
          // utils.writeLog('PM_' + username, utils.safeJsonStringify(e.response?.data ?? { message: e.message }) + JSON.stringify({ method: 'loginPoshmark' }));
          throw e;
        }
        // Need to try again with another proxy
        httpsAgent = await utils.getHttpsProxyAgent(null, MARKETS.poshmark);
        await utils.waitInMilliSec(2000);
        retryCount ++;
      } else {
        httpsAgent = await utils.getHttpsProxyAgent(null, MARKETS.poshmark);
        await utils.waitInMilliSec(2000);
        retryCount ++;
        if (retryCount >= 5) {
          throw e;
        }
      }
    }
  }
}


exports.reloginPoshmark = (pmUserId) => {
  return new Promise((res, rej) => {
    let sql = 'SELECT pa.userId, pa.username, pa.password, pa.area, u.city FROM poshmark_accounts pa LEFT JOIN users u ON (pa.userId=u.id) WHERE pa.pmUserId=?'
    pool.query(sql, [pmUserId], async (err, results) => {
      if (err) throw err;
      if (results.length === 0) {
        console.log(Strings.pmAccountNotFound, { method: 'reloginPoshmark', pmUserId });
        rej(new Error(Strings.pmAccountNotFound));
        return;
      }
      const { userId, username, password, area, city } = results[0];
      if (area === 'gb') {
        return rej(new Error(Strings.pmUKClosed));
      }
      try {
        const cryptr = new Cryptr(process.env.PWD_SECRET_KEY);
        const decryptedPwd = cryptr.decrypt(password);
        const { cookie } = await this.loginPoshmark(pmUserId, userId, city, username, decryptedPwd, area);
        res(cookie);
      } catch(e) {
        console.log(e.message, { method: "reloginPoshmark", pmUsername: username });
        if (e.message === POSHMARK_ERROS.InvalidCredentialsError || 
            e.message === POSHMARK_ERROS.PasswordAuthenticationError || 
            e.message === POSHMARK_ERROS.RateLimitExceeded || 
            e.message === POSHMARK_ERROS.AuthenticationError || 
            e.message === POSHMARK_ERROS.DisabledUserStatusError) {
          sql = 'UPDATE poshmark_accounts SET expiredAt=?, isExpired=?, expiredReason=? WHERE pmUserId=?'
          pool.query(sql, [Math.floor(Date.now() / 1000), true, e.message, pmUserId]);

          const title = Strings.pmRelinkAccountRequired;
          const body = `Your Poshmark account ${username} (${_.toUpper(area)}) is expired in Crosslisting. Please re-link your Poshmark account.`;
          utils.sendFCM(userId, title, body, "poshmark_expired", true);
        }
        rej(e);
      }
    })
  })
}

exports.loginPoshmark = (pmUserId, userId, city, username, password, area, entry_token = null, retryCount = 0, saveToPause) => {
  return new Promise(async (res, rej) => {
    // Get capcha2 token
    let hostDomain = this.getHostDomain(area);
    const captchaTokenPromise = utils.solveCaptchaToken({
      "type":"RecaptchaV2TaskProxyless",
      "websiteURL": hostDomain + '/login',
      "websiteKey": process.env.POSHMARK_GOOGLE_CAPTCHA_KEY
    })
    const iobbPromise = this.getIobbToken(area);
    const timeout = setTimeout(async () => {
      clearTimeout(timeout);
      let httpsAgent = await utils.getHttpsProxyAgent(pmUserId, MARKETS.poshmark);
      let captchaToken, iobbToken, cookie;
      while(true) {
        try {
          if (!captchaToken || !iobbToken) {
            const results = await Promise.all([captchaTokenPromise, iobbPromise]);
            captchaToken = results[0];
            iobbToken = results[1];
          }

          if (captchaToken && iobbToken) {
            const url = hostDomain + '/vm-rest/auth/users/access_token?pm_version=' + process.env.POSHMARK_VERSION
            let params = { 
              iobb: iobbToken, 
              user_handle: username, 
              password, 
              "g-recaptcha-response": captchaToken, 
              "render_captcha": true,
              "stay_signed_in": true
            }
            if (entry_token) {
              params['entry_token'] = entry_token;
            }
            
            if (!cookie) {
              cookie = await this.getCookieFromSnare(hostDomain + '/snare.js', httpsAgent);
            }
            
            const headers = {
              'Accept': 'application/json',
              'Accept-Encoding': 'gzip, compress, deflate, br',
              'Cookie': cookie,
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/92.0.4515.159 Safari/537.36',
              'Content-Type': 'application/json',
              'Origin': hostDomain,
              'Referer': hostDomain + '/login'
            };
            let resp = await axiosH2.post(url, params, { 
              headers,
              httpsAgent
            });

            const { error, data } = resp.data;
            if (error) {
              utils.writeLog('PM_' + username, JSON.stringify(error) + JSON.stringify({ method: 'loginPoshmark' }));
              const { errorType } = error;
              if (errorType === 'InvalidCredentialsError' || errorType === 'PasswordAuthenticationError' || errorType === 'AuthenticationError' || errorType === 'DisabledUserStatusError' || errorType === 'PasswordResetRequiredError' || errorType === 'SuspectedBotErrorV2') {
                rej(new Error(POSHMARK_ERROS[errorType]));
                return;
              } else if(errorType === "EntryTokenRequired") {
                const optUrl = hostDomain + '/vm-rest/auth/otp_requests?pm_version=' + process.env.POSHMARK_VERSION
                params = { "user_handle": username }
                resp = await axiosH2.post(optUrl, params, { headers, httpsAgent});
                const {error: errorOPT, data: optData} = resp.data;
                // console.log("=====resp:", {errorOPT, optData})
                if (errorOPT){
                  const { errorType: errorTypeOPT } = errorOPT;
                  rej(new Error(errorTypeOPT));
                  return; 
                } else {
                  const err = new Error(errorType);
                  err.payload = optData;  // attach extra data
                  rej(err);
                  return;
                }
              } else {
                rej(new Error(errorType));
                return; 
              }
            } else {
              cookie = setCookie.parse(resp.headers['set-cookie'], { decodeValues: true });
              cookie = _.join(_.map(cookie, c => `${c.name}=${encodeURIComponent(c.value)}`), '; ');
              const { ui } = data;
              utils.writeLog('PM_' + username, 'Linked poshmark account successfully.' + JSON.stringify({ ui }));
              const cryptr = new Cryptr(process.env.PWD_SECRET_KEY);
              const encryptedPwd = cryptr.encrypt(password);

              if (saveToPause) {
                const data = { 
                  userId, fullname: ui.fn, pmUsername: ui.dh, email: ui.em, password: encryptedPwd, pmExtUid: ui.extuid,
                  gender: ui.ge, area, roles: _.join(ui.roles, ','), userImg: ui.uit, userCreatedAt: ui.cat, cookie,
                  isExpired: 0, expiredReason: null, pmUserId: ui.uid, username: ui.dh
                }
                await utils.saveToPausedAccount(data, MARKETS.poshmark);
              } else {
                let sql = 'INSERT INTO poshmark_accounts (userId, fullName, username, email, password, pmUserId, pmExtUid, gender, area, ' + 
                  'roles, userImg, userCreatedAt, cookie) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' + 
                  'ON DUPLICATE KEY UPDATE userId=?, fullName=?, username=?, email=?, password=?, pmExtUid=?, gender=?, area=?, ' + 
                  'roles=?, userImg=?, userCreatedAt=?, cookie=?, expiredAt=NULL, isExpired=?, expiredReason=NULL' 
                pool.query(sql, [userId, ui.fn, ui.dh, ui.em, encryptedPwd, ui.uid, ui.extuid, ui.ge, area, _.join(ui.roles, ','), ui.uit, ui.cat, cookie,
                                userId, ui.fn, ui.dh, ui.em, encryptedPwd, ui.extuid, ui.ge, area, _.join(ui.roles, ','), ui.uit, ui.cat, cookie, false], (err) => {
                  if (err) throw err;
                });
              }

              return res({ ui, cookie, password });
            }
          } else {
            rej(new Error(Strings.errCaptchaToken));
            return;
          }
        } catch(e) {
          console.log(e.response?.data ?? e, { method: "loginPoshmark" })
          if (e.response?.status === 403 || e.response?.status === 404 || e.response?.status === 407 || e.response?.status === 503 || e.response?.status === 562 || e.response?.status === 565 ||
              e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
            if (retryCount >= 5) {
              utils.writeLog('PM_' + username, utils.safeJsonStringify(e.response?.data ?? { message: e.message }) + JSON.stringify({ method: 'loginPoshmark' }));
              httpsAgent = await utils.updateProxy(pmUserId, MARKETS.poshmark);
              return rej(e);
            }
            // Need to try again with another proxy
            httpsAgent = await utils.updateProxy(pmUserId, MARKETS.poshmark);
            await utils.waitInMilliSec(2000);
            retryCount ++;
          } else {
            httpsAgent = await utils.updateProxy(pmUserId, MARKETS.poshmark);
            return rej(e);
          }
        }
      }
    }, 5 * 1000) // set delay 5 seconds before get captcha token
  })
}

exports.getIobbToken = (area, retryCount = 0) => {
  return new Promise(async (res) => {
    let browser, page, chromeTmpDataDir;
    const MAX_RETRIES = 2;
    const TIMEOUT = 60000;

    const cleanup = async () => {
      if (page) {
        await page.close().catch(() => {});
        page = null;
      }
      if (browser) {
        await browser.close().catch(() => {});
        browser = null;
      }
      if (chromeTmpDataDir) {
        await fs.remove(chromeTmpDataDir).catch(() => {});
        chromeTmpDataDir = null;
      }
    };

    const handleExit = async () => {
      await cleanup();
      process.exit(0);
    };

    // Register process handlers
    process.on('exit', cleanup);
    process.on('SIGINT', handleExit);
    process.on('SIGTERM', handleExit);

    const finish = async (result) => {
      await cleanup();
      process.off('exit', cleanup);
      process.off('SIGINT', handleExit);
      process.off('SIGTERM', handleExit);
      res(result);
    };

    while(retryCount <= MAX_RETRIES) {
      try {
        // Launch browser with optimized settings
        browser = await puppeteer.launch({
          headless: 'new',
          ignoreHTTPSErrors: true,
          handleSIGINT: false,
          handleSIGTERM: false,
          handleSIGHUP: false,
          args: [
            '--no-sandbox', 
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
            '--disable-accelerated-2d-canvas',
            '--no-first-run',
            '--no-zygote',
            '--disable-gpu',
            '--disable-cache',
            '--disable-default-apps',
            '--disable-extensions',
            '--disable-notifications',
            '--disable-popup-blocking',
            '--disable-web-security', 
            '--no-proxy-server',
          ]
        });

        // Get Chrome data directory
        const chromeSpawnArgs = browser.process().spawnargs;
        chromeTmpDataDir = chromeSpawnArgs.find(arg => arg.startsWith('--user-data-dir='))?.replace('--user-data-dir=', '');
        
        page = await browser.newPage();

        // Optimize page settings
        //// Disabled cache at page level
        await page.setCacheEnabled(false);
        //// Enable request interception
        await page.setRequestInterception(true);

        // Block unnecessary resources
        page.on('request', (req) => {
          // Intercept requests and block certain resource types
          const blockedResources = ['stylesheet', 'font', 'image', 'media'];
          if (blockedResources.includes(req.resourceType())) {
            req.abort();
          } else {
            req.continue();
          }
        });

        const hostUrl = this.getHostDomain(area);
        await page.goto(`${hostUrl}/login`, {
          waitUntil: 'load',
          timeout: TIMEOUT
        });
        
        const iobbToken = await page.evaluate(() => {
          return window.IGLOO?.getBlackbox?.()?.blackbox || null;
        });

        if (!iobbToken) throw new Error('Token not found');

        return finish(iobbToken);
      } catch(e) {
        console.error(`===== getIobbToken Retry #${retryCount + 1} failed: ${e.message}`);
        await cleanup();

        retryCount++;
        if (retryCount > MAX_RETRIES) {
          return finish(null);
        }

        // Add delay between retries
        await utils.waitInMilliSec(1000);
      }
    }
    
  });
}

exports.getPoshmarkItemDetails_api = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['pmUserId', 'itemId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { pmUserId, itemId } = req.query;
  try {
    const result = await this.getPoshmarkItemDetails(pmUserId, itemId);
    res.json({ success: true, data: result });
  } catch(e) {
    console.log(e.response?.data ?? e, { method: 'getPoshmarkItemDetails_api', pmUserId, itemId });
    let message = e.message;
    if (e.response?.data) {
      message = '[Poshmark] ' + (e.response?.data?.message ?? e.response?.data);
    }
    res.status(400).json({ success: false, message });
  }
}

exports.getPoshmarkItemDetails = async (pmUserId, itemId) => {
  let sql = 'SELECT area, cookie FROM poshmark_accounts WHERE pmUserId=?';
  const [results] = await promisePool.query(sql, [pmUserId]);
  if (results.length === 0) {
    throw new Error(Strings.pmAccountNotFound);
  }
  let { area, cookie } = results[0];
  let httpsAgent = await utils.getHttpsProxyAgent(pmUserId, MARKETS.poshmark);
  let retryCount = 0;
  while(true) {
    try {
      const hostUrl = this.getHostDomain(area);
      // example url: https://poshmark.com/vm-rest/posts/645c15b3b3ef620527dddd9c?app_version=5.04&pm_version=2023.42.0
      let url = hostUrl + '/vm-rest/posts/' + itemId;
      const headers = {
        'accept': 'application/json',
        'accept-language': 'en-US,en;q=0.9',
        'accept-encoding': 'gzip, deflate, br',
        cookie,
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/107.0.0.0 Safari/537.36'
      }
      const params = {
        app_version: process.env.POSHMARK_APP_VERSION,
        pm_version: process.env.POSHMARK_VERSION
      }
      
      const resp = await axiosH2.get(url, { params, headers, httpsAgent });
      let { data, error } = resp.data;
      if (error) {
        let message = error.userMessage ?? error.errorType;

        // if (error.errorType === 'DisabledAuthSessionError' || error.errorType === 'NotFoundError') {
        //   if (retryCount < 1) {
        //     console.log("Trying to relogin poshmark account:", pmUserId);
        //     cookie = await this.reloginPoshmark(pmUserId);
        //     await utils.waitInMilliSec(2000);
        //     retryCount ++;
        //     continue;
        //   }
        // } 

        if (error.errorType === 'DisabledAuthSessionError' || error.errorType === 'NotFoundError') {
          message = Strings.pmRelinkAccountRequired;
          sql = 'UPDATE poshmark_accounts SET isExpired=?, expiredReason=? WHERE pmUserId=?'
          pool.query(sql, [true, error.errorType, pmUserId]);
        }
        
        throw new Error(message);
      }
      return data;
    } catch(e) {
      if (e.response?.status === 403 || e.response?.status === 404 || e.response?.status === 407 || e.response?.status === 503 ||
          e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
        if (retryCount >= 5) {
          throw new Error(e.message);
        }
        if (retryCount % 2 === 1) {
          // Need to try again with another proxy
          httpsAgent = await utils.updateProxy(pmUserId, MARKETS.poshmark);
        } else {
          await utils.waitInMilliSec(2000);
        }
        retryCount ++;
      } else {
        throw new Error(e.message);
      }
    }
  }
}

exports.getPoshmarkClosets_api = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['pmUserId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { pmUserId, sortBy, maxId, query, hideExisting } = req.query;

  try {
    if (hideExisting == 'true') {
      // get already imported items
      let sql = 'SELECT userId, username, area, cookie FROM poshmark_accounts WHERE pmUserId=?';
      const [users] = await promisePool.query(sql, [pmUserId]);
      if (users.length === 0) throw new Error(Strings.pmAccountNotFound);
      let { userId, area } = users[0];
      sql = `SELECT listedId FROM poshmark_inventory WHERE area=? AND userId=? AND listedId IS NOT NULL AND listedId != ''`;
      let [existingIds] = await promisePool.query(sql, [area, userId]);
      existingIds =  _.compact(_.map(existingIds, result => result.listedId));

      const {results, more} = await this.getAllPoshmarkClosets(pmUserId, true, query)
      const filtered = results.filter((item) => {
        return !existingIds.includes(item.id.toString());
      })
      return res.json({ success: true, data: filtered, more });
    } else {
      const {data, more} = await this.getPoshmarkClosets(pmUserId, sortBy, maxId, query);
      return res.json({ success: true, data, more });
    }
  } catch(e) {
    console.log(e.response?.data ?? e, { method: 'getPoshmarkClosets_api', pmUserId });
    let message = e.message;
    if (e.response?.data) {
      message = '[Poshmark] ' + (e.response?.data?.message ?? e.response?.data);
    }
    return res.status(400).json({ success: false, message });
  }
}

exports.getPoshmarkClosets = async (pmUserId, sortBy, maxId, query, limit = 48) => {
  let sql = 'SELECT username, area, cookie FROM poshmark_accounts WHERE pmUserId=?';
  const [results] = await promisePool.query(sql, [pmUserId]);
  if (results.length === 0) {
    throw new Error(Strings.pmAccountNotFound);
  }
  let { username, area, cookie } = results[0];
  let httpsAgent = await utils.getHttpsProxyAgent(pmUserId, MARKETS.poshmark);
  let retryCount = 0;
  while(true) {
    try {
      const hostUrl = this.getHostDomain(area);
      let url = hostUrl + '/vm-rest/users/' + username + '/posts/filtered';
      const headers = {
        'accept': 'application/json',
        'accept-language': 'en-US,en;q=0.9',
        'accept-encoding': 'gzip, deflate, br',
        cookie,
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/107.0.0.0 Safari/537.36',
        'referer': hostUrl + '/closet/' + username
      }

      let request = {
        filters: {
          department: 'All',
          inventory_status: ['available']
        },
        // query_and_facet_filters: {
        //   creator_id: username
        // },
        sort_by: sortBy,
        facets: ['brand', 'color', 'department'],
        experience: 'all',
        count: limit
      }
      if (maxId) {
        request = {
          ...request,
          max_id: maxId
        }
      }
      if (query) {
        request['query'] = query;
      }
      const params = {
        request: JSON.stringify(request),
        summarize: true,
        app_version: process.env.POSHMARK_APP_VERSION,
        pm_version: process.env.POSHMARK_VERSION
      }
      
      const resp = await axiosH2.get(url, { params, headers, maxRedirects: 0, httpsAgent, maxContentLength: Infinity, maxBodyLength: Infinity });
      let { data, more, error } = resp.data;
      if (error) {
        let message = error.userMessage;

        // if (error.errorType === 'DisabledAuthSessionError' || error.errorType === 'NotFoundError') {
        //   if( retryCount < 1){
        //     console.log("Trying to relogin poshmark account:", pmUserId);
        //     cookie = await this.reloginPoshmark(pmUserId);
        //     await utils.waitInMilliSec(2000);
        //     retryCount ++;
        //     continue;
        //   }
        // } 

        if (error.errorType === 'DisabledAuthSessionError' || error.errorType === 'NotFoundError') {
          message = Strings.pmRelinkAccountRequired;
          sql = 'UPDATE poshmark_accounts SET isExpired=?, expiredReason=? WHERE pmUserId=?'
          pool.query(sql, [true, error.errorType, pmUserId]);
        }
        
        throw new Error(message);
      }
      if (_.findIndex(data, d => d.type === 'intro') !== -1 && more.total) {
        more = { ...more, total: more.total - 1 }
      }
      return { data: _.filter(data, d => d.type !== 'intro'), more };
    } catch(e) {
      if (e.response?.status === 403 || e.response?.status === 404 || e.response?.status === 407 || e.response?.status === 503 || e.response?.status === 562 || e.response?.status === 565 ||
          e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
        if (retryCount >= 5) {
          throw new Error(e.message);
        }
        if (retryCount % 2 === 1) {
          // Need to try again with another proxy
          httpsAgent = await utils.updateProxy(pmUserId, MARKETS.poshmark);
        } else {
          await utils.waitInMilliSec(2000);
        }
        retryCount ++;
      } else {
        throw new Error(e.message);
      }
    }
  }
}

exports.getAllPoshmarkClosets = async (pmUserId, withMeta = false, query = null, sortBy = "added_desc", maxId = null) => {
  const limit = 150; // 150 is the max value for this endpoint
  sortBy = query ? "best_match" : "added_desc";
  //================================================================
  // const POSHMARK_SORT_ITEMS = [
  //   { label: "Just In", value: "added_desc" },
  //   { label: "Just Shared", value: "best_match" },
  //   { label: "Price High to Low", value: "price_desc" },
  //   { label: "Price Low to High", value: "price_asc" },
  //   { label: "Recently Price Dropped", value: "price_drop" },
  //   { label: "Likes", value: "like_count" },
  //   { label: "Relevance", value: "relevance" }
  // ];
  //================================================================

  let results = [];
  while(true){
    try {
      const {data, more} = await this.getPoshmarkClosets(pmUserId, sortBy, maxId, query, limit);
      results = [...results, ...data];
      maxId = more.next_max_id;

      if (!maxId) {
        if (withMeta) {
          return {results, more}
        } else {
          return results;
        }
      }
    } catch(e) {
      throw new Error(e.message);
    }
  }
}

exports.createPoshmarkListingDraft = (pmUserId, retryCount = 0) => {
  return new Promise((res, rej) => {
    let sql = 'SELECT username, cookie, area, isExpired, expiredReason FROM poshmark_accounts WHERE pmUserId=?';
    pool.query(sql, [pmUserId], async (err, results) => {
      if (err) throw err;
      if (results.length === 0) {
        console.log('Cannot find the linked Poshmark user ID', { method: 'createPoshmarkListingDraft', pmUserId });
        return rej(new Error(Strings.pmUserIdNotFound));
      }
      let { username, cookie, area, isExpired, expiredReason } = results[0];
      if (isExpired) {
        console.log('Poshmark account is expired', { method: 'createPoshmarkListingDraft', pmUserId, expiredReason });
        return rej(new Error(`Your Poshmark account ${username} (${_.toUpper(area)}) is expired in Crosslisting. Please re-link your Poshmark account.`));
      }
      while(true) {
        try {
          const xsrfToken = await this.getXSRFToken(pmUserId, cookie, area);
          const post = await this.createDraftPosts(pmUserId, xsrfToken, cookie, area);
          const { error } = post;
          if (error) {
            console.log(error, { method: "createPoshmarkListingDraft", pmUsername: username });
            // if (error.errorType === "DisabledAuthSessionError") {
            //   // Need to relogin
            //   if(retryCount < 1){
            //     cookie = await this.reloginPoshmark(pmUserId);
            //     retryCount++;
            //     continue;
            //   }
            // }
            if (error.errorType === "DisabledAuthSessionError") {
              sql = 'UPDATE poshmark_accounts SET isExpired=?, expiredReason=? WHERE pmUserId=?'
              pool.query(sql, [true, Strings.pmRelinkAccountRequired, pmUserId]);
              return rej(new Error(Strings.pmRelinkAccountRequired));
            }
            return rej(new Error(`Your Poshmark account ${username} (${_.toUpper(area)}) is expired in Crosslisting. Please re-link your Poshmark account.`));
          } else {
            return res({ data: post, xsrf: xsrfToken });
          }
        } catch(e) {
          console.log(e.response?.data ?? e, { method: "createPoshmarkListingDraft2", pmUsername: username });
          return rej(new Error(e.message));
        }
      }
    });
  })
}

exports.createPoshmarkListingDraft_api = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['pmUserId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { pmUserId } = req.body;
  try {
    const { data, xsrf } = await this.createPoshmarkListingDraft(pmUserId);
    return res.json({ success: true, data, xsrf });
  } catch(e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.editPoshmarkListing = (pmUserId, listedId, retryCount = 0) => {
  return new Promise((res, rej) => {
    let sql = 'SELECT username, cookie, area FROM poshmark_accounts WHERE pmUserId=?';
    pool.query(sql, [pmUserId], async (err, results) => {
      if (err) throw err;
      if (results.length === 0) {
        console.log('Cannot find the linked Poshmark user ID', { method: 'editPoshmarkListing', pmUserId });
        return rej(new Error(Strings.pmUserIdNotFound));
      }
      let { username, cookie, area } = results[0];
      while(true) {
        try {
          const xsrfToken = await this.getXSRFToken(pmUserId, cookie, area, listedId);
          const post = { id: listedId };
          return res({ data: post, xsrf: xsrfToken });
        } catch(e) {
          console.log(e.response?.data ?? e, { method: "editPoshmarkListing", pmUsername: username });
          return rej(new Error(e.message));
        }
      }
    });
  })
}

exports.editPoshmarkListing_api = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['pmUserId', 'area', 'inventoryId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { pmUserId, area, inventoryId } = req.body;
  try {
    let sql;
    sql = `SELECT listedId FROM poshmark_inventory WHERE inventoryId=? AND area=?`;  
    const [results] = await promisePool.query(sql, [inventoryId, area]);
    if (results.length === 0) {
      return res.json({ success: true, data: { listedId: null } });
    }
    const { listedId } = results[0];
    const { data, xsrf } = await this.editPoshmarkListing(pmUserId, listedId);
    return res.json({ success: true, data, xsrf });
  } catch(e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getXSRFToken_axios = (pmUserId, cookie, area, listedId = null, retryCount = 0) => {
  return new Promise(async (res, rej) => {
    let httpsAgent = await utils.getHttpsProxyAgent(pmUserId, MARKETS.poshmark);
    while(true) {
      try {
        const hostUrl = this.getHostDomain(area);
        let url;
        if (listedId) {
          url = hostUrl + `/edit-listing/${listedId}`;
        } else {
          url = hostUrl + '/create-listing';
        }
        const headers = {
          'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.9',
          'accept-encoding': 'gzip, deflate, br',
          'accept-language': 'en-US,en;q=0.9',
          cookie,
          'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/92.0.4515.159 Safari/537.36'
        }
        const resp = await axiosH2.get(url, { headers, httpsAgent });
        const rootDOM = HtmlParser.parse(resp.data);
        const xsrfToken = rootDOM.querySelector('#csrftoken').getAttribute('content');
        return res(xsrfToken);
      } catch(e) {
        if (e.response?.status === 403 || e.response?.status === 404 || e.response?.status === 407 || e.response?.status === 503 || e.response?.status === 562 || e.response?.status === 565 ||
            e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
          if (retryCount >= 5) {
            return rej(new Error(e.message));
          }
          if (retryCount % 2 === 1) {
            // Need to try again with another proxy
            httpsAgent = await utils.updateProxy(pmUserId, MARKETS.poshmark);
          } else {
            await utils.waitInMilliSec(2000);
          }
          retryCount ++;
        } else {
          return rej(new Error(e.message));
        }
      }
    }
  })
}

exports.getXSRFToken = (pmUserId, cookie, area, listedId = null, retryCount = 0) => {
  return new Promise(async (res, rej) => {
    let httpsAgent = await utils.getHttpsProxyAgent(pmUserId, MARKETS.poshmark);
    while(true) {
      try {
        const hostUrl = this.getHostDomain(area);
        let url;
        if (listedId) {
          url = hostUrl + `/edit-listing/${listedId}`;
        } else {
          url = hostUrl + '/create-listing';
        }
        const headers = {
          'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.9',
          'accept-encoding': 'gzip, deflate, br',
          'accept-language': 'en-US,en;q=0.9',
          cookie,
          'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/92.0.4515.159 Safari/537.36'
        }

        // use undici fetch
        const agent = new Agent({
          connect: {agent: httpsAgent},
        });
        const resp = await fetch(url, {
          dispatcher: agent,
          timeout: 30 * 1000,
          headers,
          method: "GET"
        })
        if (resp.ok) {
          const data = await resp.text();
          const rootDOM = HtmlParser.parse(data);
          const xsrfToken = rootDOM.querySelector('#csrftoken').getAttribute('content');
          return res(xsrfToken);
        } else {
          const message = await resp.text();
          if (resp.status === 403 || resp.status === 404 || resp.status === 503 || resp.status === 562 || resp.status === 565 ) {
            if (retryCount > 5) {
              return rej(new Error(`HTTP error! Status ${resp.status}: ${resp.statusText}`));
            }
            if (retryCount % 2 === 1) {
              // Need to try again with another proxy
              httpsAgent = await utils.updateProxy(pmUserId, MARKETS.poshmark);
            } else {
              await utils.waitInMilliSec(2000);
            }
            retryCount ++;
            continue;
          } else {
            throw new Error(`HTTP error! Status: ${response.status}`);
          } 
        }
      } catch(e) {
        if (e.code === 'ERR_BAD_RESPONSE' || e.code === 'ERR_BAD_REQUEST' || e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
          if (retryCount >= 5) {
            return rej(new Error(e.message));
          }
          if (retryCount % 2 === 1) {
            // Need to try again with another proxy
            httpsAgent = await utils.updateProxy(pmUserId, MARKETS.poshmark);
          } else {
            await utils.waitInMilliSec(2000);
          }
          retryCount ++;
        } else {
          return rej(new Error(e.message));
        }
      }
    }
  })
}

exports.getXSRFTokenForCopying = (pmUserId, cookie, area, listingId, retryCount = 0) => {
  return new Promise(async (res, rej) => {
    let httpsAgent = await utils.getHttpsProxyAgent(pmUserId, MARKETS.poshmark);
    while(true) {
      try {
        const hostUrl = this.getHostDomain(area);
        let url = hostUrl + '/create-listing/?listing_id=' + listingId;
        const headers = {
          'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.9',
          'accept-encoding': 'gzip, deflate, br',
          'accept-language': 'en-US,en;q=0.9',
          cookie,
          'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/92.0.4515.159 Safari/537.36'
        }
        const resp = await axiosH2.get(url, { headers, httpsAgent });
        const rootDOM = HtmlParser.parse(resp.data);
        const xsrfToken = rootDOM.querySelector('#csrftoken').getAttribute('content');
        return res(xsrfToken);
      } catch(e) {
        if (e.response?.status === 403 || e.response?.status === 404 || e.response?.status === 407 || e.response?.status === 503 || e.response?.status === 562 || e.response?.status === 565 ||
            e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
          if (retryCount >= 5) {
            return rej(new Error(e.message));
          }
          if (retryCount % 2 === 1) {
            // Need to try again with another proxy
            httpsAgent = await utils.updateProxy(pmUserId, MARKETS.poshmark);
          } else {
            await utils.waitInMilliSec(2000);
          }
          retryCount ++;
        } else {
          return rej(new Error(e.message));
        }
      }
    }
  })
}

exports.getPoshmarkCatalogV2 = async (pmUserId, area, retryCount = 0) => {
  // let httpsAgent = await utils.getHttpsProxyAgent(pmUserId, MARKETS.poshmark);
  
  while(true) {
    try {
      const hostUrl = this.getHostDomain(area);
      const url = hostUrl + '/vm-rest/meta/catalog_v2';
      const headers = {
        'accept': 'application/json',
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/92.0.4515.159 Safari/537.36'
      }
      
      const params = {
        pm_version: process.env.POSHMARK_VERSION
      }
      
      // const resp = await axiosH2.get(url, { headers, params, httpsAgent });
      const resp = await axiosH2.get(url, { headers, params });
      const { catalog } = resp.data;
      catalog.departments = catalog.departments.map(department => ({
        id: department.id,
        display: department.display,
        categories: department.categories.map(category => ({
          id: category.id,
          display: category.display,
          slug: category.slug,
          size_sets: category.size_sets.map(sizeSet => ({
            id: sizeSet.id,
            name: sizeSet.name,
            tags: sizeSet.tags,
            category_id: sizeSet.category_id,
            size_systems: {
              "us": {
                sizes: sizeSet.size_systems["us"].sizes?.map(size => ({
                  id: size.id,
                  display: size.display,
                  display_with_size_system: size.display_with_size_system,
                  size_system: size.size_system
                }))
              },
              "eu": {
                sizes: sizeSet.size_systems["eu"].sizes?.map(size => ({
                  id: size.id,
                  display: size.display,
                  display_with_size_system: size.display_with_size_system,
                  size_system: size.size_system
                }))
              },
              "uk": {
                sizes: sizeSet.size_systems["uk"].sizes?.map(size => ({
                  id: size.id,
                  display: size.display,
                  display_with_size_system: size.display_with_size_system,
                  size_system: size.size_system
                }))
              }
            }
          })),
          category_features: category.category_features?.map(feature => ({
            id: feature.id,
            display: feature.display
          }))
        }))
      }))
      return { catalog };
    } catch(e) {
      console.log(e.response?.data ?? e, { method: 'getPoshmarkCatalogV2', pmUserId });
      if (e.response?.status === 403 || e.response?.status === 404 || e.response?.status === 407 || e.response?.status === 503 || e.response?.status === 562 || e.response?.status === 565 ||
          e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
        if (retryCount >= 5) {
          return null;
        }
        if (retryCount % 2 === 1) {
          // Need to try again with another proxy
          httpsAgent = await utils.updateProxy(pmUserId, MARKETS.poshmark);
        } else {
          await utils.waitInMilliSec(2000);
        }
        retryCount ++;
      } else {
        return null;
      }
    }
  }
}

exports.getPoshmarkCatalogV2_api = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['pmUserId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { pmUserId } = req.query;
  const sql = 'SELECT username, area FROM poshmark_accounts WHERE pmUserId=?';
  pool.query(sql, [pmUserId], async (err, results) => {
    if (err) throw err;
    if (results.length === 0) {
      console.log(Strings.pmAccountNotFound, { method: 'getPoshmarkCatalogV2', pmUserId });
      return res.status(400).json({ success: false, message: Strings.pmAccountNotFound });
    }
    let { area } = results[0];
    const POSH_CATALOGS = await fs.readJSON(`poshmark_apis/poshmark-catalog-${area}.json`);
    return res.json({ success: true, data: POSH_CATALOGS.catalog.departments });
  });
}

exports.getPoshmarkSellerEarnings = async (pmUserId, priceAmount, currencyCode) => {
  const listingPrice = parseFloat(priceAmount);
  let earning_amount;
  if (listingPrice < 15) {
    earning_amount = (listingPrice - 2.95).toFixed(2);
  } else {
    earning_amount = (listingPrice * 4 / 5).toFixed(2);
  }

  return {
    "data": {
        "earnings_amount": {
            "val": earning_amount,
        }
    },
  };
  
  let retryCount = 0;
  let sql = 'SELECT area, cookie FROM poshmark_accounts WHERE pmUserId=?';
  const [results] = await promisePool.query(sql, [pmUserId]);
  if (results.length === 0) {
    throw new Error(Strings.pmAccountNotFound);
  }
  let { area, cookie } = results[0];
  let httpsAgent = await utils.getRandomProxyAgent(area);
  while(true) {
    try {
      const hostUrl = this.getHostDomain(area);
      const url = hostUrl + '/vm-rest/users/' + pmUserId + '/seller_earnings/post';
      const headers = {
        'accept': 'application/json',
        'accept-language': 'en-US,en;q=0.9',
        'accept-encoding': 'gzip, deflate, br',
        cookie,
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/107.0.0.0 Safari/537.36'
      }
      const params = {
        pm_version: process.env.POSHMARK_VERSION,
        itemized: true,
        price_amount: JSON.stringify({val: priceAmount, currency_code: currencyCode})
      }
      
      const resp = await axiosH2.get(url, { headers, params, httpsAgent });
      return resp.data;
    } catch (e) {
      if (e.code === 'ERR_BAD_RESPONSE' || e.code === 'ERR_BAD_REQUEST' || e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
        // Need to try again with another proxy
        httpsAgent = await utils.updateProxy(pmUserId, MARKETS.poshmark);
        retryCount ++;
      } else if (e.response?.status === 403 || e.response?.status === 503 || e.response?.status === 562 || e.response?.status === 565 ) {
        if (retryCount > 5) {
          console.log(e.response?.data ?? e, { method: 'getPoshmarkSellerEarnings', pmUserId });
          throw new Error(e.message);
        }
        if (retryCount % 2 === 1) {
          // Need to try again with another proxy
          httpsAgent = await utils.updateProxy(pmUserId, MARKETS.poshmark);
        } else {
          await utils.waitInMilliSec(2000);
        }
        retryCount ++;
      } else {
        console.log(e.response?.data ?? e, { method: 'getPoshmarkSellerEarnings', pmUserId });
        throw new Error(e.message);
      }
    }
  }
}

exports.getPoshmarkSellerEarnings_api = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['pmUserId', 'priceAmount', 'currencyCode']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  try {
    const { pmUserId, priceAmount, currencyCode } = req.query;
    const data = await this.getPoshmarkSellerEarnings(pmUserId, priceAmount, currencyCode);
    return res.json({ success: true, data });
  } catch (e){
    return res.json({ success: false, data: {} });
  }
}

exports.getPoshmarkCatalogDisplay = async (area) => {
  const httpsAgent = await utils.getRandomProxyAgent(area);
  try {
    const hostUrl = this.getHostDomain(area);
    const url = hostUrl + '/vm-rest/meta/catalog_display';
    const headers = {
      'accept': 'application/json',
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/92.0.4515.159 Safari/537.36'
    }
    const params = {
      pm_version: process.env.POSHMARK_VERSION
    }
    
    const resp = await axiosH2.get(url, { headers, params, httpsAgent });
    return resp.data.data;
  } catch (e) {
    console.log(e);
    return null;
  }
}

exports.getPoshmarkCatalogDisplay_api = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['pmUserId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  
  const { pmUserId } = req.query;
  const sql = 'SELECT area FROM poshmark_accounts WHERE pmUserId=?';
  pool.query(sql, [pmUserId], async (err, results) => {
    if (err) throw err;
    if (results.length === 0) {
      console.log(Strings.pmAccountNotFound, { method: 'getPoshmarkCatalogDisplay', pmUserId });
      return res.status(400).json({ success: false, message: Strings.pmAccountNotFound });
    }
    const { area } = results[0];
    const data = await fs.readJSON(`poshmark_apis/poshmark-catalog-display-${area}.json`);
    return res.json({ success: true, data: data[area] });
  });
}

exports.getPoshmarkBrandSuggest = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId', 'query']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  
  const { userId, query } = req.query;
  const sql = 'SELECT pmUserId, username, area, cookie FROM poshmark_accounts WHERE userId=?';
  pool.query(sql, [userId], async (err, results) => {
    if (err) throw err;
    if (results.length === 0) {
      console.log(Strings.pmAccountNotFound, { method: 'getPoshmarkBrandSuggest', userId });
      return res.status(400).json({ success: false, message: Strings.pmAccountNotFound });
    }
    let retryCount = 0;
    const { pmUserId, username, area } = results[0];
    let httpsAgent = await utils.getHttpsProxyAgent(pmUserId, MARKETS.poshmark);
    while(true) {
      try {
        const hostUrl = this.getHostDomain(area);
        const url = hostUrl + '/vm-rest/searches/brands/suggested';
        const headers = {
          'accept': 'application/json',
          'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/92.0.4515.159 Safari/537.36',
        }
        const params = {
          query,
          ignore_exp: true,
          count: 10,
          pm_version: process.env.POSHMARK_VERSION
        }
        
        const resp = await axiosH2.get(url, { headers, params, httpsAgent });
        return res.json({ success: true, data: resp.data.data })
      } catch(e) {
        console.log(e.response?.data ?? e, { method: 'getPoshmarkBrandSuggest', pmUserId });
        if (e.response?.status === 403 || e.response?.status === 503 || e.response?.status === 562 || e.response?.status === 565 ||
            e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
          if (retryCount >= 3) {
            return res.status(400).json({ success: false, message: e.message });
          }
          if (retryCount % 2 === 1) {
            // Need to try again with another proxy
            httpsAgent = await utils.updateProxy(pmUserId, MARKETS.poshmark);
          } else {
            await utils.waitInMilliSec(2000);
          }
          retryCount ++;
        } else {
          return res.status(400).json({ success: false, message: e.message });
        }
      }
    }
  });
}

exports.createDraftPosts_axios = (pmUserId, xsrfToken, cookie, area, retryCount = 0) => {
  return new Promise(async (res, rej) => {
    let httpsAgent = await utils.getHttpsProxyAgent(pmUserId, MARKETS.poshmark);
    while(true) {
      try {
        const hostUrl = this.getHostDomain(area);
        const url = hostUrl + '/vm-rest/users/' + pmUserId + '/posts?pm_version=' + process.env.POSHMARK_VERSION;
        const headers = {
          'accept': 'application/json',
          'accept-encoding': 'gzip, deflate, br',
          'accept-language': 'en-US,en;q=0.9',
          'content-type': 'application/json',
          cookie,
          'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/92.0.4515.159 Safari/537.36',
          'x-xsrf-token': xsrfToken
        }
        
        const resp = await axiosH2.post(url, {}, { headers, httpsAgent });
        return res(resp.data);
      } catch(e) {
        if (e.response?.status === 403 || e.response?.status === 404 || e.response?.status === 407 || e.response?.status === 503 || e.response?.status === 562 || e.response?.status === 565 ||
            e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
          if (retryCount >= 5) {
            return rej(new Error(e.message));
          }
          if (retryCount % 2 === 1) {
            // Need to try again with another proxy
            httpsAgent = await utils.updateProxy(pmUserId, MARKETS.poshmark);
          } else {
            await utils.waitInMilliSec(2000);
          }
          retryCount ++;
        } else {
          return rej(new Error(e.message));
        }
      }
    }
  })
}

exports.createDraftPosts = (pmUserId, xsrfToken, cookie, area, retryCount = 0) => {
  return new Promise(async (res, rej) => {
    let httpsAgent = await utils.getHttpsProxyAgent(pmUserId, MARKETS.poshmark);
    while(true) {
      try {
        const hostUrl = this.getHostDomain(area);
        const url = hostUrl + '/vm-rest/users/' + pmUserId + '/posts?pm_version=' + process.env.POSHMARK_VERSION;
        const headers = {
          'accept': 'application/json',
          'accept-encoding': 'gzip, deflate, br',
          'accept-language': 'en-US,en;q=0.9',
          'content-type': 'application/json',
          cookie,
          'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/92.0.4515.159 Safari/537.36',
          'x-xsrf-token': xsrfToken
        }
                
        // use undici fetch
        const agent = new Agent({
          connect: {agent: httpsAgent},
        });
        const resp = await fetch(url, {
          dispatcher: agent,
          timeout: 30 * 1000,
          body: {},
          headers,
          method: "POST"
        })
        if (resp.ok) {
          const data = await resp.json();
          return res(data);
        } else {
          const message = await resp.text();
          if (resp.status === 403 || resp.status === 404 || resp.status === 503 || resp.status === 562 || resp.status === 565 ) {
            if (retryCount > 5) {
              return rej(new Error(message));
            }
            if (retryCount % 2 === 1) {
              // Need to try again with another proxy
              httpsAgent = await utils.updateProxy(pmUserId, MARKETS.poshmark);
            } else {
              await utils.waitInMilliSec(2000);
            }
            retryCount ++;
            continue;
          } else {
            throw new Error(`HTTP error! Status: ${response.status}`);
          } 
        }
      } catch(e) {
        if (e.code === 'ERR_BAD_RESPONSE' || e.code === 'ERR_BAD_REQUEST' || e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
          if (retryCount >= 5) {
            return rej(new Error(e.message));
          }
          if (retryCount % 2 === 1) {
            // Need to try again with another proxy
            httpsAgent = await utils.updateProxy(pmUserId, MARKETS.poshmark);
          } else {
            await utils.waitInMilliSec(2000);
          }
          retryCount ++;
        } else {
          return rej(new Error(e.message));
        }
      }
    }
  })
}

exports.getPoshmarkDiscount = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['pmUserId', 'priceAmount', 'postId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { pmUserId, priceAmount, postId } = req.query;
  let sql = 'SELECT cookie, area FROM poshmark_accounts WHERE pmUserId=?';
  pool.query(sql, [pmUserId], async (err, results) => {
    if (err) throw err;
    if (results.length === 0) {
      console.log(Strings.pmAccountNotFound, { method: 'getPoshmarkDiscount', pmUserId });
      return res.status(400).json({ success: false, message: Strings.pmAccountNotFound });
    }
    let httpsAgent = await utils.getHttpsProxyAgent(pmUserId, MARKETS.poshmark);
    let retryCount = 0;
    while(true) {
      // if (retryCount > 5) {
      //   return res.status(400).json({ success: false, message: Strings.unknownError })
      // }
      let { cookie, area } = results[0];
      try {
        const headers = {
          'accept': 'application/json',
          'accept-language': 'en-US,en;q=0.9',
          'accept-encoding': 'gzip, deflate, br',
          cookie,
          'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/92.0.4515.159 Safari/537.36'
        }
        const params = {
          price_amount: JSON.stringify({
            val: priceAmount,
            currency_code: this.getCurrencyCode(area)
          }),
          object_id: postId,
          app_version: '5.04',
          pm_version: process.env.POSHMARK_VERSION
        }
        const hostUrl = this.getHostDomain(area);
        const url = hostUrl + '/vm-rest/users/' + pmUserId + '/seller_shipping_discounts/post'
        const resp = await axiosH2.get(url, { headers, params, httpsAgent });
        // console.log("Discount resp:", resp.data)
        const { data, error, presentation } = resp.data;
        if (error) {
          // if ( retryCount < 1 && error.errorType === 'DisabledAuthSessionError') {
          //   cookie = await this.reloginPoshmark(pmUserId);
          //   await utils.waitInMilliSec(2000);
          //   retryCount ++;
          //   continue;
          // } else {
            return res.status(400).json({ success: false, message: error.userMessage ?? error.errorType })
          // }
        }
        return res.json({ success: true, data, presentation });
      } catch(e) {
        if (e.response?.status === 403 || e.response?.status === 404 || e.response?.status === 407 || e.response?.status === 503 || e.response?.status === 562 || e.response?.status === 565 ||
            e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
          if (retryCount >= 5) {
            return res.status(400).json({ success: false, message: e.message });
          }
          if (retryCount % 2 === 1) {
            // Need to try again with another proxy
            httpsAgent = await utils.updateProxy(pmUserId, MARKETS.poshmark);
          } else {
            await utils.waitInMilliSec(2000);
          }
          retryCount ++;
        } else {
          return res.status(400).json({ success: false, message: e.message });
        }
      }
    }
  });
}

exports.copySoldItemOnPoshmark = async (inventoryId, area) => {
  try {
    let sql = 'SELECT pi.listedId, pa.pmUserId, pa.username, pa.cookie FROM poshmark_inventory pi LEFT JOIN poshmark_accounts pa ON (pi.userId=pa.userId AND pi.area=pa.area) WHERE pi.inventoryId = ? AND pi.area = ?';
    const [results] = await promisePool.query(sql, [inventoryId, area]);
    if (results.length === 0) throw new Error(Strings.pmAccountNotFound);
    let { listedId, pmUserId, username, cookie } = results[0];

    let headers = {
      'accept': 'application/json',
      'accept-encoding': 'gzip, deflate, br, zstd',
      'accept-language': 'en-US,en;q=0.9',
      'content-type': 'application/json',
      cookie,
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/92.0.4515.159 Safari/537.36',
      'sec-ch-ua-platform': '"macOS"',
      'sec-fetch-mode': 'cors',
      'sec-fetch-site': 'same-origin'
    }
    const hostUrl = this.getHostDomain(area);
    let url = hostUrl + '/vm-rest/users/' + pmUserId + '/posts?source_post_id=' + listedId + '&pm_version=' + process.env.POSHMARK_VERSION;
    let httpsAgent = await utils.getHttpsProxyAgent(pmUserId, MARKETS.poshmark);
    let resp = await axiosH2.post(url, {}, { headers: { ...headers }, httpsAgent });
    if (resp.data.error) {
      utils.writeLog('PM_' + username, JSON.stringify(resp.data.error) + JSON.stringify({ method: 'copySoldItemOnPoshmark' }));
      if( resp.data.error.errorType === "NotFoundError"){
        throw new Error("NotFound Original sold item");  
      }
      const message = resp.data.error.userMessage;
      throw new Error(message);
    }
    let payload = resp.data;
    payload.title = payload.title.substring(7); // remove the first 7 letters of "COPY - "
    payload.colors = payload.colors.map(c=> c.name); // update colors for publish
    const postId = payload.id;
    const xsrfToken = await this.getXSRFTokenForCopying(pmUserId, cookie, area, postId);
    url = hostUrl + '/vm-rest/posts/' + postId + '?pm_version=' + process.env.POSHMARK_VERSION;
    resp = await axiosH2.post(url, { post: payload }, { headers: { ...headers, 'x-xsrf-token': xsrfToken }, httpsAgent });
    if (resp.data.error) {
      utils.writeLog('PM_' + username, JSON.stringify(resp.data.error) + JSON.stringify({ method: 'copySoldItemOnPoshmark' }));
      const message = resp.data.error.userMessage;
      throw new Error(message);
    }
    url = hostUrl + '/vm-rest/posts/' + postId + '/status/published?app_version=2.55&pm_version=' + process.env.POSHMARK_VERSION;
    const agent = new Agent({
      connect: {
        agent: httpsAgent,
      },
    });
    resp = await fetch(url, {
      dispatcher: agent,
      body: {},
      headers,
      method: "PUT"
    })
    if (resp.ok) {
      let respBody = await resp.json();
      console.log("============================Poshmark PUT body:", respBody);
      if (respBody?.error) {
        utils.writeLog('PM_' + username, JSON.stringify(respBody?.error) + JSON.stringify({ method: 'copySoldItemOnPoshmark' }));
        if (respBody?.error.userMessage === 'We have detected that this item is suspicious. Please use our Single Listing Creation form to list this item.') {
          // Retry with user_certified=true
          url = hostUrl + '/vm-rest/posts/' + postId + '?user_certified=true&pm_version=' + process.env.POSHMARK_VERSION;
          resp = await axiosH2.post(url, { post: payload }, { headers: { ...headers, 'x-xsrf-token': xsrfToken }, httpsAgent });
          if (resp.data.error) {
            const message = resp.data.error.userMessage;
            utils.writeLog('PM_' + username, JSON.stringify(resp.data.error) + JSON.stringify({ method: 'copySoldItemOnPoshmark' }));
            throw new Error(message);
          }
          url = hostUrl + '/vm-rest/posts/' + postId + '/status/published?app_version=2.55&user_certified=true&pm_version=' + process.env.POSHMARK_VERSION;
          resp = await fetch(url, {
            dispatcher: agent,
            body: {},
            headers,
            method: "PUT"
          })
          if (resp.ok) {
            respBody = await resp.json();
            if (respBody?.error) {
              const message = respBody?.error.userMessage;
              utils.writeLog('PM_' + username, JSON.stringify(respBody?.error) + JSON.stringify({ method: 'copySoldItemOnPoshmark' }));
              throw new Error(message);
            } 
          } else {
            const message = await resp.text();
            utils.writeLog('PM_' + username, message + JSON.stringify({ method: 'copySoldItemOnPoshmark' }));
            throw new Error(message);
          }
        } else {
          const message = respBody?.error.userMessage;
          throw new Error(message);
        }
      }
      return postId;
    } else {
      const message = await resp.text();
      console.log("=============Error in poshmark copysoldItem put:", message);
      utils.writeLog('PM_' + username, message + JSON.stringify({ method: 'copySoldItemOnPoshmark' }));
      throw new Error(message);
    }

    // resp = await axiosH2.put(url, {}, { headers, httpsAgent });
    // if (resp.data.error) {
    //   utils.writeLog('PM_' + username, JSON.stringify(resp.data.error) + JSON.stringify({ method: 'copySoldItemOnPoshmark' }));
    //   if (resp.data.error.userMessage === 'We have detected that this item is suspicious. Please use our Single Listing Creation form to list this item.') {
    //     // Retry with user_certified=true
    //     url = hostUrl + '/vm-rest/posts/' + postId + '?user_certified=true&pm_version=' + process.env.POSHMARK_VERSION;
    //     resp = await axiosH2.post(url, { post: payload }, { headers: { ...headers, 'x-xsrf-token': xsrfToken }, httpsAgent });
    //     if (resp.data.error) {
    //       const message = resp.data.error.userMessage;
    //       utils.writeLog('PM_' + username, JSON.stringify(resp.data.error) + JSON.stringify({ method: 'copySoldItemOnPoshmark' }));
    //       throw new Error(message);
    //     }
    //     url = hostUrl + '/vm-rest/posts/' + postId + '/status/published?app_version=2.55&user_certified=true&pm_version=' + process.env.POSHMARK_VERSION;
    //     resp = await axiosH2.put(url, {}, { headers, httpsAgent });
    //     if (resp.data.error) {
    //       const message = resp.data.error.userMessage;
    //       utils.writeLog('PM_' + username, JSON.stringify(resp.data.error) + JSON.stringify({ method: 'copySoldItemOnPoshmark' }));
    //       throw new Error(message);
    //     }
    //   } else {
    //     const message = resp.data.error.userMessage;
    //     throw new Error(message);
    //   }
    // }
    // return postId;
  } catch (e) {
    console.log('error in copySoldItemOnPoshmark: ', e, { inventoryId });
    throw e;
  }
}

exports.publishOnPoshmark = async (params) => {
  const { assets, userId, pmUserId, inventoryId, xsrfToken, postId, postPayload, area, publishType } = params;
  postPayload.title = utils.removeInvisibleSpace(postPayload.title).trim();
  postPayload.description = utils.removeInvisibleSpace(postPayload.description).trim();
  postPayload.style_tags = _.compact(postPayload.style_tags);

  const listingMarket = `${MARKETS.poshmark}_${area}`
  const isAvailableToPublish = await utils.isAvailableToCrosslist(userId, inventoryId);
  if (!isAvailableToPublish) {
    throw new Error(Strings.outOfCredits);
  }
  let sql = 'SELECT username, cookie FROM poshmark_accounts WHERE pmUserId=?; ' + 
            'SELECT listedMarkets, incompleteMarkets FROM inventory WHERE id=?; SELECT listedId FROM poshmark_inventory WHERE inventoryId=? AND area=?'
  const [results] = await promisePool.query(sql, [pmUserId, inventoryId, inventoryId, area]);
  if (results[0]?.length === 0) {
    throw new Error(Strings.pmAccountNotFound);
  }
  if (results[1]?.length === 0) {
    throw new Error(Strings.inventoryDataNotFound);
  }
  if (publishType !== PUBLISHING_TYPE.edit) {
    const { listedMarkets: strListed } = results[1][0];
    let arrListed = strListed ? JSON.parse(strListed) : [];
    const listedId = results[2]?.[0]?.listedId;
    if (arrListed.includes(listingMarket) && !!listedId) {
      let arrIncompleteMarkets = results[1][0].incompleteMarkets ? JSON.parse(results[1][0].incompleteMarkets) : [];
      arrIncompleteMarkets = arrIncompleteMarkets.filter(value => value !== listingMarket);
      sql = 'UPDATE inventory SET status=?, incompleteMarkets=? WHERE id=?'
      pool.query(sql, [LISTING_STATUS.active, JSON.stringify(arrIncompleteMarkets), inventoryId]);
      return { id: listedId };
    }
  }
  const { username, cookie } = results[0][0];
  let publishStartTime = Date.now();
  if (assets.length === 0) {
    throw new Error(Strings.photoRequired);
  }
  let videoAssets = [];
  let imgAssets = [];
  _.forEach(assets, s3Key => {
    const fileName = _.last(_.split(s3Key, '/'));
    const fileExt = _.last(fileName.split('.'));
    const isVideoFile = VIDEO_EXTENSIONS.includes(_.toLower(fileExt));
    const isImageFile = IMAGE_EXTENSIONS.includes(_.toLower(fileExt));
    if (isVideoFile) {
      videoAssets.push(s3Key);
    } else if (isImageFile) {
      imgAssets.push(s3Key);
    }
  })
  const downloadDir = 'public/assets/inventory/' + inventoryId; 
  if (!(await fs.exists(downloadDir))) {
    throw new Error(Strings.errMediaNotFound);
  }
  let uploadVideoPromises = [];
  if (videoAssets.length > 0) {
    videoAssets = _.take(videoAssets, UPLOAD_ASSETS_LIMIT.POSHMARK.VIDEO);
    uploadVideoPromises = _.map(videoAssets, s3Key => {
      return this.uploadMediaOnPoshmark(inventoryId, pmUserId, username, postId, s3Key, xsrfToken, cookie, area); 
    });
  }
  imgAssets = _.take(imgAssets, UPLOAD_ASSETS_LIMIT.POSHMARK.IMAGE);
  const uploadImgPromises = _.map(imgAssets, s3Key => {
    return this.uploadMediaOnPoshmark(inventoryId, pmUserId, username, postId, s3Key, xsrfToken, cookie, area);
  });
  let httpsAgent = await utils.getHttpsProxyAgent(pmUserId, MARKETS.poshmark);
  let retryCount = 0;
  let videos, uploadedImgFiles;
  while(true) {
    try {
      if (uploadVideoPromises.length > 0 && !videos) {
        const uploadedVideoIds = await Promise.all(uploadVideoPromises);
        videos = _.map(uploadedVideoIds, id => ({ id }));
      }
      if (uploadImgPromises.length > 0 && !uploadedImgFiles) {
        uploadedImgFiles = await Promise.all(uploadImgPromises);
      }
      if (Math.floor((Date.now() - publishStartTime) / 1000) >= 40) {
        utils.writeLog('PM_' + username, `Until uploading images took: ${Math.floor((Date.now() - publishStartTime) / 1000)} secs`)
      }
      
      // fs.rm('public/assets/inventory/' + inventoryId, { recursive: true, force: true });
      const coverShot = { id: uploadedImgFiles[0].id };
      let pictures;
      if (uploadedImgFiles.length === 1) {
        pictures = [];
      } else {
        pictures = _.map(_.drop(uploadedImgFiles), file => ({ id: file.id }))
      }
      
      let headers = {
        'accept': 'application/json',
        'accept-encoding': 'gzip, deflate, br',
        'accept-language': 'en-US,en;q=0.9',
        'content-type': 'application/json',
        cookie,
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/92.0.4515.159 Safari/537.36',
        'referer': publishType !== PUBLISHING_TYPE.edit ? 'https://poshmark.com/create-listing' : `https://poshmark.com/edit-listing/${postId}`,
        'sec-ch-ua-platform': '"macOS"',
        'sec-fetch-mode': 'cors',
        'sec-fetch-site': 'same-origin'
      }
      if (area === 'ca') {
        postPayload["original_price_amount"].currency_code = "CAD";
        postPayload["original_price_amount"].currency_symbol = "C$";
        postPayload["price_amount"].currency_code = "CAD";
        postPayload["price_amount"].currency_symbol = "C$"
        if (postPayload["seller_private_info"]?.cost_price_amount) {
          postPayload["seller_private_info"].cost_price_amount.currency_code = "CAD";
          postPayload["seller_private_info"].cost_price_amount.currency_symbol = "C$";
        }
      } else if (area === 'gb') {
        postPayload["original_price_amount"].currency_code = "GBP";
        postPayload["original_price_amount"].currency_symbol = "£";
        postPayload["price_amount"].currency_code = "GBP";
        postPayload["price_amount"].currency_symbol = "£"
        if (postPayload["seller_private_info"]?.cost_price_amount) {
          postPayload["seller_private_info"].cost_price_amount.currency_code = "GBP";
          postPayload["seller_private_info"].cost_price_amount.currency_symbol = "£";
        }
      }
      postPayload["original_price_amount"].val = Math.round(parseFloat(postPayload["original_price_amount"].val)).toString();
      postPayload["price_amount"].val = Math.round(parseFloat(postPayload["price_amount"].val)).toString();
      const postData = {
        ...postPayload,
        cover_shot: coverShot,
        pictures,
        videos: videos ?? []
      }
      const hostUrl = this.getHostDomain(area);
      let url = hostUrl + '/vm-rest/posts/' + postId + '?pm_version=' + process.env.POSHMARK_VERSION;
      let resp = await axiosH2.post(url, { post: postData }, { headers: { ...headers, 'x-xsrf-token': xsrfToken }, httpsAgent });
      if (resp.data.error) {
        utils.writeLog('PM_' + username, JSON.stringify(resp.data.error) + JSON.stringify({ method: 'publishOnPoshmark' }));
        const message = resp.data.error.userMessage;
        throw new Error(message);
      }

      if (publishType === PUBLISHING_TYPE.edit) {
        utils.writeLog('PM_' + username, 'Updated On Poshmark: ' + JSON.stringify({editedId: postId}));
        return {id: postId};
      } else {
        url = hostUrl + '/vm-rest/posts/' + postId + '/status/published?app_version=2.55&pm_version=' + process.env.POSHMARK_VERSION;
        const agent = new Agent({
          connect: {
            agent: httpsAgent,
          },
        });
        resp = await fetch(url, {
          dispatcher: agent,
          body: {},
          headers,
          method: "PUT"
        })
        if (resp.ok) {
          let respBody = await resp.json();
          if (respBody?.error) {
            utils.writeLog('PM_' + username, JSON.stringify(respBody?.error) + JSON.stringify({ method: 'publishOnPoshmark' }));
            if (respBody?.error.userMessage === 'We have detected that this item is suspicious. Please use our Single Listing Creation form to list this item.') {
              // Retry with user_certified=true
              url = hostUrl + '/vm-rest/posts/' + postId + '?user_certified=true&pm_version=' + process.env.POSHMARK_VERSION;
              resp = await axiosH2.post(url, { post: postData }, { headers: { ...headers, 'x-xsrf-token': xsrfToken }, httpsAgent });
              if (resp.data.error) {
                const message = resp.data.error.userMessage;
                utils.writeLog('PM_' + username, JSON.stringify(resp.data.error) + JSON.stringify({ method: 'publishOnPoshmark' }));
                throw new Error(message);
              }
              url = hostUrl + '/vm-rest/posts/' + postId + '/status/published?app_version=2.55&user_certified=true&pm_version=' + process.env.POSHMARK_VERSION;
              resp = await fetch(url, {
                dispatcher: agent,
                body: {},
                headers,
                method: "PUT"
              })
              if (resp.ok) {
                respBody = await resp.json();
                if (respBody?.error) {
                  const message = respBody?.error.userMessage;
                  utils.writeLog('PM_' + username, JSON.stringify(respBody?.error) + JSON.stringify({ method: 'publishOnPoshmark' }));
                  throw new Error(message);
                } 
              } else {
                const message = await resp.text();
                utils.writeLog('PM_' + username, message + JSON.stringify({ method: 'publishOnPoshmark' }));
                throw new Error(message);
              }
            } else {
              const message = respBody?.error.userMessage;
              utils.writeLog('PM_' + username, message + JSON.stringify({ method: 'publishOnPoshmark' }));
              throw new Error(message);
            }
          }
          let queryArr = [];
          let queryParams = [];
          const [invData] = await promisePool.query('SELECT listedMarkets, incompleteMarkets FROM inventory WHERE id=?', [inventoryId]);
          const { listedMarkets, incompleteMarkets } = invData[0];
          let arrListedMarkets = listedMarkets ? JSON.parse(listedMarkets) : [];
          let arrIncompleteMarkets = incompleteMarkets ? JSON.parse(incompleteMarkets) : [];
          arrListedMarkets.push(listingMarket);
          arrIncompleteMarkets = arrIncompleteMarkets.filter( value => value !== listingMarket);

          queryArr.push('UPDATE inventory SET status=?, listedMarkets=?, incompleteMarkets=? WHERE id=?');
          queryParams = [LISTING_STATUS.active, JSON.stringify(arrListedMarkets), JSON.stringify(arrIncompleteMarkets), inventoryId];
          
          queryArr.push('UPDATE poshmark_inventory SET listedId=?, existing=1, delistStatus=NULL, updatedAt=NOW(), updatedBy="user" WHERE inventoryId=? AND area=?');
          queryParams = [...queryParams, postId, inventoryId, area];
          
          pool.query(_.join(queryArr, ';'), queryParams, (err) => {
            if (err) throw err;
          });

          const totalPublishTime = Math.floor((Date.now() - publishStartTime) / 1000);
          utils.writeLog('PM_' + username, `Published On Poshmark: ${postId} in ${totalPublishTime} secs`);
          if (totalPublishTime >= 40) {
            console.error("CHECK!!!", `Poshmark publish took more than ${Math.floor((Date.now() - publishStartTime) / 1000)} secs`, { username, inventoryId });
          }
          return postId;
        } else {
          const message = await resp.text();
          console.log("=============Error in poshmark put:", message);
          if (resp.status === 403 || resp.status === 404 || resp.status === 503 || resp.status === 562 || resp.status === 565 ) {
            if (retryCount >= 5) {
              utils.writeLog('PM_' + username, message + JSON.stringify({ method: 'publishOnPoshmark' }));
              throw new Error(message);
            }
            if (retryCount % 2 === 1) {
              // Need to try again with another proxy
              httpsAgent = await utils.updateProxy(pmUserId, MARKETS.poshmark);
            } else {
              await utils.waitInMilliSec(2000);
            }
            retryCount ++;
            continue;
          } else {
            utils.writeLog('PM_' + username, message + JSON.stringify({ method: 'publishOnPoshmark' }));
            throw new Error(message);
          } 
        }

        /* commented using axios for Poshmark PUT request and used fetch in undici instead */
        // resp = await axiosH2.put(url, {}, { headers, httpsAgent });
        // if (resp.data.error) {
        //   utils.writeLog('PM_' + username, JSON.stringify(resp.data.error) + JSON.stringify({ method: 'publishOnPoshmark' }));
        //   if (resp.data.error.userMessage === 'We have detected that this item is suspicious. Please use our Single Listing Creation form to list this item.') {
        //     // Retry with user_certified=true
        //     url = hostUrl + '/vm-rest/posts/' + postId + '?user_certified=true&pm_version=' + process.env.POSHMARK_VERSION;
        //     resp = await axiosH2.post(url, { post: postData }, { headers: { ...headers, 'x-xsrf-token': xsrfToken }, httpsAgent });
        //     if (resp.data.error) {
        //       const message = resp.data.error.userMessage;
        //       utils.writeLog('PM_' + username, JSON.stringify(resp.data.error) + JSON.stringify({ method: 'publishOnPoshmark' }));
        //       throw new Error(message);
        //     }
        //     url = hostUrl + '/vm-rest/posts/' + postId + '/status/published?app_version=2.55&user_certified=true&pm_version=' + process.env.POSHMARK_VERSION;
        //     resp = await axiosH2.put(url, {}, { headers, httpsAgent });
        //     if (resp.data.error) {
        //       const message = resp.data.error.userMessage;
        //       utils.writeLog('PM_' + username, JSON.stringify(resp.data.error) + JSON.stringify({ method: 'publishOnPoshmark' }));
        //       throw new Error(message);
        //     }
        //   } else {
        //     const message = resp.data.error.userMessage;
        //     throw new Error(message);
        //   }
        // }
        
      }
    } catch(e) {
      if (e.response?.status === 403 || e.response?.status === 404 || e.response?.status === 407 || e.response?.status === 408 ||
          e.response?.status === 503 || e.response?.status === 562 || e.response?.status === 565 ||
          e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
        if (retryCount >= 5) {
          utils.writeLog('PM_' + username, utils.safeJsonStringify(e.response?.data ?? { message: e.message }) + JSON.stringify({ method: 'publishOnPoshmark' }));
          throw new Error(e.message);
        }
        if (retryCount % 2 === 1) {
          // Need to try again with another proxy
          httpsAgent = await utils.updateProxy(pmUserId, MARKETS.poshmark);
        } else {
          await utils.waitInMilliSec(2000);
        }
        retryCount ++;
      } else {
        console.log(e.response?.data ?? e, { method: 'publishOnPoshmark', pmUserId });
        utils.writeLog('PM_' + username, utils.safeJsonStringify(e.response?.data ?? { message: e.message }) + JSON.stringify({ method: 'publishOnPoshmark' }));
        throw new Error(e.message);
      }
    }
  }
}

// This function is used to remove active offers by updating size
exports.updatePoshmarkItem = async (pmUserId, listedId, area, isCustomSize = true, isNotforSale = false, isRaisePrice = false) => {
  const itemDetails = await this.getPoshmarkItemDetails(pmUserId, listedId);

  // do not update for multi-quantity item
  if (itemDetails.inventory.multi_item || itemDetails.inventory.size_quantity_revision > 1) {
    return;
  }

  let sql = 'SELECT username, cookie FROM poshmark_accounts WHERE pmUserId=?; '
  const [results] = await promisePool.query(sql, [pmUserId]);
  if (results?.length === 0) {
    throw new Error(Strings.pmAccountNotFound);
  }
  const { username, cookie } = results[0];

  let httpsAgent = await utils.getHttpsProxyAgent(pmUserId, MARKETS.poshmark);
  let retryCount = 0;
  while(true) {
    try {    
      let headers = {
        'accept': 'application/json',
        'accept-encoding': 'gzip, deflate, br',
        'accept-language': 'en-US,en;q=0.9',
        'content-type': 'application/json',
        cookie,
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/92.0.4515.159 Safari/537.36'
      }

      const custom_size_quantities = itemDetails.inventory.size_quantities.map((size, idx) => {
        let updatedSize = {...size};
        const customSizeId = `CustomeSize_${idx}`;
        updatedSize.size_id = customSizeId;
        updatedSize.size_obj = {
          id: customSizeId,
          display: customSizeId,
          display_with_size_set: customSizeId,
          size_system: size.size_system
        };
        updatedSize.size_set_tags = [];
        return updatedSize;
      })

      let postData = {
        catalog: itemDetails.catalog,
        colors: itemDetails.colors.map(c => c.name),
        price_amount: itemDetails.price_amount,
        original_price_amount: itemDetails.original_price_amount,
        title: itemDetails.title,
        description: itemDetails.description,
        cover_shot: {id: itemDetails.cover_shot?.id},
        pictures: itemDetails.pictures?.map(p => ({id: p.id})),
        videos: itemDetails.videos?.map(v => ({id: v.id})),
        seller_private_info: itemDetails.seller_private_info,
        style_tags: itemDetails.style_tags,
        seller_shipping_discount: itemDetails.seller_shipping_discount,
        inventory: itemDetails.inventory
      }
      if (itemDetails.brand) {
        postData = { ...postData, brand: itemDetails.brand};
      }
      if (itemDetails.condition) {
        postData = { ...postData, condition: itemDetails.condition};
      }

      if (isCustomSize) {
        postData.inventory.size_quantities = custom_size_quantities;
      }
      if (isNotforSale) {
        postData.inventory.status = "not_for_sale";
      }
      if (isRaisePrice) {
        postData.price_amount.val = "9999"; 
      }

      const hostUrl = this.getHostDomain(area);
      const xsrfToken = await this.getXSRFToken(pmUserId, cookie, area, listedId);
      let url = hostUrl + '/vm-rest/posts/' + listedId + '?pm_version=' + process.env.POSHMARK_VERSION;
      let resp = await axiosH2.post(url, { post: postData }, { headers: { ...headers, 'x-xsrf-token': xsrfToken }, httpsAgent });
      if (resp.data.error) {
        utils.writeLog('PM_' + username, JSON.stringify(resp.data.error) + JSON.stringify({ method: 'updatePoshmarkItem', listedId }));
        const message = resp.data.error.userMessage;
        throw new Error(message);
      }
      return {id: listedId};
    } catch(e) {
      if (e.response?.status === 403 || e.response?.status === 404 || e.response?.status === 407 || e.response?.status === 503 || e.response?.status === 562 || e.response?.status === 565 ||
          e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
        if (retryCount >= 5) {
          utils.writeLog('PM_' + username, utils.safeJsonStringify(e.response?.data ?? { message: e.message }) + JSON.stringify({ method: 'updatePoshmarkItem', listedId }));
          throw new Error(e.message);
        }
        if (retryCount % 2 === 1) {
          // Need to try again with another proxy
          httpsAgent = await utils.updateProxy(pmUserId, MARKETS.poshmark);
        } else {
          await utils.waitInMilliSec(2000);
        }
        retryCount ++;
      } else {
        console.log(e.response?.data ?? e.message, { method: 'updatePoshmarkItem', pmUserId });
        utils.writeLog('PM_' + username, utils.safeJsonStringify(e.response?.data ?? { message: e.message }) + JSON.stringify({ method: 'updatePoshmarkItem', listedId }));
        throw new Error(e.message);
      }
    }
  }
}


exports.publishOnPoshmark_api = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'pmUserId', 'inventoryId', 'xsrfToken', 'postId', 'postPayload', 'area']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  let { inventoryId, area, publishType } = req.body;
  if (!publishType){
    publishType = PUBLISHING_TYPE.add;
  } 
  const listingMarket = `${MARKETS.poshmark}_${area}`;
  try {
    const publishData = await this.publishOnPoshmark(req.body);
    if (publishType === PUBLISHING_TYPE.add){
      utils.updatePublishLog(inventoryId, listingMarket, null);
    }
    return res.json({ success: true, data: publishData });
  } catch (e) {
    if (publishType === PUBLISHING_TYPE.add){
      utils.updatePublishLog(inventoryId, null, { reason: e.message, market: listingMarket });
    }
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.delistOnPoshmark = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['inventoryId', 'area']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  try {
    const { inventoryId, area } = req.body;
    const strStatus = await this.delistItemOnPoshmark(inventoryId, area);
    return res.json({ success: true, data: {inventoryId, status: strStatus } });
  } catch(e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.delistItemOnPoshmark = (inventoryId, area, mode = 'delist', retryCount = 0) => {
  return new Promise((res, rej) => {
    let sql = 'SELECT inventory.listedMarkets, inventory.incompleteMarkets, inventory.delistFailedMarkets, inventory.delistScheduledMarkets, poshmark_accounts.pmUserId, poshmark_accounts.username, cookie, poshmarkDelistOption' 
    + ' FROM inventory LEFT JOIN poshmark_accounts ON (inventory.userId=poshmark_accounts.userId) LEFT JOIN user_settings ON (inventory.userId=user_settings.userId) WHERE inventory.id=? AND area=?;';
    sql += 'SELECT listedId FROM poshmark_inventory WHERE inventoryId=? AND area=?;'

    pool.query(sql, [inventoryId, area, inventoryId, area], async (err, results) => {
      if (err) {return rej(err);}
      if (results[0].length === 0 || results[1].length === 0){
        return rej(new Error(Strings.invItemNotFound));
      }
      let { username, pmUserId, cookie, listedMarkets, incompleteMarkets, delistFailedMarkets, delistScheduledMarkets, poshmarkDelistOption } = results[0][0];
      const { listedId } = results[1][0];
      const itemId = listedId;
      let arrListedMarkets = listedMarkets ? JSON.parse(listedMarkets) : [];
      let arrIncompleteMarkets = incompleteMarkets ? JSON.parse(incompleteMarkets) : [];
      let arrDelistFailedMarkets = delistFailedMarkets ? JSON.parse(delistFailedMarkets) : [];
      let arrDelistScheduledMarkets = delistScheduledMarkets ? JSON.parse(delistScheduledMarkets) : [];
      const delistMarket = `${MARKETS.poshmark}_${area}`
      arrListedMarkets = arrListedMarkets.filter(item=> item !== delistMarket);
      arrIncompleteMarkets.push(delistMarket);
      const strStatus = arrListedMarkets.length > 0 ? LISTING_STATUS.active : LISTING_STATUS.draft;
      if (!itemId) {
        sql = 'UPDATE inventory SET status=?, listedMarkets=?, incompleteMarkets=? WHERE id=?;';
        pool.query(sql, [strStatus, JSON.stringify(arrListedMarkets), JSON.stringify(arrIncompleteMarkets), inventoryId]);
        return res(strStatus);
      }

      let httpsAgent = await utils.getHttpsProxyAgent(pmUserId, MARKETS.poshmark);
      while(true) {
        try {
          const headers = {
            'accept': 'application/json',
            'accept-encoding': 'gzip, deflate, br',
            'accept-language': 'en-US,en;q=0.9',
            'cookie': cookie,
            'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/92.0.4515.159 Safari/537.36',
          }
          const hostUrl = this.getHostDomain(area);

          let url, resp;
          // if ( mode === 'delist' || poshmarkDelistOption === POSHMARK_DELIST_OPTION.deleteItem) {
            //update size to custom to remove active offers
            try {
              await this.updatePoshmarkItem(pmUserId, listedId, area, true, false, false);
            } catch(e){
              console.log("===== Failed to update size to Custom in delist:", {pmUserId, listedId, area, error: e.message});
            }
            
            // delete item from Poshmark
            url = hostUrl + '/vm-rest/posts/' + itemId + '?app_version=2.55&app_type=web&pm_version=' + process.env.POSHMARK_VERSION;
            resp = await axiosH2.delete(url, { headers, httpsAgent });
            const { error } = resp.data;
            if (error) {
              utils.writeLog('PM_' + username, JSON.stringify(error) + JSON.stringify({ method: 'delistItemOnPoshmark', poshmarkDelistOption, itemId }));
              // if (retryCount < 1 && error.errorType === 'DisabledAuthSessionError') {
              //   cookie = await this.reloginPoshmark(pmUserId);
              //   await utils.waitInMilliSec(2000);
              //   retryCount ++;
              //   continue;
              // } else {
                // if ((mode === 'sold')) {
                //   //// save to delistFailedFile for retry later
                //   //
                //   const delistFailedFile = utils.getPoshmarkDelistFailedFile();
                //   let data = [{ date: moment().tz('America/New_York').format('YYYY-MM-DD HH:mm:ss'), pmUserId, inventoryId, area, itemId, failedReason: error.userMessage ?? error.errorType }];
                //   if (await fs.exists(delistFailedFile)) {
                //     const oldData = await utils.readJsonFromFile(delistFailedFile, 'PM_' + username, 'delistItemOnPoshmark');
                //     data = [...data, ...oldData];
                //   }
                //   utils.writeJsonToFile(delistFailedFile, data, 'PM_' + username, 'delistItemOnPoshmark');
                //   //
                //   //////////////////////////////////////////////////
                // }
                return rej(new Error(error.userMessage ?? error.errorType));
              // }
            }
          // } else if (poshmarkDelistOption === POSHMARK_DELIST_OPTION.raisePrice){
          //   try {
          //     await this.updatePoshmarkItem(pmUserId, listedId, area, true, false, true);
          //   } catch(e){
          //     console.error("===== Raise price failed on Poshmark:", {pmUserId, listedId, error: e.message});
              
          //     //// save to delistFailedFile for retry later
          //     //
          //     const delistFailedFile = utils.getPoshmarkDelistFailedFile();
          //     let data = [{ date: moment().tz('America/New_York').format('YYYY-MM-DD HH:mm:ss'), pmUserId, inventoryId, area, itemId, failedReason: e.message }];
          //     if (await fs.exists(delistFailedFile)) {
          //       const oldData = await utils.readJsonFromFile(delistFailedFile, 'PM_' + username, 'delistItemOnPoshmark');
          //       data = [...data, ...oldData];
          //     }
          //     utils.writeJsonToFile(delistFailedFile, data, 'PM_' + username, 'delistItemOnPoshmark');
          //     //
          //     ////////////////////////////////////////////////

          //     return rej(e);
          //   }
          // } else if (poshmarkDelistOption === POSHMARK_DELIST_OPTION.notForSale){
          //   try {
          //     await this.updatePoshmarkItem(pmUserId, listedId, area, true, true, false);
          //   } catch(e){
          //     console.error("===== Mark as Not for sale failed on Poshmark:", {pmUserId, listedId, error: e.message});

          //     //// save to delistFailedFile for retry later
          //     //
          //     const delistFailedFile = utils.getPoshmarkDelistFailedFile();
          //     let data = [{ date: moment().tz('America/New_York').format('YYYY-MM-DD HH:mm:ss'), pmUserId, inventoryId, area, itemId, failedReason: e.message }];
          //     if (await fs.exists(delistFailedFile)) {
          //       const oldData = await utils.readJsonFromFile(delistFailedFile, 'PM_' + username, 'delistItemOnPoshmark');
          //       data = [...data, ...oldData];
          //     }
          //     utils.writeJsonToFile(delistFailedFile, data, 'PM_' + username, 'delistItemOnPoshmark');
          //     //
          //     ///////////////////////////////////////////////

          //     return rej(e);
          //   }
          // } else {
          //   return rej("Please select delist option");
          // }

          utils.writeLog('PM_' + username, 'Delist Item on Poshmark: ' + JSON.stringify({ itemId, poshmarkDelistOption }));

          sql = 'UPDATE poshmark_inventory SET listedId=NULL, existing=0, delistStatus=?, delistOption=? WHERE inventoryId=? AND area=?';
          pool.query(sql, [`delisted: ${listedId}`, poshmarkDelistOption, inventoryId, area]);

          if (mode === 'delist'){
            sql = 'UPDATE inventory SET status=?, listedMarkets=?, incompleteMarkets=? WHERE id=?;';
            pool.query(sql, [strStatus, JSON.stringify(arrListedMarkets), JSON.stringify(arrIncompleteMarkets), inventoryId]);
          } else {
            arrDelistFailedMarkets = arrDelistFailedMarkets.filter(item=> item !== delistMarket);
            arrDelistScheduledMarkets = arrDelistScheduledMarkets.filter(item=> item !== delistMarket);
            sql = 'UPDATE inventory SET delistFailedMarkets=?, delistScheduledMarkets=? WHERE id=?;';
            pool.query(sql, [JSON.stringify(arrDelistFailedMarkets), JSON.stringify(arrDelistScheduledMarkets), inventoryId]);
          }
          
          return res(strStatus);
        } catch(e) {
          if (e.response?.status === 403 || e.response?.status === 404 || e.response?.status === 407 || e.response?.status === 503 || e.response?.status === 562 || e.response?.status === 565 ||
              e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
            if (retryCount >= 5) {
              if ((mode === 'sold') && (e.message !== 'NotFoundError')) {
                const delistFailedFile = utils.getPoshmarkDelistFailedFile();
                let data = [{ date: moment().tz('America/New_York').format('YYYY-MM-DD HH:mm:ss'), pmUserId, inventoryId, area, itemId, failedReason: e.message }];
                if (await fs.exists(delistFailedFile)) {
                  const oldData = await utils.readJsonFromFile(delistFailedFile, 'PM_' + username, 'delistItemOnPoshmark');
                  data = [...data, ...oldData];
                }
                await utils.writeJsonToFile(delistFailedFile, data, 'PM_' + username, 'delistItemOnPoshmark');
              }
              utils.writeLog('PM_' + username, utils.safeJsonStringify(e.response?.data ?? { message: e.message }) + JSON.stringify({ method: 'delistItemOnPoshmark', itemId, poshmarkDelistOption }));
              return rej(new Error(e.message));
            }
            if (retryCount % 2 === 1) {
              // Need to try again with another proxy
              httpsAgent = await utils.updateProxy(pmUserId, MARKETS.poshmark);
            } else {
              await utils.waitInMilliSec(2000);
            }
            retryCount ++;
          } else {
            if ((mode === 'sold') && (e.message !== 'NotFoundError')) {
              const delistFailedFile = utils.getPoshmarkDelistFailedFile();
              let data = [{ date: moment().tz('America/New_York').format('YYYY-MM-DD HH:mm:ss'), pmUserId, inventoryId, area, itemId, failedReason: e.message }];
              if (await fs.exists(delistFailedFile)) {
                const oldData = await utils.readJsonFromFile(delistFailedFile, 'PM_' + username, 'delistItemOnPoshmark');
                data = [...data, ...oldData];
              }
              await utils.writeJsonToFile(delistFailedFile, data, 'PM_' + username, 'delistItemOnPoshmark');
            }
            return rej(new Error(e.message));
          }
        }
      }
    });
  })
}

exports.uploadMediaOnPoshmark = async (inventoryId, pmUserId, username, postId, s3Key, xsrfToken, cookie, area) => {
  const fileName = _.last(_.split(s3Key, '/'));
  const fileExt = _.last(fileName.split('.'));
  const isVideoFile = VIDEO_EXTENSIONS.includes(_.toLower(fileExt));
  const isImageFile = IMAGE_EXTENSIONS.includes(_.toLower(fileExt));
  if (!isVideoFile && !isImageFile) {
    throw new Error(Strings.errUnkownMedia);
  }
  const invenDirPath = 'public/assets/inventory/' + inventoryId;
  let filePath = invenDirPath + '/' + fileName;
  if (isImageFile) {
    await utils.resizeImage(filePath, 1024);
    filePath = filePath.slice(0, filePath.lastIndexOf('.')) + "_square.jpg";
  }
  let httpsAgent = await utils.getHttpsProxyAgent(pmUserId, MARKETS.poshmark);
  try {
    const hostUrl = this.getHostDomain(area);
    if (isImageFile) {
      const url = hostUrl + '/api/posts/' + postId + '/media/scratch?app_type=web';
      let formData = new FormData();
      formData.append('file', fs.createReadStream(filePath));
      const headers = {
        'accept': 'application/json',
        'accept-encoding': 'gzip, deflate, br',
        'accept-languag': 'en-US,en;q=0.9',
        'x-xsrf-token': xsrfToken,
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
        'content-type': `multipart/form-data`,
        cookie,
        ...formData.getHeaders()
      }
      const resp = await axiosH2.post(url, formData, { headers, httpsAgent, maxContentLength: Infinity, maxBodyLength: Infinity, timeout: 60000 });
      return resp.data;
    } else if (isVideoFile) {
      let url = hostUrl + '/vm-rest/posts/' + postId + '/videos?pm_version=' + process.env.POSHMARK_VERSION;
      let headers = {
        'accept': 'application/json',
        'accept-encoding': 'gzip, deflate, br',
        'accept-languag': 'en-US,en;q=0.9',
        'x-xsrf-token': xsrfToken,
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
        cookie,
        'content-type': 'application/json'
      }
      
      let resp = await axiosH2.post(url, {}, { headers, httpsAgent, timeout: 60000 });
      if (resp.data.error) {
        throw new Error(resp.data.error.userMessage)
      }
      const videoId = resp.data.data.id;
      url = hostUrl + '/api/posts/' + postId + '/videos/' + videoId + '/media?app_type=web';
      let formData = new FormData();
      formData.append('file', fs.createReadStream(filePath));
      // formData.append('file', fs.readFileSync(filePath));

      resp = await axiosH2.post(url, formData, { 
        headers: { 
          ...headers, 
          'content-type': 'multipart/form-data', 
          ...formData.getHeaders() 
        }, 
        httpsAgent 
      });

      if (resp.data.error) {
        throw new Error(resp.data.error.userMessage)
      }
      url = hostUrl + '/vm-rest/posts/' + postId + '/videos/' + videoId + '?pm_version=' + process.env.PM_VERSION;
      const params = {
        input: {
          status: 'submitted'
        }
      }

      resp = await axiosH2.post(url, params, { headers, httpsAgent });
      if (resp.data.error) {
        throw new Error(resp.data.error.userMessage)
      }
      return videoId;
    }
  } catch(e) {
    utils.writeLog('PM_' + username, JSON.stringify({ 
      fileName,
      status: e.response?.status, 
      code: e.code, 
      data: e.response?.data ?? e.message, 
      proxy: httpsAgent.proxy
    }))
    throw e;
  }
}

exports.getPoshmarkSaledItems = (pmUserId, retryCount = 0) => {
  return new Promise((res) => {
    let sql = 'SELECT username, cookie, area FROM poshmark_accounts WHERE pmUserId=?';
    pool.query(sql, [pmUserId], async (err, results) => {
      if (err) throw err;
      if (results.length === 0) {
        res([]);
        return;
      }
      let { username, cookie, area } = results[0];
      let httpsAgent = await utils.getHttpsProxyAgent(pmUserId, MARKETS.poshmark);
      while(true) {
        if (retryCount > 5) {
          utils.writeLog('PM_' + username, 'Poshmark Saled Items: ' + "Failed due to retry over 5");
          return res([]);
        }
        try {
          const headers = {
            'accept': 'application/json',
            'accept-encoding': 'gzip, deflate, br',
            'accept-language': 'en-US,en;q=0.9',
            'cookie': cookie,
            'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/95.0.4638.69 Safari/537.36'
          }
          const boughtStartDate = moment().subtract(1, 'days').hour(0).minute(0).second(0).format();
          const boughtEndDate = moment().hour(0).minute(0).second(0).format();
          const params = {
            request: JSON.stringify({
              filters: {
                bought_date: {
                  start: boughtStartDate,
                  end: boughtEndDate
                }
              }
            }),
            pm_version: process.env.POSHMARK_VERSION
          }
          const hostUrl = this.getHostDomain(area);
          const url = hostUrl + '/vm-rest/users/' + pmUserId + '/orders/sales';
          let resp, data = [], bContinue = false;
          do {
            resp = await axiosH2.get(url, { params, headers, httpsAgent, maxContentLength: Infinity, maxBodyLength: Infinity });
            const { data:sales, error, meta } = resp.data;

            if (error) {
              console.log(error, { method: 'getPoshmarkSaledItems', pmUserId });
              // if ((error.errorType === 'DisabledAuthSessionError' || error.errorType === 'platform_unhandled_error') && (retryCount < 1)) {
              //   try {
              //     cookie = await this.reloginPoshmark(pmUserId);
              //     await utils.waitInMilliSec(2000);
              //     retryCount ++;
              //     continue;
              //   } catch (e) {
              //     utils.writeLog('PM_' + username, JSON.stringify(error));
              //     return res([]);
              //   }
              // } else {
              if ((error.errorType === 'DisabledAuthSessionError' || error.errorType === 'platform_unhandled_error')) {
                sql = 'UPDATE poshmark_accounts SET expiredAt=?, isExpired=?, expiredReason=? WHERE pmUserId=?';
                pool.query(sql, [Math.floor(Date.now() / 1000), true, error.errorType, pmUserId]);
              }
              utils.writeLog('PM_' + username, JSON.stringify(error));
              return res([]);
            }

            data = [...data, ...sales.sales_summary];
            const {count, next_max_id} = meta; // count is 25 by default
            params.max_id = next_max_id;
            bContinue = !!next_max_id;
          } while (bContinue)
          if (data?.length > 0) {
            const saleIdPromises = _.map(_.filter(data, (item) => item.state !== "cancelled"), d => {
              return new Promise(async (res) => {
                if (d.is_bundle) {
                  const productIds = await this.getProductIdsFromSaledBundle(d.id, area, cookie, pmUserId);
                  utils.writeLog('PM_' + username, 'Poshmark Saled Bundle: ' + JSON.stringify({ title: d.title, productIds }));
                  res(productIds);
                } else {
                  const picUrlItems = d.picture_url.split('/');
                  res({productId: picUrlItems[picUrlItems.length - 2], soldPrice: d.total_price_amount.val});
                }
              })
            });
            let saledIds = await Promise.all(saleIdPromises);
            saledIds = _.flatten(saledIds);
            utils.writeLog('PM_' + username, 'Poshmark Saled Items: ' + JSON.stringify(saledIds));
            return res(saledIds);
          } else {
            utils.writeLog('PM_' + username, 'Poshmark Saled Items: []');
            return res([]);
          }
        } catch(e) {
          if (e.response?.status === 403 || e.response?.status === 404 || e.response?.status === 407 || e.response?.status === 503 || e.response?.status === 562 || e.response?.status === 565
            || e.code === 'ERR_BAD_RESPONSE' || e.code === 'ERR_BAD_REQUEST' || e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
            if (retryCount >= 5) {
              console.log(e.response?.data ?? e, { method: 'getPoshmarkSaledItems', username });
              utils.writeLog('PM_' + username, utils.safeJsonStringify(e.response?.data ?? { message: e.message }) + JSON.stringify({ method: 'getPoshmarkSaledItems' }));
              return res([]);
            }
            if (retryCount % 2 === 1) {
              // Need to try again with another proxy
              httpsAgent = await utils.updateProxy(pmUserId, MARKETS.poshmark);
            } 
            await utils.waitInMilliSec(2000);
            retryCount ++;
          } else {
            console.log(e, { method: 'getPoshmarkSaledItems', pmUserId });
            utils.writeLog('PM_' + username, utils.safeJsonStringify(e.response?.data ?? { message: e.message }) + JSON.stringify({ method: 'getPoshmarkSaledItems' }));
            return res([]);
          }
        }
      }
    });
  })
}

exports.getProductIdsFromSaledBundle = async (saleId, area, cookie, pmUserId) => {
  let httpsAgent = await utils.getHttpsProxyAgent(pmUserId, MARKETS.poshmark);
  let bundleId;
  let retryCount = 0;
  while(true) {
    try {
      // Fetch bundle Id from sale
      const hostUrl = this.getHostDomain(area);
      let url = hostUrl + "/order/sales/" + saleId;
      const headers = {
        'accept': 'application/json',
        'accept-encoding': 'gzip, deflate, br',
        'accept-language': 'en-US,en;q=0.9',
        'cookie': cookie,
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/95.0.4638.69 Safari/537.36'
      };
      if (!bundleId) {
        const resp = await axiosH2.get(url, { headers, httpsAgent });
        const html = resp.data;
        const index = html.search('\"bundle_id\":');
        let crop = html.substring(index, index + 50);
        crop = crop.substring(0, crop.search('\",'));
        crop = crop.replace('\"bundle_id\":', '');
        bundleId = _.trim(_.replace(crop, /"/g, ''));
      }

      // Fetch product ids from bundle
      url = hostUrl + "/vm-rest/bundles/" + bundleId;
      const params = {
        app_version: process.env.POSHMARK_APP_VERSION,
        pm_version: process.env.POSHMARK_VERSION
      }
      const resp = await axiosH2.get(url, { headers, params, httpsAgent });
      const productIdsAndPrices = resp.data?.data?.posts?.map(p => {return {productId: `${p.id}`, soldPrice: p.price_amount?.val}});
      return productIdsAndPrices;
    } catch (e) {
      if (e.response?.status === 403 || e.response?.status === 404 || e.response?.status === 407 || e.response?.status === 502 || e.response?.status === 503 || e.response?.status === 562 || e.response?.status === 565 ||
        e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
        if (retryCount >= 5) {
          console.log(e.response?.data ?? e, { method: 'getProductIdsFromSaledBundle', saleId, area });
          return [];
        }
        if (retryCount % 2 === 1) {
          // Need to try again with another proxy
          httpsAgent = await utils.updateProxy(pmUserId, MARKETS.poshmark);
        } else {
          await utils.waitInMilliSec(2000);
        }
        retryCount ++;
      } else {
        console.log(e, { method: 'getProductIdsFromSaledBundle', pmUserId });
        return [];
      }
    }
  }
}

exports.getHostDomain = (area) => {
  if (area === 'ca') {
    return 'https://poshmark.ca';
  } else if (area === 'gb') {
    return 'https://poshmark.co.uk';
  }
  return 'https://poshmark.com';
}

exports.getCurrencyCode = (area) => {
  if (area === 'ca') {
    return 'CAD';
  } else if (area === 'gb') {
    return 'GBP';
  }
  return 'USD';
}

exports.getSoldItem = (inventoryId, area) => {
  return new Promise((res, rej) => {
    let sql = 'SELECT pi.data, pi.listedId, pa.pmUserId from poshmark_inventory pi LEFT JOIN poshmark_accounts pa ON (pi.userId=pa.userId) WHERE pi.inventoryId = ? AND pi.area = ? AND pa.area = ?';
    pool.query(sql, [inventoryId, area, area], async (err, results) => {
      if (err) throw err;
      if (results.length === 0) return res(null);
      let { listedId, pmUserId } = results[0];
      try {
        const itemDetails = await this.getPoshmarkItemDetails(pmUserId, listedId);
        return res(itemDetails);
      } catch(e) {
        let { data } = results[0];
        const objData = data ? JSON.parse(data) : null;
        if (!objData) 
          return res(null);
        else
          return res(objData);
      }
    });
  })
}

exports.isInvalidListingId = async (itemId, area, userId, inventoryId, retryCount = 0) => {
  let httpsAgent = await utils.getRandomProxyAgent(area);
  let sql = 'SELECT cookie FROM poshmark_accounts WHERE userId=? AND area=?';
  const [results] = await promisePool.query(sql, [userId, area]);
  if (results.length === 0) {
    return { isInvalid: false }
  }
  let { cookie } = results[0];
  const headers = {
    'accept': 'application/json',
    'accept-language': 'en-US,en;q=0.9',
    'accept-encoding': 'gzip, deflate, br',
    cookie,
    'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/107.0.0.0 Safari/537.36'
  }
  const params = {
    app_version: process.env.POSHMARK_APP_VERSION,
    pm_version: process.env.POSHMARK_VERSION
  }
  while (true) {
    try {
      const hostUrl = this.getHostDomain(area);
      const url = hostUrl + '/vm-rest/posts/' + itemId;    
      const resp = await axiosH2.get(url, { params, headers, httpsAgent });
      const { error, data } = resp.data;
      // console.log("====== poshmark validation check:", {itemId, title: data?.title, likeCount: data?.like_count, error });
      if (data && data.like_count !== null && data.like_count !== undefined) {
        const likeCount = parseInt(data.like_count);
        const sql = 'UPDATE poshmark_inventory SET likeCount=? WHERE listedId=?'
        pool.query(sql, [likeCount, itemId], (err) => {
          if (err) throw err;
        })
      }
      const isInvalidByError = error?.errorType === 'NotFoundError' || error?.errorType === 'PostRemovedError';
      const isInvalid = isInvalidByError;

      let status = null;
      if (isInvalidByError) {
        status = error?.errorType;
      } else if (data?.inventory?.status === 'sold_out') {
        status = 'SoldOut';
      }
      
      if (status === 'SoldOut' && inventoryId != null) {
        try {
          const soldPrice = data?.price != null ? Number(data.price) : (data?.price_amount?.val != null && data.price_amount.val !== '' ? Number(data.price_amount.val) : undefined);
          const restAPIs = require('../rest_apis');
          const soldPriceStr = soldPrice != null ? String(soldPrice) : '';
          await restAPIs.markAsSold(inventoryId, `${MARKETS.poshmark}_${area}`, soldPriceStr, itemId);
          await utils.writeLog('__PM_InvalidItems_markassold', JSON.stringify({ userId, inventoryId, listedId: itemId }), 'date');
          return { isInvalid: false, itemId, market: MARKETS.poshmark, status };
        } catch (e) {}
      }
      return { isInvalid, itemId, market: MARKETS.poshmark, status };
    } catch (e) {
      if (e.response?.status === 403 || e.response?.status === 404 || e.response?.status === 407 || e.response?.status === 503 || e.response?.status === 562 || e.response?.status === 565 ||
        e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
        if (retryCount >= 5) {
          return { isInvalid: false }
        }
        if (retryCount % 2 === 1) {
          // Need to try again with another proxy
          httpsAgent = await utils.getRandomProxyAgent(area);
        } else {
          await utils.waitInMilliSec(2000);
        }
        retryCount ++;
      } else {
        return { isInvalid: false }
      }
    }
  }
}

exports.getValidPoshmarkItemLink = async (req, res) => {
  try {
    const validateResp = await utils.validateRequestBody(req.query, ['itemURL']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { itemURL } = req.query;
    const headers = {
      'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
      'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/107.0.0.0 Safari/537.36',
    }
    await axios.get(itemURL, { maxRedirects: 2, headers });
    return res.json({ success: true });
  } catch (e) {
    const redirectUrl = e.request['_currentUrl'] || e.request?.res?.responseUrl;
    console.error("===== Poshmark item redirectUrl:", redirectUrl);
    if (redirectUrl) {
      return res.json({ success: true, data: { url: redirectUrl.split("?")[0] } });  
    }
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.updatePoshmarkCategories = async (area) => {
  const POSH_CATALOGS = await fs.readJSON(`poshmark_apis/poshmark-catalog-${area}.json`);
  const { departments } = POSH_CATALOGS.catalog;
  const categoryObjs = departments?.map(department => {
    const { categories } = department;
    let categoryObj = {
      "department": department.display
    }
    categoryObj["categories"] = categories?.map(category => {
      const { category_features } = category;
      return {
        "category": category.display,
        subcategories: category_features?.map(feature => feature.display)
      }
    })
    return categoryObj
  })
  await fs.writeJSON(`gemini_apis/poshmark-catalog-${area}.json`, categoryObjs);
  console.log("Done");
}

const exportPoshInfo = async (pmUserId, clId) => {

  let account

  const allPauseAccount = await utils.getAllPausedAccounts(clId, MARKETS.poshmark)
  let pausedAccount = allPauseAccount.find(account => account?.pmUserId === pmUserId)

  if (pausedAccount) {
    console.log("===== exportPoshInfo from paused account:", { pmUserId, clId });
    account = pausedAccount
  } else {
    //userId, pmUserId, pmUsername, pmPass, pmFullname, pmPicture, pmEmail, pmCookie, area, selected
    let sql = `SELECT fullname, username, password, userImg, email, cookie, area FROM poshmark_accounts WHERE pmUserId = ?;`;
    const [results] = await promisePool.query(sql, [pmUserId]);
    if (results.length === 0) {
      console.log("===== exportPoshInfo account not found:", { pmUserId, clId });
      throw new Error(Strings.accountNotFound);
    }
    account = results[0];
  }
  
  let { password, fullname, username, userImg, email, cookie, area } = account;
  const cryptr = new Cryptr(process.env.PWD_SECRET_KEY);
  password = cryptr.decrypt(password);
  const data = {
    pmUserId, pmUsername: username, pmPass: password, pmFullname: fullname, pmPicture: userImg, pmEmail: email,
    pmCookie: cookie, area: area
  }
  const encryptData = cryptr.encrypt(JSON.stringify(data));
  return encryptData
}

exports.getExportPoshInfo = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['pmUserId', 'clId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  let { pmUserId, clId } = req.query;
  clId = Number(clId);
  try {
    const encryptData = await exportPoshInfo(pmUserId, clId);
    return res.json({ success: true, data: encryptData });
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

const validateImportUserId = async (userId, pmUserId, area) => {
  console.log("===== validateImportUserId:", { userId, pmUserId, area });
  //check the poshmark_accounts table and see if the userId already has the area account
  let sql = `SELECT id FROM poshmark_accounts WHERE userId = ? AND area = ?;`;
  const [results] = await promisePool.query(sql, [userId, area]);
  if (results.length > 0) {
    throw new Error('You are not allowed to import multiple Poshmark accounts for the same area.');
  }
  //check the poshmark_accounts table and see if the pmUserId already exists
  sql = `SELECT id FROM poshmark_accounts WHERE pmUserId = ?;`;
  const [results2] = await promisePool.query(sql, [pmUserId]);
  if (results2.length > 0) {
    throw new Error('This Poshmark account is already imported by another user.');
  }

  return true;
}

exports.importPoshmarkAccountFromPSK = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['pmUserId', 'pskServerUrl', 'userId', 'pskId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  try {
    let { pmUserId, pskServerUrl, userId, pskId } = req.body;
    const allPauseAccount = await utils.getAllPausedAccounts(userId)
    let pausedAccount = allPauseAccount.find(account => account?.pmUserId === pmUserId)

    let poshAccountData

    const cryptr = new Cryptr(process.env.PWD_SECRET_KEY);

    if (pausedAccount) {
      poshAccountData = pausedAccount
    } else {
      userId = Number(userId);
      pskServerUrl = pskServerUrl + 'getExportPoshInfo'
      const response = await axios.get(pskServerUrl, {
        params: {
          pmUserId, pskId
        }
      });
      const { data } = response.data;
      const decryptedData = cryptr.decrypt(data);
      poshAccountData = JSON.parse(decryptedData);
      const { password } = poshAccountData;
      poshAccountData.password = cryptr.encrypt(password)
    }

    const { fullname, username, email, password, pmExtUid, gender, area, userImg, cookie } = poshAccountData;

    await validateImportUserId(userId, pmUserId, area);

    let sql = `INSERT INTO poshmark_accounts (userId, pmUserId, username, password, pmExtUid, fullname, gender, email, userImg, cookie, area, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW());`;
    await promisePool.query(sql, [userId, pmUserId, username, password, pmExtUid, fullname, gender, email, userImg, cookie, area]);
    sql = `SELECT id, pmUserId FROM observers WHERE userId=?`
    const [observerResults] = await promisePool.query(sql, [userId]);
    
    sql = utils.getObserverQueryFromMarketId(observerResults?.[0]?.id, userId, observerResults?.[0]?.pmUserId, pmUserId, area, "pmUserId", "pmObservedAt");

    pool.query(sql, [], (err, result) => {
      if (err) throw err;
    });

    const returnData = {
      fullname, username, email, pmUserId, pmExtUid, area, gender, userImg, roles: null
    }

    await utils.deletePausedAccount({...poshAccountData, userId: userId}, MARKETS.poshmark)

    return res.json({ success: true, data: returnData });
  } catch (error) {
    let message = error.message;
    if (error.response?.data?.message) {
      message = error.response.data.message;
    }
    console.error("===== importPoshmarkAccountFromPSK error:", message);
    return res.status(400).json({ success: false, message } );
  }
}