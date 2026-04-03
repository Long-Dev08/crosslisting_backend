"use strict"
const axios = require('axios');
const Cryptr = require('cryptr');
const utils = require('../utils');
const { pool, promisePool } = require('../db_connection');
const fs = require('fs-extra');
const _ = require('lodash');
const { LISTING_STATUS, MARKETS, UPLOAD_ASSETS_LIMIT, IMAGE_EXTENSIONS, PUBLISHING_TYPE, VIDEO_EXTENSIONS, PROXY_SERVICES, FUTURE_RELISTING_IN_DAYS, RELISTING_ALLOWED_PLANS } = require('../consts');
const {Strings} = require('../strings');
const https = require('https');
const uuid = require('uuid');
const Bluebird = require('bluebird');
const moment = require('moment-timezone');
const puppeteer = require("puppeteer-extra");
const StealthPlugin = require("puppeteer-extra-plugin-stealth");
const ffmpeg = require('fluent-ffmpeg');
const path = require('path');
const { LRUCache } = require('lru-cache');

puppeteer.use(StealthPlugin());

axios.defaults.withCredentials = true;

const USER_AGENT = 'Depop Android X 2.372 rv:17172335 (GM1910 - 9; * en_US)';
const CLIENT_ID = '48e3b704d9d8e8feb999';

// Cache to throttle updateDepopDailyStats calls per user (5 min cooldown)
const depopStatsUpdateCache = new LRUCache({ max: 10000, ttl: 5 * 60 * 1000 });

const createHttpsAgent = () => {
  return new https.Agent({
    keepAlive: true,
    minVersion: 'TLSv1.2',
    // ciphers: 'TLS_AES_128_GCM_SHA256',
    rejectUnauthorized: false, 
  })
}

const extractCookiesFromResponse = (response) => {
  if (!response || !response.headers) {
    return '';
  }
  
  const setCookieHeader = response.headers['set-cookie'] || response.headers['Set-Cookie'];
  
  if (!setCookieHeader) {
    return '';
  }
  const cookies = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];

  const cookieStrings = cookies.map(cookie => {
    const nameValue = cookie.split(';')[0].trim();
    return nameValue;
  }).filter(Boolean);
  
  return cookieStrings.join('; ');
}

const fetchDepopProfilePhoto = async (username) => {
  try {
    if (!username) {
      return null;
    }
    
    const profileUrl = `https://www.depop.com/${username}/`;
    const response = await axios.get(profileUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 14_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/14.0 Mobile/15E148 Safari/604.1',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
      timeout: 10000,
    });
    
    const htmlContent = response.data;
    
    if (htmlContent.includes('data-testid="avatar_initials"')) {
      return null;
    }
    
    let imgMatch = htmlContent.match(/<div[^>]*data-testid=["']avatar["'][^>]*>[\s\S]*?<img[^>]*src=["'](https:\/\/media-photos\.depop\.com\/[^"']+)["'][^>]*>/i);
    if (imgMatch && imgMatch[1]) {
      return imgMatch[1];
    }
    
    imgMatch = htmlContent.match(/<img[^>]*src=["'](https:\/\/media-photos\.depop\.com\/[^"']+)["'][^>]*>/i);
    if (imgMatch && imgMatch[1]) {
      return imgMatch[1];
    }
    
    const urlMatch = htmlContent.match(/https:\/\/media-photos\.depop\.com\/[^"'\s<>]+/);
    if (urlMatch && urlMatch[0]) {
      return urlMatch[0];
    }
    
    return null;
  } catch (error) {
    console.error("[Depop] fetchDepopProfilePhoto: Error:", error?.message);
    return null;
  }
}

// Helper function to refresh Depop cookies
const refreshDepopCookies = async (dpUserId, token, sessionId, deviceId, proxy, userId) => {
  try {
    const proxyObj = proxy ? utils.convertProxyUriToObj(proxy) : null;
    const httpsAgent = createHttpsAgent();
    const headers = {
      'Accept': '*/*',
      'Authorization': `Bearer ${token}`,
      'Depop-Session-Id': sessionId,
      'Depop-UserId': dpUserId.toString(),
      'x-depop-device-id': deviceId,
      'User-Agent': USER_AGENT
    };
    const url = 'https://api.depop.com/api/v1/users/me/';
    const resp = await axios.get(url, { 
      headers, 
      proxy: proxyObj, 
      httpsAgent 
    });
    
    const newCookie = extractCookiesFromResponse(resp);
    
    if (newCookie && newCookie.trim() !== '') {
      // Update database with new cookies
      const sql = 'UPDATE depop_accounts SET cookie=? WHERE dpUserId=?';
      await promisePool.query(sql, [newCookie, dpUserId]);
      return newCookie;
    } else {
      return null;
    }
  } catch (e) {
    // Check if this is an auth error (expired token/cookies)
    if (e.response?.status === 401 || e.response?.status === 404 || e.message === 'Not Found') {
      // Mark account as expired
      const sql_update = 'UPDATE depop_accounts SET isExpired=1, expiredAt=?, expiredReason=? WHERE dpUserId=?';
      const expiredReason = 'Cookies expired - please relink your account';
      pool.query(sql_update, [Math.floor(Date.now() / 1000), expiredReason, dpUserId]);
      
      // Send FCM notification to user
      if (userId) {
        try {
          const title = Strings.dpRelinkAccountRequired;
          const body = Strings.dpAccountExpired;
          utils.sendFCM(userId, title, body, "depop_expired", true);
        } catch (fcmErr) {
          console.error("===== Failed to send FCM for depop expired:", fcmErr, { userId, dpUserId });
        }
      }
    }
    return null;
  }
}

const axiosWithPuppeteer = async (dpUserId, { url, headers = {}, method = "GET", data = null, params = null }) => {
  const urlObj = new URL(url);
  if (params) {
    urlObj.search = new URLSearchParams(params).toString();
  }
  const fullUrl = urlObj.toString();
  let retryCount = 0;

  if (headers['Depop-UserId']) {
    headers['Depop-UserId'] = headers['Depop-UserId'].toString();
  }

  let proxyObj = await utils.getHttpsProxyAgent(dpUserId, MARKETS.depop);
  let browser, page;
  const cleanup = async () => {
    if (page) {
      await page.close().catch(() => {});
      page = null;
    }
    if (browser) {
      await browser.close().catch(() => {});
      browser = null;
    }
  };

  const handleExit = async () => {
    await cleanup();
    process.exit(0);
  };

  // Register process handlers only once
  process.on('exit', cleanup);
  process.on('SIGINT', handleExit);
  process.on('SIGTERM', handleExit);
  
  try {
    while (true) {
      browser = await puppeteer.launch({
        headless: 'new',
        ignoreHTTPSErrors: true,
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
        protocolTimeout: 60000,
        args: [
          "--no-sandbox",
          "--disable-setuid-sandbox",
          "--disable-gpu",
          "--disable-dev-shm-usage",
          "--use-fake-ui-for-media-stream",
          "--window-size=800,600",
          "--disable-cache",
          "--disable-default-apps",
          "--no-first-run",
          "--disable-extensions",
          '--disable-notifications',
          '--disable-popup-blocking',
          '--disable-web-security',
          '--disable-accelerated-2d-canvas',
          proxyObj ? `--proxy-server=${proxyObj.protocol}://${proxyObj.host}:${proxyObj.port}` : "",
        ],
      });

      try {
        const pages = await browser.pages();
        for (let i = 1; i < pages.length; i++) {
          await pages[i].close();
        }
        page = (await browser.pages())[0];
        if (proxyObj) {
          await page.authenticate(proxyObj.auth);
          const originalNewPage = browser.newPage.bind(browser);
          browser.newPage = async () => {
            const page = await originalNewPage();
            await page.authenticate(proxyObj.auth);
            return page;
          };
        }

        if (headers.cookie) {
          delete headers.cookie;
        }

        const isGet = method.toLowerCase() === "get";

        await page.setExtraHTTPHeaders(headers);
        await page.goto(isGet ? fullUrl : 'https://api.depop.com/api/v2/receipts/?limit=10&role=seller&status=', { waitUntil: "networkidle2" });
        const funcGet = () => {
          const htmlString = document.documentElement.innerHTML;
          const parser = new DOMParser();
          const doc = parser.parseFromString(htmlString, "text/html");
          return doc.body.innerText;
        }
        const funcPost = async ({ fullUrl, method, headers, data }) => {
          const fetchParams = {
            method,
            headers,
          }
          if (data) {
            fetchParams.body = JSON.stringify(data);
          }
          const response = await fetch(fullUrl, fetchParams);
          return await response.text();
        }
        const pureText = await page.evaluate(isGet ? funcGet : funcPost, { fullUrl, method, headers, data });
        const cookies = await page.cookies();
        await cleanup();

        const cookieString = cookies.map(cookie => `${cookie.name}=${cookie.value}`).join('; ');
        if (cookieString) {
          const sql = 'UPDATE depop_accounts SET cookie=? WHERE dpUserId=?'
          await promisePool.query(sql, [cookieString, dpUserId]);
          headers.cookie = cookieString;
        }

        try {
          return JSON.parse(pureText);
        } catch {
          return pureText;
        }
      } catch (e) {
        await cleanup();
        if (retryCount < 3) {
          if (e.message && e.message.indexOf("net::ERR_TUNNEL_CONNECTION_FAILED") >= 0) {
            proxyObj = await utils.updateProxy(dpUserId, MARKETS.depop);
            retryCount++;
            continue;
          }
        }
        throw e;
      }
    }
  } finally {
    process.off('exit', cleanup);
    process.off('SIGINT', handleExit);
    process.off('SIGTERM', handleExit);
  }
}

const axiosWithProxy = async (dpUserId, options, userId = null) => {
  if (options.headers) {
    options.headers = {
      ...options.headers,
      'x-source-partner': 'sidekicktools'
    }
  }
  if(userId) {
    try {
      return await utils.axiosFromFrontend(options, userId);
    } catch(e) {
      if ((e.status || e.code) && e.code !== "ERR_NETWORK" && (e.code !== "ERR_BAD_REQUEST" || e.status === 401)) {
        console.error("===== Failed to axios from frontend options:", JSON.stringify(options));
        console.error("===== Failed to axios from frontend:", e);
        
        // Check for auth errors
        const errorMessage = typeof e.message === 'string' ? e.message : String(e.message || '');
        const isDpAuthError = 
              errorMessage === Strings.dpAccountExpired || 
              e.status === 401 ||
              e.response?.status === 401 ||
              e.response?.data?.code === 401 ||
              e.response?.data?.error === "user is not authenticated" ||
              (errorMessage && errorMessage.includes("Try logging in again")) ||
              (errorMessage && errorMessage.includes("Something went wrong")) ||
              e.response?.data?.error_message?.includes("Try logging in again") ||
              e.response?.data?.error_description?.includes("Try logging in again") ||
              e.response?.data?.message?.includes("Try logging in again") ||
              e.response?.data?.error?.includes("not authenticated");

        if (isDpAuthError && dpUserId) {
          const sql_update = 'UPDATE depop_accounts SET isExpired=1, expiredAt=?, expiredReason=? WHERE dpUserId=?';
          const expiredReason = String(e.response?.data?.error_message || 
                                e.response?.data?.error_description || 
                                e.response?.data?.message ||
                                e.response?.data?.error ||
                                errorMessage || 
                                'Account expired').substring(0, 100);
          pool.query(sql_update, [Math.floor(Date.now() / 1000), expiredReason, dpUserId]);
          
          try {
            const title = Strings.dpRelinkAccountRequired;
            const body = Strings.dpAccountExpired;
            utils.sendFCM(userId, title, body, "depop_expired", true);
          } catch (fcmErr) {
            console.error("===== Failed to send FCM for depop expired:", fcmErr, { userId, dpUserId });
          }
        }
        
        throw new Error(e.message);
      }
    }
  }
  // let proxy = await utils.getHttpsProxyAgent(dpUserId, MARKETS.depop);
  let retryCount = 0;
  let sessionId = options.headers ? options.headers['Depop-Session-Id'] : '';
  let token = options.headers ? options.headers['Authorization'].replace('Bearer ', '') : '';
  // let httpsAgent = createHttpsAgent();
  while(true) {
    try {
      // if (proxy?.protocol === 'http') {
      //   proxy.protocol = 'https';
      // }
      const headers = options.headers ? {
        ...options.headers,
        'Authorization': 'Bearer ' + token,
        'Depop-Session-Id': sessionId ?? uuid.v4()
      } : {}
      // const proxyUrl = utils.convertProxyObjToUri(proxy);
      const resp = await axios({
        ...options,
        // proxy,
        headers,
        // httpsAgent,
      });
      // console.log("success proxy:", proxyUrl, options.url)
     
      return resp.data;
    } catch(e) {
      if (retryCount > 5) {
        throw new Error(e.response?.data?.message ?? e.message);
      }
      
      const errorMessage = typeof e.message === 'string' ? e.message : String(e.message || '');
      const isDpAuthError = 
            errorMessage === Strings.dpAccountExpired || 
            e.response?.status === 401 ||
            e.response?.data?.code === 401 ||
            e.response?.data?.error === "user is not authenticated" ||
            (errorMessage && errorMessage.includes("Try logging in again")) ||
            (errorMessage && errorMessage.includes("Something went wrong")) ||
            e.response?.data?.error_message?.includes("Try logging in again") ||
            e.response?.data?.error_description?.includes("Try logging in again") ||
            e.response?.data?.message?.includes("Try logging in again") ||
            e.response?.data?.error?.includes("not authenticated");
      
     
      if (isDpAuthError && dpUserId) {
        if (retryCount < 1) {
          // Relogin Depop
          const reloginRes = await this.reloginDepop(dpUserId);
          if (!!reloginRes){
            token = reloginRes.token;
            sessionId = reloginRes.sessionId;
            // proxy = reloginRes.proxy;
            retryCount ++;
            if (options.headers) {
              options.headers.Authorization = 'Bearer ' + token;
              options.headers['Depop-Session-Id'] = sessionId;
            }
            continue;
          }
        }
        
        // Update isExpired for any auth error (401 or other auth-related errors)
        const sql_update = 'UPDATE depop_accounts SET isExpired=1, expiredAt=?, expiredReason=? WHERE dpUserId=?';
        const expiredReason = String(e.response?.data?.error_message || 
                              e.response?.data?.error_description || 
                              e.response?.data?.message ||
                              e.response?.data?.error ||
                              errorMessage || 
                              'Account expired').substring(0, 100);
        pool.query(sql_update, [Math.floor(Date.now() / 1000), expiredReason, dpUserId]);
        
        try {
          const title = Strings.dpRelinkAccountRequired;
          const body = Strings.dpAccountExpired;
          utils.sendFCM(userId, title, body, "depop_expired", true);
        } catch (fcmErr) {
          console.error("===== Failed to send FCM for depop expired:", fcmErr, { userId, dpUserId });
        }
        
        throw new Error(Strings.dpAccountExpired);
      } else if (e.response?.status === 403) {
        console.error("===== Depop request error with 403 response:", e.response)
        if (retryCount < 1 && e.response?.data?.error_message?.includes("Please check your internet connection and try again")) {
          // Relogin Depop
          const reloginRes = await this.reloginDepop(dpUserId);
          if (!!reloginRes){
            token = reloginRes.token;
            sessionId = reloginRes.sessionId;
            // proxy = reloginRes.proxy;
            retryCount ++;
            if (options.headers) {
              options.headers.Authorization = 'Bearer ' + token;
              options.headers['Depop-Session-Id'] = sessionId;
            }
            continue;
          }
        }
        if (options.headers) {
          delete options.headers.cookie;
        } else {
          options.headers = {}
        }

        // httpsAgent.destroy();
        // httpsAgent = createHttpsAgent();
        // proxy = await utils.updateProxy(dpUserId, MARKETS.depop);
        if (options.method != 'DELETE'){
          return await axiosWithPuppeteer(dpUserId, options);
        } else {
          await utils.waitInMilliSec(2000);
          retryCount ++;
          continue;
        }
      } else if (e.response?.status === 404 || e.response?.status === 407 || e.response?.status === 502 || e.response?.status === 524 
              || e.response?.status === 503 || e.response?.status === 504 || e.response?.status === 562 || e.response?.status === 565
              || e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED') {
        if (e.response?.status === 404 && (e.response?.data?.message === 'Not found' || e.response?.data === 'Product not found' || e.response?.statusText === 'Not Found')) {
          throw new Error("Not Found");
        }
        // httpsAgent.destroy();
        // httpsAgent = createHttpsAgent();
        // proxy = await utils.updateProxy(dpUserId, MARKETS.depop);
        await utils.waitInMilliSec(2000);
        retryCount ++;
        continue;
      } else if (!e.response?.status && ((e.response?.data?.message ?? e.message) === `Client network socket disconnected before secure TLS connection was established` ||
                ((e.response?.data?.message ?? e.message) || "").indexOf("ssl3_get_record:wrong version number") >= 0)) {
        // httpsAgent.destroy();
        // httpsAgent = createHttpsAgent();
        // proxy = await utils.updateProxy(dpUserId, MARKETS.depop);
        await utils.waitInMilliSec(2000);
        retryCount ++;
        continue;
      } else {
        // console.log(e.response?.data ?? e.message, { dpUserId, url: options.url, method: e.config?.method, statusCode: e.response?.status, proxy });
        console.log(e.response?.data ?? e.message, { dpUserId, url: options.url, method: e.config?.method, statusCode: e.response?.status });
        throw new Error(e.response?.data?.message ?? e.message);
      }
    }
  }
}

exports.isDepopAccountExist = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['username', 'area']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  
  let { userId, username, area } = req.body;
  username = _.trim(username);
  const sql = 'SELECT * FROM depop_accounts WHERE (userId=? AND country=?) OR (username=? AND country=?) OR (email=? AND country=?)'
  try {
    const [results] = await promisePool.query(sql, [userId, area, username, area, username, area]);
    if (results.length > 0) {
      return res.status(400).json({ success: false, message: `Your Depop account(${results[0].username}) is already linked.` });
    }
    return res.json({success: true})
  } catch(e) {
    return res.status(400).json({success: false, message: e.message})
  }
}

exports.updateDepopDetails = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'userInfo', 'token', 'sessionId', 'deviceId', 'area', 'password']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }

  const { userId, userInfo, token, error, deviceId, sessionId, password, area } = req.body;
  let cookie = req.body.cookie;
  let sql = 'SELECT id, dpUserId FROM observers WHERE userId=?'
  try {
    const [results] = await promisePool.query(sql, [userId]);
    // if (results.length === 0) {
    //   return res.status(400).json({success: false, message: `Couldn't find the user`});
    // }
    if (!userInfo || !token) {
      if (error) {
        return res.status(400).json({ success: false, message: error });
      } else {
        return res.status(400).json({ success: false, message: Strings.dpLoginFailed });
      }
    }

    sql = 'SELECT * FROM depop_accounts WHERE (userId=? AND country=?) OR (username=? AND country=?) OR (email=? AND country=?)'
    const [dpResults] = await promisePool.query(sql, [userId, area, userInfo.username, area, userInfo.username, area]);
    if (dpResults.length > 0) {
      return res.status(400).json({ success: false, message: `Your Depop account(${dpResults[0].username}) is already linked.` });
    }

    let proxy = null;
    try {
      const resp = await axios.get(process.env.CROSSLISTING_AUTH_URL + "/getNewProxy", { 
        params: { 
          country: area, 
          marketUserIdField: 'dpUserId', 
          proxyService: PROXY_SERVICES.smart,
          skipBanned: true,
        } 
      })
      proxy = resp.data.data;
    } catch (e) {}
    
    const cryptr = new Cryptr(process.env.DEPOP_PWD_SECRET_KEY);
    const encryptedPwd = cryptr.encrypt(password);

    if (!cookie && token && userInfo?.id) {
      try {
        const proxyObj = proxy ? utils.convertProxyUriToObj(proxy) : null;
        const httpsAgent = createHttpsAgent();
        const headers = {
          'Accept': '*/*',
          'Authorization': `Bearer ${token}`,
          'Depop-Session-Id': sessionId,
          'Depop-UserId': userInfo.id.toString(),
          'x-depop-device-id': deviceId,
          'User-Agent': USER_AGENT
        };
        const url = 'https://api.depop.com/api/v1/users/me/';
        const resp = await axios.get(url, { 
          headers, 
          proxy: proxyObj, 
          httpsAgent 
        });
        cookie = extractCookiesFromResponse(resp);
      } catch (e) {
        console.error('Failed to fetch cookies after magic link login:', e.message);
      }
    } 

    // Fetch profile photo from public profile page
    let profilePhotoUrl = null;
    try {
      profilePhotoUrl = await fetchDepopProfilePhoto(userInfo.username);
    } catch (e) {
      console.error('[Depop] Failed to fetch profile photo in updateDepopDetails:', e.message);
    }

    // update tables
    sql = 'INSERT INTO depop_accounts (userId, dpUserId, username, email, password, country, firstName, lastName, token, sessionId, deviceId, proxy, cookie, img) ' + 
          'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE ' + 
          'userId=?, username=?, email=?, password=?, country=?, firstName=?, lastName=?, token=?, sessionId=?, deviceId=?, cookie=?, ' + 
          'proxy=?, img=?, expiredAt=NULL, isExpired=0, expiredReason=NULL; ' + 
          utils.getObserverQueryFromMarketId(results[0]?.id, userId, results[0]?.dpUserId, userInfo.id, area, "dpUserId", "dpObservedAt")
    pool.query(sql, [userId, userInfo.id, userInfo.username, userInfo.email, encryptedPwd, area, userInfo.first_name, userInfo.last_name, 
                    token, sessionId, deviceId, proxy, cookie || '', profilePhotoUrl, userId, userInfo.username, userInfo.email, encryptedPwd, 
                    area, userInfo.first_name, userInfo.last_name, token, sessionId, deviceId, cookie || '', proxy, profilePhotoUrl]);
    
    return res.json({ success: true, data: { userInfo, token } });
  } catch(e) {
    return res.status(400).json({success: false, message: e.message})
  }
}

exports.loginDepop_api = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['username', 'password', 'area']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  
  let { userId, username, password, area } = req.body;
  username = _.trim(username);
  password = _.trim(password);
  let sql = 'SELECT * FROM depop_accounts WHERE (userId=? AND country=?) OR (username=? AND country=?) OR (email=? AND country=?); ' + 
            'SELECT id, dpUserId FROM observers WHERE userId=?'
  pool.query(sql, [userId, area, username, area, username, area, userId, userId], async (err, results) => {
    if (err) throw err;
    if (results[0].length > 0) return res.status(400).json({ success: false, message: `Your Depop account(${results[0][0].username}) is already linked to another user.` });
    try {
      // const { userInfo, token, error, proxy, deviceId, sessionId } = await this.loginDepop(userId, area, username, password);
      const { userInfo, token, error, proxy, deviceId, sessionId, cookies } = await this.loginDepop(userId, area, username, password);
      if (error === 'MFA_REQUIRED' && token) {
        // Send SMS code
        const { challenge, phoneNumber } = await this.sendSMSVerifyCode(token, proxy, sessionId);
        return res.status(400).json({ 
          success: false, 
          message: error, 
          data: { 
            challenge, 
            phoneNumber, 
            mfaToken: token, 
            password, 
            deviceId, 
            proxy, 
            sessionId 
          } 
        })
      }
      if (!userInfo || !token) {
        if (error) {
          return res.status(400).json({ success: false, message: error });
        } else {
          return res.status(400).json({ success: false, message: Strings.dpLoginFailed });
        }
      }
      
      const cryptr = new Cryptr(process.env.DEPOP_PWD_SECRET_KEY);
      const encryptedPwd = cryptr.encrypt(password);
      let proxyUri = `http://${proxy.auth.username}:${proxy.auth.password}@${proxy.host}:${proxy.port}`;
      try {
        await axios.post(process.env.CROSSLISTING_AUTH_URL + "/updateCLProxyUsage", { 
          marketUserIdField: 'dpUserId', 
          marketUserId: userInfo.id, 
          proxy: proxyUri 
        })
      } catch (e) {
        proxyUri = null;
      }
      
      // Fetch profile photo from public profile page
      let profilePhotoUrl = null;
      try {
        profilePhotoUrl = await fetchDepopProfilePhoto(userInfo.username);
      } catch (e) {
        console.error('[Depop] Failed to fetch profile photo in loginDepop_api:', e.message);
      }
      
      // Update tables
      sql = 'INSERT INTO depop_accounts (userId, dpUserId, username, email, password, country, firstName, lastName, token, sessionId, deviceId, proxy, cookie, img) ' + 
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE ' + 
            'userId=?, username=?, email=?, password=?, country=?, firstName=?, lastName=?, token=?, sessionId=?, deviceId=?, cookie=?,' + 
            'proxy=?, img=?, expiredAt=NULL, isExpired=0, expiredReason=NULL; ' + 
            utils.getObserverQueryFromMarketId(results[1]?.[0]?.id, userId, results[1]?.[0]?.dpUserId, userInfo.id, area, "dpUserId", "dpObservedAt")
      pool.query(sql, [userId, userInfo.id, userInfo.username, userInfo.email, encryptedPwd, area, userInfo.first_name, userInfo.last_name, 
                       token, sessionId, deviceId, proxyUri, cookies || '', profilePhotoUrl, userId, userInfo.username, userInfo.email, encryptedPwd, 
                       area, userInfo.first_name, userInfo.last_name, token, sessionId, deviceId, proxyUri, cookies || '', profilePhotoUrl]);
      
      return res.json({ success: true, data: { userInfo, token } });
    } catch(e) {
      let message = e.message;
      if (e.response?.body) {
        message = '[Depop] ' + e.response?.body?.message
      }
      return res.status(400).json({ success: false, message });
    }
  });
}

exports.reloginDepop = async (dpUserId) => {
  let sql = 'SELECT userId, username, password, country, isEnabled2FA, expiredReason, proxy FROM depop_accounts WHERE dpUserId=?'
  const [results] = await promisePool.query(sql, [dpUserId, Strings.dpRequireSMSVerifyCode]);
  if (results.length === 0) {
    console.log(Strings.dpAccountNotFound, { method: 'reloginDepop', dpUserId });
    return null;
  }
  const { 
    userId, 
    username, 
    password, 
    country,
    isEnabled2FA,
    expiredReason,
    proxy: assignedProxy
  } = results[0];
  try {  
    if (isEnabled2FA || expiredReason === Strings.dpRequireSMSVerifyCode) {
      sql = 'UPDATE depop_accounts SET isExpired=1, expiredReason=?, expiredAt=? WHERE dpUserId=?'
      pool.query(sql, [Strings.dpRequireSMSVerifyCode, Math.floor(Date.now() / 1000), dpUserId]);
      return null;
    }
    const cryptr = new Cryptr(process.env.DEPOP_PWD_SECRET_KEY);
    const decryptedPwd = cryptr.decrypt(password);
    const { userInfo, token, error, proxy, sessionId, deviceId, cookies } = await this.loginDepop(userId, country, username, decryptedPwd, assignedProxy);
    if (error && token) {
      sql = 'UPDATE depop_accounts SET isExpired=1, expiredReason=? WHERE dpUserId=?'
      pool.query(sql, [error, dpUserId], (err) => {
        if (err) throw err;
      });
      return null;
    }
    if (!userInfo || !token) {
      if (error) {
        return null;
      } else {
        return null;
      }
    }
    console.log("depop relogin success");
    let proxyUri = `http://${proxy.auth.username}:${proxy.auth.password}@${proxy.host}:${proxy.port}`;
    try {
      await axios.post(process.env.CROSSLISTING_AUTH_URL + "/updateCLProxyUsage", { marketUserIdField: 'dpUserId', marketUserId: dpUserId, proxy: proxyUri })
    } catch (e) {
      proxyUri = null;
    }
    sql = 'UPDATE depop_accounts SET token=?, expiredAt=NULL, isExpired=0, expiredReason=NULL, proxy=?, deviceId=?, sessionId=?, cookie=? WHERE dpUserId=?'
    await promisePool.query(sql, [token, proxyUri, deviceId, sessionId, cookies || '', dpUserId]);
    return { userInfo, token, deviceId, sessionId, proxy };
  } catch(e) {
    console.log(e.message, { method: "reloginDepop", dpUsername: username });
    return null;
  }
}

exports.loginDepop = async (userId, area, username, password, proxy = null) => {
  const sessionId = uuid.v4().toUpperCase();
  if (!proxy) {
    const resp = await axios.get(process.env.CROSSLISTING_AUTH_URL + "/getNewProxy", { 
      params: {
        country: area, 
        marketUserIdField: 'dpUserId', 
        proxyService: PROXY_SERVICES.smart,
        skipBanned: true,
      }
    });
    proxy = resp.data.data;
  }
  
  proxy = utils.convertProxyUriToObj(proxy);
  const httpsAgent = createHttpsAgent();
  let deviceId;
  try {
    let headers = {
      'Accept': '*/*',
      'Accept-Encoding': 'gzip',
      'Accept-Language': 'en-US',
      'Content-Type': 'application/json',
      'X-Country-Code': '',
      'User-Agent': USER_AGENT,
      'Depop-Session-Id': sessionId,
      'X-Garage-bundle-id': 'com.depop',
      'x-source-partner': 'sidekicktools'
    }
    let params = { client_id: CLIENT_ID, grant_type: "password", username, password };
    let url = 'https://api.depop.com/oauth2/access_token';
    let resp = await axios.post(url, params, { headers, proxy, httpsAgent })
    const { user_id: dpUserId, access_token } = resp.data;
    let allCookies = extractCookiesFromResponse(resp);

    params = {
        "grant_type": "http://depop.com/oauth/grant-type/pre-mfa",
        "bearer_token": access_token,
        "client_id": CLIENT_ID
    }
    deviceId = uuid.v4().toUpperCase();
    headers = {
      ...headers,
      'Depop-UserId': dpUserId,
      'x-depop-device-id': deviceId
    }
    url = 'https://api.depop.com/oauth2/access_token/'
    resp = await axios.post(url, params, { headers, proxy, httpsAgent })
    const cookiesFromPreMFA = extractCookiesFromResponse(resp); 
    if (cookiesFromPreMFA) {
      allCookies = allCookies ? `${allCookies}; ${cookiesFromPreMFA}` : cookiesFromPreMFA;
    }
    url = 'https://api.depop.com/api/v1/users/me/'
    headers = {
      ...headers,
      'Authorization': 'Bearer ' + access_token
    }
    resp = await axios.get(url, { headers, proxy, httpsAgent })
    const cookiesFromUserMe = extractCookiesFromResponse(resp); 
    if (cookiesFromUserMe) {
      allCookies = allCookies ? `${allCookies}; ${cookiesFromUserMe}` : cookiesFromUserMe;
    }
    return { userInfo: { ...resp.data, dpUserId }, token: access_token, proxy, deviceId, sessionId, cookies: allCookies || '' };
  } catch(e) {
    console.log(e.response?.data ?? e, { method: "loginDepop", userId, username, password, proxy });
    if (e.response?.data?.error === 'MFA_REQUIRED') {
      const { mfa_token, error } = e.response?.data;
      return { userInfo: null, token: mfa_token, error, proxy, deviceId, sessionId, cookies: '' };
    } else if (!!e.response?.data?.error) {
      return { userInfo: null, token: null, error: e.response?.data?.message, cookies: '' };
    } else {
      return { userInfo: null, token: null, cookies: '' };
    }
  }
}

exports.sendSMSVerifyCode = async (token, proxy, sessionId) => {
  try {
    let headers = {
      'Accept': '*/*',
      'Accept-Encoding': 'gzip',
      'Accept-Language': 'en-US',
      'X-Country-Code': 'US',
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT,
      'Authorization': 'Bearer ' + token,
      'Depop-Session-Id': sessionId,
      'X-Garage-bundle-id': 'com.depop'
    }
    const httpsAgent = createHttpsAgent();
    let url = 'https://api.depop.com/api/v1/authentication/mfa/devices/';
    let resp = await axios.get(url, {
      headers,
      proxy,
      httpsAgent
    })
    
    const { phone_number: phoneNumber, id } = resp.data?.find(i => i.phone_number);
    headers = {
      ...headers,
      'Content-Type': 'application/json'
    }
    url = url + id + '/challenge/';
    resp = await axios.post(url, { client_id: CLIENT_ID }, { headers, proxy, httpsAgent });
    return { challenge: resp.data, phoneNumber };
  } catch(e) {
    console.log(e.response?.data ?? e, { method: 'sendDepopSMSVerifyCode' });
    throw new Error(e.response?.data?.error_message ?? "Sending SMS has been failed");
  }
}

exports.resendDepopSMSCode = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['token', 'sessionId'])
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  try {
    let { token, proxy, sessionId } = req.body;
    const data = await this.sendSMSVerifyCode(token, proxy, sessionId)
    return res.json({ success: true, data })
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.sendDepopVerifyCode = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'bindingCode', 'challengeId', 'mfaToken', 'password', 'area']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { userId, bindingCode, challengeId, mfaToken, password, deviceId, proxy, area, sessionId } = req.body;
  let sql = 'SELECT id, dpUserId FROM observers WHERE userId=?'
  pool.query(sql, [userId, userId], async (err, results) => {
    if (err) throw err;
    try {
      let headers = {
        'accept': '*/*',
        'accept-encoding': 'gzip',
        'accept-language': 'en-US',
        'content-type': 'application/x-www-form-urlencoded',
        'user-agent': USER_AGENT,
        'depop-device-id': deviceId,
        'depop-session-id': sessionId,
        'X-Garage-bundle-id': 'com.depop'
      }
      let url = 'https://api.depop.com/oauth2/access_token/'
      const params = {
        grant_type: "http://depop.com/oauth/grant-type/mfa-oob",
        binding_code: bindingCode,
        challenge_id: challengeId,
        client_id: CLIENT_ID,
        mfa_token: mfaToken
      }
      const httpsAgent = createHttpsAgent();
      let resp = await axios.post(url, params, { headers, proxy, httpsAgent });
      let allCookies = extractCookiesFromResponse(resp);
      const { access_token: token } = resp.data;
      if (!token) {
        return res.status(400).json({ success: false, message: Strings.tokenNull });
      }

      url = 'https://api.depop.com/api/v1/users/me/'
      headers = {
        ...headers,
        'Authorization': 'Bearer ' + token
      }
      resp = await axios.get(url, { headers, proxy, httpsAgent })

      const cookiesFromUserMe = extractCookiesFromResponse(resp);
      if (cookiesFromUserMe) {
        allCookies = allCookies ? `${allCookies}; ${cookiesFromUserMe}` : cookiesFromUserMe;
      }

      const userInfo = resp.data;
      const cryptr = new Cryptr(process.env.DEPOP_PWD_SECRET_KEY);
      const encryptedPwd = cryptr.encrypt(password);      
      let proxyUri = `http://${proxy.auth.username}:${proxy.auth.password}@${proxy.host}:${proxy.port}`
      try {
        await axios.post(process.env.CROSSLISTING_AUTH_URL + "/updateCLProxyUsage", { marketUserIdField: 'dpUserId', marketUserId: userInfo.id, proxy: proxyUri, httpsAgent })
      } catch (e) {
        proxyUri = null;
      }
      
      // Fetch profile photo from public profile page
      let profilePhotoUrl = null;
      try {
        profilePhotoUrl = await fetchDepopProfilePhoto(userInfo.username);
      } catch (e) {
        console.error('[Depop] Failed to fetch profile photo in sendDepopVerifyCode:', e.message);
      }
      
      // Update tables
      sql = 'INSERT INTO depop_accounts (userId, dpUserId, username, email, password, country, firstName, lastName, token, sessionId, deviceId, isEnabled2FA, proxy, cookie, img) ' + 
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE userId=?, username=?, email=?, password=?, country=?, firstName=?, lastName=?, token=?, ' + 
            'sessionId=?, deviceId=?, isEnabled2FA=?, cookie=?, proxy=?, img=?, expiredAt=NULL, isExpired=0, expiredReason=NULL; ' + 
            utils.getObserverQueryFromMarketId(results[0]?.id, userId, results[0]?.dpUserId, userInfo.id, area, "dpUserId", "dpObservedAt")
      pool.query(sql, [userId, userInfo.id, userInfo.username, userInfo.email, encryptedPwd, area, userInfo.first_name, userInfo.last_name, 
                      token, sessionId, deviceId, true, proxyUri, allCookies || '', profilePhotoUrl, userId, userInfo.username, userInfo.email, encryptedPwd, area, 
                      userInfo.first_name, userInfo.last_name, token, sessionId, deviceId, true, allCookies || '', proxyUri, profilePhotoUrl]);
      return res.json({ success: true, data: { userInfo: { dpUserId: userInfo.id, ...userInfo }, token } });
    } catch(e) {
      console.log(e.response?.data ?? e, { method: 'sendDepopVerifyCode', userId, proxy });
      let message = e.message;
      if (e.response?.data) {
        message = '[Depop] ' + e.response?.data.error_message;
      }
      return res.status(400).json({ success: false, message });
    }
  });
}

exports.getDepopLoginToken_api = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['magicLink']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  try {
    let { url, request, magicLink } = req.query;
    magicLink = decodeURIComponent(magicLink);
    const pathnameParts = magicLink.split("/");
    const tokenIndex = pathnameParts.indexOf("verify") + 1;
    const token = pathnameParts[tokenIndex];
    return res.json({ success: true, data: token });
  } catch(e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getDepopSellingItems = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['dpUserId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { dpUserId, cursor, hideExisting, search } = req.query;
  let sql = 'SELECT token, isExpired, isEnabled2FA, username, userId, country as area, deviceId, sessionId FROM depop_accounts WHERE dpUserId=?'
  const [results] = await promisePool.query(sql, [dpUserId]);
  if (results.length === 0) return res.status(400).json({ success: false, message: Strings.dpAccountNotFound });
  let { isExpired, isEnabled2FA, userId, area } = results[0];
  try {
    if (isExpired) {
      return res.status(400).json({ success: false, message: Strings.dpRelinkAccountRequired });
      if (isEnabled2FA) {
        return res.status(400).json({ success: false, message: Strings.dpRelinkAccountRequired });
      }
      // console.log("Trying to relogin depop account:", dpUserId);
      const resp = await this.reloginDepop(dpUserId);
      if (!resp) {
        return res.status(400).json({ success: false, message: Strings.dpRelinkAccountRequired });
      }
    }
    if (hideExisting == 'true' || search) {
      // get already imported items
      sql = `SELECT listedId FROM depop_inventory WHERE area=? AND userId=? AND listedId IS NOT NULL AND listedId != ''`;
      let [existingIds] = await promisePool.query(sql, [area, userId]);
      if (existingIds.length === 0) {
        return res.json({ success: true, data: [] });  
      }
      existingIds =  _.compact(_.map(existingIds, result => result.listedId));

      const {results: items, meta} = await this.getAllDepopClosets(dpUserId, true)
      const filtered = items.filter((item) => {
        let bFilter = true;
        if (search) {
          const lowerQuery = search.toLowerCase();
          bFilter = bFilter && item.description?.toLowerCase().includes(lowerQuery);
        }
        if (hideExisting == 'true') {
          bFilter = bFilter && !existingIds.includes(item.id.toString());
        }
        return bFilter;
      })
      res.json({ success: true, data: {objects: filtered, meta} });
    } else {
      const data = await this.getDepopItemsInCloset(dpUserId, cursor ?? '');
      if (data) {
        return res.json({ success: true, data });
      } else {
        return res.status(400).json({ success: false, message: Strings.unknownError });
      }
    }
  } catch(e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getDepopItemsInCloset = async (dpUserId, lastOffsetId, maxItemCount = 200) => {
  const sql = 'SELECT userId, username, country, token, sessionId, isExpired, cookie FROM depop_accounts WHERE dpUserId=?'
  const [results] = await promisePool.query(sql, [dpUserId]);
  if (results.length === 0) {
    throw new Error(Strings.dpAccountNotFound);
  }
  let { token, country, sessionId, userId, isExpired, cookie } = results[0];
  if (isExpired) {
    throw new Error(Strings.dpAccountExpired);
  }
  let resp;
  try {
    const headers = {
      'Accept-Encoding': 'gzip',
      'Accept-Language': 'en-US',
      'Content-Type': 'application/json',
      'X-Country-Code': _.toUpper(country),
      'User-Agent': USER_AGENT,
      'Depop-UserId': dpUserId,
      'Authorization': 'Bearer ' + token,
      'Depop-Session-Id': sessionId,
      'X-Garage-bundle-id': 'com.depop'
    }
    if (cookie) {
      headers.cookie = cookie;
    }
    let params = {
      limit: Math.min(200, maxItemCount),
      on_sale: true
    }
    
    if (!!lastOffsetId) {
      params = {
        ...params,
        offset_id: lastOffsetId
      }
    }
    
    const depopCategories = await fs.readJSON('depop_apis/depop-categories.json');
    const variantSet = depopCategories.variantSet;

    let url = `https://api.depop.com/api/v1/users/${dpUserId}/products/`;

    let results = [];
    let meta, objects;

    do {
      resp = await axiosWithProxy(dpUserId, {
        url,
        headers,
        params,
        method: 'GET'
      }, userId);
      meta = resp.meta;
      objects = resp.objects;
      if (objects?.length > 0) {
        objects.forEach(object => {
          const { variant_set, variants } = object;
          if (variant_set && variants) {
            const variant = variantSet.find(v => v.id === variant_set)?.variant;
            if (variant) {
              const size = variant.find(v => v.variantId == Object.keys(variants)[0]);
              if (size) {
                object["size"] = {
                  id: size.variantId,
                  text: size.text
                }
              }
            }
          }
          if(!variants){
            object["variants"] = {};
          }
        })
      } 
      results = [...results, ...objects];
      params.offset_id = meta.last_offset_id;
    } while(!meta.end && results.length < maxItemCount)

    return { meta, objects: results };
  } catch(e) {
    console.error("===== Error in getDepopItemsInCloset:", {message: e.message, resp})
    throw e;
  }
}

exports.getAllDepopClosets = async(dpUserId, withMeta = false) => {
  let lastOffsetId = null;
  let results = [];

  try {
    const {meta, objects} = await this.getDepopItemsInCloset(dpUserId, lastOffsetId, Infinity);
    results = [...results, ...objects];
    lastOffsetId = meta.last_offset_id;
    
    if(!!meta.end){
      if (withMeta) {
        return {results, meta}
      } else {
        return results;
      }
    }
  } catch(e) {
    throw new Error(e.message);
  }
}

exports.getDepopItemDetails_api = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['dpUserId', 'itemId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { dpUserId, itemId } = req.query;
  try {
    const itemDetails = await this.getDepopItemDetails(dpUserId, itemId);
    if (itemDetails.variant_set && itemDetails.variants) {
      const depopCategories = await fs.readJSON('depop_apis/depop-categories.json');
      const variantSet = depopCategories.variantSet;

      const variant = variantSet.find(v => v.id === itemDetails.variant_set)?.variant;
      if (variant) {
        const size = variant.find(v => v.variantId == Object.keys(itemDetails.variants)[0]);
        if (size) {
          itemDetails["size"] = {
            id: size.variantId,
            text: size.text
          }
        }
      }
    }

    return res.json({ success: true, data: itemDetails });
  } catch(e) {
    console.log(e.response?.data ?? e, { method: 'getDepopItemDetails_api', dpUserId, itemId });
    let message = e.message;
    if (e.response?.data) {
      message = '[Depop] ' + e.response?.data?.message;
    }
    return res.status(400).json({ success: false, message });
  }
}

exports.getDepopItemDetailsFromCloset = async (dpUserId, itemId, recursive = false) => {
  try {
    let cursor = null;
    do {
      const { meta, objects } = await this.getDepopItemsInCloset(dpUserId, cursor, recursive ? 200 : 20);
      const foundItem = objects.find(({id}) => itemId == id);
      if (foundItem) {
        return foundItem;
      }
      if (meta.end) {
        break;
      }
      cursor = meta.last_offset_id;
    } while (recursive);
  } catch (e) {
    console.error(e);
  }
  return null;
}

exports.getDepopItemDetails = async (dpUserId, itemId) => {
  const sql = 'SELECT userId, token, sessionId, isExpired, country, cookie FROM depop_accounts WHERE dpUserId=?'
  const [results] = await promisePool.query(sql, [dpUserId]);
  if (results.length === 0) throw new Error(Strings.dpAccountNotFound);
  let { userId, token, sessionId, isExpired, country, cookie } = results[0];
  if (isExpired) {
    throw new Error(Strings.dpAccountExpired);
  }
  try {
    const headers = {
      // 'Accept': 'application/vnd.depop.v1+json',
      'Accept-Encoding': 'gzip',
      'Accept-Language': 'en-US',
      'User-Agent': USER_AGENT,
      'Depop-UserId': dpUserId,
      'Authorization': 'Bearer ' + token,
      'Depop-Session-Id': sessionId,
      'X-Country-Code': _.toUpper(country),
      'Content-Type': 'application/json',
      'X-Garage-bundle-id': 'com.depop'
    }
    const url = 'https://api.depop.com/api/v1/products/' + itemId + '/';

    if (cookie) {
      headers.cookie = cookie;
    }
    const data = await axiosWithProxy(dpUserId, { url, headers }, userId);
    return data;
  } catch(e) {
    console.error(`Response of get item details: ${e}`);
    throw e;
  }
}

exports.getDepopProductAttributes = async () => {
  const resp = await axios.get(process.env.CROSSLISTING_AUTH_URL + "/getNewProxy", { 
    params: {
      country: 'US', 
      marketUserIdField: 'dpUserId', 
      proxyService: PROXY_SERVICES.smart
    }
  });
  let proxy = utils.convertProxyUriToObj(resp.data.data);
  const httpsAgent = createHttpsAgent();
  try {
    const headers = {
      'Accept-Encoding': 'gzip',
      'Accept-Language': 'en-US',
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT,
      'X-Country-Code': 'US',
      'X-Garage-bundle-id': 'com.depop'
    }
    const url = 'https://api.depop.com/api/v2/attributes/';
    const resp = await axios.get(url, {
      proxy,
      headers,
      httpsAgent
    })
    return resp.data;
  } catch(e) {
    return null;
  }
}

exports.getDepopProductAttributes_api = async (req, res) => {
  const DEPOP_PROD_ATTRIBUTES = await fs.readJSON('depop_apis/depop-product-attributes.json');
  return res.json({ success: true, data: DEPOP_PROD_ATTRIBUTES });
}

exports.getDepopCategories = async () => {
  const resp = await axios.get(process.env.CROSSLISTING_AUTH_URL + "/getNewProxy", { 
    params: { 
      country: 'US', 
      marketUserIdField: 'dpUserId', 
      proxyService: PROXY_SERVICES.smart 
    } 
  });
  let proxy = utils.convertProxyUriToObj(resp.data.data);
  const httpsAgent = createHttpsAgent();
  try {
    const headers = {
      'Accept': '*/*',
      'Accept-Language': 'en-US',
      'Accept-Encoding': 'gzip',
      'X-Country-Code': 'US',
      'User-Agent': USER_AGENT,
    }
    const url = 'https://api.depop.com/api/v2/categories/';
    const resp = await axios.get(url, {
      headers,
      proxy,
      httpsAgent
    })
    return resp.data;
  } catch(e) {
    return null;
  }
}

exports.getDepopCategories_api = async (req, res) => {
  const DEPOP_CATEGORIES = await fs.readJSON('depop_apis/depop-categories.json');
  return res.json({ success: true, data: DEPOP_CATEGORIES });
}

exports.getDepopAddressProviders = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['dpUserId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  let { dpUserId } = req.query;
  const sql = 'SELECT userId, token, country, sessionId, isExpired, cookie FROM depop_accounts WHERE dpUserId=?'
  const [results] = await promisePool.query(sql, [dpUserId]);
  if (results.length === 0) return res.status(400).json({ success: false, message: Strings.dpAccountNotFound });
  let { userId, token, country, sessionId, isExpired, cookie } = results[0];
  if (isExpired) {
    return res.status(400).json({ success: false, message: Strings.dpAccountExpired });
  }
  
  try {
    const headers = {
      'Accept': 'application/vnd.api+json',
      'Accept-Language': 'en-US',
      'Accept-Encoding': 'gzip',
      'X-Country-Code': country,
      'User-Agent': USER_AGENT,
      'Authorization': 'Bearer ' + token,
      'Depop-UserId': dpUserId,
      'Depop-Session-Id': sessionId
    }
    let providers = 'USPS';
    if (country === 'gb') {
      providers = 'MY_HERMES';
    }
    const url = `https://api.depop.com/api/address/user/${dpUserId}/addressbook?providers=${providers}`;

    if (cookie) {
      headers.cookie = cookie;
    }
    const data = await axiosWithProxy(dpUserId, { url, headers }, userId);
    return res.json({ success: true, data });
  } catch(e) {
    console.log(e.response?.data ?? e, { method: 'getDepopAddressProviders', dpUserId });
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getDepopParcelSizes = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['dpUserId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  let { dpUserId } = req.query;
  const sql = 'SELECT userId, token, country, isExpired, sessionId, cookie FROM depop_accounts WHERE dpUserId=?'
  const [results] = await promisePool.query(sql, [dpUserId]);
  if (results.length === 0) return res.status(400).json({ success: false, message: Strings.dpAccountNotFound });
  let { userId, token, country, isExpired, sessionId, cookie } = results[0];
  if (isExpired) {
    return res.status(400).json({ success: false, message: Strings.dpAccountExpired });
  }

  try {
    const headers = {
      'Accept-Language': 'en-US',
      'Accept-Encoding': 'gzip',
      'User-Agent': USER_AGENT,
      'X-Country-Code': _.toUpper(country),
      'Authorization': 'Bearer ' + token,
      'Depop-UserId': dpUserId,
      'Depop-Session-Id': sessionId,
      'Content-Type': 'application/json',
      'X-Garage-bundle-id': 'com.depop'
    }
    if (cookie) {
      headers.cookie = cookie;
    }
    let providers = 'USPS';
    let currency = 'USD';
    if (country === 'gb') {
      providers = 'MY_HERMES';
      currency = 'GBP';
    }
    const params = {
      ids: providers,
      item_currency: currency,
      item_cost: '',
      group: '',
      brand: '',
      product_type: '',
      gender: ''
    }
    const url = 'https://api.depop.com/v2/shipping-providers'
    
    const data = await axiosWithProxy(dpUserId, { url, headers, params }, userId)
    return res.json({ success: true, data });
  } catch(e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.depopRefresher = async (depopUserId, dpUsername, assets, inventoryId, listedId, slug, postPayload) => {
  // try {
  //   const sql = 'SELECT token, sessionId, deviceId FROM depop_accounts WHERE dpUserId=? AND isExpired=0'
  //   const [results] = await promisePool.query(sql, [depopUserId]);
  //   if (results.length === 0) return;
  //   let { token, sessionId, deviceId } = results[0];
  //   const inventoryAssetDir = 'public/assets/inventory/' + inventoryId
  //   const pictureIds = await this.uploadPicturesOnDepop(depopUserId, inventoryAssetDir, assets);
  //   const url = `https://webapi.depop.com/api/v2/products/${slug}/`;
  //   const headers = {
  //     'Accept': 'application/json, text/plain, */*',
  //     'Authorization': 'Bearer ' + token,
  //     'Content-Type': 'application/json',
  //     'depop-userid': depopUserId,
  //     'origin': 'https://www.depop.com',
  //     'referer': 'https://www.depop.com/',
  //     'user-agent': userAgent,
  //     'Cookie': cookie
  //   }
  //   const http2Agent = await utils.getHttpsProxyAgent(depopUserId, MARKETS.depop);
  //   const params = {
  //     ...postPayload,
  //     pictureIds
  //   }

  //   await got.put(url, { json: params, headers, agent: { http2: http2Agent }, responseType: 'json', http2: true, retry: 0 });
  //   const eventParams = {
  //     "schemaVersion": "7.0",
  //     "baseEvent": {
  //       "schemaVersion": "2.0",
  //       "loadedComponents": [],
  //       "eventJourney": [],
  //       "appVersion": "1.0",
  //       "eventType": "ConfirmListingAction",
  //       "transitionFrom": "listing.view",
  //       "sessionId": sessionId,
  //       "platform": "web",
  //       "persistentIdentifier": deviceId,
  //       "userId": depopUserId
  //     },
  //     "type": "edit",
  //     "productId": listedId,
  //     "description": params.description,
  //     "suggestedBrands": [params.brand],
  //     "didDisplaySuggestion": true,
  //     "selectedBrand": params.brand,
  //     "numPictures": pictureIds.length
  //   }
  //   this.sendDepopEvent(cookie, eventParams, http2Agent, userAgent, depopUserId)
  //   utils.writeLog('DP_' + dpUsername, 'Refreshed On Depop: ' + slug);
  // } catch(e) {
  //   console.log(e.response?.body ?? e, { method: 'depopRefresher', depopUserId, inventoryId });
  //   utils.writeLog('DP_' + dpUsername, utils.safeJsonStringify(e.response?.body ?? { message: e.message }) + JSON.stringify({ method: 'depopRefresher', postPayload, depopUserId, dpUsername, inventoryId }));
  //   let message = e.message;
  //   if (e.response?.body) {
  //     message = '[Depop] ' + e.response?.body?.message;
  //   }
  // }
}

const generateThumbnail = async (videoPath, outputPath, timeInSeconds = 1) => {
  return new Promise((resolve, reject) => {
    ffmpeg(videoPath)
      .on('end', () => {
        console.log('Thumbnail created:', outputPath);
        resolve(outputPath);
      })
      .on('error', (err) => {
        console.error('Error generating thumbnail:', err);
        reject(err);
      })
      .screenshots({
        timestamps: [timeInSeconds],
        filename: path.basename(outputPath),
        folder: path.dirname(outputPath),
        size: '320x240' // or '640x?'
      });
  });
}

exports.publishOnDepop = async (params) => {
  let { userId, depopUserId, assets, inventoryId, postPayload, area, publishType } = params;
  // Filter only image files
  let imgAssets = _.filter(assets, asset => {
    const fileExt = _.last(_.split(asset, '.'));
    return IMAGE_EXTENSIONS.includes(_.toLower(fileExt));
  })
  imgAssets = _.take(imgAssets, UPLOAD_ASSETS_LIMIT.DEPOP.IMAGE);
  let videoAssets = _.filter(assets, asset => {
    const fileExt = _.last(_.split(asset, '.'));
    return VIDEO_EXTENSIONS.includes(_.toLower(fileExt));
  })
  videoAssets = _.take(videoAssets, UPLOAD_ASSETS_LIMIT.DEPOP.VIDEO);
  
  const listingMarket = `${MARKETS.depop}_${area}`
  const isAvailableToPublish = await utils.isAvailableToCrosslist(userId, inventoryId);
  if (!isAvailableToPublish) {
    throw new Error(Strings.outOfCredits);
  }
  postPayload.description = utils.removeInvisibleSpace(postPayload.description).trim();
  let pictureIds, videoIds;
  let sql = 'SELECT token, username AS dpUsername, sessionId, isExpired, cookie FROM depop_accounts WHERE dpUserId=?; ' + 
            'SELECT listedMarkets, incompleteMarkets FROM inventory WHERE id=?; SELECT listedId FROM depop_inventory WHERE inventoryId=? AND area=?'
  const [results] = await promisePool.query(sql, [depopUserId, inventoryId, inventoryId, area]);
  if (results[0]?.length === 0) {
    throw new Error(Strings.dpAccountNotFound);
  }
  if (results[1]?.length === 0 ){
    throw new Error(Strings.inventoryDataNotFound);
  }
  const { listedMarkets: strListed } = results[1][0];
  let listedId = results[2]?.[0]?.listedId;
  if (publishType !== PUBLISHING_TYPE.edit) {
    let arrListed = strListed ? JSON.parse(strListed) : [];
    if (arrListed.includes(listingMarket) && !!listedId) {
      let arrIncompleteMarkets = results[1][0].incompleteMarkets ? JSON.parse(results[1][0].incompleteMarkets) : [];
      arrIncompleteMarkets = arrIncompleteMarkets.filter( value => value !== listingMarket);
      sql = 'UPDATE inventory SET status=?, incompleteMarkets=? WHERE id=?'
      pool.query(sql, [LISTING_STATUS.active, JSON.stringify(arrIncompleteMarkets), inventoryId]);
      return { id: listedId };
    }
  }
  let { token, dpUsername, sessionId, isExpired, cookie } = results[0][0];
  if (isExpired) {
    throw new Error(Strings.dpAccountExpired);
  }
  const inventoryAssetDir = 'public/assets/inventory/' + inventoryId
  if (!(fs.existsSync(inventoryAssetDir))) {
    throw new Error(Strings.errMediaNotFound);
  }
  try {
    if (!pictureIds) {
      pictureIds = await this.uploadPicturesOnDepop(depopUserId, inventoryAssetDir, imgAssets, userId);
    }
    if (!videoIds && videoAssets.length > 0) {
      videoIds = await this.uploadVideoOnDepop(depopUserId, inventoryAssetDir, videoAssets, userId);
    }
    let url = 'https://api.depop.com/api/v2/products/';
    if (publishType === PUBLISHING_TYPE.edit) {
      url= url + listedId + "/";
    }
    const headers = {
      'Accept-Language': 'en-US',
      'Accept-Encoding': 'gzip',
      'Authorization': 'Bearer ' + token,
      'X-Country-Code': _.toUpper(area),
      'Content-Type': 'application/json; charset=UTF-8',
      'Depop-UserId': depopUserId,
      'user-agent': USER_AGENT,
      'depop-session-id': sessionId,
      'X-Garage-bundle-id': 'com.depop'
    }
    if (cookie) {
      headers.cookie = cookie;
    }
    let params = {
      ...postPayload,
      pictures: pictureIds,
      video_ids: videoIds
    }
    
    let resp;
    if (publishType === PUBLISHING_TYPE.edit){
      params.place_data = null;
      await axiosWithProxy(depopUserId, { url, method: "PUT", headers, data: params }, userId)
      utils.writeLog('DP_' + dpUsername, 'Updated On Depop: ' + JSON.stringify({ editedId: listedId }));
      return { id: listedId };
    }
    params = {
      ...params,
      listing_lifecycle_id: uuid.v4()
    }
    if (params.sizeVal && params.variants[params.sizeVal] == 0) {
      params.variants[params.sizeVal] = 1;
    }
    resp = await axiosWithProxy(depopUserId, { url, method: "POST", headers, data: params }, userId)
    listedId = resp.id;
    const {error_message, error_description} = resp;
    if (error_message || error_description || !listedId) {
      const err = error_message || error_description || "Failed to retrieve item's ID";
      throw new Error(err)
    }
    let itemDetails = null;
    
    // Retry logic with exponential backoff to handle Depop's indexing delays
    const maxRetries = 5;
    const retryDelays = [3000, 5000, 8000, 12000, 18000]; // 3s, 5s, 8s, 12s, 18s (total ~46s)
    
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        console.log(`===== Attempt ${attempt + 1}/${maxRetries} to verify published item ${listedId}`);
        
        // Wait before attempting
        await utils.waitInMilliSec(retryDelays[attempt]);
        
        // Try to find item in closet first (more reliable for newly published items)
        itemDetails = await this.getDepopItemDetailsFromCloset(depopUserId, listedId, true); // Use recursive search
        
        if (itemDetails) {
          console.log(`===== Successfully found item ${listedId} in closet on attempt ${attempt + 1}`);
          break;
        }
        
        // If not found in closet, try direct API call
        console.log(`===== Item ${listedId} not found in closet, trying direct API call`);
        try {
          itemDetails = await this.getDepopItemDetails(depopUserId, listedId);
          if (itemDetails) {
            console.log(`===== Successfully retrieved item ${listedId} via direct API on attempt ${attempt + 1}`);
            break;
          }
        } catch (directApiError) {
          console.log(`===== Direct API call failed on attempt ${attempt + 1}:`, directApiError.message);
          // Continue to next retry
        }
        
        if (attempt < maxRetries - 1) {
          console.log(`===== Item ${listedId} not found, will retry in ${retryDelays[attempt + 1]}ms`);
        }
      } catch(e) {
        console.log(`===== Error on attempt ${attempt + 1} to verify item ${listedId}:`, e.message);
        if (attempt === maxRetries - 1) {
          // Last attempt failed
          break;
        }
      }
    }
    
    // If we still don't have item details after all retries, delist the item
    if (!itemDetails) {
      console.log("========failed to get item details after publishing: Item not found after retries");
      await this.delistItemOnDepop(listedId, depopUserId);
      throw new Error("Published but didn't get details. Delisted");
    }
    
    let queryParams = [];
    const [invenData] = await promisePool.query('SELECT listedMarkets, incompleteMarkets FROM inventory WHERE id=?', [inventoryId]);
    const { listedMarkets, incompleteMarkets } = invenData[0];
    
    let arrListedMarkets = listedMarkets ? JSON.parse(listedMarkets) : [];
    let arrIncompleteMarkets = incompleteMarkets ? JSON.parse(incompleteMarkets) : [];
    arrListedMarkets.push(listingMarket);
    arrIncompleteMarkets = arrIncompleteMarkets.filter( value => value !== listingMarket);
    
    let sql = 'UPDATE inventory SET status=?, listedMarkets=?, incompleteMarkets=? WHERE id=?;'
    queryParams = [LISTING_STATUS.active, JSON.stringify(arrListedMarkets), JSON.stringify(arrIncompleteMarkets), inventoryId];

    sql += 'UPDATE depop_inventory SET listedId=?, depopSlug=?, existing=1, delistStatus=NULL, updatedAt=NOW(), updatedBy="user" WHERE inventoryId=? AND area=?;'
    queryParams = [...queryParams, resp.id, itemDetails.slug, inventoryId, area];

    pool.query(sql, queryParams, (err) => {
      if (err) throw err;
    })
    utils.writeLog('DP_' + dpUsername, 'Published On Depop: ' + JSON.stringify(resp));
    return resp;
  } catch(e) {
    console.log(e.response?.data ?? e, { method: "publishOnDepop", depopUserId })
    throw e;
  }
}

exports.publishOnDepop_api = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'depopUserId', 'assets', 'inventoryId', 'postPayload', 'area']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  let { inventoryId, area, publishType } = req.body;
  if (!publishType){
    publishType = PUBLISHING_TYPE.add;
  } 
  const listingMarket = `${MARKETS.depop}_${area}`
  try {
    const data = await this.publishOnDepop(req.body);
    if (publishType === PUBLISHING_TYPE.add)
      utils.updatePublishLog(inventoryId, listingMarket, null);
    return res.json({ success: true, data });
  } catch (e) {
    if (publishType === PUBLISHING_TYPE.add)
      utils.updatePublishLog(inventoryId, null, { reason: e.message, market: listingMarket });
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.uploadVideoOnDepop = async (dpUserId, fileDir, s3Keys, userId) => {
  const sql = 'SELECT token, country, username AS dpUsername, sessionId FROM depop_accounts WHERE dpUserId=?'
  const [results] = await promisePool.query(sql, [dpUserId]);
  if (results.length === 0) {
    throw new Error(Strings.dpAccountNotFound);
  }
  let { token, country, dpUsername, sessionId } = results[0];
  
  let proxy = await utils.getHttpsProxyAgent(dpUserId, MARKETS.depop);
  let headers = {
    'Accept-Language': 'en-US',
    'Accept-Encoding': 'gzip',
    'X-Country-Code': _.toUpper(country),
    'User-Agent': USER_AGENT,
    'Content-Type': 'application/json; charset=UTF-8',
    'Authorization': 'Bearer ' + token,
    'Depop-UserId': dpUserId,
    'Depop-Session-Id': sessionId,
    'X-Garage-bundle-id': 'com.depop'
  }
  try {
    const uploadImageProms = s3Keys.map(fName => {
      return new Promise(async (res, rej) => {
        try {
          let payload = {
            mime_type: "video/mp4",
            extension: "mp4",
            id: null,
            info: "ZmlsZTovLy9kYXRhL3VzZXIvMC9jb20uZGVwb3AvY2FjaGUvdmlkZW9zLzE3NTA3MDA4NDEyMzNf\nbWVyZ2VkLm1wNA==\n"
          }
          const endpoint = 'https://api.depop.com/api/v1/media';
          let resp = await axiosWithProxy(dpUserId, { url: endpoint, method: "POST", headers, data: payload }, userId)
          const { id, url } = resp;
          if (url) {
            // Upload video to AWS
            const imagePath = fileDir + '/' + fName;
            const headersForPut = {
              'Accept-Encoding': 'gzip',
              'Content-Type': 'multipart/form-data',
              'x-amz-acl': 'bucket-owner-full-control',
              'x-amz-server-side-encryption': 'aws:kms',
              'X-Garage-bundle-id': 'com.depop',
              'Host':'s3.us-east-1.amazonaws.com',
              'x-source-partner': 'sidekicktools',
              'User-Agent': USER_AGENT
            };
            // const httpsAgent = createHttpsAgent();
            let retryCount = 0;
            while (true) {
              try {
                await axios.put(url, await fs.readFile(imagePath), {
                  headers: headersForPut,
                  // proxy,
                  // httpsAgent
                })
                
                // process thumbnail
                payload = {
                  mime_type: "image/jpeg",
                  extension: "jpg",
                  id,
                  info: "ZmlsZTovLy9kYXRhL3VzZXIvMC9jb20uZGVwb3AvY2FjaGUvdmlkZW9zLzE3NTA3Nzg3ODgyOTJf\nbWVyZ2VkLm1wNA==\n"
                }
                resp = await axiosWithProxy(dpUserId, { url: endpoint, method: "POST", headers, data: payload }, userId)
                const { id: thumbId, url: thumbURL } = resp;
                if (thumbURL) {
                  // Upload thumbnail to AWS
                  const thumbPath = fileDir + '/' + "output_thumbnail.jpg";
                  await generateThumbnail(imagePath, thumbPath, 1);
                  await axios.put(thumbURL, await fs.readFile(thumbPath), {
                    headers: headersForPut,
                    // proxy,
                    // httpsAgent
                  })
                }
                return res(id);
              } catch (e) {
                console.error("===== Exception in putting Pictures On Depop:", e.message, {retryCount, dpUserId, userId, id})
                if ((e.response?.status === 503) && retryCount < 3) {
                  // httpsAgent.destroy();
                  // httpsAgent = createHttpsAgent();
                  // proxy = await utils.updateProxy(dpUserId, MARKETS.depop);
                  retryCount ++;
                  continue;
                }
                throw e;
              }
            }
          } else {
            return rej(new Error(Strings.dpErrImageGet));
          }
        } catch(e) {
          rej(e);
        }
      });
    });
    let videoIds = await Promise.all(uploadImageProms);
    
    // Validate video upload status
    while(true) {
      const url = 'https://api.depop.com/api/v1/media/' + videoIds[0] + '/status';
      const data = await axiosWithProxy(dpUserId, { url , headers, method: "GET" }, userId)
      if ( data.video_status === 'PROGRESSING' 
        || data.video_status === 'AWAITING'
        || data.thumbnail_status === 'PROGRESSING'
        || data.thumbnail_status === 'AWAITING' ) {
        await utils.waitInMilliSec(2000);
        continue;
      } else if (data.video_status === 'COMPLETED' && data.thumbnail_status === 'COMPLETED') {
        videoIds = videoIds.filter(id => data.id.includes(id));
        break;
      } else {
        break;
      }
    }
    return videoIds;
  } catch(e) {
    console.log(e.response?.data ?? e, { method: "uploadVideoOnDepop", dpUserId });
    utils.writeLog('DP_' + dpUsername, utils.safeJsonStringify(e.response?.data ?? { message: e.message }) + JSON.stringify({ method: 'uploadVideoOnDepop', dpUserId, dpUsername }));
    throw e;
  }
}

exports.uploadPicturesOnDepop = async (dpUserId, fileDir, s3Keys, userId) => {
  if (s3Keys.length === 0) {
    throw new Error(Strings.errMediaNotFound);
  }
  const sql = 'SELECT token, country, username AS dpUsername, sessionId, cookie FROM depop_accounts WHERE dpUserId=?'
  const [results] = await promisePool.query(sql, [dpUserId]);
  if (results.length === 0) {
    console.log(Strings.dpAccountNotFound, { method: 'uploadPicturesOnDepop', dpUserId });
    throw new Error(Strings.dpAccountNotFound);
  }
  let { token, country, dpUsername, sessionId, cookie } = results[0];
  
  // let proxy = await utils.getHttpsProxyAgent(dpUserId, MARKETS.depop);
  try {
    const uploadImageProms = s3Keys.map(fName => {
      return new Promise(async (res, rej) => {
        try {
          const headers = {
            'Accept-Language': 'en-US',
            'Accept-Encoding': 'gzip',
            'X-Country-Code': _.toUpper(country),
            'User-Agent': USER_AGENT,
            'Content-Type': 'application/json; charset=UTF-8',
            'Authorization': 'Bearer ' + token,
            'Depop-UserId': dpUserId,
            'Depop-Session-Id': sessionId,
            'X-Garage-bundle-id': 'com.depop'
          }
          if (cookie) {
            headers.cookie = cookie;
          }
          const payload = {
            extension: 'jpg',
            type: 'product'
          }
          const endpoint = 'https://api.depop.com/api/v2/pictures/';
          const resp = await axiosWithProxy(dpUserId, { url: endpoint, method: "POST", headers, data: payload }, userId)
          const { id, url } = resp;
          if (url) {
            // Upload image to AWS
            const imagePath = fileDir + '/' + fName;
            const headers = {
              'Accept-Encoding': 'gzip',
              'Content-Type': 'image/jpeg',
              'x-source-partner': 'sidekicktools',
              // 'Upload-Draft-Interop-Version': '3',
              // 'Upload-Incomplete': '?0',
              'User-Agent': 'okhttp/4.12.0'
            };
            // let httpsAgent = createHttpsAgent();
            let retryCount = 0;
            while (true) {
              try {
                await axios.put(url, await fs.readFile(imagePath), {
                  headers,
                  // proxy,
                  // httpsAgent
                })
                
                return res(id);
              } catch (e) {
                console.error("===== Exception in putting Pictures On Depop:", e.message, {retryCount, dpUserId, userId, id})
                if ((e.response?.status === 503) && retryCount < 3) {
                  // httpsAgent.destroy();
                  // httpsAgent = createHttpsAgent();
                  // proxy = await utils.updateProxy(dpUserId, MARKETS.depop);
                  retryCount ++;
                  continue;
                }
                throw e;
              }
            }
            // return res('/api/v1/pictures/' + id + '/');
          } else {
            console.error("===== Error in uploadPicturesOndepop:", resp)
            return rej(new Error(Strings.dpErrImageGet));
          }
        } catch(e) {
          rej(e);
        }
      });
    });
    let imageIds = await Promise.all(uploadImageProms);
    // Validate image upload status
    while(true) {
      const url = 'https://api.depop.com/api/v1/pictures/validate/';
      const headers = {
        'Accept-Language': 'en-US',
        'Accept-Encoding': 'gzip',
        'X-Country-Code': _.toUpper(country),
        'User-Agent': USER_AGENT,
        'Content-Type': 'application/json; charset=UTF-8',
        'Authorization': 'Bearer ' + token,
        'Depop-UserId': dpUserId,
        'Depop-Session-Id': sessionId,
        'X-Garage-bundle-id': 'com.depop'
      }
      if (cookie) {
        headers.cookie = cookie;
      }
      const data = await axiosWithProxy(dpUserId, { url, headers, method: "POST", data: { picture_ids: imageIds } }, userId)
      if (data.status === 'in_progress') {
        await utils.waitInMilliSec(2000);
        continue;
      } else if (data.status === 'complete') {
        imageIds = imageIds.filter(id => data.valid_picture_ids.includes(id));
        break;
      } else {
        break;
      }
    }
    // console.error("===== Success in uploadPicturesOndepop", { method: "uploadPicturesOnDepop", dpUserId, userId });
    return imageIds.map(id => '/api/v1/pictures/' + id + '/');
  } catch(e) {
    console.error("===== Error in uploadPicturesOndepop", e.response?.data ?? e, { errorMessage: e.message, method: "uploadPicturesOnDepop", dpUserId, userId });
    utils.writeLog('DP_' + dpUsername, utils.safeJsonStringify(e.response?.data ?? { message: e.message }) + JSON.stringify({ method: 'uploadPicturesOnDepop', dpUserId, dpUsername }));
    throw e;
  }
}

exports.delistOnDepopWithItemId_api = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['itemId', 'dpUserId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  try {
      const { itemId, dpUserId } = req.body;
      let sql = 'SELECT inventoryId, area FROM depop_inventory WHERE listedId=?';

      const [results] = await promisePool.query(sql, [itemId]);
      if (results.length === 0) {
        await this.delistItemOnDepop(itemId, dpUserId);
        return res.json({ success: true });
      } else {
        const { inventoryId, area } = results[0];
        const strStatus = await this.delistItemOnDepopWithInvenId(inventoryId, area);
        return res.json({ success: true, data: { inventoryId, status: strStatus } });
      }
  } catch(e) {
    let message = e.message;
    if (e.response?.body) {
      message = '[Depop] ' + e.response?.body?.message;
    }
    return res.status(400).json({ success: false, message });
  }
}

exports.delistOnDepop_api = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['inventoryId', 'area']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  try {
      const { inventoryId, area } = req.body;
      const strStatus = await this.delistItemOnDepopWithInvenId(inventoryId, area);
      return res.json({ success: true, data: { inventoryId, status: strStatus } });
  } catch(e) {
    let message = e.message;
    if (e.response?.body) {
      message = '[Depop] ' + e.response?.body?.message;
    }
    return res.status(400).json({ success: false, message });
  }
}

exports.delistItemOnDepopWithInvenId = async (inventoryId, area, mode='delist') => {
  let sql = 'SELECT inv.listedMarkets, inv.incompleteMarkets, inv.delistFailedMarkets, da.dpUserId, da.username as dpUsername FROM inventory inv LEFT JOIN depop_accounts da ON (inv.userId=da.userId) WHERE inv.id=? AND da.country=?; ' + 
            'SELECT listedId, depopSlug FROM depop_inventory WHERE inventoryId=? AND area=?';

  const [results] = await promisePool.query(sql, [inventoryId, area, inventoryId, area]);
  if (results[0].length === 0 || results[1].length === 0) {
    throw new Error(Strings.invItemNotFound);
  }
  let { 
    dpUserId, 
    dpUsername, 
    listedMarkets, 
    incompleteMarkets,
    delistFailedMarkets
  } = results[0][0];
  const { listedId, depopSlug } = results[1][0];
  const itemId = parseInt(listedId);
  let arrListedMarkets = listedMarkets ? JSON.parse(listedMarkets) : [];
  let arrIncompleteMarkets = incompleteMarkets ? JSON.parse(incompleteMarkets) : [];
  let arrDelistFailedMarkets = delistFailedMarkets ? JSON.parse(delistFailedMarkets) : [];
  const delistMarket = `${MARKETS.depop}_${area}`
  arrListedMarkets = arrListedMarkets.filter(item=> item !== delistMarket);
  arrIncompleteMarkets.push(delistMarket);
  const strStatus = arrListedMarkets.length > 0 ? LISTING_STATUS.active : LISTING_STATUS.draft;
  if (!itemId) {
    sql = 'UPDATE inventory SET status=?, listedMarkets=?, incompleteMarkets=? WHERE id=?;';
    pool.query(sql, [strStatus, JSON.stringify(arrListedMarkets), JSON.stringify(arrIncompleteMarkets), inventoryId]);
    return strStatus;
  }
  try {
    await this.delistItemOnDepop(itemId, dpUserId);
  } catch (e) {
    if ((mode === 'sold') && (e.message !== 'Not Found')) {
      const delistFailedFile = utils.getDepopDelistFailedFile();
      let data = [{ date: moment().tz('America/New_York').format('YYYY-MM-DD HH:mm:ss'), dpUserId, inventoryId, area, itemId, failedReason: e.message }];
      if (await fs.exists(delistFailedFile)) {
        const oldData = await utils.readJsonFromFile(delistFailedFile, 'DP_' + dpUsername, 'delistItemOnDepop');
        data = [...data, ...oldData];
      }
      await utils.writeJsonToFile(delistFailedFile, data, 'DP_' + dpUsername, 'delistItemOnDepop');
    }
    throw e;
  }
  sql = 'UPDATE depop_inventory SET listedId=NULL, depopSlug=NULL, existing=0, delistStatus=? WHERE inventoryId=? AND area=?'
  pool.query(sql, [`delisted: ${listedId}:${depopSlug}`, inventoryId, area]);

  if (mode === 'delist') {
    sql = 'UPDATE inventory SET status=?, listedMarkets=?, incompleteMarkets=? WHERE id=?;';
    pool.query(sql, [strStatus, JSON.stringify(arrListedMarkets), JSON.stringify(arrIncompleteMarkets), inventoryId]);
  }
  if (arrDelistFailedMarkets.includes(delistMarket)) {
    arrDelistFailedMarkets = arrDelistFailedMarkets.filter(item=> item !== delistMarket);
    sql = 'UPDATE inventory SET delistFailedMarkets=? WHERE id=?;';
    pool.query(sql, [JSON.stringify(arrDelistFailedMarkets), inventoryId]);
  }
  return strStatus;
}

exports.delistItemOnDepop = async (itemId, dpUserId) => {
  const sql = 'SELECT username AS dpUsername, userId, token, sessionId, country, isExpired, cookie FROM depop_accounts WHERE dpUserId=?'
  const [results] = await promisePool.query(sql, [dpUserId]);
  if (results.length === 0) throw new Error(Strings.dpAccountNotFound);
  let { dpUsername, token, sessionId, country, userId, isExpired, cookie } = results[0];
  if (isExpired) {
    utils.writeLog('DP_' + dpUsername, 'Delisted Failed on Depop: ' + JSON.stringify({ itemId } + Strings.dpAccountExpired))
    throw new Error(Strings.dpAccountExpired);
  }
  try {
    const headers = {
      'Accept': 'application/vnd.depop.v1+json',
      'Accept-Encoding': 'gzip',
      'Accept-Language': 'en-US',
      'x-country-code': _.toUpper(country),
      'User-Agent': USER_AGENT,
      'Authorization': 'Bearer ' + token,
      'Depop-UserId': dpUserId,
      'depop-session-id': sessionId,
      'Content-Type': 'application/json',
      'X-Garage-bundle-id': 'com.depop'
    }
    if (cookie) {
      headers.cookie = cookie;
    }
    const url = 'https://api.depop.com/api/v1/products/' + itemId + '/';
    utils.writeLog('DP_' + dpUsername, 'Try to Delist on Depop: ' + JSON.stringify({ itemId }))
    await axiosWithProxy(dpUserId, { url, method: "DELETE", headers }, userId)
    utils.writeLog('DP_' + dpUsername, 'Delisted on Depop: ' + JSON.stringify({ itemId }))
    return;
  } catch(e) {
    console.error("failed to delist depop item", e, dpUserId, itemId);
    throw e;
  }
}

exports.getDepopSaledItems = async (dpUserId, userId = null) => {
  let sql = 'SELECT userId, username AS dpUsername, token, country, sessionId, cookie FROM depop_accounts WHERE dpUserId=? AND isExpired=0'
  const [results] = await promisePool.query(sql, [dpUserId]);
  if (results.length === 0) {
    return [];
  }
  let { dpUsername, token, country, sessionId, cookie } = results[0];
  if (!userId) {
    userId = results[0].userId;
  }
  
  try {
    // investigate up to 10 sold items on Depop
    const url = 'https://api.depop.com/api/v2/receipts/?limit=10&role=seller&status=';
    const countryCode = _.toUpper(country);
    const headers = {
      'Accept-Language': `en-${countryCode}`,
      'Accept-Encoding': 'gzip',
      'User-Agent': USER_AGENT,
      'Authorization': 'Bearer ' + token,
      'Depop-UserId': dpUserId,
      'Depop-Session-Id': sessionId,
      'X-Country-Code': countryCode,
      'Content-Type': 'application/json',
      'X-Garage-bundle-id': 'com.depop'
    }
    if (cookie) {
      headers.cookie = cookie;
    }
    const { objects } = await axiosWithProxy(dpUserId, { url, headers }, userId);
    if (objects?.length > 0) {
      const recentSales = objects.filter(o => utils.dateDiffInMinutes(new Date(o.sold_timestamp), new Date()) <= 60 * 24 ) 
      // const recentSales = objects; 
      let allProductIds = [];
      const inventoryItems = [];
      if (recentSales.length > 0) {
        // Fetch product IDs for each sale and attach them to the sale object
        await Bluebird.map(recentSales, async (sale) => {
          const { purchase_id, items_amount } = sale;
          const url = 'https://api.depop.com/api/v1/orders/' + purchase_id + '/sold/'
          const resp = await axiosWithProxy(dpUserId, { url, headers }, userId);
          const purchaseInfo = resp.order_details_section?.component_groups?.find(group => group.id === 'PurchaseInfoList');
          if(!purchaseInfo){
            console.error("===== Failed to get Depop listedId from purchaseId:", {url, userId, dpUserId, resp})
            sale.productIds = [];
            return;
          }
          let productInfo = purchaseInfo.content?.[0]?.content?.find(c => c.id === "ShippingRowWithLabel_0");
          if (!productInfo) {
            productInfo = purchaseInfo.content?.[0]?.content?.find(c => c.id === "ShippingRow_0");
          }
          let soldProductIds = productInfo?.navigation?.tracking?.parameters?.productIds;
          if (!soldProductIds) {
            const deep_link = purchaseInfo.content?.[0]?.content?.find(c => c.id === "ProductRow_0")?.navigation?.deep_link;
            soldProductIds = [_.last(_.split(deep_link, '/'))];
          }

          if (soldProductIds) {
            sale.productIds = soldProductIds;
            allProductIds.push(...soldProductIds);
            inventoryItems.push({ listedIds: soldProductIds, soldPrice: items_amount });
          } else {
            sale.productIds = [];
          }
        }, { concurrency: 1 });
      }
      
      allProductIds = _.filter(allProductIds, item => !!item);
      utils.writeLog('DP_' + dpUsername, 'Depop Saled Items: ' + JSON.stringify(allProductIds));
      if (allProductIds?.length > 0) {
        await promisePool.query(`UPDATE depop_inventory SET soldPrice = CASE
          ${inventoryItems.map(item => `WHEN listedId IN ('${item.listedIds.join("','")}') THEN '${item.soldPrice}'`).join(' ')}
          END WHERE listedId IN ('${allProductIds.join("','")}') AND soldPrice IS NULL`);
      }
      
      // Return full sale objects with timestamps, prices, and product IDs for daily stats calculation
      return recentSales;
    } else {
      utils.writeLog('DP_' + dpUsername, 'Depop Saled Items: []');
      return [];
    }
  } catch(e) {
    console.log("failed to get saled items:", dpUserId, e.response?.data || e)
    return [];
  }
}

exports.getSoldItem = (inventoryId, area) => {
  return new Promise((res, rej) => {
    let sql = 'SELECT di.listedId, di.data, da.dpUserId, di.soldPrice from depop_inventory di LEFT JOIN depop_accounts da ON ' + 
              '(di.userId=da.userId) WHERE di.inventoryId = ? AND di.area = ? AND da.country=?';
    pool.query(sql, [inventoryId, area, area], async (err, results) => {
      if (err) throw err;
      if (results.length === 0) return res(null);
      const { listedId, data, dpUserId, soldPrice } = results[0];
      try {
        if (soldPrice) {
          return res(soldPrice);
        }
        const itemDetails = await this.getDepopItemDetails(dpUserId, listedId);        
        return res(itemDetails?.price_amount ?? itemDetails?.locationShipping?.priceAmount);
      } catch(e) {
        console.log(e, { method: 'soldPrice in Depop', inventoryId });
        const objData = data ? JSON.parse(data) : null;
        if(objData === null ) 
          return res(null);
        else
          return res(objData);
      }
    });
  })
}

exports.isInvalidListingId = async (dpUserId, itemId) => {
  try {
    const resp = await this.getDepopItemDetails(dpUserId, itemId);
    if (resp && resp.likers_count !== null && resp.likers_count !== undefined) {
      const numLikes = parseInt(resp.likers_count);
      const sql = 'UPDATE depop_inventory SET likeCount=? WHERE listedId=?'
      pool.query(sql, [numLikes, itemId], (err) => {
        if (err) throw err;
      })
    }
    if (!resp?.status) {
      return { isInvalid: false };
    }
    const isInvalid = resp?.status !== 'S';
    const status = isInvalid ? (resp?.status || 'Invalid') : null;
    return { isValid: resp?.status === 'S', isInvalid, listedId: itemId, market: MARKETS.depop, status };
  } catch (e) {
    if (e.message === "Not Found") {
      return { isInvalid: true, listedId: itemId, market: MARKETS.depop, status: 'Not Found' };
    }
    return { isInvalid: false };
  }
}

exports.depopUserCheckin_api = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['dpUserId'])
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  try {
    const { dpUserId } = req.body;
    await this.depopUserCheckin(dpUserId);
    return res.json({ success: true });
  } catch(e) {
    return res.status(400).json({ success: false, message:e.message });
  }
}

exports.depopUserCheckin = async (dpUserId) => {
  return;
  const sql = 'SELECT country, sessionId, token, isExpired FROM depop_accounts WHERE dpUserId=?'
  const [results] = await promisePool.query(sql, [dpUserId]);
  if (results.length === 0) throw new Error(Strings.dpAccountNotFound);
  let { country, sessionId, token, isExpired } = results[0];
  if (isExpired) {
    return;
  }

  const url = 'https://api.depop.com/api/v1/users/checkin/';
  try {
    const headers = {
      'Accept': '*/*',
      'Accept-Encoding': 'gzip',
      'Accept-Language': 'en-US',
      'Authorization': 'Bearer ' + token,
      'Content-Type': 'application/json',
      'Depop-UserId': dpUserId,
      'Depop-Session-Id': sessionId,
      'User-Agent': USER_AGENT,
      'X-Country-Code': country
    }
    await axiosWithProxy(dpUserId, url, { method: "PUT", headers, body: JSON.stringify({}) })
    return;
  } catch (e) {
    throw e;
  }
}

exports.getOldEnoughDepopItem = async (dpUserId, maxAge) => {
  try {
    const sql = 'SELECT username AS dpUsername, isExpired FROM depop_accounts WHERE dpUserId=?'
    const [results] = await promisePool.query(sql, [dpUserId]);
    if (results.length === 0)  {
      throw new Error(Strings.dpAccountNotFound);
    }
    let { dpUsername, isExpired } = results[0];
    if (isExpired) {
      throw new Error(Strings.dpAccountExpired);
    }
    const relistFile = utils.getDepopRelistFile(dpUserId);
    const blockedFile = utils.getDepopBlockedFile(dpUserId);
    const [relistData, blockedData] = await Promise.all([
      utils.readJsonFromFile(relistFile, 'DP_' + dpUsername, 'getOldEnoughDepopItems'),
      utils.readJsonFromFile(blockedFile, 'DP_' + dpUsername, 'getOldEnoughDepopItems')
    ])

    if (blockedData && utils.dateDiffInDays(new Date(blockedData.updatedAt), new Date()) >= 2) {
      await utils.writeJsonToFile(blockedFile, { items: [], updatedAt: new Date() }, 'DP_' + dpUsername, 'getOldEnoughDepopItems');
    }
    if (relistData && (relistData.items?.length > 0 || utils.dateDiffInHours(new Date(relistData.updatedAt), new Date()) < 1)) {
      return relistData.items?.[0];
    }

    let lastOffsetId = '';
    let availableItems = [];
    while(true) {
      const resp = await this.getDepopItemsInCloset(dpUserId, lastOffsetId);
      if (!resp) {
        break;
      }
      const { meta, objects } = resp;
      const oldItems = objects.filter(product => product.status === 'S' && !blockedData?.items.includes(product.id) && utils.dateDiffInDays(new Date(product.created_date), new Date()) >= maxAge);
      if (oldItems.length === 0 && !meta.end) {
        lastOffsetId = meta.last_offset_id;
        continue;
      }
      availableItems = _.clone(oldItems);
      break;
    }
    
    // remove relists blacklist items
    let relistBlacklistSQL = `SELECT itemId as id  FROM relisting_blacklist WHERE marketUserId=? AND market=?`;
    const [relistBlacklistResults] = await promisePool.query(relistBlacklistSQL, [`${dpUserId}`, MARKETS.depop]);

    availableItems = _.differenceBy(availableItems, relistBlacklistResults, 'id');

    availableItems = availableItems.map(i => { 
      const picFormats = Object.values(i.pictures_data[0].formats);
      const widthArr = picFormats.map(p => p.width);
      const minWidth = Math.min(...widthArr);
      const minWidthPic = picFormats.find(p => p.width === minWidth).url;
      return {
        slug: i.slug, 
        id: i.id, 
        picture: minWidthPic, 
        title: _.truncate(i.description, { length: 24, separator: " " }), 
        dateCreated: i.created_date 
      }
    })
    if (availableItems.length === 0) {
      utils.writeLog("DP_" + dpUsername, "No old depop item to relist: " + JSON.stringify({ maxAge }));
    }
    await utils.writeJsonToFile(relistFile, { items: availableItems, updatedAt: new Date() }, 'DP_' + dpUsername, 'getOldEnoughDepopItem');
    return availableItems[0];
  } catch(e) {
    throw e;
  }
}

exports.runDepopRelist = async (dpUserId, dpUsername, maxAge, skipItemsWithLikes) => {
  const relistFile = utils.getDepopRelistFile(dpUserId);
  let oldItem;
  try {
    oldItem = await this.getOldEnoughDepopItem(dpUserId, maxAge);
    if (oldItem) {
      const { id: oldItemId, slug: oldItemSlug, title, picture, dateCreated } = oldItem
      if (fs.existsSync(relistFile)) {
        const data = await utils.readJsonFromFile(relistFile, 'DP_' + dpUsername, 'runDepopRelist');
        if (data && data.items.length > 0) {
          await utils.writeJsonToFile(relistFile, { updatedAt: data.updatedAt, items: data.items.filter(i => i.id !== oldItemId) });
        }
      }
      utils.writeLog("DP_" + dpUsername, "Try Relisting: " + JSON.stringify({ oldItemId, oldItemSlug }));
      const { id: newItemId, slug: newItemSlug } = await this.relistDepopItem(oldItemId, dpUserId, skipItemsWithLikes);
      utils.writeLog("DP_" + dpUsername, "Result of Relisting: " + JSON.stringify({ oldItemId, oldItemSlug, newItemId, newItemSlug }));
      if (newItemSlug) {
        try {
          await this.delistItemOnDepop(oldItemId, dpUserId);
          return { success: true, data: { oldItemId, newItemId, oldItemSlug, newItemSlug, title, picture, dateCreated } };
        } catch (e) {}
        try {
          await this.delistItemOnDepop(newItemId, dpUserId);
          return { success: true }
        } catch (e) {}
      } else {
        try {
          await this.delistItemOnDepop(newItemId, dpUserId);
          return { success: true }
        } catch (e) {}
      }
      console.log("Duplicated depop relisting: ", { oldItem, oldItemSlug, newItemId, newItemSlug });
      utils.writeLog("DP_" + dpUsername, "Duplicated relisting: " + JSON.stringify({ oldItemId, oldItemSlug, newItemId, newItemSlug }));
      const duplicatedIdFile = utils.getDepopDuplicatedIdFile();
      
      let data = [{ oldId: newItemId, newId: newItemId, oldItemSlug, newItemSlug, dpUserId, duplicatedDate_EST: moment().tz('America/New_York').format('YYYY-MM-DD HH:mm:ss') }];
      if (fs.existsSync(duplicatedIdFile)) {
        const oldData = await utils.readJsonFromFile(duplicatedIdFile, 'DP_' + dpUsername, 'delistItemOnDepop');
        data = [...data, ...oldData];
      }
      await utils.writeJsonToFile(duplicatedIdFile, data, 'DP_' + dpUsername, 'delistItemOnDepop');
      return { success: false, message: 'Duplicated relisting', data: { oldItemSlug, newItemSlug } }
    } else {
      return { success: true };
    }
  } catch (e) {
    const message = e.response?.data?.message ?? e.message
    utils.writeLog('DP_' + dpUsername, message + JSON.stringify({ method: 'relistOnDepop', oldItem }));
    return { success: false, message, data: oldItem };
  }
}

exports.relistDepopItem = async (itemId, dpUserId, skipItemsWithLikes) => {
  const sql = 'SELECT userId, token, sessionId, country, isExpired, cookie FROM depop_accounts WHERE dpUserId=?'
  const [results] = await promisePool.query(sql, [dpUserId]);
  if (results.length === 0) {
    throw new Error(Strings.dpAccountNotFound);
  }
  let { userId, token, sessionId, country, isExpired, cookie } = results[0];
  if (isExpired) {
    throw new Error(Strings.dpAccountExpired);
  }

  const downloadDir = 'public/relists/depop/' + dpUserId + '/' + itemId;
  await fs.ensureDir(downloadDir);
  let itemDetails, pictureIds;
  try {
    if (!itemDetails) {
      itemDetails = await this.getDepopItemDetails(dpUserId, itemId);
    }
    if (!itemDetails || !itemDetails.id) {
      throw new Error ("Failed to retrieve item's ID");
    }
    if (itemDetails.status !== 'S') {
      throw new Error(Strings.notForSale);
    }
    // check the item likes
    if (skipItemsWithLikes && itemDetails.likers_count) {
      throw new Error(Strings.skipRelistingForLikes);
    }
    if (!pictureIds) {
      const pictureUrls = itemDetails.pictures_data.map(picture => {
        const picFormats = Object.values(picture.formats);
        const maxWidth = Math.max(...picFormats.map(p => p.width));
        return picFormats.find(p => p.width === maxWidth).url;
      })
      const fileNames = await Bluebird.map(pictureUrls, async (pictureUrl) => {
        let fileName = utils.makeId(8);
        const fileExt = _.last(_.split(_.last(_.split(pictureUrl, '/')), '.'));
        fileName = fileName + '.' + fileExt;
        try {
          await utils.downloadFile(pictureUrl, downloadDir, fileName);
          return fileName;
        } catch (e) {
          throw e;
        }
      })
      
      pictureIds = await this.uploadPicturesOnDepop(dpUserId, downloadDir, fileNames)
    }
    
    const url = 'https://api.depop.com/api/v2/products/';
    const headers = {
      'Accept': 'application/vnd.depop.v2+json',
      'Accept-Language': 'en-US',
      'Accept-Encoding': 'gzip',
      'Authorization': 'Bearer ' + token,
      'X-Country-Code': country,
      'Content-Type': 'application/json',
      'Depop-UserId': dpUserId,
      'user-agent': USER_AGENT,
      'depop-session-id': sessionId
    }
    if (cookie) {
      headers.cookie = cookie;
    }
    const postPayload = {
      description: itemDetails.description,
      boost: {
        status: "inactive"
      },
      share_on_tw: false,
    }
    postPayload['group'] = itemDetails['group'];
    postPayload['gender'] = itemDetails['gender'];
    postPayload['is_kids'] = itemDetails['is_kids'] ?? null;
    if (!itemDetails['product_type']) {
      throw new Error("You cannot list under the selected category. Please choose a different one.")
    }
    postPayload['product_type'] = itemDetails['product_type'];
    postPayload['attributes'] = itemDetails['attributes'];
    if (itemDetails['variant_set']) {
      postPayload['variant_set'] = itemDetails['variant_set'];
    } else {
      postPayload['quantity'] = itemDetails['quantity'];
    }
    if (itemDetails['variants']) {
      postPayload['variants'] = itemDetails['variants'];
      if (_.isEmpty(postPayload['variants']) && !postPayload['quantity']) {
        postPayload['quantity'] = 1;
      }
    }
    
    if (itemDetails['brand']) {
      postPayload['brand'] = itemDetails['brand'];
    }
    postPayload['condition'] = itemDetails['condition'];
    postPayload['colour'] = itemDetails['colour'];
    postPayload['source'] = itemDetails['source'];
    postPayload['age'] = itemDetails['age'];
    postPayload['style'] = itemDetails['style'];
    postPayload['categories'] = itemDetails['categories'];
    if (itemDetails['address']) {
      postPayload['address'] = itemDetails['address'];
    }
    
    postPayload['shipping_methods'] = itemDetails['shipping_methods'];
    
    if (itemDetails['country'] === 'CA') {
      postPayload['place_data'] = {
        formatted_address: "Canada",
        geometry: {
          location: {
            lat: 55.5859012851966,
            lng: -105.750595856519
          }
        },
        address_components: [
          {
              "short_name": "CA",
              "long_name": "Canada",
              "types": [
                  "country",
                  "political"
              ]
          }
        ]
      }
    } else if (itemDetails['country'] === 'US') {
      postPayload['place_data'] = {
        formatted_address: "United States",
        geometry: {
          location: {
            lat: 39.3812661305678,
            lng: -97.9222112121185
          }
        },
        address_components: [
          {
            "short_name": "US",
            "types": [
                "country",
                "political"
            ],
            "long_name": "United States"
          }
        ]
      }
      const addresses = itemDetails['address'].split(',');
      if (addresses.length > 1) {
        let city = _.join(_.dropRight(addresses), ", ")
        const DEPOP_US_cities = await fs.readJSON('depop_apis/US-cities.json');
        city = DEPOP_US_cities.find(d => d.address.includes(city));
        if (city) {
          postPayload.place_data.geometry.location.lat = city.geoLat;
          postPayload.place_data.geometry.location.lng = city.geoLng;
          postPayload.place_data.formatted_address = itemDetails['address'];
        }
      }
    } else if (itemDetails['country'] === 'GB') {
      postPayload['place_data'] = {
        formatted_address: "United Kingdom",
        geometry: {
          location: {
            lat: 54.2379333607472,
            lng: -2.36966957036279
          }
        },
        address_components: [
          {
            "short_name": "GB",
            "types": [
                "country",
                "political"
            ],
            "long_name": "United Kingdom"
          }
        ]
      }
      const addresses = itemDetails['address'].split(',');
      if (addresses.length > 1) {
        let city = _.join(_.dropRight(addresses), ", ")
        const DEPOP_GB_cities = await fs.readJSON('depop_apis/UK-cities.json');
        city = DEPOP_GB_cities.find(d => d.address.includes(city));
        if (city) {
          postPayload.place_data.geometry.location.lat = city.geoLat;
          postPayload.place_data.geometry.location.lng = city.geoLng;
          postPayload.place_data.formatted_address = itemDetails['address'];
        }
      }
    }
    postPayload['price_currency'] = itemDetails['price_currency'];
    //relist with original price
    postPayload['price_amount'] = itemDetails['prices']?.['original_price']?.['price'] ?? itemDetails['price_amount']; 
    postPayload['national_shipping_cost'] = itemDetails['national_shipping_cost'];
    if (itemDetails['international_shipping_cost']) {
      postPayload['international_shipping_cost'] = itemDetails['international_shipping_cost']
    }
    
    const params = {
      ...postPayload,
      listing_lifecycle_id: uuid.v4(),
      pictures: pictureIds,
    }
    const resp = await axiosWithProxy(dpUserId, { url, headers, method: "POST", data: params }, userId)
    const newItemId = resp.id;
    const {error_message, error_description} = resp;
    if (error_message || error_description || !newItemId) {
      const err = error_message || error_description || "Failed to retrieve item's ID";
      throw new Error(err)
    }
    await utils.waitInMilliSec(3000);
    try {
      let newItemDetails = await this.getDepopItemDetailsFromCloset(dpUserId, newItemId);
      if (!newItemDetails) {
        newItemDetails = await this.getDepopItemDetails(dpUserId, newItemId);
      }
      return { id: newItemId, slug: newItemDetails.slug };
    } catch {
      return { id: newItemId };
    }
  } catch(e) {
    throw e;
  } finally {
    fs.rm(downloadDir, { recursive: true, force: true });
  }
}

exports.updateDepopCategories = async () => {
  const DEPOP_PROD_ATTRIBUTES = await fs.readJSON('depop_apis/depop-product-attributes.json');
  const { group, department } = DEPOP_PROD_ATTRIBUTES;
  
  const vectorPromises = [];
  department.forEach(d => {
    const groups = group.filter(g => g.department.includes(d.id));
    groups.forEach(g => {
      const { productTypes } = g;
      productTypes.forEach(pT => {
        const hierarchy = `${_.capitalize(d.id)} > ${g.nameI18N.enUs ?? g.nameI18N.en} > ${pT.nameI18N.enUs ?? pT.nameI18N.en}`;
        
      })
    })
  })
  
  const data = await Bluebird.map(vectorPromises, async promise => {
    return await promise;
  }, { concurrency: 20 });
  await fs.writeJSON('depop_apis/depop-embeddings.json', data);
  console.log("Done");
}

exports.getFutureRelistings = async (userId) => {
  let sql = 'SELECT enabled, maxAge, relistedCount FROM relisting_settings WHERE userId=? AND market=?; ' +
            'SELECT dpUserId, username AS dpUsername, country, isExpired FROM depop_accounts WHERE userId=?;' + 
            'SELECT oldItemId FROM relisting_logs WHERE userId=? AND market=? LIMIT 20; ' +
            'SELECT itemId FROM relisting_blacklist WHERE userId=? AND market=?; ' +
            'SELECT relistingCount FROM users WHERE id=?'
  const [[settings, dpAccounts, relistingLogs, blackLists, users]] = await promisePool.query(sql, [userId, MARKETS.depop, userId, userId, MARKETS.depop, userId, MARKETS.depop, userId]);
  const futureRelistingKeys = Object.keys(FUTURE_RELISTING_IN_DAYS);
  const emptyRelistings = _.zipObject(futureRelistingKeys, [[], [], []]);
  if (settings.length === 0 || dpAccounts.length === 0 || users.length === 0) {
    return emptyRelistings;
  }
  const { enabled, maxAge, relistedCount } = settings[0];
  if (!enabled) {
    return emptyRelistings;
  }
  const { dpUserId, dpUsername, country, isExpired } = dpAccounts[0];
  if (isExpired) {
    return emptyRelistings;
  }
  const { relistingCount: maxRelistingCount } = users[0];
  const blackItemIds = blackLists.map(b => b.itemId);
  const futureRelistsFile = utils.getDepopFutureRelistFile(dpUserId);
  const futureRelistData = await utils.readJsonFromFile(futureRelistsFile, 'DP_' + dpUsername, 'getFutureRelistings');
  if (!futureRelistData || !moment().isSame(moment(futureRelistData.updatedAt), 'day')) {
    // Get future relistings
    const blockedData = await utils.readJsonFromFile(utils.getDepopBlockedFile(dpUserId), 'DP_' + dpUsername, 'getFutureRelistings');
    let lastOffsetId = '';
    let availableItems = [];
    const maxCountIn7Days = relistedCount >= maxRelistingCount ? 6 * maxRelistingCount : 7 * maxRelistingCount;
    while(true) {
      const resp = await this.getDepopItemsInCloset(dpUserId, lastOffsetId);
      if (!resp) {
        break;
      }
      const { meta, objects } = resp;
      const oldItems = objects.map(product => {
        if (product.status !== 'S') {
          return null;
        }
        if (blockedData?.items?.includes(product.id)) {
          return null;
        }
        if (blackItemIds?.includes(product.id)) {
          return null;
        }
        if (utils.dateDiffInDays(new Date(product.created_date), new Date()) < maxAge) {
          return null;
        }
        const picFormats = Object.values(product.pictures_data[0].formats);
        const widthArr = picFormats.map(p => p.width);
        const minWidth = Math.min(...widthArr);
        const minWidthPic = picFormats.find(p => p.width === minWidth).url;
        return {
          slug: product.slug, 
          id: product.id, 
          picture: minWidthPic, 
          title: _.truncate(product.description, { length: 24, separator: " " }), 
          dateCreated: product.created_date,
          price: product.price_amount,
          currency: product.price_currency,
          market: MARKETS.depop,
          country
        }
      });
      availableItems.push(..._.compact(oldItems));
      if (availableItems.length >= maxCountIn7Days || meta.end) {
        availableItems = _.take(availableItems, maxCountIn7Days);
        break;
      }

      lastOffsetId = meta.last_offset_id;
    }
    sql = 'SELECT relistedCount FROM relisting_settings WHERE userId=? AND market=?'
    const [relistingSettings] = await promisePool.query(sql, [userId, MARKETS.depop]);
    const todayRelistingCount = maxRelistingCount - relistingSettings[0].relistedCount;
    const tmwRelistingCount = maxRelistingCount;
    const in5DaysRelistingCount = 5 * maxRelistingCount;
    const todayRelistings = _.take(availableItems, todayRelistingCount);
    const tmwRelistings = _.slice(availableItems, todayRelistingCount, todayRelistingCount + tmwRelistingCount);
    const in5DaysRelistings = _.slice(availableItems, todayRelistingCount + tmwRelistingCount, todayRelistingCount + tmwRelistingCount + in5DaysRelistingCount);
    const futureRelistings = { 
      [futureRelistingKeys[0]]: todayRelistings, 
      [futureRelistingKeys[1]]: tmwRelistings, 
      [futureRelistingKeys[2]]: in5DaysRelistings, 
      updatedAt: new Date() 
    }
    await utils.writeJsonToFile(futureRelistsFile, futureRelistings, "DP_" + dpUsername, 'getFutureRelistings')
    return futureRelistings;
  } else {
    let todayFutureRelists = futureRelistData[futureRelistingKeys[0]];
    const todayRelistedOldIds = relistingLogs.map(r => r.oldItemId);
    todayFutureRelists = todayFutureRelists?.filter(r => !todayRelistedOldIds.includes(r.id))
    const futureRelistings = {
      ...futureRelistData,
      [futureRelistingKeys[0]]: todayFutureRelists,
      updatedAt: new Date()
    }
    await utils.writeJsonToFile(futureRelistsFile, futureRelistings, "DP_" + dpUsername, 'getFutureRelistings')
    return futureRelistings;
  }
}

exports.getValidDepopItemLink = async (req, res) => {
  try {
    const validateResp = await utils.validateRequestBody(req.query, ['itemURL']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { itemURL } = req.query;
    const { data: strHTML } = await axios.get(itemURL);
    const matches = strHTML.match(/depop.com\/products\/.+\?/);
    if (!matches || matches.length <= 0) {
      throw new Error("Failed to get the redirect URL");
    }
    const redirectUrl = `https://www.${matches[0]}`;
    return res.json({ success: true, data: { url: redirectUrl.split("?")[0] } });
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getDepopProductIdFromSlug = async (req, res) => {
  try {
    const validateResp = await utils.validateRequestBody(req.query, ['dpUserId', 'slug']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    
    const { dpUserId, slug } = req.query;
    
    const sql = 'SELECT userId, username, country, token, sessionId, deviceId, isExpired FROM depop_accounts WHERE dpUserId=?';
    const [results] = await promisePool.query(sql, [dpUserId]);
    if (results.length === 0) {
      return res.status(400).json({ success: false, message: Strings.dpAccountNotFound });
    }
    
    let { token, sessionId, deviceId, userId, isExpired } = results[0];
    if (isExpired) {
      return res.status(400).json({ success: false, message: Strings.dpAccountExpired });
    }
    
    let headers = {
      'Accept': 'application/json, text/plain, */*',
      'Accept-Encoding': 'gzip, deflate, br',
      'Accept-Language': 'en-US,en;q=0.9',
      'Content-Type': 'application/json',
      'Origin': 'https://www.depop.com',
      'Referer': 'https://www.depop.com/',
      'User-Agent': USER_AGENT,
      'depop-device-id': deviceId,
      'depop-session-id': sessionId,
      'X-Garage-bundle-id': 'com.depop',
      'Authorization': 'Bearer ' + token
    }
    
    const response = await axiosWithProxy(dpUserId, {
      url: `https://webapi.depop.com/api/v2/product/userProductView/${slug}/?lang=en`,
      headers,
      method: 'GET',
      timeout: 30000
    }, userId);

    return res.json({ success: true, data: response });
    
  } catch (e) {
    console.log('Error in getProductIdFromSlug:', e);
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.checkDepopClosetDuplicates = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ["userId", "dpUserId","properties"]);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { userId, dpUserId, properties } = req.query;
  try {
    const { description, price, size, colors } = properties;
    if (!description && !price && !size ) {
      return res.status(400).json({
        success: false,
        message: "You need to check at least 1 property.",
      });
    }

    const [ableToRelist, isTesterOrTrial] = await Promise.all([
      utils.isSubscribedAnyPlan(userId, RELISTING_ALLOWED_PLANS),
      utils.isTesterOrTrial(userId)
    ])
    if (!ableToRelist && !isTesterOrTrial) {
      return res.status(400).json({ success: false, message: "You need to have a subscription to use this feature."});
    }
    const allListings = await utils.redis.get(`allDepopListings_${dpUserId}`);
    let items = []
    if (allListings) {
      items = JSON.parse(allListings);
    } else {
      await utils.redis.del(`allDepopListings_${dpUserId}`);

      this.getAllDepopClosets(dpUserId)
      .then(async(listings) => {
        // const message = `Depop Duplicate Check Results are ready.`;
        // const notifPromise = utils.sendFCM(userId, 'Depop Duplicate Check Results', message, 'Important');
        // const listingCachePromise = utils.redis.setex(`allDepopListings_${dpUserId}`, 60 * 60, JSON.stringify(listings));
        // await Promise.all([notifPromise, listingCachePromise]);
        await utils.redis.setex(`allDepopListings_${dpUserId}`, 60 * 60, JSON.stringify(listings));
        return
      })
      
      return res.status(400).json({ success: false, message: "Please come back later. We are still fetching your closet listings."})    
    }

    let descDuplicates = [];
    let priceDuplicates = [];
    let sizeDuplicates = [];
    let colorDuplicates = [];

    if (description == 'true') {
      descDuplicates = utils.getDuplicates(items, "description");
      if (descDuplicates) {
        items = _.filter(items, (it) => descDuplicates.includes(JSON.stringify(it.description)));
      }
    }
    if (price == 'true') {
      priceDuplicates = utils.getDuplicates(items, "price_amount");
      if (priceDuplicates) {
        items = _.filter(items, (it) => priceDuplicates.includes(JSON.stringify(it.price_amount)));
      }
    }
    if (size == 'true') {
      sizeDuplicates = utils.getDuplicates(items, "variants");
      if (sizeDuplicates) {
        items = _.filter(items, (it) => sizeDuplicates.includes(JSON.stringify(it.variants)));
      }
    }
    if (colors == 'true') {
      colorDuplicates = utils.getDuplicates(items, "colour");
      if (colorDuplicates) {
        items = _.filter(items, (it) => colorDuplicates.includes(JSON.stringify(it.colour)));
      }
    }
    await utils.redis.del(`allDepopListings_${dpUserId}`);
    return res.json({ success: true, data: items });
  } catch (e) {
    return res.status(400).json({success: false, message: e.message}) 
  };
};

const validateDepopAccount = async (dpUserId, userId, country) => {
  //check if the depop account is already used
  let sql = 'SELECT id FROM depop_accounts WHERE dpUserId=?';
  const [results] = await promisePool.query(sql, [dpUserId]);
  if (results.length > 0) {
    if (results[0].userId !== userId) {
      throw new Error("Your Depop account is already linked to another user.");
    }
    throw new Error("Your Depop account is already linked to your account.");
  }

  //validate depop and make sure no other depop account from the same country exists
  sql = 'SELECT id, country FROM depop_accounts WHERE userId=? AND country=?';
  const [existingAccounts] = await promisePool.query(sql, [userId, country]);
  if (existingAccounts.length > 0) {
    throw new Error("You have already linked a Depop account from the same country.");
  }

  return true;
}

exports.importDepopFromPauseAccount = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'dpUserId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  let { userId, dpUserId } = req.body;

  userId = Number(userId);

  try {
    const allPauseAccounts = await utils.getAllPausedAccounts(userId, MARKETS.depop);
    let targetPauseAccount = allPauseAccounts.find(acc => acc.dpUserId === dpUserId);
    if (!targetPauseAccount) {
      return res.status(400).json({ success: false, message: Strings.dpAccountNotFound });
    }
    let { username, country, firstName, lastName, token, isExpired } = targetPauseAccount;

    await validateDepopAccount(dpUserId, userId, country)

     //remove id of targetPauseAccount to avoid duplicate key error
    delete targetPauseAccount.id;

    //insert into depop_accounts
    let sql = 'INSERT INTO depop_accounts (userId, dpUserId, username, email, password, country, firstName, lastName, initials, token, cookie, sessionId, deviceId, userAgent, refresherEnabled, refresherSpeed, isExpired, isEnabled2FA, proxy, proxyPort, proxySid, expiredReason)'
            + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
    const params = [ userId, targetPauseAccount.dpUserId, targetPauseAccount.username, targetPauseAccount.email, targetPauseAccount.password, targetPauseAccount.country,
                     targetPauseAccount.firstName, targetPauseAccount.lastName, targetPauseAccount.initials, targetPauseAccount.token, targetPauseAccount.cookie,
                     targetPauseAccount.sessionId, targetPauseAccount.deviceId, targetPauseAccount.userAgent, targetPauseAccount.refresherEnabled,
                     targetPauseAccount.refresherSpeed, targetPauseAccount.isExpired, targetPauseAccount.isEnabled2FA, targetPauseAccount.proxy,
                     targetPauseAccount.proxyPort, targetPauseAccount.proxySid, targetPauseAccount.expiredReason ];
    await promisePool.query(sql, params);

    sql = 'SELECT id, dpUserId FROM observers WHERE userId=?'
    const [observerResults] = await promisePool.query(sql, [userId]);
    
    sql = utils.getObserverQueryFromMarketId(observerResults?.[0]?.id, userId, observerResults?.[0]?.dpUserId, userId, country, "dpUserId", "dpObservedAt");

    await utils.deletePausedAccount(targetPauseAccount, MARKETS.depop);

    return res.status(200).json({ success: true, data: { userInfo: { username, country, firstName, lastName, isExpired}, token }});
  } catch (e) {
    console.error("===== error in importMercariFromPauseAccount:", e);
    let message = e.message;  
    if (e?.response?.data?.message) {
      message = e.response.data.message;
    }
    return res.status(400).json({ success: false, message: message });
  }
}

exports.getDepopLinkedAccounts = async (req, res) => {
  try {
    const validateResp = await utils.validateRequestBody(req.query, ['userId']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { userId } = req.query;
    const sql = 'SELECT id, dpUserId, username, country, img, isExpired, selected FROM depop_accounts WHERE userId=?'
    const [accounts] = await promisePool.query(sql, [userId]);
    const accountsWithPicture = accounts.map(({ img, ...account }) => ({
      ...account,
      picture: img
    }));
    return res.json({ success: true, data: accountsWithPicture })
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.updateSelectedDepop = async (req, res) => {
  try {
    const validateResp = await utils.validateRequestBody(req.body, ['userId', 'dpUserId']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { userId, dpUserId } = req.body;
    let sql = 'UPDATE depop_accounts SET selected=0 WHERE userId=? AND selected=1'
    await promisePool.query(sql, [userId]);

    sql = 'UPDATE depop_accounts SET selected=1 WHERE userId=? AND dpUserId=?'
    await promisePool.query(sql, [userId, dpUserId]);
    return res.json({ success: true })
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getDepopOTLSettings = async (req, res) => {
  try {
    const validateResp = await utils.validateRequestBody(req.query, ['dpUserId']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { dpUserId } = req.query;
    let sql = `SELECT username, userId FROM depop_accounts WHERE dpUserId=?`;
    
    const [accounts] = await promisePool.query(sql, [dpUserId]);
    if (accounts.length === 0) {
      return res.status(400).json({ success: false, message: "Cannot find the Depop account." });
    }
    
    const { username, userId } = accounts[0];
    
    const isEnabled = await utils.getStatusAutomation(userId, MARKETS.depop, username);
    
    if (!isEnabled) {
      return res.json({ success: true, data: {} })
    }
    
    sql = 'SELECT * FROM depop_otl_settings WHERE dpUserId=?';
    const [results] = await promisePool.query(sql, [dpUserId]);
    
    const settings = results[0] ?? {};
    
    // Map database fields to API response with defaults and transformations
    const responseData = {
      enabled: settings.enabled ?? 0,
      discountPercentage: settings.discountPercentage ?? 5,
      maxDiscountAllowedPercentage: settings.maxDiscountAllowedPercentage ?? settings.max_discount_allowed_percentage ?? 50,
      resendAfterExpire: settings.resendAfterExpire ?? settings.resend_after_expire ?? 0,
      allowAgainAfter24Hours: (settings.resendAfterExpire ?? settings.resend_after_expire ?? 0) === 1,
      minItemAgeForOffer: settings.minItemAgeForOffer ?? settings.min_item_age_for_offer ?? 1,
      minLikersForOffer: settings.minLikersForOffer ?? settings.min_likers_for_offer ?? 1,
      offerFilters: settings.offerFilters ?? 0
    };
    
    return res.json({ success: true, data: responseData })
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getDepopOTLLogs = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['dpUserId']);
  if (!validateResp.success) return res.status(400).json(validateResp);

  const { dpUserId, page = 1, limit = 100 } = req.query;
  const parsedLimit = parseInt(limit);
  const offset = (parseInt(page) - 1) * parsedLimit;

  const sql = `
    SELECT *, TIMESTAMPDIFF(SECOND, createdAt, NOW()) diff 
    FROM depop_otl_logs 
    WHERE dpUserId = ? 
    ORDER BY createdAt DESC
    LIMIT ? OFFSET ?
  `;

  const [logs] = await promisePool.query(sql, [dpUserId, parsedLimit + 1, offset]);

  const hasMore = logs.length > parsedLimit;
  if (hasMore) logs.pop();

  const successful = logs.filter(log => log.error === null);
  const failed = logs.filter(log => log.error !== null);

  return res.json({ 
    success: true, 
    data: { successful, failed },
    pagination: {
      page: parseInt(page),
      limit: parsedLimit,
      hasMore
    }
  });
}

exports.cleanDepopOTLLogs = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['dpUserId']);
  if (!validateResp.success) return res.status(400).json(validateResp);

  const { dpUserId, daysOld = 30, batchSize = 1000 } = req.query;

  const sql = `
    DELETE FROM depop_otl_logs 
    WHERE dpUserId = ? 
    AND createdAt < NOW() - INTERVAL ? DAY
    LIMIT ?
  `;

  let totalDeleted = 0;
  let deletedInBatch;

  do {
    const [result] = await promisePool.query(sql, [dpUserId, parseInt(daysOld), parseInt(batchSize)]);
    deletedInBatch = result.affectedRows;
    totalDeleted += deletedInBatch;
  } while (deletedInBatch === parseInt(batchSize));

  return res.json({ 
    success: true, 
    deletedCount: totalDeleted 
  });
}

exports.updateDepopOTLSettings = async (req, res) => {
  try {
    const validateResp = await utils.validateRequestBody(req.body, [
      'userId', 
      'dpUserId', 
      'enabled', 
      'discountPercentage', 
      'resendAfterExpire'
    ]);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { 
      userId, 
      dpUserId, 
      enabled, 
      discountPercentage, 
      resendAfterExpire,
      maxDiscountAllowedPercentage,
      minItemAgeForOffer,
      minLikersForOffer,
      offerFilters
    } = req.body;
    
    // Validate offerFilters (0 or 1)
    if (offerFilters !== undefined && offerFilters !== null) {
      const filters = Number(offerFilters);
      if (Number.isNaN(filters) || (filters !== 0 && filters !== 1)) {
        return res.status(400).json({
          success: false,
          message: 'offerFilters should be 0 (disabled) or 1 (enabled).'
        });
      }
    }
    
    // Validate discountPercentage (5-95)
    if (discountPercentage !== undefined && discountPercentage !== null) {
      const discount = Number(discountPercentage);
      if (Number.isNaN(discount) || discount < 5 || discount > 95) {
        return res.status(400).json({
          success: false,
          message: 'Discount Percentage should be a number between 5 and 95.'
        });
      }
    }
    
    // Validate maxDiscountAllowedPercentage (0-50)
    if (maxDiscountAllowedPercentage !== undefined && maxDiscountAllowedPercentage !== null) {
      const maxDiscount = Number(maxDiscountAllowedPercentage);
      if (Number.isNaN(maxDiscount) || maxDiscount < 0 || maxDiscount > 50) {
        return res.status(400).json({
          success: false,
          message: 'Maximum Discount Percentage Allowed should be a number between 0 and 50.'
        });
      }
    }
    
    // Validate minItemAgeForOffer (>= 0)
    if (minItemAgeForOffer !== undefined && minItemAgeForOffer !== null) {
      const age = Number(minItemAgeForOffer);
      if (Number.isNaN(age) || age < 0) {
        return res.status(400).json({
          success: false,
          message: 'Minimum Item Age for Offer must be a non-negative number (days).'
        });
      }
    }
    
    // Validate minLikersForOffer (>= 1)
    if (minLikersForOffer !== undefined && minLikersForOffer !== null) {
      const likers = Number(minLikersForOffer);
      if (Number.isNaN(likers) || likers < 1) {
        return res.status(400).json({
          success: false,
          message: 'Minimum Likers for Offer must be a number greater than or equal to 1.'
        });
      }
    }
    
    let sql = `SELECT username FROM depop_accounts WHERE dpUserId=?`;
    
    const [accounts] = await promisePool.query(sql, [dpUserId]);
    if (accounts.length === 0) {
      return res.status(400).json({ success: false, message: "Cannot find the Depop account." });
    }
    const { username } = accounts[0];
    
    const isEnabled = await utils.getStatusAutomation(userId, MARKETS.depop, username);
    
    if (!isEnabled) {
      return res.status(400).json({ success: false, message: "Please enable Depop automation to use OTL feature." });
    }
    
    // Use defaults if not provided
    const finalMaxDiscount = maxDiscountAllowedPercentage !== undefined && maxDiscountAllowedPercentage !== null 
      ? Number(maxDiscountAllowedPercentage) 
      : 50;
    const finalMinAge = minItemAgeForOffer !== undefined && minItemAgeForOffer !== null 
      ? Number(minItemAgeForOffer) 
      : 0;
    const finalMinLikers = minLikersForOffer !== undefined && minLikersForOffer !== null 
      ? Number(minLikersForOffer) 
      : 1;
    const finalOfferFilters = offerFilters !== undefined && offerFilters !== null 
      ? Number(offerFilters) 
      : 0;
    
    // Get existing individualOfferSetting to preserve it
    sql = 'SELECT individualOfferSetting FROM depop_otl_settings WHERE dpUserId=?';
    const [existingSettings] = await promisePool.query(sql, [dpUserId]);
    let offerSettingJson = { individuals: [], exceptions: [] };
    
    if (existingSettings.length > 0 && existingSettings[0].individualOfferSetting) {
      try {
        offerSettingJson = JSON.parse(existingSettings[0].individualOfferSetting);
        if (!offerSettingJson.individuals) offerSettingJson.individuals = [];
        if (!offerSettingJson.exceptions) offerSettingJson.exceptions = [];
      } catch (e) {
        // If parse fails, use empty structure
        offerSettingJson = { individuals: [], exceptions: [] };
      }
    }
    
    // Try camelCase column names first, fallback to snake_case (matching Mercari/eBay pattern)
    sql = `INSERT INTO depop_otl_settings 
           (userId, dpUserId, enabled, discountPercentage, resendAfterExpire, maxDiscountAllowedPercentage, minItemAgeForOffer, minLikersForOffer, offerFilters, individualOfferSetting) 
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) 
           ON DUPLICATE KEY UPDATE 
           enabled=?, 
           discountPercentage=?, 
           resendAfterExpire=?, 
           maxDiscountAllowedPercentage=?, 
           minItemAgeForOffer=?, 
           minLikersForOffer=?,
           offerFilters=?,
           individualOfferSetting=?`;
    
    let queryParams = [
      userId, 
      dpUserId, 
      enabled,
      discountPercentage, 
      resendAfterExpire,
      finalMaxDiscount,
      finalMinAge,
      finalMinLikers,
      finalOfferFilters,
      JSON.stringify(offerSettingJson),
      enabled,
      discountPercentage, 
      resendAfterExpire,
      finalMaxDiscount,
      finalMinAge,
      finalMinLikers,
      finalOfferFilters,
      JSON.stringify(offerSettingJson)
    ];
      await promisePool.query(sql, queryParams);
    return res.json({ success: true });
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getDepopLikersSummary = async (dpUserId) => {
  let sql = 'SELECT token, sessionId, deviceId, cookie, country, userId, isExpired, proxy FROM depop_accounts WHERE dpUserId=?';
  let [accounts] = await promisePool.query(sql, [dpUserId]);
  
  if (accounts.length === 0) {
    throw new Error(Strings.dpAccountNotFound);
  }
  
  let { token, sessionId, deviceId, cookie, country, userId, isExpired, proxy } = accounts[0];
  
  if (isExpired) {
    throw new Error(Strings.dpAccountExpired);
  }
  
  if (!token || !sessionId || !deviceId) {
    throw new Error("Depop account found but missing session data (token, sessionId, or deviceId). Please re-link your Depop account.");
  }
  
  // Check if cookies are empty or need refresh
  if (!cookie || cookie.trim() === '') {
    // Attempt to refresh cookies
    const newCookie = await refreshDepopCookies(dpUserId, token, sessionId, deviceId, proxy, userId);
    
    if (newCookie) {
      cookie = newCookie;
    }
  }
  
  const headers = {
    'Accept': 'application/json, text/plain, */*',
    'Accept-Encoding': 'gzip, deflate, br',
    'Accept-Language': 'en-US,en;q=0.9',
    'Content-Type': 'application/json',
    'Origin': 'https://www.depop.com',
    'Referer': 'https://www.depop.com/',
    'User-Agent': USER_AGENT,
    'depop-device-id': deviceId,
    'depop-session-id': sessionId,
    'X-Garage-bundle-id': 'com.depop',
    'Authorization': 'Bearer ' + token
  };
  
  if (cookie) {
    headers.cookie = cookie;
  }
  
  const allActionableLikes = [];
  let cursor = null;
  let hasMore = true;
  const maxActionableLikes = 5000; 
  const maxIterations = 100; 
  let iterationCount = 0;
  
  // NOTE: We fetch ALL actionable likes, not just last 24h
  // The 24-hour escalation logic is handled in runDepopOTL based on lastOfferSentAt
  
  while (hasMore && iterationCount < maxIterations) {
    iterationCount++;
    
    if (allActionableLikes.length >= maxActionableLikes) {
      console.log(`Reached maximum actionable likes limit (${maxActionableLikes}) for dpUserId: ${dpUserId}`);
      break;
    }
    
    let url = 'https://webapi.depop.com/api/v1/user/likes/notifications/';
    if (cursor) {
      url += `?cursor=${cursor}`;
    }
    
    try {
      const response = await axiosWithProxy(dpUserId, {
        url,
        headers,
        method: 'GET',
        timeout: 30000
      }, userId);
      
      if (response.actionableLikes && Array.isArray(response.actionableLikes)) {
        const actionableLikes = response.actionableLikes.filter(like => like.canSendOffer === true);
        
        // Add all actionable likes (no 24-hour filtering here)
        // The escalation timing is controlled by lastOfferSentAt in runDepopOTL
        allActionableLikes.push(...actionableLikes);
      }
      
      cursor = response.meta?.cursor || null;
      hasMore = response.meta?.hasMore || false;
      
      if (hasMore) {
        await utils.waitInMilliSec(500);
      }
    } catch (e) {
      console.error('Error fetching likers:', e);
      throw new Error(e.response?.data?.message || e.message);
    }
  }
  
  if (iterationCount >= maxIterations && hasMore) {
    console.warn(`Reached maximum iteration limit (${maxIterations}) for dpUserId: ${dpUserId}. There may be more likes available.`);
  }
  
  const productLikesMap = new Map();
  
  allActionableLikes.forEach((like) => {
    const productId = like.product?.id;
    if (productId) {
      if (!productLikesMap.has(productId)) {
        const product = like.product;
        const title = _.truncate(product?.description, { length: 100, separator: " " }) || '';
        let img = null;
        if (product?.picturesData && product.picturesData.length > 0) {
          const firstPic = product.picturesData[0];
          if (firstPic?.formats?.P2?.url) {
            img = firstPic.formats.P2.url;
          } else if (firstPic?.formats?.P5?.url) {
            img = firstPic.formats.P5.url;
          } else {
            const formats = firstPic?.formats;
            if (formats) {
              const firstFormat = Object.values(formats)[0];
              img = firstFormat?.url || null;
            }
          }
        }
        
        productLikesMap.set(productId, {
          count: 0,
          recipientId: null,
          title: title,
          img: img,
          recentLikes: [] // Store recent likes with timestamps
        });
      }
      const productData = productLikesMap.get(productId);
      productData.count += 1;
      
      // Store like with timestamp information for 24-hour filtering
      const likeTimestamp = like.date;
      productData.recentLikes.push({
        likerId: like.sender?.id || null,
        timestamp: likeTimestamp
      });
      
      if (productData.count === 1) {
        productData.recipientId = like.sender?.id || null;
      } else {
        productData.recipientId = null;
      }
    }
  });
  
  const productLikesSummary = Array.from(productLikesMap.entries()).map(([productId, data]) => {
    const result = {
      productId: productId.toString(),
      likesCount: data.count,
      title: data.title,
      img: data.img,
      recentLikes: data.recentLikes || []
    };
    if (data.count === 1 && data.recipientId) {
      result.recipientId = data.recipientId;
    }
    return result;
  });
  
  return {
    totalActionableLikes: allActionableLikes.length,
    productsWithLikes: productLikesSummary.length,
    productLikes: productLikesSummary
  };
}

exports.getDepopShopProducts = async (dpUserId) => {
  let sql = 'SELECT token, sessionId, deviceId, cookie, country, userId, isExpired, proxy FROM depop_accounts WHERE dpUserId=?';
  let [accounts] = await promisePool.query(sql, [dpUserId]);
  
  if (accounts.length === 0) {
    throw new Error(Strings.dpAccountNotFound);
  }
  
  let { token, sessionId, deviceId, cookie, userId, isExpired, proxy } = accounts[0];
  
  if (isExpired) {
    throw new Error(Strings.dpAccountExpired);
  }
  
  if (!token || !sessionId || !deviceId) {
    throw new Error("Depop account found but missing session data (token, sessionId, or deviceId). Please re-link your Depop account.");
  }
  
  // Check if cookies are empty or need refresh
  if (!cookie || cookie.trim() === '') {
    // Attempt to refresh cookies
    const newCookie = await refreshDepopCookies(dpUserId, token, sessionId, deviceId, proxy, userId);
    
    if (newCookie) {
      cookie = newCookie;
    }
  }
  
  const headers = {
    'Accept': 'application/json, text/plain, */*',
    'Accept-Encoding': 'gzip, deflate, br',
    'Accept-Language': 'en-US,en;q=0.9',
    'Content-Type': 'application/json',
    'Origin': 'https://www.depop.com',
    'Referer': 'https://www.depop.com/',
    'User-Agent': USER_AGENT,
    'depop-device-id': deviceId,
    'depop-session-id': sessionId,
    'X-Garage-bundle-id': 'com.depop',
    'Authorization': 'Bearer ' + token
  };
  
  if (cookie) {
    headers.cookie = cookie;
  }
  
  const allProducts = [];
  let cursor = null;
  let hasMore = true;
  const maxProducts = 10000; 
  const maxIterations = 200; 
  let iterationCount = 0;
  
  while (hasMore && iterationCount < maxIterations) {
    iterationCount++;
    
    if (allProducts.length >= maxProducts) {
      console.log(`Reached maximum products limit (${maxProducts}) for dpUserId: ${dpUserId}`);
      break;
    }
    
    let url = 'https://webapi.depop.com/api/v1/shop/products/?lang=en&limit=100';
    if (cursor) {
      url += `&cursor=${cursor}`;
    }
    
    try {
      const response = await axiosWithProxy(dpUserId, {
        url,
        headers,
        method: 'GET',
        timeout: 30000
      }, userId);
      
      if (response.products && Array.isArray(response.products)) {
        allProducts.push(...response.products);
      }
      
      cursor = response.meta?.cursor || null;
      hasMore = !response.meta?.end && !!cursor;
      
      if (hasMore) {
        await utils.waitInMilliSec(500);
      }
    } catch (e) {
      console.error('Error fetching shop products:', e);
      throw new Error(e.response?.data?.message || e.message);
    }
  }
  
  if (iterationCount >= maxIterations && hasMore) {
    console.warn(`Reached maximum iteration limit (${maxIterations}) for dpUserId: ${dpUserId}. There may be more products available.`);
  }
  
  return allProducts;
}

// Helper function to get Depop offer status for a product (Mercari-style pattern)
exports.getDepopOfferStatus = async (dpUserId, productId, recipientId, headers, userId) => {
  try {
    // For single liker, try to get specific offer status
    if (recipientId) {
      const url = `https://webapi.depop.com/api/v2/offers/seller/products/${productId}/offers/?recipient_id=${recipientId}`;
      const response = await axiosWithProxy(dpUserId, {
        url,
        headers,
        method: 'GET',
        timeout: 30000
      }, userId);
      
      if (response?.offers && Array.isArray(response.offers) && response.offers.length > 0) {
        const offer = response.offers[0];
        // Map Depop status to our status
        if (offer.status === 'accepted') return 'ACCEPTED';
        if (offer.status === 'declined') return 'DECLINED';
        if (offer.status === 'expired') return 'EXPIRED';
        if (offer.status === 'cancelled') return 'CANCELLED';
        if (offer.status === 'pending') return 'SENT';
      }
    }
    
    // For multiple likers or if single liker check fails, check all offers for product
    const url = `https://webapi.depop.com/api/v2/offers/seller/products/${productId}/offers/`;
    const response = await axiosWithProxy(dpUserId, {
      url,
      headers,
      method: 'GET',
      timeout: 30000
    }, userId);
    
    if (response?.offers && Array.isArray(response.offers)) {
      // Check if any offer is accepted
      const acceptedOffer = response.offers.find(o => o.status === 'accepted');
      if (acceptedOffer) return 'ACCEPTED';
      
      // Return most recent offer status
      if (response.offers.length > 0) {
        const latestOffer = response.offers[0];
        if (latestOffer.status === 'declined') return 'DECLINED';
        if (latestOffer.status === 'expired') return 'EXPIRED';
        if (latestOffer.status === 'cancelled') return 'CANCELLED';
        if (latestOffer.status === 'pending') return 'SENT';
      }
    }
    
    return null; // No offer found
  } catch (e) {
    // If API call fails, return null (will treat as no prior offer)
    return null;
  }
};

// Helper function to compute next discount (Mercari-style escalation)
// Fixed step increment: 10% (hardcoded)
const computeNextDiscount = (listingDiscountPercentage, lastOfferDiscountPercentage, maxDiscountAllowedPercentage) => {
  // If start% == max%, skip always
  if (listingDiscountPercentage === maxDiscountAllowedPercentage) {
    return null;
  }
  
  // If no prior offer, start with listingDiscountPercentage
  if (!lastOfferDiscountPercentage || lastOfferDiscountPercentage === 0) {
    return listingDiscountPercentage;
  }
  
  // If already at or above max, stop
  if (lastOfferDiscountPercentage >= maxDiscountAllowedPercentage) {
    return null;
  }
  
  // Compute next discount: last + 10% (fixed step)
  const FIXED_STEP = 10;
  let nextDiscount = lastOfferDiscountPercentage + FIXED_STEP;
  
  // Clamp to max
  nextDiscount = Math.min(nextDiscount, maxDiscountAllowedPercentage);
  
  // If nextDiscount <= lastDiscount, skip (shouldn't happen, but safety check)
  if (nextDiscount <= lastOfferDiscountPercentage) {
    return null;
  }
  
  return nextDiscount;
};

exports.runDepopOTL = async (dpUserId) => {
  
  let sql = 'SELECT * FROM depop_otl_settings WHERE dpUserId=?; SELECT username, isExpired FROM depop_accounts WHERE dpUserId=?';
  const [[otlSettings, depopAccounts]] = await promisePool.query(sql, [dpUserId, dpUserId]);
  
  
  if (otlSettings.length === 0) {
    throw new Error(Strings.dpOTLSettingNotFound);
  }
  if (depopAccounts.length === 0) {
    throw new Error(Strings.dpAccountNotFound);
  }
  
  let { username, isExpired } = depopAccounts[0];
  
  if (isExpired) {
    throw new Error(Strings.dpAccountExpired);
  }
  
  let { 
    userId, 
    discountPercentage,
    resendAfterExpire,
    individualOfferSetting,
    maxDiscountAllowedPercentage,
    max_discount_allowed_percentage,
    minItemAgeForOffer,
    min_item_age_for_offer,
    minLikersForOffer,
    min_likers_for_offer
  } = otlSettings[0];
  
  // Use camelCase or snake_case column names (backward compatibility) - Mercari/eBay pattern
  let listingDiscountPercentage = discountPercentage; // start%
  
  // Use camelCase or snake_case column names (backward compatibility)
  const globalMaxDiscount = maxDiscountAllowedPercentage ?? max_discount_allowed_percentage ?? 50;
  const globalMinItemAge = minItemAgeForOffer ?? min_item_age_for_offer ?? 0;
  const globalMinLikers = minLikersForOffer ?? min_likers_for_offer ?? 1;
  
  
  if (!listingDiscountPercentage || listingDiscountPercentage < 0 || listingDiscountPercentage > 50) {
    throw new Error("Invalid listing discount percentage. Must be between 0 and 50.");
  }

  // Load individual OTL settings (matching Mercari pattern)
  let individualSettings = [];
  let blackList = [];
  if (individualOfferSetting) {
    try {
      const offerSettingJson = JSON.parse(individualOfferSetting);
      const individuals = Array.isArray(offerSettingJson?.individuals) ? offerSettingJson.individuals : [];
      // Build individualSettings and blacklist (matching Mercari pattern)
      individualSettings = individuals.filter(i => i.offerSetting?.disableOTL != true) ?? [];
      blackList = individuals
        .filter(i => i.offerSetting?.disableOTL == true)
        .map(b => String(b?.item?.id))
        .filter(id => id && id !== 'undefined' && id !== 'null');
      
    } catch (e) {
      // If JSON parse fails, both are empty (non-blocking)
      console.error('[runDepopOTL] Failed to parse individualOfferSetting:', e.message);
    }
  }
  
  const [likersSummary, allShopProducts] = await Promise.all([
    this.getDepopLikersSummary(dpUserId),
    this.getDepopShopProducts(dpUserId)
  ]);
  
  // CRITICAL: Load existing OTL items from database for Individual Escalation
  // These items may have offers that need escalation even if they don't have recent likes
  sql = 'SELECT listedId, lastOfferSentAt, lastOfferPrice, offerExpiresAt, sentToLikerIds FROM depop_otl_items WHERE dpUserId=?';
  const [existingOTLItems] = await promisePool.query(sql, [dpUserId]);
  
  // Start with products that have recent likes (but exclude blacklisted items)
  let allProductsToProcess = likersSummary.productLikes.filter(p => {
    const productIdStr = String(p.productId);
    if (blackList.includes(productIdStr)) {
      utils.writeLog('DP_' + username, `Excluding blacklisted item with recent likes: ${productIdStr} - "${p.title || 'Unknown'}" (disableOTL: true)`);
      return false;
    }
    return true;
  });
  
  // Add existing OTL items from database (for Individual Escalation)
  // These items may need escalation even without recent likes
  const existingProductIds = new Set(allProductsToProcess.map(p => String(p.productId)));
  
  for (const existingItem of existingOTLItems) {
    const itemId = String(existingItem.listedId);
    
    // Skip if already in list from recent likes
    if (existingProductIds.has(itemId)) {
      continue;
    }
    
    // Skip if blacklisted
    if (blackList.includes(itemId)) {
      continue;
    }
    
    // Find product in shop
    const shopProduct = allShopProducts.find(p => String(p.id) === itemId);
    if (shopProduct) {
      // CRITICAL FIX: Check if this item has likes in likersSummary and include recentLikes
      const likerData = likersSummary.productLikes.find(p => String(p.productId) === itemId);
      
      // Add to processing list for escalation check
      allProductsToProcess.push({
        productId: itemId,
        likesCount: likerData?.likesCount || 0,
        title: _.truncate(shopProduct?.description, { length: 100, separator: " " }) || 'Unknown',
        img: shopProduct?.pictures?.[0]?.[0]?.url || null,
        recipientId: likerData?.recipientId || null,
        recentLikes: likerData?.recentLikes || [], // Include recentLikes for individual escalation
        reason: 'existing_otl_escalation'
      });
      existingProductIds.add(itemId);
    }
  }
  
  // Add items from individual OTL settings that aren't already in the list
  // (these items should be processed even without recent likes)
  // BUT exclude blacklisted items (disableOTL: true)
  if (individualSettings && individualSettings.length > 0) {
    const existingProductIds = new Set(allProductsToProcess.map(p => String(p.productId)));
    
    for (const individualSetting of individualSettings) {
      const itemId = String(individualSetting?.item?.id);
      
      // Skip if item is blacklisted (disableOTL: true) - redundant check but explicit
      if (blackList.includes(itemId)) {
        continue;
      }
      
      if (itemId && itemId !== 'undefined' && itemId !== 'null' && !existingProductIds.has(itemId)) {
        // CRITICAL FIX: Check if this item has likes in likersSummary and include recentLikes
        const likerData = likersSummary.productLikes.find(p => String(p.productId) === itemId);
        
        // Add this item to processing list even without recent likes
        const shopProduct = allShopProducts.find(p => String(p.id) === itemId);
        if (shopProduct) {
          allProductsToProcess.push({
            productId: itemId,
            likesCount: likerData?.likesCount || 0,
            title: individualSetting?.item?.title || _.truncate(shopProduct?.description, { length: 100, separator: " " }) || 'Unknown',
            img: individualSetting?.item?.img || shopProduct?.pictures?.[0]?.[0]?.url || null,
            recipientId: likerData?.recipientId || null,
            recentLikes: likerData?.recentLikes || [], // Include recentLikes for individual escalation
            reason: 'individual_otl_setting'
          });
        }
      }
    }
  }
  
  utils.writeLog('DP_' + username, `Processing ${allProductsToProcess.length} products for OTL`);

  const productsMap = new Map(
    allShopProducts.map(p => [p.id.toString(), p])
  );

  sql = 'SELECT token, sessionId, deviceId, cookie, country FROM depop_accounts WHERE dpUserId=?';
  const [accounts] = await promisePool.query(sql, [dpUserId]);
  if (accounts.length === 0) {
    throw new Error(Strings.dpAccountNotFound);
  }
  let { token, sessionId, deviceId, cookie } = accounts[0];
  const { country } = accounts[0];
  
  
  // Check if cookies are empty or need refresh
  if (!cookie || cookie.trim() === '') {
    
    // Get proxy for cookie refresh
    sql = 'SELECT proxy FROM depop_accounts WHERE dpUserId=?';
    const [proxyResults] = await promisePool.query(sql, [dpUserId]);
    const proxy = proxyResults[0]?.proxy || null;
    
    // Attempt to refresh cookies
    const newCookie = await refreshDepopCookies(dpUserId, token, sessionId, deviceId, proxy, userId);
    
    if (newCookie) {
      cookie = newCookie;
    }
  }
  const headers = {
    'Accept': 'application/json, text/plain, */*',
    'Accept-Encoding': 'gzip, deflate, br',
    'Accept-Language': 'en-US,en;q=0.9',
    'Content-Type': 'application/json',
    'Origin': 'https://www.depop.com',
    'Referer': 'https://www.depop.com/',
    'User-Agent': USER_AGENT,
    'depop-device-id': deviceId,
    'depop-session-id': sessionId,
    'X-Garage-bundle-id': 'com.depop',
    'Authorization': 'Bearer ' + token
  };

  if (cookie) {
    headers.cookie = cookie;
  }

  const offeredItems = [];
  
  if (!allProductsToProcess || !Array.isArray(allProductsToProcess) || allProductsToProcess.length === 0) {
    utils.writeLog('DP_' + username, `No products to process for OTL`);
    return offeredItems;
  }
  
  let processedCount = 0;
  let skippedCount = 0;
  let offeredCount = 0;
  
  for (const productLike of allProductsToProcess) {
    processedCount++;
    const { productId, likesCount, title, img, recipientId, reason } = productLike;
    
    if (!productId) {
      skippedCount++;
      utils.writeLog('DP_' + username, `SKIPPED - Missing Product ID`);
      continue;
    }
    
    const productIdStr = productId?.toString();
    
    // Skip blacklisted items (safety check - should already be filtered out)
    if (blackList.includes(productIdStr)) {
      const skipReason = 'Offers to Likers are turned off for this item (disableOTL: true).';
      utils.writeLog('DP_' + username, `🚫 SKIPPED - Blacklisted (disableOTL) | Item: "${title || 'Unknown'}" | Reason: ${skipReason}`);
      offeredItems.push({
        listedId: productIdStr,
        title: title || 'Unknown',
        img: img || null,
        numOfLikers: likesCount || 0,
        error: skipReason,
        sentAt: new Date() // Time when this was processed
      });
      skippedCount++;
      continue;
    }
    
    const shopProduct = productsMap.get(productIdStr);
    
    // If product not in shop list, try to fetch it individually
    let fetchedProduct = shopProduct;
    if (!fetchedProduct) {
      try {
        const url = `https://api.depop.com/api/v1/products/${productIdStr}/`;
        const productData = await axiosWithProxy(dpUserId, {
          url,
          headers,
          method: 'GET',
          timeout: 30000
        }, userId);
        if (productData && productData.id) {
          fetchedProduct = productData;
        }
      } catch (e) {
        // Failed to fetch product individually
      }
    }
    
    if (!fetchedProduct) {
      const skipReason = 'Product not found (sold or delisted)';
      utils.writeLog('DP_' + username, `SKIPPED - Not Found | Item: "${title || 'Unknown'}" | Reason: ${skipReason}`);
      offeredItems.push({
        listedId: productIdStr,
        title: title || 'Unknown',
        img: img || null,
        error: skipReason,
        sentAt: new Date() // Time when this was processed
      });
      skippedCount++;
      continue;
    }

    // Helper variables for title and img (used throughout)
    // Truncate to 255 chars to fit VARCHAR(255) column, but use 250 to be safe
    const itemTitle = title || _.truncate(fetchedProduct?.description, { length: 250, separator: " " }) || 'Unknown';
    const itemImg = img || fetchedProduct?.pictures?.[0]?.[0]?.url || null;

    const priceAmount = fetchedProduct?.price?.priceAmount || '0';
    const listingPrice = Number.parseFloat(priceAmount).toFixed(2);
    

    if (Number.isNaN(Number.parseFloat(listingPrice)) || Number.parseFloat(listingPrice) <= 0) {
      const skipReason = 'Invalid listing price';
      utils.writeLog('DP_' + username, `SKIPPED - Invalid Price | Item: "${itemTitle}" | Price: ${listingPrice} | Reason: ${skipReason}`);
      offeredItems.push({
        listedId: productIdStr,
        title: itemTitle,
        img: itemImg,
        error: skipReason,
        sentAt: new Date() // Time when this was processed
      });
      skippedCount++;
      continue;
    }

    // Check for individual setting (matching Mercari pattern)
    const individualSetting = individualSettings.find(i => String(i.item?.id) === productIdStr);
    
    if (individualSetting) {
    }
    
    // Determine applied settings (use global defaults, override with individual settings if present) - Mercari pattern
    let appliedMinAgeDays = globalMinItemAge;
    let appliedMinLikers = globalMinLikers;
    let appliedMaxDiscountCap = globalMaxDiscount;
    let appliedListingDiscountPercentage = listingDiscountPercentage;
    
    // Override with individual settings if they exist (Mercari pattern)
    if (individualSetting) {
      const isEnableOfferFilters = individualSetting.offerSetting?.offerFilters;
      
      if (isEnableOfferFilters) {
        // Override min age if provided in individual setting
        if (individualSetting.offerSetting?.minItemAgeForOffer !== undefined && individualSetting.offerSetting?.minItemAgeForOffer !== null) {
          const minItemAgeDays = Number(individualSetting.offerSetting.minItemAgeForOffer);
          if (!Number.isNaN(minItemAgeDays) && minItemAgeDays >= 0) {
            appliedMinAgeDays = minItemAgeDays;
          }
        }
        
        // Override min likers if provided in individual setting
        if (individualSetting.offerSetting?.minLikersForOffer !== undefined && individualSetting.offerSetting?.minLikersForOffer !== null) {
          const minLikersThreshold = Number(individualSetting.offerSetting.minLikersForOffer);
          if (!Number.isNaN(minLikersThreshold) && minLikersThreshold >= 0) {
            appliedMinLikers = minLikersThreshold;
          }
        }
      }
      
      // Apply individual discount settings override (Mercari pattern)
      if (individualSetting.offerSetting?.discountPercentage !== undefined && individualSetting.offerSetting?.discountPercentage !== null) {
        appliedListingDiscountPercentage = Number(individualSetting.offerSetting.discountPercentage);
      }
      
      // Apply individual maxDiscount override (matching Mercari pattern)
      const individualMaxDiscountPercent = individualSetting.offerSetting?.maxDiscountAllowedPercentage;
      if (individualMaxDiscountPercent !== undefined && individualMaxDiscountPercent !== null) {
        appliedMaxDiscountCap = Number(individualMaxDiscountPercent);
      }
    }
    
    // Get existing offer state to calculate next discount
    sql = 'SELECT lastOfferSentAt, lastOfferPrice, offerExpiresAt, sentToLikerIds FROM depop_otl_items WHERE dpUserId=? AND listedId=?';
    const [existingItems] = await promisePool.query(sql, [dpUserId, productIdStr]);
    const existingItem = existingItems?.[0];
    
    // CRITICAL: Skip if no likes (0 likers) - applies to ALL items (new and existing)
    // Can't send offers without recipients, regardless of settings
    // Don't add to offeredItems - just skip silently (won't show in UI)
    if (likesCount === 0) {
      utils.writeLog('DP_' + username, `SKIPPED - No Likers | Item: "${itemTitle}" | Likers: 0 | Reason: Cannot send offers without likers`);
      continue;
    }
    
    // Apply global min item age gate
    if (appliedMinAgeDays > 0) {
      const itemListedAt = shopProduct?.created_date || shopProduct?.createdDate || shopProduct?.dateCreated;
      if (itemListedAt) {
        try {
          const listingDate = new Date(itemListedAt);
          if (!isNaN(listingDate.getTime())) {
            const itemAgeDays = utils.dateDiffInDays(listingDate, new Date());
            if (itemAgeDays < appliedMinAgeDays) {
              const skipReason = `This item is too new to send offers — please try again later. Item age: ${itemAgeDays} days, required: ${appliedMinAgeDays} days.`;
              utils.writeLog('DP_' + username, `Offer Skipped: ${JSON.stringify({ listingId: productIdStr, title: itemTitle, itemAge: itemAgeDays, required: appliedMinAgeDays, reason: 'Item too new' })}`);
              offeredItems.push({
                listedId: productIdStr,
                title: itemTitle,
                img: itemImg,
                numOfLikers: likesCount || 0,
                error: skipReason,
                sentAt: new Date() // Time when this was processed
      });
              continue;
            }
          }
        } catch (e) {
          // If date parsing fails, skip age check (log but don't block)
          console.error('Failed to parse itemListedAt for age check:', { productIdStr, itemListedAt, error: e.message });
        }
      }
    }
    
    // Apply global min likers gate to NEW items only (skip for items with existing offers/escalation)
    if (appliedMinLikers > 0 && !existingItem) {
      if (likesCount < appliedMinLikers) {
        const skipReason = `This item needs more likers before offers can be sent. Current likers: ${likesCount}, required: ${appliedMinLikers}.`;
        utils.writeLog('DP_' + username, `SKIPPED - Not Enough Likers | Item: "${itemTitle}" | Current: ${likesCount}, Required: ${appliedMinLikers} | Reason: ${skipReason}`);
        offeredItems.push({
          listedId: productIdStr,
          title: itemTitle,
          img: itemImg,
          numOfLikers: likesCount || 0,
          error: skipReason,
          sentAt: new Date() // Time when this was processed
      });
        continue;
      }
    }
    
    // Calculate last discount percentage from existing data
    let lastOfferDiscountPercentage = 0;
    if (existingItem?.lastOfferPrice && listingPrice > 0) {
      lastOfferDiscountPercentage = Math.round(((listingPrice - existingItem.lastOfferPrice) / listingPrice) * 100);
    }
    
    // A) Eligibility checks (skip fast)
    // REMOVED: Don't skip entire item if max discount reached - individual escalation logic
    // will handle sending offers to NEW likers at base discount while skipping existing likers at max
    // if (lastOfferDiscountPercentage && lastOfferDiscountPercentage >= appliedMaxDiscountCap) {
    //   const skipReason = `Maximum discount of ${appliedMaxDiscountCap}% has been reached for this item.`;
    //   utils.writeLog('DP_' + username, `SKIPPED - Max Discount Reached | Item: "${itemTitle}" | Current: ${lastOfferDiscountPercentage}%, Max: ${appliedMaxDiscountCap}% | Reason: ${skipReason}`);
    //   offeredItems.push({
    //     listedId: productIdStr,
    //     title: itemTitle,
    //     img: itemImg,
    //     numOfLikers: likesCount || 0,
    //     error: skipReason,
    //     sentAt: new Date() // Time when this was processed
    //   });
    //   skippedCount++;
    //   continue;
    // }
    
    // Skip if listingDiscountPercentage == maxDiscountAllowedPercentage
    if (appliedListingDiscountPercentage === appliedMaxDiscountCap) {
      const skipReason = `Starting discount (${appliedListingDiscountPercentage}%) equals maximum discount (${appliedMaxDiscountCap}%).`;
      utils.writeLog('DP_' + username, `SKIPPED - Start Equals Max | Item: "${itemTitle}" | Start: ${appliedListingDiscountPercentage}%, Max: ${appliedMaxDiscountCap}% | Reason: ${skipReason}`);
      offeredItems.push({
        listedId: productIdStr,
        title: itemTitle,
        img: itemImg,
        numOfLikers: likesCount || 0,
        error: skipReason,
        sentAt: new Date() // Time when this was processed
      });
      skippedCount++;
      continue;
    }

    // D) Compute next discount (for logging purposes only with individual escalation)
    // Individual escalation logic will compute per-liker discounts later
    let nextDiscount = computeNextDiscount(
      appliedListingDiscountPercentage,
      lastOfferDiscountPercentage,
      appliedMaxDiscountCap
    );
    
    // If nextDiscount is null (max discount reached), set it to appliedListingDiscountPercentage
    // for new likers who will receive the base discount via individual escalation
    if (nextDiscount === null) {
      nextDiscount = appliedListingDiscountPercentage;
      utils.writeLog('DP_' + username, `Max discount reached (${lastOfferDiscountPercentage}%), but will check for NEW likers who need base discount (${appliedListingDiscountPercentage}%) | Item: "${itemTitle}"`);
    }

    // E) Stop conditions - REMOVED: Don't skip based on nextDiscount
    // Individual escalation logic will determine if there are eligible likers
    // if (nextDiscount === null) {
    //   const skipReason = 'No next discount available based on current settings.';
    //   utils.writeLog('DP_' + username, `SKIPPED - No Next Discount | Item: "${itemTitle}" | Last: ${lastOfferDiscountPercentage}%, Start: ${appliedListingDiscountPercentage}%, Max: ${appliedMaxDiscountCap}% | Reason: ${skipReason}`);
    //   offeredItems.push({
    //     listedId: productIdStr,
    //     title: itemTitle,
    //     img: itemImg,
    //     numOfLikers: likesCount || 0,
    //     error: skipReason,
    //     sentAt: new Date() // Time when this was processed
    //   });
    //   skippedCount++;
    //   continue;
    // }
    
    // Skip if computed nextDiscount equals last discount (prevents duplicates)
    // REMOVED: Individual escalation handles this per-liker
    // if (lastOfferDiscountPercentage && nextDiscount === lastOfferDiscountPercentage) {
    //   const skipReason = `Next discount (${nextDiscount}%) equals last discount sent.`;
    //   utils.writeLog('DP_' + username, `SKIPPED - Duplicate Discount | Item: "${itemTitle}" | Next: ${nextDiscount}%, Last: ${lastOfferDiscountPercentage}% | Reason: ${skipReason}`);
    //   offeredItems.push({
    //     listedId: productIdStr,
    //     title: itemTitle,
    //     img: itemImg,
    //     numOfLikers: likesCount || 0,
    //     error: skipReason,
    //     sentAt: new Date() // Time when this was processed
    //   });
    //   skippedCount++;
    //   continue;
    // }

    
    // Check actual offer status from Depop API if there's an existing offer
    if (existingItem) {
      try {
        const offerStatus = await this.getDepopOfferStatus(dpUserId, productIdStr, recipientId, headers, userId);
        existingItem.offerStatus = offerStatus; // Store for price calculation below
        
        // If offer was declined, we can send a new offer with escalated discount
        if (offerStatus === 'DECLINED') {
          utils.writeLog('DP_' + username, `Offer Status: DECLINED - Escalating discount | Item: "${itemTitle}" | Previous: ${lastOfferDiscountPercentage}% ($${existingItem.lastOfferPrice}) → New: ${nextDiscount}% ($${(Number.parseFloat(listingPrice) * (100 - nextDiscount) / 100).toFixed(2)}) | Reason: Buyer declined previous offer, sending higher discount`);
          // Continue to send new offer with escalated discount
        } else if (offerStatus === 'EXPIRED') {
          utils.writeLog('DP_' + username, `Offer Status: EXPIRED - Escalating discount | Item: "${itemTitle}" | Previous: ${lastOfferDiscountPercentage}% ($${existingItem.lastOfferPrice}) → New: ${nextDiscount}% ($${(Number.parseFloat(listingPrice) * (100 - nextDiscount) / 100).toFixed(2)}) | Reason: Offer expired, sending new offer with higher discount`);
          // Continue to send new offer with escalated discount
        } else if (offerStatus === 'SENT' || offerStatus === 'PENDING') {
          // Check if 24 hours have passed since last offer
          const lastOfferSentAt = existingItem.lastOfferSentAt ? new Date(existingItem.lastOfferSentAt) : null;
          const hoursSinceLastOffer = lastOfferSentAt ? (Date.now() - lastOfferSentAt.getTime()) / (1000 * 60 * 60) : 0;
          
          // Only auto-escalate after 24 hours if resendAfterExpire is enabled (set to 1)
          if (resendAfterExpire && hoursSinceLastOffer >= 24) {
            // 24 hours passed with no response AND resendAfterExpire is enabled - escalate the offer
            utils.writeLog('DP_' + username, `⏰ 24-Hour Auto-Escalation | Item: "${itemTitle}" | Previous: ${lastOfferDiscountPercentage}% ($${existingItem.lastOfferPrice}) → New: ${nextDiscount}% ($${(Number.parseFloat(listingPrice) * (100 - nextDiscount) / 100).toFixed(2)}) | Hours Since Last Offer: ${hoursSinceLastOffer.toFixed(1)} | Reason: No response after 24 hours, automatically escalating discount (resendAfterExpire enabled)`);
            // Continue to send escalated offer
          } else if (!resendAfterExpire) {
            // resendAfterExpire is disabled - add message to frontend
            utils.writeLog('DP_' + username, `Offer Status: ${offerStatus} - Skipping | Item: "${itemTitle}" | Current Offer: ${lastOfferDiscountPercentage}% ($${existingItem.lastOfferPrice}) | Reason: Active offer still pending and 24-hour auto-escalation is disabled (resendAfterExpire = 0)`);
            offeredItems.push({
              listedId: productIdStr,
              title: itemTitle,
              img: itemImg,
              numOfLikers: likesCount || 0,
              error: 'Offer already sent. Enable "Resend After Expire" to auto-escalate after 24 hours.',
              sentAt: new Date()
            });
            skippedCount++;
            continue;
          } else {
            // Offer still pending and less than 24 hours - skip silently without adding to offeredItems
            const hoursRemaining = (24 - hoursSinceLastOffer).toFixed(1);
            utils.writeLog('DP_' + username, `Offer Status: ${offerStatus} - Skipping | Item: "${itemTitle}" | Current Offer: ${lastOfferDiscountPercentage}% ($${existingItem.lastOfferPrice}) | Hours Since Sent: ${hoursSinceLastOffer.toFixed(1)} | Hours Until Escalation: ${hoursRemaining} | Reason: Active offer still pending buyer response, waiting for 24-hour mark`);
            skippedCount++;
            continue;
          }
        } else {
          // For ACCEPTED, CANCELLED, UNKNOWN - keep same price, send to new likers only
          utils.writeLog('DP_' + username, `Offer Status: ${offerStatus || 'UNKNOWN'} - Will keep same price | Item: \"${itemTitle}\" | Price: ${existingItem.lastOfferPrice}`);
        }
      } catch (e) {
        // If we can't check status, assume offer is still active and skip silently
        utils.writeLog('DP_' + username, `Offer Status: ERROR - Skipping | Item: "${itemTitle}" | Last Offer: ${lastOfferDiscountPercentage}% ($${existingItem.lastOfferPrice}) | Reason: Cannot verify offer status (${e.message}), skipping to avoid duplicates`);
        skippedCount++;
        continue;
      }
    } else {
      // No existing offer - this is a first-time offer
    }
    
    // Determine offer price and discount based on offer status
    let offerPrice;
    let discountToUse;
    
    if (existingItem && lastOfferDiscountPercentage > 0) {
      const offerStatus = existingItem.offerStatus;
      const lastOfferSentAt = existingItem.lastOfferSentAt ? new Date(existingItem.lastOfferSentAt) : null;
      const hoursSinceLastOffer = lastOfferSentAt ? (Date.now() - lastOfferSentAt.getTime()) / (1000 * 60 * 60) : 0;
      
      // Escalate if: offer was declined OR expired OR (24 hours passed AND resendAfterExpire is enabled)
      if (offerStatus === 'DECLINED' || 
          offerStatus === 'EXPIRED' ||
          (resendAfterExpire && (offerStatus === 'SENT' || offerStatus === 'PENDING') && hoursSinceLastOffer >= 24)) {
        // Escalate: use nextDiscount (for declined/expired offers OR 24-hour auto-escalation when enabled)
        discountToUse = nextDiscount;
        offerPrice = (Number.parseFloat(listingPrice) * (100 - nextDiscount) / 100).toFixed(2);
      } else {
        // Keep same price: use lastOfferDiscountPercentage and lastOfferPrice
        discountToUse = lastOfferDiscountPercentage;
        offerPrice = Number.parseFloat(existingItem.lastOfferPrice).toFixed(2);
      }
    } else {
      // First-time offer: use nextDiscount
      discountToUse = nextDiscount;
      offerPrice = (Number.parseFloat(listingPrice) * (100 - nextDiscount) / 100).toFixed(2);
    }

    const offerExpiresAtDate = new Date();
    offerExpiresAtDate.setDate(offerExpiresAtDate.getDate() + 7);
    
    let offerExpiresAtMySQL = null;
    try {
      if (offerExpiresAtDate && !Number.isNaN(offerExpiresAtDate.getTime())) {
        offerExpiresAtMySQL = offerExpiresAtDate.toISOString().slice(0, 19).replace('T', ' ');
      }
    } catch (e) {
      console.error('Error formatting offerExpiresAt:', e);
      offerExpiresAtMySQL = null;
    }
    
    if (!offerExpiresAtMySQL) {
      const skipReason = 'Failed to calculate offer expiration date';
      utils.writeLog('DP_' + username, `Offer Skipped: ${JSON.stringify({ listingId: productIdStr, title: itemTitle, reason: skipReason })}`);
      offeredItems.push({
        listedId: productId?.toString() || 'unknown',
        title: title || _.truncate(shopProduct?.description, { length: 100, separator: " " }) || 'Unknown',
        img: img || shopProduct?.pictures?.[0]?.[0]?.url || null,
        error: skipReason
      });
      skippedCount++;
      continue;
    }

    // H) Filter out likers who already received offers (NEW FEATURE)
    let previousLikerIds = [];
    try {
      if (existingItem?.sentToLikerIds) {
        previousLikerIds = JSON.parse(existingItem.sentToLikerIds);
        if (!Array.isArray(previousLikerIds)) {
          previousLikerIds = [];
        }
      }
    } catch (e) {
      console.error('Failed to parse sentToLikerIds:', e.message);
      previousLikerIds = [];
    }

    // Get current liker IDs from recentLikes - keep as numbers, filter out invalid
    const currentLikerIds = (productLike.recentLikes || [])
      .map(like => like.likerId)
      .filter(id => {
        // Filter out null, undefined, and non-numeric values
        if (id === null || id === undefined) return false;
        // Check if it's already a number
        if (typeof id === 'number' && !isNaN(id) && id > 0) return true;
        // Try to parse if it's a string
        const numId = parseInt(id, 10);
        return !isNaN(numId) && numId > 0;
      });

    // Convert previousLikerIds to numbers for comparison
    const previousLikerIdsAsNumbers = previousLikerIds
      .map(id => typeof id === 'number' ? id : parseInt(id, 10))
      .filter(id => !isNaN(id) && id > 0);

    // Filter to get only NEW likers who haven't received an offer yet
    const newLikerIds = currentLikerIds.filter(id => {
      const numId = typeof id === 'number' ? id : parseInt(id, 10);
      return !previousLikerIdsAsNumbers.includes(numId);
    });
    const newLikersCount = newLikerIds.length;

    // Check if we have valid liker IDs at all
    if (currentLikerIds.length === 0 && likesCount > 0) {
      const skipReason = `Item has ${likesCount} likers but no valid liker IDs available. Cannot send offers.`;
      utils.writeLog('DP_' + username, `⚠️  SKIPPED - No Valid Liker IDs | Item: "${itemTitle}" | Reported Likers: ${likesCount} | Valid IDs: 0 | Reason: ${skipReason}`);
      offeredItems.push({
        listedId: productIdStr,
        title: itemTitle,
        img: itemImg,
        numOfLikers: likesCount,
        error: skipReason
      });
      skippedCount++;
      continue;
    }

    // ============================================================================
    // INDIVIDUAL ESCALATION LOGIC (Per-Liker Escalation)
    // ============================================================================
    try {
        // Load per-liker state from sentToLikerIds (backward compatible)
        let likerStateMap = { likers: {} };
        if (existingItem?.sentToLikerIds) {
          try {
            const parsed = JSON.parse(existingItem.sentToLikerIds);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.likers) {
              // New format: { likers: { "123": { lastSentAt: "...", lastDiscount: 10 } } }
              likerStateMap = parsed;
            } else if (Array.isArray(parsed)) {
              // Old format: [123, 456] - convert to new format
              // Use lastOfferDiscountPercentage (calculated from lastOfferPrice) instead of appliedListingDiscountPercentage
              const migrationDiscount = lastOfferDiscountPercentage > 0 ? lastOfferDiscountPercentage : appliedListingDiscountPercentage;
              parsed.forEach(likerId => {
                likerStateMap.likers[likerId.toString()] = {
                  lastSentAt: existingItem.lastOfferSentAt || new Date().toISOString().slice(0, 19).replace('T', ' '),
                  lastDiscount: migrationDiscount
                };
              });
              utils.writeLog('DP_' + username, `Migrated ${parsed.length} likers from old format`);
            }
          } catch (e) {
            // Invalid JSON, start fresh
            utils.writeLog('DP_' + username, `Invalid sentToLikerIds JSON, starting fresh: ${e.message}`);
          }
        }
        
        // PRICE CHANGE DETECTION: Check if listing price has changed since last offer
        // If price decreased, we need to reset escalation to avoid OFFER_ABOVE_CEILING_PRICE errors
        if (existingItem?.lastOfferPrice) {
          const lastOfferPriceNum = parseFloat(existingItem.lastOfferPrice);
          const currentListingPriceNum = parseFloat(listingPrice);
          
          if (lastOfferPriceNum > currentListingPriceNum) {
            // Price was reduced! Reset all likers to start fresh with new price
            const priceReduction = ((lastOfferPriceNum - currentListingPriceNum) / lastOfferPriceNum * 100).toFixed(1);
            utils.writeLog('DP_' + username, `Price reduced by ${priceReduction}%: ${lastOfferPriceNum} → ${currentListingPriceNum} | Resetting escalation`);
            
            // Reset all likers - they'll get fresh offers at base discount with new price
            likerStateMap = { likers: {} };
          }
        }
        
        // Check offer statuses for existing likers (batch check to avoid too many API calls)
        let offerStatusMap = {}; // likerId -> status
        if (Object.keys(likerStateMap.likers).length > 0) {
          try {
            // Get all offers for this product
            const url = `https://webapi.depop.com/api/v2/offers/seller/products/${productIdStr}/offers/`;
            const response = await axiosWithProxy(dpUserId, {
              url,
              headers,
              method: 'GET',
              timeout: 30000
            }, userId);
            
            if (response?.offers && Array.isArray(response.offers)) {
              // Map offers by recipient_id
              response.offers.forEach(offer => {
                if (offer.recipient_id) {
                  const status = offer.status === 'accepted' ? 'ACCEPTED' :
                                offer.status === 'declined' ? 'DECLINED' :
                                offer.status === 'expired' ? 'EXPIRED' :
                                offer.status === 'cancelled' ? 'CANCELLED' :
                                offer.status === 'pending' ? 'PENDING' : 'UNKNOWN';
                  offerStatusMap[offer.recipient_id.toString()] = status;
                }
              });
            }
            
            // Add delay after fetching offer statuses to avoid rate limits
            await utils.waitInMilliSec(1000);
          } catch (e) {
            // Continue without status info - will escalate based on time only
          }
        }
        
        // Decide what to send to each liker
        const now = new Date();
        const toSend = {}; // likerId -> discount
        
        currentLikerIds.forEach(likerId => {
          const likerIdStr = likerId.toString();
          const likerState = likerStateMap.likers[likerIdStr];
          
          if (!likerState) {
            // New liker - send base discount
            toSend[likerIdStr] = appliedListingDiscountPercentage;
          } else {
            // Existing liker - check offer status first
            const offerStatus = offerStatusMap[likerIdStr];
            
            // Don't escalate if offer was accepted (item sold to this liker)
            if (offerStatus === 'ACCEPTED') {
              return; // Skip this liker
            }
            
            // Check if 24 hours passed since last offer
            const lastSentAt = new Date(likerState.lastSentAt);
            const hoursSince = (now - lastSentAt) / (1000 * 60 * 60);
            
            if (hoursSince >= 24) {
              // Escalate if: offer was DECLINED, EXPIRED, or still PENDING after 24h
              if (offerStatus === 'DECLINED' || offerStatus === 'EXPIRED' || offerStatus === 'PENDING' || !offerStatus) {
                // Escalate: lastDiscount + 10, capped at max
                const nextDiscount = Math.min(likerState.lastDiscount + 10, appliedMaxDiscountCap);
                if (nextDiscount > likerState.lastDiscount) {
                  toSend[likerIdStr] = nextDiscount;
                }
              }
            }
          }
        });
        
        // Also check likers who previously received offers but may have unliked the item
        Object.keys(likerStateMap.likers).forEach(likerIdStr => {
          // Skip if already processed above
          if (currentLikerIds.map(id => id.toString()).includes(likerIdStr)) {
            return;
          }
          
          const likerState = likerStateMap.likers[likerIdStr];
          const offerStatus = offerStatusMap[likerIdStr];
          
          // Don't escalate if offer was accepted
          if (offerStatus === 'ACCEPTED') {
            return;
          }
          
          const lastSentAt = new Date(likerState.lastSentAt);
          const hoursSince = (now - lastSentAt) / (1000 * 60 * 60);
          
          if (hoursSince >= 24) {
            // Escalate even if they unliked - they can still accept the offer
            if (offerStatus === 'DECLINED' || offerStatus === 'EXPIRED' || offerStatus === 'PENDING' || !offerStatus) {
              const nextDiscount = Math.min(likerState.lastDiscount + 10, appliedMaxDiscountCap);
              if (nextDiscount > likerState.lastDiscount) {
                toSend[likerIdStr] = nextDiscount;
              }
            }
          }
        });
        
        const likerIdsToSend = Object.keys(toSend);
        
        if (likerIdsToSend.length === 0) {
          utils.writeLog('DP_' + username, `SKIPPED | Item: "${itemTitle}" | Reason: No likers eligible`);
          skippedCount++;
          continue;
        }
        
        // Log what we're about to send
        const summary = likerIdsToSend.map(id => `${id}:${toSend[id]}%`).join(', ');
        utils.writeLog('DP_' + username, `Sending offers | Item: "${itemTitle}" | ${summary}`);
        
        // Send offers individually
        let successCount = 0;
        let escalatedCount = 0;
        let newLikerCount = 0;
        let highestDiscount = 0;
        let highestOfferPrice = 0;
        let lowestDiscount = null;
        
        for (const likerIdStr of likerIdsToSend) {
          const discount = toSend[likerIdStr];
          
          // Skip if  discount has reached or exceeded the maximum allowed
          if (discount >= appliedMaxDiscountCap) {
            utils.writeLog('DP_' + username, `[Offer Skipped] Liker ${likerIdStr}: Discount ${discount}% has reached max cap ${appliedMaxDiscountCap}% - skipping to avoid ceiling price error`);
            continue;
          }
          
          const offerPrice = (listingPrice * (1 - discount / 100)).toFixed(2);
          const isNewLiker = !likerStateMap.likers[likerIdStr];
          
          try {
            const offerPayload = {
              offer_recipient_id: parseInt(likerIdStr, 10),
              offer_value: offerPrice,
              offer_currency: fetchedProduct?.price?.currencyName || 'USD'
            };
            
            const offerUrl = 'https://webapi.depop.com/api/v2/offers/seller/products/' + productIdStr + '/offers/';
            await axiosWithProxy(dpUserId, {
              url: offerUrl,
              method: 'POST',
              data: offerPayload,
              headers,
              timeout: 30000
            }, userId);
            
            // Update state map
            const nowMySQL = new Date().toISOString().slice(0, 19).replace('T', ' ');
            likerStateMap.likers[likerIdStr] = {
              lastSentAt: nowMySQL,
              lastDiscount: discount
            };
            
            successCount++;
            if (isNewLiker) {
              newLikerCount++;
            } else {
              escalatedCount++;
            }
            
            if (discount > highestDiscount) {
              highestDiscount = discount;
              highestOfferPrice = parseFloat(offerPrice);
            }
            if (!lowestDiscount || discount < lowestDiscount) {
              lowestDiscount = discount;
            }
            
            // Add random delay between offers to avoid bot-like behavior (1-15 seconds)
            const delay = Math.floor(Math.random() * 14001) + 1000; // 1-15 seconds
            await utils.waitInMilliSec(delay);
            
          } catch (error) {
            const errorMsg = error?.response?.data?.message || error?.message || 'Unknown error';
            const errorCode = error?.response?.data?.code || error?.response?.data?.id || null;
            
            // Handle OFFER_ABOVE_CEILING_PRICE error specifically
            if (errorCode === 'OFFER_ABOVE_CEILING_PRICE' || errorCode === 1017 || errorMsg.includes('ceiling price')) {
              utils.writeLog('DP_' + username, `⚠️  CEILING PRICE ERROR for liker ${likerIdStr}: Offer ${offerPrice} (${discount}%) exceeds Depop's ceiling. Listing price may have changed. Skipping this liker.`);
              
              // Don't update state map - allow retry on next run with fresh price
            } else {
              utils.writeLog('DP_' + username, `Failed liker ${likerIdStr}: ${errorMsg}`);
            }
          }
        }
        
        if (successCount === 0) {
          utils.writeLog('DP_' + username, `SKIPPED | Item: "${itemTitle}" | Reason: All sends failed`);
          skippedCount++;
          continue;
        }
        
        // Update database with new state map
        const sentToLikerIdsJson = JSON.stringify(likerStateMap);
        
        // Calculate offer expiration
        const offerExpiresAtDate = new Date();
        offerExpiresAtDate.setDate(offerExpiresAtDate.getDate() + 7);
        const offerExpiresAtMySQL = offerExpiresAtDate.toISOString().slice(0, 19).replace('T', ' ');
        
        // Update depop_otl_items
        sql = 'INSERT INTO depop_otl_items (userId, dpUserId, listedId, title, img, lastOfferSentAt, lastOfferPrice, offerExpiresAt, sentToLikerIds) VALUES (?, ?, ?, ?, ?, NOW(), ?, ?, ?) ON DUPLICATE KEY UPDATE title=?, img=?, lastOfferSentAt=NOW(), lastOfferPrice=?, offerExpiresAt=?, sentToLikerIds=?';
        await promisePool.query(sql, [
          userId, dpUserId, productIdStr, itemTitle, itemImg, parseFloat(highestOfferPrice), offerExpiresAtMySQL, sentToLikerIdsJson,
          itemTitle, itemImg, parseFloat(highestOfferPrice), offerExpiresAtMySQL, sentToLikerIdsJson
        ]);
        
        // Add small delay between table inserts (5-30 seconds)
        const logDelay = Math.floor(Math.random() * 25001) + 5000; // 5-30 seconds
        await utils.waitInMilliSec(logDelay);
        
        // Create single batch log entry for all offers sent in this run
        try {
          const logData = JSON.stringify({
            totalSent: successCount,
            newLikers: newLikerCount,
            escalated: escalatedCount,
            discountRange: lowestDiscount === highestDiscount ? `${highestDiscount}%` : `${lowestDiscount}%-${highestDiscount}%`,
            likerIds: likerIdsToSend
          });
          
          const logSql = 'INSERT INTO depop_otl_logs (userId, dpUserId, listedId, title, img, numOfLikers, listingPrice, offerPrice, discountPercentage, userData, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())';
          await promisePool.query(logSql, [
            userId,
            dpUserId,
            productIdStr,
            itemTitle,
            fetchedProduct?.pictures?.[0]?.[0]?.url || itemImg,
            successCount, // Number of likers who received offers in this batch
            parseFloat(listingPrice),
            parseFloat(highestOfferPrice),
            highestDiscount,
            logData
          ]);
        } catch (logErr) {
          // Silently continue if log insert fails
        }
        
        // Add to offeredItems
        // Build detailed success message showing discount range
        let successMsg;
        if (lowestDiscount !== null && highestDiscount > 0) {
          if (lowestDiscount === highestDiscount) {
            // All offers at same discount
            if (escalatedCount > 0) {
              successMsg = `Sent Offer to Likers (success) - Escalated: ${highestDiscount}%`;
            } else {
              successMsg = `Sent Offer to Likers (success) - ${highestDiscount}%`;
            }
          } else {
            // Multiple discount levels
            if (escalatedCount > 0) {
              successMsg = `Sent Offer to Likers (success) - Escalated: ${lowestDiscount}%-${highestDiscount}%`;
            } else {
              successMsg = `Sent Offer to Likers (success) - ${lowestDiscount}%-${highestDiscount}%`;
            }
          }
        } else {
          // Fallback to old message format
          if (escalatedCount > 0) {
            successMsg = `Sent Offer to Likers (success) - Escalated`;
          } else {
            successMsg = `Sent Offer to Likers (success)`;
          }
        }
        
        offeredItems.push({
          listedId: productIdStr,
          title: itemTitle,
          img: itemImg,
          numOfLikers: currentLikerIds.length,
          newLikersCount: successCount, // Number of likers who received offers in this run
          listingPrice: listingPrice,
          offerPrice: highestOfferPrice,
          discountPercentage: highestDiscount,
          offerExpiresAt: offerExpiresAtMySQL,
          sentAt: new Date(),
          success: successMsg,
          individualEscalation: true,
          newOffers: successCount,
          escalatedOffers: escalatedCount
        });
        
        offeredCount++;
        
        // Skip the rest of the old logic
        continue;
        
    } catch (e) {
      console.error(`Error processing item "${itemTitle}":`, e);
      utils.writeLog('DP_' + username, `Individual Escalation Error | Item: "${itemTitle}" | Error: ${e.message}`);
      // Fall through to old logic if individual escalation fails
    }
    // ============================================================================
    // END INDIVIDUAL ESCALATION LOGIC
    // ============================================================================

    // If there are no new likers and we already sent an offer, skip silently
    if (existingItem && newLikersCount === 0) {
      const skipReason = `All ${likesCount} current likers have already received an offer. Waiting for new likers.`;
      utils.writeLog('DP_' + username, `⏸️  SKIPPED - No New Likers | Item: "${itemTitle}" | Total Likers: ${likesCount} | Previous Recipients: ${previousLikerIds.length} | New Likers: 0 | Reason: ${skipReason}`);
      skippedCount++;
      continue;
    }

    // Determine which likers to send to and the recipient ID for single offers
    let targetLikerIds = newLikersCount > 0 ? newLikerIds : currentLikerIds;
    let targetRecipientId = null;
    
    // For single liker case, determine the recipient ID
    if (targetLikerIds.length === 1) {
      const likerId = targetLikerIds[0];
      // Ensure it's a valid number
      targetRecipientId = typeof likerId === 'number' ? likerId : parseInt(likerId, 10);
      
      if (isNaN(targetRecipientId) || targetRecipientId <= 0) {
        utils.writeLog('DP_' + username, `⚠️  Invalid liker ID: "${likerId}" - cannot send single recipient offer`);
        targetRecipientId = null;
      }
    }

    // Calculate total likers who will have received offers (for accurate numOfLikers count)
    const updatedLikerIds = [...new Set([...previousLikerIds, ...targetLikerIds])];
    const totalLikersWithOffers = updatedLikerIds.length;

    // F) Send offer (Mercari-style)
    let marketplaceOfferId = null;
    try {
      if (targetLikerIds.length === 1 && targetRecipientId) {
        const url = `https://webapi.depop.com/api/v2/offers/seller/products/${productId?.toString()}/offers/`;
        const payload = {
          offer_recipient_id: targetRecipientId,
          offer_value: offerPrice,
          offer_currency: shopProduct?.price?.currencyName || 'USD'
        };

        const response = await axiosWithProxy(dpUserId, {
          url,
          headers,
          method: 'POST',
          data: payload,
          timeout: 30000
        }, userId);
        
        marketplaceOfferId = response?.id || response?.offerId || null;

        // Add random delay before storing in DB (0-12 seconds)
        const dbDelay = Math.floor(Math.random() * 12001); // 0-12 seconds
        await utils.waitInMilliSec(dbDelay);

        // G) Update offer state with liker tracking
        // updatedLikerIds already calculated above before sending offer
        const sentToLikerIdsJson = JSON.stringify(updatedLikerIds);
        
        // Update depop_otl_items with new offer data including liker tracking
        sql = 'INSERT INTO depop_otl_items (userId, dpUserId, listedId, title, img, lastOfferSentAt, lastOfferPrice, offerExpiresAt, sentToLikerIds) VALUES (?, ?, ?, ?, ?, NOW(), ?, ?, ?) ON DUPLICATE KEY UPDATE title=?, img=?, lastOfferSentAt=NOW(), lastOfferPrice=?, offerExpiresAt=?, sentToLikerIds=?';
        await promisePool.query(sql, [
          userId, dpUserId, productIdStr, itemTitle, itemImg, parseFloat(offerPrice), offerExpiresAtMySQL, sentToLikerIdsJson,
          itemTitle, itemImg, parseFloat(offerPrice), offerExpiresAtMySQL, sentToLikerIdsJson
        ]);
        
        // G) Logging
        utils.writeLog('DP_' + username, `OFFER SENT SUCCESSFULLY | Item: "${itemTitle}" | Discount: ${lastOfferDiscountPercentage || 0}% → ${nextDiscount}% | Price: $${listingPrice} → $${offerPrice} | Likers: 1 (New) | Offer ID: ${marketplaceOfferId || 'N/A'} | Type: Single Recipient | Tracked: ${updatedLikerIds.length} total recipients`);
        
        offeredItems.push({
          listedId: productId?.toString() || 'unknown',
          title: itemTitle,
          img: itemImg,
          numOfLikers: currentLikerIds.length, // Current number of likers at time of sending
          newLikersCount: newLikersCount || 0,
          listingPrice: listingPrice,
          offerPrice: offerPrice,
          discountPercentage: discountToUse,
          offerExpiresAt: offerExpiresAtMySQL,
          sentAt: new Date(), // Actual time when offer was sent
          success: `Offer sent: $${offerPrice} (${discountToUse}% off)`
        });
      } else {
        const url = `https://webapi.depop.com/api/v1/offers/seller/products/${productId?.toString()}/offers/send-all/jobs/`;
        const payload = {
          offer_value: offerPrice,
          offer_currency: shopProduct?.price?.currencyName || 'USD'
        };

        const jobResponse = await axiosWithProxy(dpUserId, {
          url,
          headers,
          method: 'POST',
          data: payload,
          timeout: 30000
        }, userId);

        const jobId = jobResponse?.id || jobResponse?.jobId;
        marketplaceOfferId = jobId;
        
        if (jobId) {
          let jobStatus = 'pending';
          let attempts = 0;
          while (jobStatus === 'pending' && attempts < 5) {
            await utils.waitInMilliSec(1000);
            try {
              const statusUrl = `https://webapi.depop.com/api/v1/offers/seller/products/${productId?.toString()}/offers/send-all/jobs/${jobId}/`;
              const statusResponse = await axiosWithProxy(dpUserId, {
                url: statusUrl,
                headers,
                method: 'GET',
                timeout: 30000
              }, userId);
              jobStatus = statusResponse?.status || 'completed';
            } catch (e) {
              jobStatus = 'completed';
            }
            attempts++;
          }
        }

        // Add random delay before storing in DB (0-12 seconds)
        const dbDelay = Math.floor(Math.random() * 12001); // 0-12 seconds
        await utils.waitInMilliSec(dbDelay);

        // G) Update offer state with liker tracking - for multiple likers
        // updatedLikerIds already calculated above before sending offer
        const sentToLikerIdsJson = JSON.stringify(updatedLikerIds);
        
        // Update depop_otl_items with new offer data including liker tracking
        sql = 'INSERT INTO depop_otl_items (userId, dpUserId, listedId, title, img, lastOfferSentAt, lastOfferPrice, offerExpiresAt, sentToLikerIds) VALUES (?, ?, ?, ?, ?, NOW(), ?, ?, ?) ON DUPLICATE KEY UPDATE title=?, img=?, lastOfferSentAt=NOW(), lastOfferPrice=?, offerExpiresAt=?, sentToLikerIds=?';
        await promisePool.query(sql, [
          userId, dpUserId, productIdStr, itemTitle, itemImg, parseFloat(offerPrice), offerExpiresAtMySQL, sentToLikerIdsJson,
          itemTitle, itemImg, parseFloat(offerPrice), offerExpiresAtMySQL, sentToLikerIdsJson
        ]);
        
        // G) Logging
        utils.writeLog('DP_' + username, `OFFER SENT SUCCESSFULLY | Item: "${itemTitle}" | Discount: ${lastOfferDiscountPercentage || 0}% → ${nextDiscount}% | Price: $${listingPrice} → $${offerPrice} | Likers: ${targetLikerIds.length} (New: ${newLikersCount}) | Job ID: ${marketplaceOfferId || 'N/A'} | Type: Send-All (Multiple Recipients) | Tracked: ${updatedLikerIds.length} total recipients`);
        
        offeredItems.push({
          listedId: productId?.toString() || 'unknown',
          title: itemTitle,
          img: itemImg,
          numOfLikers: currentLikerIds.length, // Current number of likers at time of sending
          newLikersCount: newLikersCount || 0,
          listingPrice: listingPrice,
          offerPrice: offerPrice,
          discountPercentage: discountToUse,
          offerExpiresAt: offerExpiresAtMySQL,
          sentAt: new Date(), // Actual time when offer was sent
          success: `Offer sent: $${offerPrice} (${discountToUse}% off) to ${targetLikerIds.length} liker${targetLikerIds.length > 1 ? 's' : ''}`
        });
      }

      // Add random delay between items to spread out offers (1-15 seconds)
      const offerDelay = Math.floor(Math.random() * 14001) + 1000; // 1-15 seconds
      await utils.waitInMilliSec(offerDelay); 
    } catch (e) {
      // Log error
      const errorMessage = e?.response?.data?.message || e?.message || 'Failed to send offer';
      utils.writeLog('DP_' + username, `OFFER FAILED | Item: "${itemTitle}" | Attempted Discount: ${nextDiscount}% | Price: $${listingPrice} → $${(Number.parseFloat(listingPrice) * (100 - nextDiscount) / 100).toFixed(2)} | Likers: ${likesCount} | Error: ${errorMessage}`);
      
      offeredItems.push({
        listedId: productId?.toString() || 'unknown',
        title: itemTitle,
        img: itemImg,
        error: errorMessage,
        sentAt: new Date() // Actual time when error occurred
      });
    }
  }

  utils.writeLog('DP_' + username, `OTL Complete | Processed: ${processedCount} | Sent: ${offeredItems.filter(i => !i.error).length} | Skipped: ${offeredItems.filter(i => i.error).length}`);

  return offeredItems;
}

exports.getDepopCookieStatus = async (req, res) => {
  try {
    const validateResp = await utils.validateRequestBody(req.query, ['dpUserId']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { dpUserId } = req.query;
    
    const sql = 'SELECT dpUserId, username, cookie FROM depop_accounts WHERE dpUserId=?';
    const [accounts] = await promisePool.query(sql, [dpUserId]);
    
    if (accounts.length === 0) {
      return res.status(400).json({ success: false, message: Strings.dpAccountNotFound });
    }
    
    const account = accounts[0];
    const hasCookie = !!(account.cookie && account.cookie.trim() !== '');
    
    return res.json({ 
      success: true, 
      data: {
        dpUserId: account.dpUserId,
        username: account.username,
        hasCookie: hasCookie
      }
    });
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.updateDepopDailyStats = async (userId, dpUserId) => {
  try {
    let sql = 'SELECT token, sessionId, deviceId, cookie, country FROM depop_accounts WHERE dpUserId=?';
    const [accounts] = await promisePool.query(sql, [dpUserId]);
    if (accounts.length === 0) {
      throw new Error(Strings.dpAccountNotFound);
    }
    const { token, sessionId, deviceId, cookie, country } = accounts[0];

    const headers = {
      'Accept': 'application/json, text/plain, */*',
      'Accept-Encoding': 'gzip, deflate, br',
      'Accept-Language': 'en-US,en;q=0.9',
      'Content-Type': 'application/json',
      'Origin': 'https://www.depop.com',
      'Referer': 'https://www.depop.com/',
      'User-Agent': USER_AGENT,
      'depop-device-id': deviceId,
      'depop-session-id': sessionId,
      'X-Garage-bundle-id': 'com.depop',
      'Authorization': 'Bearer ' + token
    };

    if (cookie) {
      headers.cookie = cookie;
    }

    // Get sales data (last 24 hours)
    let last24hSales = 0;
    let last24hRevenue = 0;
    try {
      const soldItems = await this.getDepopSaledItems(dpUserId, userId);
      const now = new Date();
      const last24hItems = soldItems.filter(item => {
        if (!item.sold_timestamp) return false;
        const soldDate = new Date(item.sold_timestamp);
        const diffMinutes = (now - soldDate) / (1000 * 60);
        return diffMinutes <= 24 * 60;
      });
      
      last24hSales = last24hItems.length;
      last24hRevenue = last24hItems.reduce((sum, item) => {
        // Try multiple possible price fields from Depop API
        const price = parseFloat(
          item.price || 
          item.items_amount || 
          item.total_amount || 
          item.amount || 
          item.price_amount ||
          0
        );
        
        // Log if we have sales but no price (for debugging)
        if (last24hItems.length > 0 && price === 0) {
          console.log('Warning: Sale found but no price:', {
            dpUserId,
            sold_timestamp: item.sold_timestamp,
            purchase_id: item.purchase_id,
            availableFields: Object.keys(item)
          });
        }
        
        return sum + price;
      }, 0);
    } catch (e) {
      console.error('Error fetching sales data for depop daily stats:', e);
    }

    // Get followers count and profile image
    let followersCount = 0, numActiveListings = 0;
    let profileImageUrl = null;
    try {
      const url = 'https://api.depop.com/api/v1/users/me/';
      const userResp = await axiosWithProxy(dpUserId, {
        url,
        method: 'GET',
        headers
      }, userId);
      
      followersCount = parseInt(userResp.followers_count || 0);
      numActiveListings = parseInt(userResp.selling_count || 0);
      
      // Extract profile image URL (use largest available format)
      if (userResp.picture_data && userResp.picture_data.formats) {
        const formats = userResp.picture_data.formats;
        // Priority: U0 (450x450) > U6 (460x450) > U5 (300x300) > U4 (225x225)
        profileImageUrl = formats.U0?.url || formats.U6?.url || formats.U5?.url || formats.U4?.url || null;
      }
    } catch (e) {
      console.error('Error fetching user data for depop daily stats:', e);
    }

    const userLocalDate = await utils.getUserLocalDate(userId);
    sql = 'INSERT INTO depop_daily_stats (userId, dpUserId, last24hSales, last24hRevenue, numActiveListings, followers, userLocalDate) VALUES (?, ?, ?, ?, ?, ?, ?) ' +
          'ON DUPLICATE KEY UPDATE last24hSales=?, last24hRevenue=?, numActiveListings=?, followers=?';
    await promisePool.query(sql, [userId, dpUserId, last24hSales, last24hRevenue, numActiveListings, followersCount, userLocalDate, last24hSales, last24hRevenue, numActiveListings, followersCount]);
    
    // Update profile image in depop_accounts (set "no image" if not found)
    const imageValue = profileImageUrl || 'no image';
    sql = 'UPDATE depop_accounts SET img=? WHERE dpUserId=?';
    await promisePool.query(sql, [imageValue, dpUserId]);
  } catch (e) {
    console.error("======= failed to update depop daily stats:", { dpUserId, message: e.message });
  }
}

exports.getDepopTodayStats = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId', 'dpUserId'])
  if (!validateResp.success) return res.status(400).json(validateResp);

  const { userId, dpUserId, needToUpdate } = req.query;
  try {
    if (!!needToUpdate) {
      const cacheKey = `depop_stats_update_${dpUserId}`;
      if (!depopStatsUpdateCache.has(cacheKey)) {
        depopStatsUpdateCache.set(cacheKey, Date.now());
        // Run in background, don't block the response
        this.updateDepopDailyStats(userId, dpUserId).catch(e => {
          console.error("Background updateDepopDailyStats failed:", { dpUserId, message: e.message });
        });
      }
    }
    const userLocalDate = await utils.getUserLocalDate(userId);

    // ============================================================
    // 🔥 Get TODAY offers count from depop_otl_logs (index safe)
    // ============================================================
    const offerCountSql = `
      SELECT COUNT(*) as offerCount 
      FROM depop_otl_logs 
      WHERE dpUserId=? 
        AND error IS NULL 
        AND createdAt >= ?
        AND createdAt < DATE_ADD(?, INTERVAL 1 DAY)
    `;

    const [offerCountResult] = await promisePool.query(
      offerCountSql,
      [dpUserId, userLocalDate, userLocalDate]
    );

    const todayOfferCount = offerCountResult[0]?.offerCount || 0;

    // ============================================================
    // 🔥 Get TODAY relists count from relisting_logs (index safe)
    // ============================================================
    const relistCountSql = `
      SELECT COUNT(*) as relistCount
      FROM relisting_logs
      WHERE market = 'depop'
        AND userId = ?
        AND error IS NULL
        AND createdAt >= ?
        AND createdAt < DATE_ADD(?, INTERVAL 1 DAY)
    `;

    const [relistCountResult] = await promisePool.query(
      relistCountSql,
      [userId, userLocalDate, userLocalDate]
    );

    const todayRelistCount = relistCountResult[0]?.relistCount || 0;

    // ============================================================
    // 🔹 Fetch daily stats row
    // ============================================================
    const statsSql = `
      SELECT *
      FROM depop_daily_stats
      WHERE dpUserId = ?
        AND userLocalDate = ?
    `;

    const [dailyStats] = await promisePool.query(statsSql, [dpUserId, userLocalDate]);

    // 🔹 If no stats row exists
    if (dailyStats.length === 0) {
      return res.json({ 
        success: true, 
        data: {
          offers: todayOfferCount, 
          relists: todayRelistCount,
          last24hSales: 0,
          last24hRevenue: 0,
          totalRevenue: 0,
          numActiveListings: 0,
          followers: 0
        }
      });
    }

    // 🔹 Override offers & relists with real-time counts
    return res.json({
      success: true,
      data: {
        ...dailyStats[0],
        offers: todayOfferCount,
        relists: todayRelistCount
      }
    });
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getDepopYesterdayStats = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId', 'dpUserId']);
  if (!validateResp.success) return res.status(400).json(validateResp);

  const { userId, dpUserId } = req.query;

  try {
    // 🔹 Get user's local date (YYYY-MM-DD)
    const userLocalDate = await utils.getUserLocalDate(userId);

    // 🔹 Calculate yesterday based on user local date
    const yesterdayDate = moment(userLocalDate)
      .subtract(1, 'days')
      .format('YYYY-MM-DD');

    // ============================================================
    // 🔥 Get YESTERDAY relist count from relisting_logs (index safe)
    // ============================================================
    const relistCountSql = `
      SELECT COUNT(*) as relistCount
      FROM relisting_logs
      WHERE market = 'depop'
        AND userId = ?
        AND error IS NULL
        AND createdAt >= ?
        AND createdAt < DATE_ADD(?, INTERVAL 1 DAY)
    `;

    const [relistCountResult] = await promisePool.query(
      relistCountSql,
      [userId, yesterdayDate, yesterdayDate]
    );

    const yesterdayRelistCount = relistCountResult[0]?.relistCount || 0;

    // ============================================================
    // 🔹 Fetch yesterday's stats row
    // ============================================================
    const statsSql = `
      SELECT *
      FROM depop_daily_stats
      WHERE dpUserId = ?
        AND userLocalDate = ?
    `;

    const [dailyStats] = await promisePool.query(
      statsSql,
      [dpUserId, yesterdayDate]
    );

    // 🔹 If no stats row exists
    if (dailyStats.length === 0) {
      return res.json({
        success: true,
        data: {
          offers: 0,
          relists: yesterdayRelistCount,
          last24hSales: 0,
          last24hRevenue: 0,
          totalRevenue: 0,
          numActiveListings: 0,
          date: yesterdayDate
        }
      });
    }

    // 🔹 Override relists with live count
    return res.json({
      success: true,
      data: {
        ...dailyStats[0],
        relists: yesterdayRelistCount,
        date: yesterdayDate
      }
    });

  } catch (e) {
    console.error("getDepopYesterdayStats error:", e);
    return res.status(400).json({
      success: false,
      message: e.message
    });
  }
};


exports.getDepopWeeklyStats = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['dpUserId']);
  if (!validateResp.success) return res.status(400).json(validateResp);

  const { dpUserId } = req.query;

  try {

    // 1️⃣ Get daily stats first (we'll use userId from here)
    const [stats] = await promisePool.query(`
      SELECT 
        *,
        DATE(userLocalDate) as logDate,
        DATE_FORMAT(userLocalDate, '%m/%d') as logTime
      FROM depop_daily_stats
      WHERE dpUserId = ?
        AND userLocalDate >= DATE_SUB(CURDATE(), INTERVAL 7 DAY)
      ORDER BY userLocalDate ASC
    `, [dpUserId]);

    // Get userId from stats or account
    let userId = null;
    if (stats.length > 0) {
      userId = stats[0].userId;
    } else {
      const [accounts] = await promisePool.query(
        'SELECT userId FROM depop_accounts WHERE dpUserId = ? LIMIT 1',
        [dpUserId]
      );
      if (accounts.length === 0) {
        return res.status(400).json({ success: false, message: 'Depop account not found' });
      }
      userId = accounts[0].userId;
    }

    // 1.5️⃣ Get sold items from inventory for last 7 days (source of truth for revenue)
    const [soldItems] = await promisePool.query(`
      SELECT 
        DATE(di.updatedAt) as saleDate,
        COUNT(*) as salesCount,
        SUM(di.soldPrice) as revenue
      FROM depop_inventory di
      LEFT JOIN depop_accounts da ON di.userId = da.userId AND di.area = da.country
      WHERE da.dpUserId = ?
        AND di.userId = ?
        AND di.soldPrice IS NOT NULL
        AND di.updatedAt >= DATE_SUB(NOW(), INTERVAL 7 DAY)
      GROUP BY DATE(di.updatedAt)
    `, [dpUserId, userId]);

    // Create inventory lookup map
    const inventoryMap = {};
    soldItems.forEach(row => {
      inventoryMap[row.saleDate] = {
        salesCount: row.salesCount,
        revenue: parseFloat(row.revenue) || 0
      };
    });

    // 2️⃣ Fetch relists per day aligned exactly with depop_daily_stats dates
    const [relistLogs] = await promisePool.query(`
      SELECT 
        DATE(createdAt) as logDate,
        COUNT(*) as relistCount
      FROM relisting_logs
      WHERE market = 'depop'
        AND userId = ?
        AND error IS NULL
        AND DATE(createdAt) >= DATE_SUB(CURDATE(), INTERVAL 7 DAY)
      GROUP BY DATE(createdAt)
    `, [userId]);

    // Create lookup map
    const relistMap = {};
    relistLogs.forEach(row => {
      relistMap[row.logDate] = row.relistCount;
    });

    let totalRelists = 0;

    // 3️⃣ Inject real relist values and override with inventory data
    stats.forEach(day => {
      const realCount = relistMap[day.logDate] || 0;
      day.relists = realCount;
      totalRelists += realCount;
      
      // Override sales and revenue from inventory if available (more accurate)
      const inventoryData = inventoryMap[day.logDate];
      if (inventoryData) {
        day.last24hSales = inventoryData.salesCount;
        day.last24hRevenue = inventoryData.revenue;
      }
    });

    // 4️⃣ Add missing days from inventory that aren't in daily stats
    soldItems.forEach(invSale => {
      // Compare dates as strings to avoid time component issues
      const saleDateStr = moment(invSale.saleDate).format('YYYY-MM-DD');
      const existsInStats = stats.find(s => moment(s.logDate).format('YYYY-MM-DD') === saleDateStr);
      if (!existsInStats) {
        stats.push({
          logDate: invSale.saleDate,
          logTime: moment(invSale.saleDate).format('MM/DD'),
          userLocalDate: invSale.saleDate,
          last24hSales: invSale.salesCount,
          last24hRevenue: parseFloat(invSale.revenue) || 0,
          relists: relistMap[invSale.saleDate] || 0,
          offers: 0,
          numActiveListings: 0,
          userId: userId,
          dpUserId: dpUserId
        });
      }
    });

    // Sort by date
    stats.sort((a, b) => new Date(a.logDate) - new Date(b.logDate));

    const weeklyTotals = {
      totalOffers: stats.reduce((sum, day) => sum + (day.offers || 0), 0),
      totalRelists: totalRelists,
      totalSales: stats.reduce((sum, day) => sum + (day.last24hSales || 0), 0),
      totalRevenue: stats.reduce((sum, day) => sum + (parseFloat(day.last24hRevenue) || 0), 0),
      avgActiveListings: Math.round(
        stats.reduce((sum, day) => sum + (day.numActiveListings || 0), 0) / stats.length
      ),
      daysWithData: stats.length,
      dailyStats: stats
    };

    return res.json({ success: true, data: weeklyTotals });

  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getDepopDailyOffersSent = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['dpUserId']);
  if (!validateResp.success) return res.status(400).json(validateResp);

  const { dpUserId } = req.query;
  try {
    const sql = 'SELECT COUNT(*) as offers FROM depop_otl_logs WHERE dpUserId=? AND error IS NULL AND createdAt >= NOW() - INTERVAL 24 HOUR';
    const [result] = await promisePool.query(sql, [dpUserId]);
    const offers = result.length > 0 ? result[0].offers : 0;
    return res.json({ success: true, data: { offers } });
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}


// ====================== Depop Search API Endpoints (Web API) ======================
// These endpoints proxy to Depop's web API using axios with proxy
// Falls back to Puppeteer if axios fails (Cloudflare TLS fingerprint validation)

const DEPOP_WEB_API_V2 = process.env.DEPOP_WEB_API_V2 || 'https://webapi.depop.com/api/v2';
const DEPOP_WEB_API_V3 = process.env.DEPOP_WEB_API_V3 || 'https://webapi.depop.com/api/v3';

/**
 * Make request to Depop Web API using axios with proxy
 * @param {string} url - Full API URL
 * @returns {Promise<{data: any, rateLimit: object}>}
 */
const makeDepopWebRequestWithAxios = async (url) => {
  if (!process.env.CROSSLISTING_AUTH_URL) {
    throw new Error('CROSSLISTING_AUTH_URL not configured');
  }

  const proxyResp = await axios.get(process.env.CROSSLISTING_AUTH_URL + "/getNewProxy", { 
    params: { 
      country: 'US', 
      marketUserIdField: 'dpUserId', 
      proxyService: PROXY_SERVICES.smart 
    } 
  });
  const proxy = utils.convertProxyUriToObj(proxyResp.data.data);
  const httpsAgent = createHttpsAgent();

  const headers = {
    'Accept': 'application/json, text/plain, */*',
    'Accept-Language': 'en-US,en;q=0.9',
    'Accept-Encoding': 'gzip, deflate, br',
    'Origin': 'https://www.depop.com',
    'Referer': 'https://www.depop.com/',
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Content-Type': 'application/json',
    'sec-ch-ua': '"Not_A Brand";v="8", "Chromium";v="120", "Google Chrome";v="120"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"macOS"',
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-site'
  };

  const resp = await axios.get(url, {
    headers,
    proxy,
    httpsAgent,
    timeout: 30000
  });

  return {
    data: resp.data,
    rateLimit: {
      'x-ratelimit-limit': resp.headers['x-ratelimit-limit'] || null,
      'x-ratelimit-remaining': resp.headers['x-ratelimit-remaining'] || null,
      'x-ratelimit-reset': resp.headers['x-ratelimit-reset'] || null
    }
  };
};

/**
 * Make request to Depop Web API using Puppeteer (fallback)
 * @param {string} url - Full API URL
 * @returns {Promise<{data: any, rateLimit: object}>}
 */
const makeDepopWebRequestWithPuppeteer = async (url) => {
  const vanillaPuppeteer = require('puppeteer');
  
  const browser = await vanillaPuppeteer.launch({
    headless: 'new',
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage'
    ]
  });

  try {
    const page = await browser.newPage();
    await page.setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');
    
    await page.setExtraHTTPHeaders({
      'Accept': 'application/json, text/plain, */*',
      'Accept-Language': 'en-US,en;q=0.9',
      'Origin': 'https://www.depop.com',
      'Referer': 'https://www.depop.com/'
    });
    
    // First visit depop.com to get cookies
    await page.goto('https://www.depop.com', { waitUntil: 'networkidle2', timeout: 30000 });
    await new Promise(resolve => setTimeout(resolve, 1000));
    
    // Navigate to the API URL
    const response = await page.goto(url, { waitUntil: 'networkidle2', timeout: 30000 });
    
    if (!response.ok()) {
      throw new Error(`HTTP ${response.status()}: ${response.statusText()}`);
    }
    
    const data = await response.json();
    const headers = response.headers();
    
    return {
      data,
      rateLimit: {
        'x-ratelimit-limit': headers['x-ratelimit-limit'] || null,
        'x-ratelimit-remaining': headers['x-ratelimit-remaining'] || null,
        'x-ratelimit-reset': headers['x-ratelimit-reset'] || null
      }
    };
  } finally {
    await browser.close();
  }
};

/**
 * Make request to Depop Web API - tries axios first, falls back to Puppeteer
 * @param {string} url - Full API URL
 * @returns {Promise<{data: any, rateLimit: object}>}
 */
const makeDepopWebRequest = async (url) => {
  // Try axios with proxy first (faster)
  try {
    return await makeDepopWebRequestWithAxios(url);
  } catch (axiosErr) {
    console.warn('Axios request failed, falling back to Puppeteer:', axiosErr.message);
  }
  
  // Fallback to Puppeteer (slower but bypasses Cloudflare)
  return await makeDepopWebRequestWithPuppeteer(url);
};

/**
 * Apply client-side pagination to data
 * @param {any} data - Data to paginate (array or object with array values)
 * @param {number} limit - Number of items per page
 * @param {number} offset - Starting index
 * @returns {{paginatedData: any, total: number}}
 */
const applyPagination = (data, limit, offset) => {
  if (Array.isArray(data)) {
    return {
      paginatedData: data.slice(offset, offset + limit),
      total: data.length
    };
  }
  
  if (typeof data === 'object' && data !== null) {
    const paginatedData = {};
    let total = 0;
    
    for (const [key, value] of Object.entries(data)) {
      if (Array.isArray(value)) {
        paginatedData[key] = value.slice(offset, offset + limit);
        total = Math.max(total, value.length);
      } else {
        paginatedData[key] = value;
      }
    }
    
    return { paginatedData, total };
  }
  
  return { paginatedData: data, total: 0 };
};

/**
 * GET /api/depop/search/categoryFilters
 * Fetches category filters from Depop V3 API
 * Query params: userId (required), limit, offset (optional - client-side pagination)
 */
exports.getDepopSearchCategoryFilters = async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 100;
    const offset = parseInt(req.query.offset) || 0;
    
    const url = `${DEPOP_WEB_API_V3}/search/categoryFilters/`;
    const result = await makeDepopWebRequest(url);
    
    const { paginatedData, total } = applyPagination(result.data, limit, offset);
    
    return res.json({
      success: true,
      data: paginatedData,
      pagination: { limit, offset, total },
      rateLimit: result.rateLimit
    });
  } catch (e) {
    console.error('Error fetching Depop category filters:', e.response?.data ?? e.message);
    const status = e.response?.status || 500;
    return res.status(status).json({
      success: false,
      message: e.response?.data?.message || e.message
    });
  }
};

/**
 * GET /api/depop/search/filters/filterProductAttributes
 * Fetches product attribute filters (condition, colour, etc.)
 * Query params: userId (required), country (optional, default 'en'), limit, offset
 */
exports.getDepopSearchFilterProductAttributes = async (req, res) => {
  try {
    const country = req.query.country || 'en';
    const limit = parseInt(req.query.limit) || 100;
    const offset = parseInt(req.query.offset) || 0;
    
    const url = `${DEPOP_WEB_API_V2}/search/filters/filterProductAttributes/?country=${country}`;
    const result = await makeDepopWebRequest(url);
    
    const { paginatedData, total } = applyPagination(result.data, limit, offset);
    
    return res.json({
      success: true,
      data: paginatedData,
      pagination: { limit, offset, total },
      rateLimit: result.rateLimit
    });
  } catch (e) {
    console.error('Error fetching Depop product attributes:', e.response?.data ?? e.message);
    const status = e.response?.status || 500;
    return res.status(status).json({
      success: false,
      message: e.response?.data?.message || e.message
    });
  }
};

/**
 * GET /api/depop/search/sizeFilters
 * Fetches size filters from Depop V2 API
 * Query params: userId (required), limit, offset (optional - client-side pagination)
 */
exports.getDepopSearchSizeFilters = async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 100;
    const offset = parseInt(req.query.offset) || 0;
    
    const url = `${DEPOP_WEB_API_V2}/search/sizeFilters/`;
    const result = await makeDepopWebRequest(url);
    
    const { paginatedData, total } = applyPagination(result.data, limit, offset);
    
    return res.json({
      success: true,
      data: paginatedData,
      pagination: { limit, offset, total },
      rateLimit: result.rateLimit
    });
  } catch (e) {
    console.error('Error fetching Depop size filters:', e.response?.data ?? e.message);
    const status = e.response?.status || 500;
    return res.status(status).json({
      success: false,
      message: e.response?.data?.message || e.message
    });
  }
};

/**
 * GET /api/depop/search/attributes/brands/byId
 * Fetches brands organized by ID from Depop V2 API
 * Query params: userId (required), limit, offset (optional - client-side pagination)
 */
exports.getDepopSearchBrandsById = async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 100;
    const offset = parseInt(req.query.offset) || 0;
    
    const url = `${DEPOP_WEB_API_V2}/search/attributes/brands/byId/`;
    const result = await makeDepopWebRequest(url);
    
    // Brands data is an object with brand IDs as keys - convert to array for pagination
    const brandsArray = Object.entries(result.data).map(([id, brand]) => ({ id, ...brand }));
    const paginatedBrands = brandsArray.slice(offset, offset + limit);
    
    return res.json({
      success: true,
      data: paginatedBrands,
      pagination: { limit, offset, total: brandsArray.length },
      rateLimit: result.rateLimit
    });
  } catch (e) {
    console.error('Error fetching Depop brands:', e.response?.data ?? e.message);
    const status = e.response?.status || 500;
    return res.status(status).json({
      success: false,
      message: e.response?.data?.message || e.message
    });
  }
};

/**
 * GET /api/depop/search/products
 * Search for products on Depop with advanced filtering options
 * Query params:
 *   - userId (required): User ID for authorization
 *   - what or query (required): Search term
 *   - cursor: Pagination cursor for next page
 *   - items_per_page: Number of items per page (default 24)
 *   - country: Country code (e.g., "us", "gb")
 *   - user_id: Filter by specific user ID
 *   - currency: Currency code (e.g., "USD", "GBP")
 *   - groups: Product categories (e.g., "bottoms", "tops")
 *   - gender: Gender filter ("male", "female")
 *   - force_fee_calculation: Force fee calculation
 *   - from: Source of search
 *   - boosted_spacing: Boosted spacing value
 *   - boosted_group_size: Boosted group size value
 */
exports.getDepopSearchProducts = async (req, res) => {
  try {
    const { query, what, userId, ...otherParams } = req.query;
    
    // Use 'what' if provided, otherwise use 'query'
    const searchTerm = what || query;
    
    if (!searchTerm) {
      return res.status(400).json({
        success: false,
        error: 'Search term is required (use "what" or "query" parameter)',
        example: '/api/depop/search/products?userId=123&what=louis+vuitton&country=us&gender=male'
      });
    }
    
    // Build query params
    const params = new URLSearchParams();
    params.append('what', searchTerm);
    
    // Add all other params
    for (const [key, value] of Object.entries(otherParams)) {
      if (value !== undefined && value !== null && value !== '') {
        params.append(key, value);
      }
    }
    
    const url = `${DEPOP_WEB_API_V3}/search/products/?${params.toString()}`;
    const result = await makeDepopWebRequest(url);
    
    return res.json({
      success: true,
      data: result.data,
      rateLimit: result.rateLimit
    });
  } catch (e) {
    console.error('Error searching Depop products:', e.response?.data ?? e.message);
    const status = e.response?.status || 500;
    return res.status(status).json({
      success: false,
      message: e.response?.data?.message || e.message
    });
  }
};
/**
 * GET /api/depop/search/brands/all
 * Fetches all brands from Depop V2 API without pagination
 * Query params: userId (required)
 */
exports.getDepopSearchBrandsAll = async (req, res) => {
  try {
    const url = `${DEPOP_WEB_API_V2}/search/attributes/brands/byId/`;
    const result = await makeDepopWebRequest(url);
    
    return res.json({
      success: true,
      data: result.data,
      rateLimit: result.rateLimit
    });
  } catch (e) {
    console.error('Error fetching all Depop brands:', e.response?.data ?? e.message);
    const status = e.response?.status || 500;
    return res.status(status).json({
      success: false,
      message: e.response?.data?.message || e.message
    });
  }
};

// ====================== Depop Custom Categories Management ======================

/**
 * POST /api/depop/customCategories
 * Save a new custom category with user-defined filters
 * Body params: userId (required), dpUserId (required), name (required), filters (required)
 */
exports.saveDepopCustomCategory = async (req, res) => {
  try {
    const { userId, dpUserId, name, filters } = req.body;

    if (!userId || !dpUserId || !name ) {
      return res.status(400).json({
        success: false,
        message: 'Missing required fields: userId, dpUserId, name'
      });
    }

    if (name.length < 1 || name.length > 50) {
      return res.status(400).json({
        success: false,
        message: 'Category name must be between 1 and 50 characters'
      });
    }

    const createdAt = new Date();

    // Insert into database
    const sql = `
      INSERT INTO depop_custom_categories 
      (userId, dpUserId, name, filters, createdAt, updatedAt) 
      VALUES (?, ?, ?, ?, ?, ?)
    `;

    const mysqlDate = createdAt.toISOString().slice(0, 19).replace('T', ' ');
    const [result] = await promisePool.query(sql, [
      userId,
      dpUserId,
      name,
      JSON.stringify(filters),
      mysqlDate,
      mysqlDate
    ]);

    return res.json({
      success: true,
      data: {
        id: result.insertId,
        userId,
        dpUserId,
        name,
        filters,
        createdAt: createdAt.toISOString()
      }
    });
  } catch (e) {
    console.error('Error saving Depop custom category:', e.message);
    return res.status(500).json({
      success: false,
      error: e.message
    });
  }
};

/**
 * GET /api/depop/customCategories
 * Retrieve all custom categories for a specific user and Depop account
 * Query params: userId (required), dpUserId (required), limit (optional), offset (optional)
 */
exports.getDepopCustomCategories = async (req, res) => {
  try {
    const { userId, dpUserId, limit = 100, offset = 0 } = req.query;

    if (!userId || !dpUserId) {
      return res.status(400).json({
        success: false,
        message: 'Missing required fields: userId, dpUserId'
      });
    }

    const limitNum = parseInt(limit);
    const offsetNum = parseInt(offset);

    // Query database with pagination
    const sql = `
      SELECT id, userId, dpUserId, name, filters, createdAt, updatedAt
      FROM depop_custom_categories
      WHERE userId = ? AND dpUserId = ?
      ORDER BY createdAt DESC
      LIMIT ? OFFSET ?
    `;

    // Get total count
    const countSql = `
      SELECT COUNT(*) as total
      FROM depop_custom_categories
      WHERE userId = ? AND dpUserId = ?
    `;

    const [rows] = await promisePool.query(sql, [userId, dpUserId, limitNum, offsetNum]);
    const [countRows] = await promisePool.query(countSql, [userId, dpUserId]);
    const total = countRows[0].total;

    // Parse filters JSON (handle both string and object)
    const categories = rows.map(row => ({
      id: row.id,
      userId: row.userId,
      dpUserId: row.dpUserId,
      name: row.name,
      filters: typeof row.filters === 'string' ? JSON.parse(row.filters) : row.filters,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt ? row.updatedAt.toISOString() : row.createdAt.toISOString()
    }));

    return res.json({
      success: true,
      data: categories,
      pagination: {
        limit: limitNum,
        offset: offsetNum,
        total: total
      }
    });
  } catch (e) {
    console.error('Error fetching Depop custom categories:', e.message);
    return res.status(500).json({
      success: false,
      error: e.message
    });
  }
};

/**
 * DELETE /api/depop/customCategories
 * Delete a specific custom category
 * Body params: userId (required), dpUserId (required), categoryId (required)
 */
exports.deleteDepopCustomCategory = async (req, res) => {
  try {
    const { userId, dpUserId, categoryId } = req.body;

    if (!userId || !dpUserId || !categoryId) {
      return res.status(400).json({
        success: false,
        message: 'Missing required fields: userId, dpUserId, categoryId'
      });
    }

    // Check if category exists and belongs to user
    const checkSql = `
      SELECT id FROM depop_custom_categories
      WHERE id = ? AND userId = ? AND dpUserId = ?
    `;

    const [rows] = await promisePool.query(checkSql, [categoryId, userId, dpUserId]);

    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'Category not found or you do not have permission to delete it'
      });
    }

    // Delete category
    const deleteSql = `
      DELETE FROM depop_custom_categories
      WHERE id = ? AND userId = ? AND dpUserId = ?
    `;

    await promisePool.query(deleteSql, [categoryId, userId, dpUserId]);

    return res.json({
      success: true,
      message: 'Category deleted successfully'
    });
  } catch (e) {
    console.error('Error deleting Depop custom category:', e.message);
    return res.status(500).json({
      success: false,
      error: e.message
    });
  }
};

// Internal function that can be called by scheduler (returns array like runDepopOTL)
exports.runDepopIndividualOTL = async (dpUserId, items, offerSetting) => {
  try {
    // Support legacy single-item format: runDepopIndividualOTL(dpUserId, itemId, maxDiscount)
    // If second param is not an array, treat as legacy format
    let itemsToProcess = [];
    let processedOfferSetting = {};
    
    if (Array.isArray(items)) {
      // New multi-item format: runDepopIndividualOTL(dpUserId, items, offerSetting)
      itemsToProcess = items;
      processedOfferSetting = offerSetting || {};
    } else if (typeof items === 'string' || typeof items === 'number') {
      // Legacy format: runDepopIndividualOTL(dpUserId, itemId, maxDiscount)
      itemsToProcess = [{ id: items }];
      // Parse maxDiscount if provided (supports "50%" or 50 format)
      let maxDiscountAllowedPercentage = undefined;
      if (offerSetting !== undefined && offerSetting !== null) {
        let maxDiscountValue = offerSetting;
        // Remove % sign if present
        if (typeof maxDiscountValue === 'string') {
          maxDiscountValue = maxDiscountValue.replace('%', '').trim();
        }
        maxDiscountAllowedPercentage = Number(maxDiscountValue);
        if (Number.isNaN(maxDiscountAllowedPercentage) || maxDiscountAllowedPercentage < 0 || maxDiscountAllowedPercentage > 50) {
          throw new Error('maxDiscount must be a number between 0 and 50 (can include % sign).');
        }
      }
      processedOfferSetting = { maxDiscountAllowedPercentage };
    } else {
      throw new Error('Invalid parameters. Expected items array or legacy (itemId, maxDiscount) format.');
    }

    if (!dpUserId) {
      throw new Error('Missing required field: dpUserId');
    }

    if (!Array.isArray(itemsToProcess) || itemsToProcess.length === 0) {
      throw new Error('Items array is required and must not be empty.');
    }

    // Validate offerSetting if provided
    if (processedOfferSetting && typeof processedOfferSetting === 'object') {
      // Validate offerFilters requirements if enabled
      if (processedOfferSetting.offerFilters === true) {
        if (processedOfferSetting.discountPercentage !== undefined) {
          const discount = Number(processedOfferSetting.discountPercentage);
          if (Number.isNaN(discount) || discount < 0 || discount > 50) {
            throw new Error('discountPercentage must be between 0 and 50 when offerFilters is enabled.');
          }
        }
        
        if (processedOfferSetting.maxDiscountAllowedPercentage !== undefined) {
          const maxDiscount = typeof processedOfferSetting.maxDiscountAllowedPercentage === 'string'
            ? Number(processedOfferSetting.maxDiscountAllowedPercentage.replace('%', '').trim())
            : Number(processedOfferSetting.maxDiscountAllowedPercentage);
          if (Number.isNaN(maxDiscount) || maxDiscount < 0 || maxDiscount > 50) {
            throw new Error('maxDiscountAllowedPercentage must be between 0 and 50 when offerFilters is enabled.');
          }
        }
        
        if (processedOfferSetting.likes !== undefined && Number(processedOfferSetting.likes) < 0) {
          throw new Error('likes cannot be negative.');
        }
        
        if (processedOfferSetting.days !== undefined && Number(processedOfferSetting.days) < 0) {
          throw new Error('days cannot be negative.');
        }
      }
      
      // Ensure maxDiscountAllowedPercentage is a number (convert string to number)
      if (processedOfferSetting.maxDiscountAllowedPercentage !== undefined && processedOfferSetting.maxDiscountAllowedPercentage !== null) {
        if (typeof processedOfferSetting.maxDiscountAllowedPercentage === 'string') {
          processedOfferSetting.maxDiscountAllowedPercentage = Number(processedOfferSetting.maxDiscountAllowedPercentage.replace('%', '').trim());
        } else {
          processedOfferSetting.maxDiscountAllowedPercentage = Number(processedOfferSetting.maxDiscountAllowedPercentage);
        }
        if (Number.isNaN(processedOfferSetting.maxDiscountAllowedPercentage)) {
          throw new Error('maxDiscountAllowedPercentage must be a valid number.');
        }
      }
    }

    // Get OTL settings and account info
    let sql = 'SELECT * FROM depop_otl_settings WHERE dpUserId=?; SELECT username, isExpired, userId FROM depop_accounts WHERE dpUserId=?';
    const [[otlSettings, depopAccounts]] = await promisePool.query(sql, [dpUserId, dpUserId]);
    
    if (otlSettings.length === 0) {
      throw new Error("Cannot find the Depop OTL settings.");
    }
    if (depopAccounts.length === 0) {
      throw new Error("Cannot find the Depop account.");
    }

    const { username, isExpired, userId } = depopAccounts[0];
    if (isExpired) {
      throw new Error("Depop account is expired. Please re-link your account.");
    }

    // Validate session data exists
    sql = 'SELECT token, sessionId, deviceId, cookie FROM depop_accounts WHERE dpUserId=?';
    const [accounts] = await promisePool.query(sql, [dpUserId]);
    if (accounts.length === 0) {
      throw new Error("Cannot find the Depop account.");
    }
    const { token, sessionId, deviceId, cookie } = accounts[0];
    if (!token || !sessionId || !deviceId) {
      throw new Error("Depop account found but missing session data (token, sessionId, or deviceId). Please re-link your Depop account.");
    }

    // Load and parse existing individual OTL settings
    const { individualOfferSetting, resendAfterExpire } = otlSettings[0];
    let offerSettingJson;
    
    if (!individualOfferSetting) {
      // Initialize empty structure if no settings exist
      offerSettingJson = { exceptions: [], individuals: [] };
    } else {
      try {
        offerSettingJson = JSON.parse(individualOfferSetting);
        // Ensure structure is valid
        if (!offerSettingJson.exceptions) offerSettingJson.exceptions = [];
        if (!Array.isArray(offerSettingJson.individuals)) offerSettingJson.individuals = [];
      } catch (e) {
        // If JSON parse fails, initialize empty structure and log error
        console.error('Failed to parse individualOfferSetting JSON, initializing empty structure:', {
          dpUserId,
          error: e.message,
        });
        offerSettingJson = { exceptions: [], individuals: [] };
      }
    }

    const existingIndividuals = Array.isArray(offerSettingJson.individuals) ? offerSettingJson.individuals : [];
    
    // Prepare offerSetting to save (all fields: disableOTL, offerFilters, minItemAgeForOffer, minLikersForOffer, maxDiscountAllowedPercentage)
    const offerSettingToSave = {
      disableOTL: processedOfferSetting?.disableOTL !== undefined ? Boolean(processedOfferSetting.disableOTL) : false,
      maxDiscountAllowedPercentage: processedOfferSetting?.maxDiscountAllowedPercentage !== undefined && processedOfferSetting?.maxDiscountAllowedPercentage !== null 
        ? Number(processedOfferSetting.maxDiscountAllowedPercentage) 
        : undefined,
      offerFilters: processedOfferSetting?.offerFilters !== undefined ? Boolean(processedOfferSetting.offerFilters) : undefined,
      minItemAgeForOffer: processedOfferSetting?.minItemAgeForOffer !== undefined && processedOfferSetting?.minItemAgeForOffer !== null 
        ? Number(processedOfferSetting.minItemAgeForOffer) 
        : undefined,
      minLikersForOffer: processedOfferSetting?.minLikersForOffer !== undefined && processedOfferSetting?.minLikersForOffer !== null 
        ? Number(processedOfferSetting.minLikersForOffer) 
        : undefined,
    };

    // Upsert items: update existing or add new (matching eBay/Mercari pattern)
    for (const item of itemsToProcess) {
      if (!item || item.id === undefined || item.id === null || item.id === '') {
        continue; // Skip invalid items
      }
      
      const itemIdStr = String(item.id);
      const existingIndex = existingIndividuals.findIndex(
        (entry) => entry && entry.item && String(entry.item.id) === itemIdStr
      );
      
      const itemEntry = {
        item: {
          id: item.id,
          title: item.title || null,
          img: item.img || null
        },
        offerSetting: offerSettingToSave
      };
      
      if (existingIndex !== -1) {
        // Update existing entry
        existingIndividuals[existingIndex] = itemEntry;
      } else {
        // Add new entry
        existingIndividuals.push(itemEntry);
      }
    }

    // Update DB with upserted individuals
    offerSettingJson.individuals = existingIndividuals;
    sql = 'UPDATE depop_otl_settings SET individualOfferSetting=? WHERE dpUserId=?';
    await promisePool.query(sql, [JSON.stringify(offerSettingJson), dpUserId]);

    // Use existingIndividuals for processing (includes both existing and newly added items)
    const individuals = existingIndividuals;
    
    const headers = {
      'Accept': 'application/json, text/plain, */*',
      'Accept-Encoding': 'gzip, deflate, br',
      'Accept-Language': 'en-US,en;q=0.9',
      'Content-Type': 'application/json',
      'Origin': 'https://www.depop.com',
      'Referer': 'https://www.depop.com/',
      'User-Agent': USER_AGENT,
      'depop-device-id': deviceId,
      'depop-session-id': sessionId,
      'X-Garage-bundle-id': 'com.depop',
      'Authorization': 'Bearer ' + token,
      'cookie': cookie
    };

    // Get product details and likers (fetch once before processing items)
    let likersSummary, allShopProducts;
    try {
      [likersSummary, allShopProducts] = await Promise.all([
        this.getDepopLikersSummary(dpUserId),
        this.getDepopShopProducts(dpUserId)
      ]);
    } catch (e) {
      if (e.message && (e.message.includes('Please update your app') || e.message.includes('401') || e.message.includes('Unauthorized'))) {
        throw new Error("Depop session expired. Please re-link your Depop account. Error: " + e.message);
      }
      throw new Error("Failed to fetch product data: " + e.message);
    }

    const productsMap = new Map(
      allShopProducts.map(p => [p.id.toString(), p])
    );

    // Only process items that have likers (matching runDepopOTL pattern)
    if (!likersSummary.productLikes || !Array.isArray(likersSummary.productLikes) || likersSummary.productLikes.length === 0) {
      return [];
    }

    // Create a map of productLikes for quick lookup
    const productLikesMap = new Map(
      likersSummary.productLikes
        .filter(pl => pl.productId && pl.likesCount && pl.likesCount > 0)
        .map(pl => [String(pl.productId), pl])
    );

    // Process each item and track items without likers
    const results = [];
    const errors = [];
    
    // First, add errors for items that don't have likers
    for (const item of itemsToProcess) {
      const itemId = String(item.id);
      if (!productLikesMap.has(itemId)) {
        errors.push({
          listedId: itemId,
          title: item.title || 'Unknown',
          img: item.img || null,
          error: "Item has no likers. Offers can only be sent to items with at least one liker."
        });
      }
    }

    // Filter itemsToProcess to only include items with likers for processing
    const itemsWithLikers = itemsToProcess.filter(item => {
      const itemId = String(item.id);
      return productLikesMap.has(itemId);
    });

    // Add initial random delay before starting (to avoid bot-like behavior)
    if (itemsWithLikers.length > 0) {
      const initialDelay = Math.floor(Math.random() * 3000) + 1000; // 1-4 seconds
      await utils.waitInMilliSec(initialDelay);
    }

    for (const itemToProcess of itemsWithLikers) {
      const currentItemId = String(itemToProcess.id);
      
      try {
        // Find individual setting for this item
        const individualSetting = individuals.find(
          (entry) => entry && entry.item && String(entry.item.id) === currentItemId
        );

        if (!individualSetting) {
          const productLike = productLikesMap.get(currentItemId);
          errors.push({
            listedId: currentItemId,
            title: productLike?.title || 'Unknown',
            img: productLike?.img || null,
            error: "Individual OTL setting not found for this item."
          });
          continue;
        }

        if (individualSetting.offerSetting?.disableOTL === true) {
          const productLike = productLikesMap.get(currentItemId);
          errors.push({
            listedId: currentItemId,
            title: productLike?.title || 'Unknown',
            img: productLike?.img || null,
            error: "OTL is disabled for this item (disableOTL: true)."
          });
          continue;
        }

        // Apply individual offer settings for this item
        const offerSetting = individualSetting.offerSetting;
        
        // Use maxDiscount from request offerSetting if provided, otherwise use from individual setting
        const effectiveMaxDiscount = processedOfferSetting?.maxDiscountAllowedPercentage !== undefined 
          ? processedOfferSetting.maxDiscountAllowedPercentage 
          : offerSetting.maxDiscountAllowedPercentage;
        
        // Use batch discount percentage (not from individual setting)
        const { discountPercentage: batchDiscount } = otlSettings[0];
        let discountPercentage = batchDiscount || 10;

        if (!discountPercentage || discountPercentage < 0 || discountPercentage > 50) {
          const productLike = productLikesMap.get(currentItemId);
          errors.push({
            listedId: currentItemId,
            title: productLike?.title || 'Unknown',
            img: productLike?.img || null,
            error: `Invalid batch discount percentage. Must be between 0 and 50. Got: ${discountPercentage}`
          });
          continue;
        }

        // Find product in shop products (we already know it has likers)
        const shopProduct = productsMap.get(currentItemId);
        if (!shopProduct) {
          const productLike = productLikesMap.get(currentItemId);
          errors.push({
            listedId: currentItemId,
            title: productLike?.title || 'Unknown',
            img: productLike?.img || null,
            error: "Product not found in shop."
          });
          continue;
        }

        // Get productLike (we already verified it exists and has likers)
        const productLike = productLikesMap.get(currentItemId);
        const { likesCount, recipientId, title, img } = productLike;
        
        const priceAmount = shopProduct?.price?.priceAmount || '0';
        const listingPrice = Number.parseFloat(priceAmount).toFixed(2);

        if (Number.isNaN(Number.parseFloat(listingPrice)) || Number.parseFloat(listingPrice) <= 0) {
          errors.push({
            listedId: currentItemId,
            title: title || shopProduct?.description || 'Unknown',
            img: img || shopProduct?.pictures?.[0]?.[0]?.url || null,
            error: "Invalid listing price."
          });
          continue;
        }

        // Apply offerFilters gates (matching eBay/Mercari Individual OTL pattern)
        const isOfferFiltersEnabled = offerSetting?.offerFilters === true;
        if (isOfferFiltersEnabled) {
          // Check min item age gate (matching eBay pattern: days since listing)
          if (offerSetting?.minItemAgeForOffer !== undefined && offerSetting?.minItemAgeForOffer !== null) {
            const minItemAgeDays = Number(offerSetting.minItemAgeForOffer);
            if (!Number.isNaN(minItemAgeDays) && minItemAgeDays >= 0) {
              // Get itemListedAt from shopProduct (matching runDepopOTL pattern - using created_date like relisting code)
              const itemListedAt = shopProduct?.created_date || shopProduct?.createdDate || shopProduct?.dateCreated;
              if (itemListedAt) {
                try {
                  const listingDate = new Date(itemListedAt);
                  if (!isNaN(listingDate.getTime())) {
                    const itemAgeDays = utils.dateDiffInDays(listingDate, new Date());
                    if (itemAgeDays < minItemAgeDays) {
                      errors.push({
                        listedId: currentItemId,
                        title: title || shopProduct?.description || 'Unknown',
                        img: img || shopProduct?.pictures?.[0]?.[0]?.url || null,
                        numOfLikers: likesCount || 0,
                        error: `This item is too new to send offers — please try again later. Item age: ${itemAgeDays} days, required: ${minItemAgeDays} days.`
                      });
                      continue;
                    }
                  }
                } catch (e) {
                  // If date parsing fails, skip age check (log but don't block)
                  console.error('Failed to parse itemListedAt for age check:', { currentItemId, itemListedAt, error: e.message });
                }
              }
            }
          }

          // Check min likers gate (matching eBay pattern: minLikersForOffer threshold)
          if (offerSetting?.minLikersForOffer !== undefined && offerSetting?.minLikersForOffer !== null) {
            const minLikersThreshold = Number(offerSetting.minLikersForOffer);
            if (!Number.isNaN(minLikersThreshold) && minLikersThreshold >= 0) {
              if (likesCount < minLikersThreshold) {
                errors.push({
                  listedId: currentItemId,
                  title: title || shopProduct?.description || 'Unknown',
                  img: img || shopProduct?.pictures?.[0]?.[0]?.url || null,
                  numOfLikers: likesCount || 0,
                  error: `This item needs more likers before offers can be sent. Current likers: ${likesCount}, required: ${minLikersThreshold}.`
                });
                continue;
              }
            }
          }
        }

        // Get existing offer state from existing columns
        sql = 'SELECT lastOfferSentAt, lastOfferPrice, offerExpiresAt FROM depop_otl_items WHERE dpUserId=? AND listedId=?';
        const [existingItems] = await promisePool.query(sql, [dpUserId, currentItemId]);
        const existingItem = existingItems?.[0];
        
        // Calculate last discount percentage from existing data
        let lastOfferDiscountPercentage = 0;
        if (existingItem?.lastOfferPrice && listingPrice > 0) {
          lastOfferDiscountPercentage = Math.round(((listingPrice - existingItem.lastOfferPrice) / listingPrice) * 100);
        }
        
        // Get individual discount escalation settings
        let appliedListingDiscountPercentage = discountPercentage; // start% (from batch or individual)
        let appliedMaxDiscountCap = effectiveMaxDiscount ?? 50;
        
        // Override with individual setting if exists (Mercari pattern)
        if (offerSetting?.discountPercentage !== undefined && offerSetting?.discountPercentage !== null) {
          appliedListingDiscountPercentage = Number(offerSetting.discountPercentage);
        }
        if (offerSetting?.maxDiscountAllowedPercentage !== undefined && offerSetting?.maxDiscountAllowedPercentage !== null) {
          appliedMaxDiscountCap = Number(offerSetting.maxDiscountAllowedPercentage);
        }
        
        // A) Eligibility checks (skip fast)
        // Note: We removed complex liker state tracking and use simple offer tracking
        
        // Skip if lastOfferDiscountPercentage >= maxDiscountAllowedPercentage
        if (lastOfferDiscountPercentage && lastOfferDiscountPercentage >= appliedMaxDiscountCap) {
          errors.push({
            listedId: currentItemId,
            title: title || shopProduct?.description || 'Unknown',
            img: img || shopProduct?.pictures?.[0]?.[0]?.url || null,
            error: `Max discount reached (${lastOfferDiscountPercentage}% >= ${appliedMaxDiscountCap}%). Skipping.`
          });
          continue;
        }
        
        // Skip if listingDiscountPercentage == maxDiscountAllowedPercentage
        if (appliedListingDiscountPercentage === appliedMaxDiscountCap) {
          errors.push({
            listedId: currentItemId,
            title: title || shopProduct?.description || 'Unknown',
            img: img || shopProduct?.pictures?.[0]?.[0]?.url || null,
            error: `Start discount equals max discount (${appliedListingDiscountPercentage}%). Skipping.`
          });
          continue;
        }
        
        // D) Compute next discount
        const nextDiscount = computeNextDiscount(
          appliedListingDiscountPercentage,
          lastOfferDiscountPercentage,
          appliedMaxDiscountCap
        );
        
        // E) Stop conditions (Mercari pattern)
        if (nextDiscount === null) {
          errors.push({
            listedId: currentItemId,
            title: title || shopProduct?.description || 'Unknown',
            img: img || shopProduct?.pictures?.[0]?.[0]?.url || null,
            error: "No next discount to send. Skipping."
          });
          continue;
        }
        
        // Skip if computed nextDiscount equals last discount (prevents duplicates)
        if (lastOfferDiscountPercentage && nextDiscount === lastOfferDiscountPercentage) {
          errors.push({
            listedId: currentItemId,
            title: title || shopProduct?.description || 'Unknown',
            img: img || shopProduct?.pictures?.[0]?.[0]?.url || null,
            error: `Duplicate discount (${nextDiscount}%). Skipping.`
          });
          continue;
        }
        
        // Check if offer expired and resendAfterExpire logic (existing behavior)
        if (existingItem) {
          const now = new Date();
          let expiresAt = null;
          
          if (existingItem?.offerExpiresAt) {
            try {
              expiresAt = new Date(existingItem.offerExpiresAt);
              if (isNaN(expiresAt.getTime())) {
                expiresAt = null;
              }
            } catch (e) {
              expiresAt = null;
            }
          }
          
          // Skip if offer hasn't expired yet (unless we're escalating with different discount)
          if (expiresAt && expiresAt > now) {
            // For escalation, we only send if discount changes, so this is handled above
            errors.push({
              listedId: currentItemId,
              title: title || shopProduct?.description || 'Unknown',
              img: img || shopProduct?.pictures?.[0]?.[0]?.url || null,
              error: "An active offer already exists for this item. Please wait until the offer expires."
            });
            continue;
          }
          
          // Skip if resendAfterExpire is false and offer has expired
          if (!resendAfterExpire && expiresAt) {
            errors.push({
              listedId: currentItemId,
              title: title || shopProduct?.description || 'Unknown',
              img: img || shopProduct?.pictures?.[0]?.[0]?.url || null,
              error: "A previous offer was sent for this item and resendAfterExpire is disabled."
            });
            continue;
          }
        }

        // Determine offer price and discount based on offer status
        let offerPrice;
        let discountToUse;
        
        if (existingItem && lastOfferDiscountPercentage > 0) {
          const offerStatus = existingItem.offerStatus;
          if (offerStatus === 'DECLINED') {
            // Escalate: use nextDiscount
            discountToUse = nextDiscount;
            offerPrice = (Number.parseFloat(listingPrice) * (100 - nextDiscount) / 100).toFixed(2);
          } else {
            // Keep same price: use lastOfferDiscountPercentage and lastOfferPrice
            discountToUse = lastOfferDiscountPercentage;
            offerPrice = existingItem.lastOfferPrice.toFixed(2);
          }
        } else {
          // First-time offer: use nextDiscount
          discountToUse = nextDiscount;
          offerPrice = (Number.parseFloat(listingPrice) * (100 - nextDiscount) / 100).toFixed(2);
        }

        // F) Send offer (Mercari-style)
        let marketplaceOfferId = null;
        try {
          if (likesCount === 1 && recipientId) {
            // Single recipient offer
            const url = `https://webapi.depop.com/api/v2/offers/seller/products/${currentItemId}/offers/`;
            const payload = {
              offer_recipient_id: recipientId,
              offer_value: offerPrice,
              offer_currency: shopProduct?.price?.currencyName || 'USD'
            };

            const response = await axiosWithProxy(dpUserId, {
              url,
              headers,
              method: 'POST',
              data: payload,
              timeout: 30000
            }, userId);
            
            marketplaceOfferId = response?.id || response?.offerId || null;

            // G) Update offer state
            // Update depop_otl_items with new offer data
            sql = 'INSERT INTO depop_otl_items (userId, dpUserId, listedId, title, img, lastOfferSentAt, lastOfferPrice, offerExpiresAt) VALUES (?, ?, ?, ?, ?, NOW(), ?, ?) ON DUPLICATE KEY UPDATE title=?, img=?, lastOfferSentAt=NOW(), lastOfferPrice=?, offerExpiresAt=?';
            await promisePool.query(sql, [
              userId, dpUserId, currentItemId, title || shopProduct?.description || 'Unknown', img || shopProduct?.pictures?.[0]?.[0]?.url || null, parseFloat(offerPrice), offerExpiresAtMySQL,
              title || shopProduct?.description || 'Unknown', img || shopProduct?.pictures?.[0]?.[0]?.url || null, parseFloat(offerPrice), offerExpiresAtMySQL
            ]);

          } else {
            // Send-all offer (multiple likers)
            const url = `https://webapi.depop.com/api/v1/offers/seller/products/${currentItemId}/offers/send-all/jobs/`;
            const payload = {
              offer_value: offerPrice,
              offer_currency: shopProduct?.price?.currencyName || 'USD'
            };

            const jobResponse = await axiosWithProxy(dpUserId, {
              url,
              headers,
              method: 'POST',
              data: payload,
              timeout: 30000
            }, userId);

            const jobId = jobResponse?.id || jobResponse?.jobId;
            marketplaceOfferId = jobId;
            
            if (jobId) {
              let jobStatus = 'pending';
              let attempts = 0;
              while (jobStatus === 'pending' && attempts < 5) {
                await utils.waitInMilliSec(1000);
                try {
                  const statusUrl = `https://webapi.depop.com/api/v1/offers/seller/products/${currentItemId}/offers/send-all/jobs/${jobId}/`;
                  const statusResponse = await axiosWithProxy(dpUserId, {
                    url: statusUrl,
                    headers,
                    method: 'GET',
                    timeout: 30000
                  }, userId);
                  jobStatus = statusResponse?.status || 'completed';
                } catch (e) {
                  jobStatus = 'completed';
                }
                attempts++;
              }
            }

            // G) Update offer state - for multiple likers, track at listing level
            // Update depop_otl_items with new offer data
            sql = 'INSERT INTO depop_otl_items (userId, dpUserId, listedId, title, img, lastOfferSentAt, lastOfferPrice, offerExpiresAt) VALUES (?, ?, ?, ?, ?, NOW(), ?, ?) ON DUPLICATE KEY UPDATE title=?, img=?, lastOfferSentAt=NOW(), lastOfferPrice=?, offerExpiresAt=?';
            await promisePool.query(sql, [
              userId, dpUserId, currentItemId, title || shopProduct?.description || 'Unknown', img || shopProduct?.pictures?.[0]?.[0]?.url || null, parseFloat(offerPrice), offerExpiresAtMySQL,
              title || shopProduct?.description || 'Unknown', img || shopProduct?.pictures?.[0]?.[0]?.url || null, parseFloat(offerPrice), offerExpiresAtMySQL
            ]);

          }

          // Calculate offer expiration date (matching runDepopOTL pattern)
          const offerExpiresAtDate = new Date();
          offerExpiresAtDate.setDate(offerExpiresAtDate.getDate() + 7);
          
          let offerExpiresAtMySQL = null;
          try {
            if (offerExpiresAtDate && !Number.isNaN(offerExpiresAtDate.getTime())) {
              offerExpiresAtMySQL = offerExpiresAtDate.toISOString().slice(0, 19).replace('T', ' ');
            }
          } catch (e) {
            console.error('Error formatting offerExpiresAt:', e);
            offerExpiresAtMySQL = null;
          }
          
          if (!offerExpiresAtMySQL) {
            errors.push({
              listedId: currentItemId,
              title: title || shopProduct?.description || 'Unknown',
              img: img || shopProduct?.pictures?.[0]?.[0]?.url || null,
              error: 'Failed to calculate offer expiration date'
            });
            continue;
          }

          // Build offer result (matching runDepopOTL pattern - state already saved above)
          results.push({
            listedId: currentItemId,
            title: title || shopProduct?.description || 'Unknown',
            img: img || shopProduct?.pictures?.[0]?.[0]?.url || null,
            numOfLikers: newLikersCount || 0,
            listingPrice: listingPrice,
            offerPrice: offerPrice,
            discountPercentage: discountToUse,
            offerExpiresAt: offerExpiresAtMySQL
          });

          // Add random delay between offers to avoid bot-like behavior (matching runDepopOTL pattern)
          // Random delay between 5-12 seconds for more human-like behavior
          const offerDelay = Math.floor(Math.random() * 7001) + 5000; // 5-12 seconds
          await utils.waitInMilliSec(offerDelay);
        } catch (e) {
          // Handle Depop API errors (matching runDepopOTL pattern)
          const errorMessage = e?.response?.data?.message || e?.message || 'Failed to send offer';
          
          errors.push({
            listedId: currentItemId,
            title: title || shopProduct?.description || 'Unknown',
            img: img || shopProduct?.pictures?.[0]?.[0]?.url || null,
            error: errorMessage
          });
        }
      } catch (e) {
        errors.push({
          listedId: currentItemId,
          error: e.message || "Error processing item."
        });
      }
    }

    // Combine results and errors (matching runDepopOTL pattern)
    const offeredItems = [...results, ...errors];

    // Return array directly (matching runDepopOTL pattern - scheduler will save to database)
    // Each item includes: listedId, title, img, numOfLikers, listingPrice, offerPrice, discountPercentage, offerExpiresAt (success)
    // or: listedId, title, img, error (failure)
    return offeredItems;
  } catch (e) {
    throw e;
  }
};

// API endpoint wrapper useless
exports.sendDepopIndividualOTLOffer = async (req, res) => {
  try {
    const { dpUserId, items, offerSetting } = req.body;

    // Validation
    if (!dpUserId) {
      return res.status(400).json({
        success: false,
        message: 'Missing required field: dpUserId',
      });
    }

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Items array is required and must not be empty.',
      });
    }

    // Validate each item has an id
    for (const item of items) {
      if (!item || item.id === undefined || item.id === null || item.id === '') {
        return res.status(400).json({
          success: false,
          message: 'Each item must have an id.',
        });
      }
    }

    // Validate offerSetting
    if (!offerSetting || typeof offerSetting !== 'object') {
      return res.status(400).json({
        success: false,
        message: 'offerSetting is required.',
      });
    }

    if (typeof offerSetting.disableOTL !== 'boolean') {
      return res.status(400).json({
        success: false,
        message: 'offerSetting.disableOTL must be a boolean.',
      });
    }

    // If disableOTL is true, do not send offers - return early with error message
    if (offerSetting.disableOTL === true) {
      return res.json({
        success: true,
        results: [],
        errors: items.map(item => ({
          listedId: String(item.id),
          title: item.title || 'Unknown',
          img: item.img || null,
          error: "OTL is disabled (disableOTL: true). Offers will not be sent."
        })),
        message: `Processed ${items.length} item(s). 0 successful, ${items.length} failed.`
      });
    }

    // Call internal function with new multi-item format
    const offeredItems = await this.runDepopIndividualOTL(dpUserId, items, offerSetting);

    // Separate results and errors
    const results = offeredItems.filter(item => !item.error);
    const errors = offeredItems.filter(item => item.error);

    // Return JSON response for API with proper structure
    return res.json({
      success: true,
      results: results,
      errors: errors,
      message: `Processed ${items.length} item(s). ${results.length} successful, ${errors.length} failed.`
    });
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
};

exports.getDepopIndividualOTL_api = async (req, res) => {
  try {
    const validateResp = await utils.validateRequestBody(req.query, ['dpUserId']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }

    const { dpUserId } = req.query;
    let { limit } = req.query;

    let parsedLimit = parseInt(limit, 10);
    if (Number.isNaN(parsedLimit) || parsedLimit <= 0) {
      parsedLimit = 50;
    }

    // Get individual OTL settings
    const sql = 'SELECT individualOfferSetting FROM depop_otl_settings WHERE dpUserId=?';
    const [rows] = await promisePool.query(sql, [dpUserId]);

    if (rows.length === 0) {
      return res.json({ success: true, data: [] });
    }

    let { individualOfferSetting } = rows[0];
    if (!individualOfferSetting) {
      return res.json({ success: true, data: [] });
    }

    let offerSettingJson;
    try {
      offerSettingJson = JSON.parse(individualOfferSetting);
    } catch (e) {
      console.error('Failed to parse individualOfferSetting JSON for Depop OTL', {
        dpUserId,
        error: e.message,
      });
      return res.json({ success: true, data: [] });
    }

    const individuals = Array.isArray(offerSettingJson?.individuals)
      ? offerSettingJson.individuals
      : [];

    if (individuals.length === 0) {
      return res.json({ success: true, data: [] });
    }

    // Extract unique item IDs and deduplicate
    const uniqueItemsMap = new Map();
    
    individuals.forEach(entry => {
      if (entry && entry.item && entry.item.id) {
        const itemId = String(entry.item.id);
        // Keep the most recent entry (last one wins for duplicates)
        uniqueItemsMap.set(itemId, entry);
      }
    });

    // Convert map back to array and limit results
    const uniqueIndividuals = Array.from(uniqueItemsMap.values()).slice(0, parsedLimit);

    if (uniqueIndividuals.length === 0) {
      return res.json({ success: true, data: [] });
    }

    // Get item IDs for fetching fresh data
    const itemIds = uniqueIndividuals.map(entry => String(entry.item.id));

    // Fetch fresh item data from Depop closet
    let itemsData = {};
    try {
      const { objects: closetItems } = await this.getDepopItemsInCloset(dpUserId, null, 200);
      if (closetItems && Array.isArray(closetItems)) {
        closetItems.forEach(item => {
          if (item && item.id) {
            itemsData[String(item.id)] = {
              title: item.description || item.title || null,
              img: item.pictures && item.pictures[0] && item.pictures[0][0] 
                ? item.pictures[0][0].url 
                : null
            };
          }
        });
      }
    } catch (e) {
      console.error('Failed to fetch fresh item data for Depop Individual OTL', {
        dpUserId,
        error: e.message,
      });
      // Continue with stored data if fresh data fetch fails
    }

    // Build response with proper format and fresh data
    const responseData = uniqueIndividuals
      .map(entry => {
        const itemId = String(entry.item.id);
        const freshItemData = itemsData[itemId];
        
        // Use fresh data if available, fallback to stored data
        const itemData = {
          id: entry.item.id,
          title: freshItemData?.title || entry.item.title || null,
          img: freshItemData?.img || entry.item.img || null
        };

        // Skip items with no title (likely deleted or invalid)
        if (!itemData.title) {
          return null;
        }

        // Normalize offerSetting format to match API specification
        const offerSetting = entry.offerSetting || {};
        
        // Convert sendOTL to disableOTL if needed (backward compatibility)
        let disableOTL = false;
        if (offerSetting.hasOwnProperty('disableOTL')) {
          disableOTL = Boolean(offerSetting.disableOTL);
        } else if (offerSetting.hasOwnProperty('sendOTL')) {
          // Convert sendOTL to disableOTL (inverse logic)
          disableOTL = !Boolean(offerSetting.sendOTL);
        }

        const normalizedOfferSetting = {
          disableOTL,
          discountPercentage: offerSetting.discountPercentage || undefined,
          maxDiscountAllowedPercentage: offerSetting.maxDiscountAllowedPercentage || undefined,
          offerFilters: offerSetting.offerFilters !== undefined ? Boolean(offerSetting.offerFilters) : undefined,
          minItemAgeForOffer: offerSetting.minItemAgeForOffer || undefined,
          minLikersForOffer: offerSetting.minLikersForOffer || undefined
        };

        // Remove undefined values to clean up response
        Object.keys(normalizedOfferSetting).forEach(key => {
          if (normalizedOfferSetting[key] === undefined) {
            delete normalizedOfferSetting[key];
          }
        });

        return {
          item: itemData,
          offerSetting: normalizedOfferSetting
        };
      })
      .filter(entry => entry !== null); // Remove null entries (items with no title)

    return res.json({ success: true, data: responseData });
  } catch (e) {
    console.error('Error in getDepopIndividualOTL_api:', e);
    return res.status(400).json({ success: false, message: e.message });
  }
};

exports.saveDepopIndividualOTL = async (req, res) => {
  try {
    const validateResp = await utils.validateRequestBody(req.body, ['dpUserId', 'items', 'offerSetting']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }

    const { dpUserId, items, offerSetting } = req.body;

    // Note: We should save the settings regardless of disableOTL value
    // The user wants to store their preference (enabled or disabled) for these specific items

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Items array is required and must not be empty.',
      });
    }

    for (const item of items) {
      if (!item || item.id === undefined || item.id === null || item.id === '') {
        return res.status(400).json({
          success: false,
          message: 'Each item must have an id.',
        });
      }
    }

    if (typeof offerSetting !== 'object' || offerSetting === null) {
      return res.status(400).json({
        success: false,
        message: 'offerSetting is required.',
      });
    }

    // ✅ rename validation: disableOTL
    if (typeof offerSetting.disableOTL !== 'boolean') {
      return res.status(400).json({
        success: false,
        message: 'offerSetting.disableOTL must be a boolean.',
      });
    }

    // Extract fields from offerSetting (disableOTL instead of sendOTL)
    const {
      disableOTL,
      discountPercentage,
      maxDiscountAllowedPercentage,
      offerFilters,
      minItemAgeForOffer,
      minLikersForOffer,
    } = offerSetting;

    // Validate discountPercentage if provided
    if (discountPercentage !== undefined && discountPercentage !== null) {
      const discount = Number(discountPercentage);
      if (Number.isNaN(discount) || discount < 5 || discount > 95) {
        return res.status(400).json({
          success: false,
          message: 'discountPercentage must be between 5 and 95 for Depop.',
        });
      }
    }

    // Validate maxDiscountAllowedPercentage
    if (maxDiscountAllowedPercentage !== undefined && maxDiscountAllowedPercentage !== null) {
      const md = Number(maxDiscountAllowedPercentage);
      if (Number.isNaN(md) || md < 0 || md > 50) {
        return res.status(400).json({
          success: false,
          message: 'maxDiscountAllowedPercentage must be between 0 and 50 for Depop.',
        });
      }
    }

    // Validate offerFilters if provided
    if (offerFilters !== undefined && typeof offerFilters !== 'boolean') {
      return res.status(400).json({
        success: false,
        message: 'offerFilters must be a boolean.',
      });
    }

    // Validate minItemAgeForOffer if provided
    if (minItemAgeForOffer !== undefined && minItemAgeForOffer !== null) {
      const age = Number(minItemAgeForOffer);
      if (Number.isNaN(age) || age < 0) {
        return res.status(400).json({
          success: false,
          message: 'minItemAgeForOffer must be a non-negative number (days).',
        });
      }
    }

    // Validate minLikersForOffer if provided
    if (minLikersForOffer !== undefined && minLikersForOffer !== null) {
      const likers = Number(minLikersForOffer);
      if (Number.isNaN(likers) || likers < 0) {
        return res.status(400).json({
          success: false,
          message: 'minLikersForOffer must be a non-negative number.',
        });
      }
    }

    // Save offerSetting directly (matching eBay/Mercari pattern)
    let sql = 'SELECT individualOfferSetting FROM depop_otl_settings WHERE dpUserId=?';
    const [rows] = await promisePool.query(sql, [dpUserId]);
    if (rows.length === 0) {
      return res.status(400).json({ success: false, message: 'Cannot find the Depop OTL settings.' });
    }

    let { individualOfferSetting } = rows[0];
    let offerSettingJson;

    if (!individualOfferSetting) {
      offerSettingJson = { exceptions: [], individuals: [] };
    } else {
      try {
        offerSettingJson = JSON.parse(individualOfferSetting);
      } catch (e) {
        console.error('Failed to parse individualOfferSetting JSON for Depop OTL', {
          dpUserId,
          error: e.message,
        });
        offerSettingJson = { exceptions: [], individuals: [] };
      }
    }

    if (!Array.isArray(offerSettingJson.individuals)) {
      offerSettingJson.individuals = [];
    }

    const individuals = offerSettingJson.individuals;

    // Upsert items with offerSetting directly (matching eBay/Mercari pattern)
    // Use Map for better deduplication performance
    const individualsMap = new Map();
    
    // First, add existing individuals to map (deduplicate existing data)
    individuals.forEach((entry) => {
      if (entry && entry.item && entry.item.id) {
        const itemIdStr = String(entry.item.id);
        individualsMap.set(itemIdStr, entry);
      }
    });

    // Then, upsert new items (this will overwrite duplicates)
    items.forEach((item) => {
      const itemIdStr = String(item.id);
      individualsMap.set(itemIdStr, { item, offerSetting });
    });

    // Convert map back to array
    offerSettingJson.individuals = Array.from(individualsMap.values());

    sql = 'UPDATE depop_otl_settings SET individualOfferSetting=? WHERE dpUserId=?';
    await promisePool.query(sql, [JSON.stringify(offerSettingJson), dpUserId]);

    return res.json({ 
      success: true, 
      data: {
        processed: Array.isArray(items) ? items.length : 0,
        disableOTL: offerSetting?.disableOTL === true,
        message: offerSetting?.disableOTL === true 
          ? "Settings saved successfully. OTL is disabled for these items."
          : "Settings saved successfully. OTL is enabled for these items."
      }
    });
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
};

exports.deleteDepopIndividualOTL = async (req, res) => {
  try {
    const validateResp = await utils.validateRequestBody(req.body, ['dpUserId', 'itemId']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }

    const { dpUserId, itemId } = req.body;

    let sql = 'SELECT individualOfferSetting FROM depop_otl_settings WHERE dpUserId=?';
    const [rows] = await promisePool.query(sql, [dpUserId]);

    if (rows.length === 0) {
      return res
        .status(400)
        .json({ success: false, message: 'Cannot find the Depop OTL settings.' });
    }

    let { individualOfferSetting } = rows[0];
    if (!individualOfferSetting) {
      return res.status(400).json({
        success: false,
        message: 'Cannot find the individual OTL with this item',
      });
    }

    let offerSettingJson;
    try {
      offerSettingJson = JSON.parse(individualOfferSetting);
    } catch (e) {
      console.error('Failed to parse individualOfferSetting JSON for Depop OTL', {
        dpUserId,
        error: e.message,
      });
      return res.status(400).json({
        success: false,
        message: 'Cannot find the individual OTL with this item',
      });
    }

    if (!Array.isArray(offerSettingJson.individuals)) {
      return res.status(400).json({
        success: false,
        message: 'Cannot find the individual OTL with this item',
      });
    }

    const itemIdStr = String(itemId);
    const individuals = offerSettingJson.individuals;
    const index = individuals.findIndex(
      (entry) => entry && entry.item && String(entry.item.id) === itemIdStr,
    );

    if (index === -1) {
      return res.status(400).json({
        success: false,
        message: 'Cannot find the individual OTL with this item',
      });
    }

    individuals.splice(index, 1);
    offerSettingJson.individuals = individuals;

    sql = 'UPDATE depop_otl_settings SET individualOfferSetting=? WHERE dpUserId=?';
    await promisePool.query(sql, [JSON.stringify(offerSettingJson), dpUserId]);

    return res.json({ success: true });
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
};

exports.updateAllDepopProfileImages = async (req, res) => {
  try {
    // Get all active Depop accounts
    const sql = 'SELECT dpUserId, userId, token, sessionId, deviceId FROM depop_accounts WHERE isExpired=0';
    const [accounts] = await promisePool.query(sql);

    if (accounts.length === 0) {
      return res.json({ success: true, message: 'No active accounts found', updated: 0, failed: 0 });
    }

    console.log(`Starting to update profile images for ${accounts.length} accounts...`);

    let updated = 0;
    let failed = 0;
    let noImage = 0;

    // Process accounts with concurrency
    await Bluebird.map(accounts, async (account) => {
      const { dpUserId, userId, token, sessionId, deviceId } = account;
      
      try {
        const headers = {
          'Accept': '*/*',
          'Authorization': `Bearer ${token}`,
          'Depop-Session-Id': sessionId,
          'Depop-UserId': dpUserId.toString(),
          'x-depop-device-id': deviceId,
          'User-Agent': USER_AGENT
        };

        const url = 'https://api.depop.com/api/v1/users/me/';
        const userResp = await axiosWithProxy(dpUserId, {
          url,
          method: 'GET',
          headers
        }, userId);

        // Extract profile image URL
        let profileImageUrl = null;
        if (userResp.picture_data && userResp.picture_data.formats) {
          const formats = userResp.picture_data.formats;
          profileImageUrl = formats.U0?.url || formats.U6?.url || formats.U5?.url || formats.U4?.url || null;
        }

        // Update database with image URL or "no image"
        const imageValue = profileImageUrl || 'no image';
        const updateSql = 'UPDATE depop_accounts SET img=? WHERE dpUserId=?';
        await promisePool.query(updateSql, [imageValue, dpUserId]);
        
        if (profileImageUrl) {
          updated++;
          console.log(`✓ Updated image for dpUserId: ${dpUserId}`);
        } else {
          noImage++;
          console.log(`⚠ No image found for dpUserId: ${dpUserId}, set to "no image"`);
        }
      } catch (e) {
        failed++;
        console.error(`✗ Failed to update image for dpUserId: ${dpUserId}`, e.message);
      }
    }, { concurrency: 10 });

    return res.json({
      success: true,
      message: 'Profile images update completed',
      data: {
        total: accounts.length,
        updated,
        failed,
        noImage
      }
    });

  } catch (e) {
    console.error('Error updating all profile images:', e);
    return res.status(400).json({ success: false, message: e.message });
  }
};
