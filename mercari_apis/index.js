"use strict"
const _ = require('lodash');
const fs = require('fs-extra');
const axios = require('axios');
const puppeteer = require('puppeteer-extra');
const stealth = require('puppeteer-extra-plugin-stealth')()
const pluginProxy = require('puppeteer-extra-plugin-proxy');
const { isInt } = require('validator');
const Cryptr = require('cryptr');
const FormData = require('form-data');
const setCookie = require('set-cookie-parser');
const { pool, promisePool } = require('../db_connection');
const { LISTING_STATUS, MARKETS, URLs, UPLOAD_ASSETS_LIMIT, IMAGE_EXTENSIONS, PUBLISHING_TYPE, FUTURE_RELISTING_IN_DAYS } = require('../consts');
const utils = require('../utils');
const https = require('https');
const { Strings } = require('../strings');
const Bluebird = require('bluebird');
const sharp = require('sharp');
const moment = require('moment-timezone');
puppeteer.use(stealth);
axios.defaults.httpsAgent = new https.Agent({ rejectUnauthorized: false });
axios.defaults.maxContentLength = Infinity;

exports.loginMercari_api = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'email', 'password']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  let { userId, email, password } = req.body;
  if (!userId) {
    return res.status(400).json({ success: false, message: Strings.mcrInvalidUserId });
  }
  email = _.trim(email);
  let sql = 'SELECT * FROM mercari_accounts WHERE userId=? OR email=?; SELECT city FROM users WHERE id=?; SELECT id, mcrUserId FROM observers WHERE userId=?';
  pool.query(sql, [userId, email, userId, userId], async (err, results) => {
    if (err) throw err;
    if (results[0].length > 0) {
      return res.status(400).json({ success: false, message: `Your Mercari account(${results[0][0].name}) is already linked to another user.` });
    }
    try {
      utils.writeLog('MERCARI_loginAttempts', JSON.stringify({userId, email, password}));
      const loginResult = await this.loginMercari(userId, results[1][0].city, email, password);
      if (!loginResult) {
        return res.status(400).json({ success: false, message: Strings.mcrRetryConnect });
      }
      const { cookie, userInfo, csrfToken, deviceInfo, error, errorCode, proxyPort, accessToken } = loginResult;

      if (error) {
        if (errorCode && (errorCode.includes('SMSConsentRequiredException') || errorCode.includes('MFARequiredException'))) {
          return res.status(400).json({ success: false, message: error, errorCode, data: { cookie, csrfToken, deviceInfo, proxyPort, accessToken } });
        } else {
          return res.status(400).json({ success: false, message: error, errorCode });
        }
      }
      sql = utils.getObserverQueryFromMarketId(results[2]?.[0]?.id, userId, results[2]?.[0]?.mcrUserId, userInfo.id, "us", "mcrUserId", "mcrObservedAt");
      pool.query(sql, [], (err, result) => {
        if (err) throw err;
      });

      return res.json({ success: true, data: userInfo });
    } catch (e) {
      console.log(e.response?.data ?? e, { method: 'loginMercari_api', email, password });
      return res.status(400).json({ success: false, message: e.message });
    }
  });
}

exports.fetchRandomProxyFromFile = () => {

  // const proxies = fs.readFileSync("./proxies.txt", "utf8").split("\n");

  // const randomProxy = proxies[Math.floor(Math.random() * proxies.length)];

  const randomProxy = "250110aYkc5-mobile-us:Son6DvD2u179AHP@proxy-jet.io:1010"

  const [credentials, hostname] = randomProxy.split("@");

  const [username, password] = credentials.split(":");

  const [address, port] = hostname.split(":");

  return { auth: { username, password }, address, port };
}

exports.loginMercariUsingPuppeteer = async (userId, mercari_email, mercari_password, instance) => {
  let attempts = 0;
  const maxAttempts = 5;
  let browser = null, page, chromeTmpDataDir;
  let cookie, csrfToken, deDeviceToken, deviceInfo, accessToken, user
  // let proxy = await utils.getPremiumResidentialProxy(userId, 'US', MARKETS.mercari, true);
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

  // Register process handlers only once
  process.on('exit', cleanup);
  process.on('SIGINT', handleExit);
  process.on('SIGTERM', handleExit);

  try {
    while (attempts < maxAttempts) {
      try {
        // const { address, port, auth } = this.fetchRandomProxyFromFile();
        // const { password, username } = auth;
        // puppeteer.use(pluginProxy({
        //   address,
        //   port: port,
        //   credentials: {
        //     username,
        //     password
        //   }
        // }));

      // proxy = await utils.getPremiumResidentialProxy(userId, 'US', MARKETS.mercari, true);
      // puppeteer.use(pluginProxy({
      //   address: proxy.host,
      //   port: proxy.port,
      //   credentials: {
      //     username: proxy.auth.username,
      //     password: proxy.auth.password
      //   }
      // }))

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
            '--disable-web-security'
          ],
        });

        page = await browser.newPage();
        page.setDefaultNavigationTimeout(1000 * 60 * 5);
        
        // Get Chrome data directory
        const chromeSpawnArgs = browser.process().spawnargs;
        chromeTmpDataDir = chromeSpawnArgs.find(arg =>
          arg.startsWith('--user-data-dir=')
        )?.replace('--user-data-dir=', '');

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

        // Listen to network responses
        page.on('response', async (response) => {
          try {
            // status is 403 and url contains 'login' console log the response data
            if (response.status() === 403 && response.url().includes('https://www.mercari.com/v1/login')) {
              const data = await response.json();
              const stringData = JSON.stringify(data)
              // console.log("====== Mercari login resp:", stringData);
              if (stringData.includes('MFARequiredException') || stringData.includes('SMSConsentRequiredException')) {
                //add the page to the map
                await utils.redis.setex(`mercari_mfa_${mercari_email}`, 60 * 2, JSON.stringify(data));
                let code = await utils.redis.get(`mercari_mfa_code_${mercari_email}`)
                let clickeSendCode = await utils.redis.get(`mercari_mfa_send_code_${mercari_email}`)

                if (stringData.includes('MFARequiredException')) {
                  while (!code) {
                    code = await utils.redis.get(`mercari_mfa_code_${mercari_email}`)
                    let resendCode = await utils.redis.get(`mercari_mfa_resend_code_${mercari_email}`)
                    let sendCodeViaEmail = await utils.redis.get(`mercari_mfa_sendCodeViaEmail_code_${mercari_email}`)
                    if (code) {
                      console.log(`Attempting to login with code: ${code} for user whose email is: ${mercari_email}`)
                      await page.waitForSelector('input[name="code"]');
                      await page.type('input[name="code"]', code);
      
                      //next task is to click the submit button
                      // Wait for the button to be available in the DOM
                      await page.waitForSelector('button[data-testid="VerifyPhoneMFAButton"]');
                      console.log('Button is available in the DOM');
                      // Wait for the button to be enabled
                      await page.waitForFunction(() => {
                        const button = document.querySelector('button[data-testid="VerifyPhoneMFAButton"]');
                        return button && !button.disabled;
                      });
                      console.log('Button is enabled');
                      await page.screenshot({ path: 'mercari.png' });
      
                      // Click the button
                      await page.evaluate(() => {
                        const button = document.querySelector('button[data-testid="VerifyPhoneMFAButton"]');
                        if (button) {
                          button.click();
                        }
                      });
                      console.log('Button is clicked');
                      await page.screenshot({ path: 'mercari2.png' });
                    }
                    if (resendCode) {
                      await utils.redis.del(`mercari_mfa_resend_code_${mercari_email}`);
                      await page.evaluate(() => {
                        const button = Array.from(document.querySelectorAll('button')).find(btn => btn.textContent === 'Resend code');
                        if (button) {
                          button.click();
                        }
                      });
                      console.log('Resend Button is clicked');
                    }
                    if (sendCodeViaEmail) {
                      await utils.redis.del(`mercari_mfa_sendCodeViaEmail_code_${mercari_email}`);
                      await page.evaluate(() => {
                        const button = Array.from(document.querySelectorAll('button')).find(btn => btn.textContent === 'Send code via email');
                        if (button) {
                          button.click();
                        }
                      });
                      console.log('Send Code Via Email Button is clicked');
                    }
                  }
                }

                if (stringData.includes('SMSConsentRequiredException')) {
                  while (!clickeSendCode) {
                    clickeSendCode = await utils.redis.get(`mercari_mfa_send_code_${mercari_email}`)
                    if (clickeSendCode) {
                      console.log(`Attempting to send code for email: ${mercari_email}`)
                      await page.evaluate(() => {
                        const button = document.querySelector('button[data-testid="VerifyPhoneMFAButton"]');
                        if (button) {
                          button.click();
                        }
                      });
                    }
                  }
                }

              } else {
                if (stringData.includes('Email address or password not valid')) {
                  //add the page to the map
                  await utils.redis.setex(`error_${mercari_email}`, 3, "Email address or password not valid");
                  await cleanup();
                  attempts = maxAttempts + 1;
                  return
                }
                await utils.redis.setex(`mercari_error_${mercari_email}`, 60 * 2, JSON.stringify(data));
              }
            }

            if (response.status() === 200 && response.url() === "https://www.mercari.com/v1/login") {
              const data_ = await response.json();
              user  = data_.user
              accessToken = data_.accessToken;
              user.email = mercari_email;
              user.id = user.userId;
              // get the cookie on response headers
              cookie = utils.mergeCookies(cookie, setCookie.parse(response.headers()['set-cookie']));

              cookie = utils.generateCookieString(cookie);

              const data = { cookie, csrfToken, deDeviceToken, deviceInfo, accessToken, user }
              if (user) {
                // Update mercari_accounts DB
                let sql = 'INSERT INTO mercari_accounts (userId, mcrUserId, name, introduction, photo, ivCode, emailConfirmed, email, password, kycVerificationStatus, ' +
                  'facebookVerified, smsVerified, hasAddress, mcrCreatedAt, hasConsentedLatestAgreements, csrfToken, deviceInfo, cookie, accessToken) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
                  'ON DUPLICATE KEY UPDATE userId=?, name=?, introduction=?, photo=?, ivCode=?, emailConfirmed=?, email=?, password=?, kycVerificationStatus=?, facebookVerified=?, ' +
                  'smsVerified=?, hasAddress=?, mcrCreatedAt=?, hasConsentedLatestAgreements=?, csrfToken=?, deviceInfo=?, cookie=?, accessToken=?, isExpired=0, expiredReason=NULL'
                const cryptr = new Cryptr(process.env.PWD_SECRET_KEY);
                const encryptedPwd = cryptr.encrypt(mercari_password);
                pool.query(sql, [userId, user.id, user.name, user.introduction, user.photo, user.ivCode, user.emailConfirmed, user.email, encryptedPwd, user.kycVerificationStatus,
                  user.facebookVerified, user.smsVerified, user.hasAddress, user.created, user.hasConsentedLatestAgreements, csrfToken, deviceInfo, cookie, accessToken,
                  userId, user.name, user.introduction, user.photo, user.ivCode, user.emailConfirmed, user.email, encryptedPwd, user.kycVerificationStatus, user.facebookVerified,
                  user.smsVerified, user.hasAddress, user.created, user.hasConsentedLatestAgreements, csrfToken, deviceInfo, cookie, accessToken], (err) => { if (err) throw err; });
                utils.writeLog('MR_' + user.name, 'You\'ve Linked Mercari Account Successfully!');
                
                // update mercari info to observer table
                sql = 'SELECT id, mcrUserId FROM observers WHERE userId=?'
                const [results] = await promisePool.query(sql, [userId]);
                sql = utils.getObserverQueryFromMarketId(results[0]?.[0]?.id, userId, results[0]?.[0]?.mcrUserId, user.id, "us", "mcrUserId", "mcrObservedAt");
                await promisePool.query(sql);
              }
              await utils.redis.setex(`mercari_data_${mercari_email}`, 60 * 1, JSON.stringify(data));
            }

            if (response.url() === "https://www.mercari.com/v1/authorize"){
              cookie = utils.mergeCookies(cookie, setCookie(response.headers()['set-cookie']));

              const { accessToken: accessToken2 } = await response.json();
              accessToken = accessToken2;
            }

            if (response.url() === "https://www.mercari.com/v1/initialize") {
              const initJsonData = await response.json();
              csrfToken = initJsonData.csrf;
            }
            // Inspect GraphQL API responses for resend MFA wait errors
            if (response.url().includes('/v1/api')) {
              try {
                const apiJson = await response.json();
                const errors = apiJson?.errors;
                if (errors && errors.length > 0) {
                  const err = errors[0];
                  const message = err?.message || '';
                  
                  await utils.redis.setex(`mercari_mfa_resend_result_${mercari_email}`, 60 * 1, message);
                } else {
                  await utils.redis.setex(`mercari_mfa_resend_result_${mercari_email}`, 60 * 1, "Resent code successfully");
                }
              } catch (e) {
                // ignore non-json responses
                await utils.redis.setex(`mercari_mfa_resend_result_${mercari_email}`, 60 * 1, e.message);
              }
            }
          } catch (e){
            console.log("===== exception on Mercari Puppeteer Response:", e.message)
            await cleanup();
          }
        });

        await page.goto('https://www.mercari.com/login/', { timeout: 180000 });

        cookie = await page.cookies();
        cookie = _.filter(cookie, c => c.domain.includes('mercari.com'))

        await Promise.all([
          page.waitForSelector('input[name="email"]', { timeout: 180000 }),
          page.waitForSelector('input[name="password"]', { timeout: 180000 }),
        ]);

        // Fill the email and password by typing
        await page.type('input[name="email"]', mercari_email);
        await page.type('input[name="password"]', mercari_password);

        await page.waitForSelector('button[type="submit"]', { timeout: 180000 });

        await page.evaluate(() => {
          window.getDeviceInfo = function () {
            return { "deviceInfo": window.dfpDeviceInfo, "deDeviceToken": window.deDeviceToken };
          }
        })

        async function waitForDeviceTokenAndInfo() {
          let retryCount = 0;
          while (deDeviceToken == null) {
            const { deviceInfo:device, deDeviceToken:deviceToken } = await page.evaluate(`getDeviceInfo()`);
            deDeviceToken = deviceToken;
            deviceInfo = device;
            await new Promise(resolve => setTimeout(resolve, 500));
            retryCount++;
            if (retryCount > 10) {
              break;
            }
          }
        }

        await waitForDeviceTokenAndInfo();

        const randomInstance = await utils.redis.get(`mercari_instance_${mercari_email}`);
        
        if (randomInstance != instance) {
          //stop the process
          attempts = maxAttempts + 1;
          await cleanup();
          return
        }


        await page.evaluate(() => {
          const button = document.querySelector('button[type="submit"]');
          if (button) {
            button.click();
          }
        })

        await page.waitForNavigation();
        
        await cleanup();

        attempts = maxAttempts;

        return 
      } catch (error) {
        let message = error.message;
        const errorMercari = await utils.redis.get(`error_${mercari_email}`);
        if (errorMercari) {
          message = errorMercari;
        }
        if (message.includes('ERR_TIMED_OUT')) {
          console.log('Timed out error', { method: 'loginMercariUsingPuppeteer', email: mercari_email, password: mercari_password });
          attempts++;
        } else if (message.includes("net::ERR_TUNNEL_CONNECTION_FAILED")) {
          // await utils.releaseProxyRack(proxy);
          attempts++;
        } else {
          console.log('Error', { method: 'loginMercariUsingPuppeteer', email: mercari_email, password: mercari_password, message });
          attempts += 2
        }
        await cleanup();
        if (attempts >= maxAttempts || message.includes("Navigation timeout")) {
          attempts = maxAttempts + 1;
          console.log('Max attempts reached', { method: 'loginMercariUsingPuppeteer', email: mercari_email, password: mercari_password , message});
          await utils.redis.setex(`mercari_error_${mercari_email}`, 60 * 1, JSON.stringify({status: 400, message: message, success: false}));
        }
      } 
    }
  } finally {
    process.off('exit', cleanup);
    process.off('SIGINT', handleExit);
    process.off('SIGTERM', handleExit);
  }
}

exports.loginMercari = async (userId, userCity, email, password) => {
  //delete the cookies and mfa code
  console.log(`Connecting to mercari with email: ${email}`)
  const randomInstance = Math.floor(Math.random() * 1000000);
  await utils.redis.setex(`mercari_email_from_${userId}`, 60 * 5, email);
  await utils.redis.set(`mercari_instance_${email}`, randomInstance);
  await utils.redis.del(`mercari_mfa_${email}`);
  await utils.redis.del(`mercari_mfa_code_${email}`);
  await utils.redis.del(`mercari_error_${email}`);
  this.loginMercariUsingPuppeteer(userId ,email, password, randomInstance);
  while (true) {
    const mercari_mfa = await utils.redis.get(`mercari_mfa_${email}`);
    const errorData = await utils.redis.get(`mercari_error_${email}`);
    const getData = await utils.redis.get(`mercari_data_${email}`);

    if (getData) {
      const { user } = JSON.parse(getData);
      return { userInfo: user };
    }

    if (mercari_mfa) {
      const {status, message, success, code} = JSON.parse(mercari_mfa);
      return { error: message, errorCode: code, csrfToken:null, deviceInfo:null, proxyPort: null, accessToken:null };
    }
    if (errorData) {
      const {status, message, success, code} = JSON.parse(errorData);
      return { error: message };
    }
  }
}

exports.loginMercari_ = async (userId, userCity, email, password) => {
  let cookies, csrfToken, deDeviceToken, deviceInfo, accessToken;
  const captchaTokenPromise = utils.solveCaptchaToken({
    "type": "RecaptchaV3TaskProxyless",
    "websiteURL": "https://www.mercari.com/login/",
    "websiteKey": process.env.MERCARI_GOOGLE_CAPTCHA_KEY,
    "minScore": 0.9,
    "isEnterprise": true
  });
  
  let retryCount = 0;
  let proxy = await utils.getPremiumResidentialProxy(userId, 'US', MARKETS.mercari, true);
  while (true) {
    try {
      const pageInfoPromise = this.getLoginPageInfo(proxy);
      const [pageInfo, captchaToken] = await Promise.all([pageInfoPromise, captchaTokenPromise]);
      if (pageInfo && captchaToken) {
        cookies = pageInfo?.cookies;
        csrfToken = pageInfo?.csrfToken;
        deviceInfo = pageInfo?.deviceInfo;
        deDeviceToken = pageInfo?.deDeviceToken;
        accessToken = pageInfo?.accessToken;

        let headers = {
          'accept': 'application/json',
          'accept-encoding': 'gzip, deflate, br, zstd',
          'accept-language': 'en-US,en;q=0.9',
          // 'apollo-require-preflight': true,
          // 'baggage': 'sentry-environment=production,sentry-release=double-web%40r-v1.26.1005,sentry-public_key=3bd64a49e0a144ec9b59a0dc0ff54f18,sentry-trace_id=5f06423a16cb41138422e7a22992419f,sentry-sample_rate=0.02,sentry-sampled=false',
          'content-type': 'application/json',
          'cookie': utils.generateCookieString(cookies),
          // 'priority': 'u=1, i',
          // sec-ch-ua: "Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"
          // 'sec-ch-ua-mobile': '?0',
          // 'sec-ch-ua-platform': "Windows",
          'sec-fetch-dest': 'empty',
          'sec-fetch-mode': 'cors',
          'sec-fetch-site': 'same-origin',
          // 'sentry-trace': '5f06423a16cb41138422e7a22992419f-8025645bdca06cb1-0',
          'user-agent': 'mercari_b/crosslisting',
          'x-app-version': 1,
          'x-csrf-token': csrfToken,
          'x-de-device-token': deDeviceToken,
          'x-double-web': 1,
          'x-platform': 'web',
          'x-web-device-info': deviceInfo,
        }
        const params = {
          email,
          password,
          recaptchaEnterpriseToken: captchaToken
        };

        // Authorize
        let resp = await axios.get('https://www.mercari.com/v1/authorize', { headers, proxy });
        console.log("Authorize success: ", resp.data);
        cookies = utils.mergeCookies(cookies, setCookie(resp.headers['set-cookie']));
        const { accessToken: accessToken2 } = resp.data;
        accessToken = accessToken2;

        headers = {
          ...headers,
          'origin': 'https://www.mercari.com',
          'cookie': utils.generateCookieString(cookies)
        }
        resp = await axios.post('https://www.mercari.com/v1/login', params, { headers, proxy });
        console.log("Login success: ", resp.data);
        cookies = utils.mergeCookies(cookies, setCookie.parse(resp.headers['set-cookie']));
        const cookie = utils.generateCookieString(cookies);
        const { user } = resp.data;
        user.email = email;
        user.id = user.userId;

        if (user) {
          // Update mercari_accounts DB
          const sql = 'INSERT INTO mercari_accounts (userId, mcrUserId, name, introduction, photo, ivCode, emailConfirmed, email, password, kycVerificationStatus, ' +
            'facebookVerified, smsVerified, hasAddress, mcrCreatedAt, hasConsentedLatestAgreements, csrfToken, deviceInfo, cookie, accessToken) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
            'ON DUPLICATE KEY UPDATE userId=?, name=?, introduction=?, photo=?, ivCode=?, emailConfirmed=?, email=?, password=?, kycVerificationStatus=?, facebookVerified=?, ' +
            'smsVerified=?, hasAddress=?, mcrCreatedAt=?, hasConsentedLatestAgreements=?, csrfToken=?, deviceInfo=?, cookie=?, accessToken=?, isExpired=0, expiredReason=NULL'
          const cryptr = new Cryptr(process.env.PWD_SECRET_KEY);
          const encryptedPwd = cryptr.encrypt(password);
          pool.query(sql, [userId, user.id, user.name, user.introduction, user.photo, user.ivCode, user.emailConfirmed, user.email, encryptedPwd, user.kycVerificationStatus,
            user.facebookVerified, user.smsVerified, user.hasAddress, user.created, user.hasConsentedLatestAgreements, csrfToken, deviceInfo, cookie, accessToken,
            userId, user.name, user.introduction, user.photo, user.ivCode, user.emailConfirmed, user.email, encryptedPwd, user.kycVerificationStatus, user.facebookVerified,
            user.smsVerified, user.hasAddress, user.created, user.hasConsentedLatestAgreements, csrfToken, deviceInfo, cookie, accessToken], (err) => { if (err) throw err; });
          utils.writeLog('MR_' + user.name, 'You\'ve Linked Mercari Account Successfully!');
        }
        return { cookie, userInfo: user };
      } else {
        throw new Error(Strings.unknownError);
      }
    } catch (e) {
      let message = e.message;
      let code = null;
      console.log('Link Mercari error: ', e.response?.data ?? e.message, { method: 'loginMercari', email, password, csrfToken });
      if (e.response) {
        message = e.response.data.message;
        code = e.response.data.code;
        if (code && code.includes('SMSConsentRequiredException')) {
          // SMS verification required
          return { error: message, errorCode: code, cookie: utils.generateCookieString(cookies), csrfToken, deviceInfo, proxyPort: proxy.port, accessToken };
        } else if (code && code.includes('MFARequiredException')) {
          // Email verification required
          return { error: message, errorCode: code, cookie: utils.generateCookieString(cookies), csrfToken, deviceInfo, proxyPort: proxy.port, accessToken };
        } else {
          if (e.response?.status === 403 || e.response?.status === 406 || e.response?.status === 503 || e.response?.status === 562 || e.response?.status === 565 ||
            e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
            if (retryCount >= 5) {
              utils.releaseProxyRack(proxy);
              throw new Error(e.response.data?.message);
            } else {
              await utils.releaseProxyRack(proxy);
              if (retryCount >= 2) {
                proxy = await utils.getPremiumResidentialProxy(userId, 'US', MARKETS.mercari, false);
              }
              await utils.waitInMilliSec(2000);
            }
            retryCount++;
          } else {
            utils.releaseProxyRack(proxy);
            throw new Error(e.response.data?.message)
          }
        }
      } else {
        await utils.releaseProxyRack(proxy);
        if (retryCount >= 5) {
          throw new Error(e.message);
        }
        retryCount++;
      }
    }
  }
}

exports.getLoginPageInfo = (proxy, retryCount = 0) => {
  return new Promise(async (res) => {
    let browser, page, chromeTmpDataDir;
    while (true) {
      try {
        if (retryCount > 2) {
          res(null);
          return;
        }
        puppeteer.use(pluginProxy({
          address: proxy.host,
          port: proxy.port,
          credentials: {
            username: proxy.auth.username,
            password: proxy.auth.password
          }
        }))
        browser = await puppeteer.launch({
          headless: true,
          args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
            '--disable-accelerated-2d-canvas',
            '--no-first-run',
            '--no-zygote',
            // '--single-process',
            '--disable-gpu'
          ]
        })
        let chromeSpawnArgs = browser.process().spawnargs;
        for (let i = 0; i < chromeSpawnArgs.length; i++) {
          if (chromeSpawnArgs[i].indexOf("--user-data-dir=") === 0) {
            chromeTmpDataDir = chromeSpawnArgs[i].replace("--user-data-dir=", "");
          }
        }

        page = await browser.newPage();
        // Enable request interception
        await page.setRequestInterception(true);
        // Intercept requests and block certain resource types
        page.on('request', (req) => {
          if (req.resourceType() === 'stylesheet' || req.resourceType() === 'font' || req.resourceType() === 'image') {
            req.abort();
          } else {
            req.continue();
          }
        });
        const [, initResp] = await Promise.all([
          page.goto('https://www.mercari.com/login/', { waitUntil: 'load', timeout: 60000 }),
          page.waitForResponse('https://www.mercari.com/v1/initialize', { timeout: 60000 })
        ]);
        const initJsonData = await initResp.json();
        const csrfToken = initJsonData.csrf;
        const accessToken = initJsonData.accessToken;

        let cookies = await page.cookies();

        cookies = _.filter(cookies, c => c.domain.includes('mercari.com'));

        await page.evaluate(() => {
          window.getDeviceInfo = function () {
            return { "deviceInfo": window.dfpDeviceInfo, "deDeviceToken": window.deDeviceToken };
          }
        });
        const { deviceInfo, deDeviceToken } = await page.evaluate(`getDeviceInfo()`);
        await page.close();
        await browser.close();
        if (chromeTmpDataDir !== null) {
          fs.remove(chromeTmpDataDir);
        }
        page = null;
        browser = null;
        return res({ csrfToken, cookies, deviceInfo, deDeviceToken, accessToken });
      } catch (e) {
        if (page) {
          await page.close();
          page = null;
        }
        if (browser) {
          await browser.close();
          browser = null;
          if (chromeTmpDataDir !== null) {
            fs.remove(chromeTmpDataDir);
          }
        }
        if (e.message.includes('Timed out after waiting')) {
          await utils.releaseProxyRack(proxy);
        }
        if (retryCount >= 2) {
          console.log(e.message, { method: 'getLoginPageInfo' });
          return res(null);
        }
        retryCount++;
      }
    }
  });
}

exports.sendMercariSMSCode = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['email']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }

  const { userId, email, password, cookie, csrfToken, deviceInfo, proxyPort, accessToken } = req.body;

  await utils.redis.setex(`mercari_mfa_send_code_${email}`, 10, "true");
  return res.status(400).json({ success: false, message:"Check for the code we sent.", errorCode: "Mercari\\MultiFactorAuthentication\\Exception\\MFARequiredException" });

  // const sql = 'SELECT city FROM users WHERE id=?'
  // pool.query(sql, [userId], async (err, results) => {
  //   if (err) throw err;
  //   const city = results[0]?.city;
  //   try {
  //     const requestId = await utils.getCaptchaRequestId(URLs.CAPTCHA.ANTI.createTask, {
  //       clientKey: process.env.ANTI_CAPTCHA_API_KEY,
  //       task: {
  //         "type": "RecaptchaV3TaskProxyless",
  //         "websiteURL": "https://www.mercari.com/login/",
  //         "websiteKey": process.env.MERCARI_GOOGLE_CAPTCHA_KEY,
  //         "minScore": 0.9,
  //         "isEnterprise": true
  //       }
  //     });
  //     await utils.waitInMilliSec(10000);
  //     const captchaToken = await utils.getCaptchaToken(URLs.CAPTCHA.ANTI.getTaskResult, {
  //       clientKey: process.env.ANTI_CAPTCHA_API_KEY,
  //       taskId: requestId
  //     });
  //     const url = 'https://www.mercari.com/v1/login';

  //     const headers = {
  //       'accept': 'application/json',
  //       'accept-encoding': 'gzip, deflate, br',
  //       'accept-language': 'en-US,en;q=0.9',
  //       'content-type': 'application/json',
  //       'cookie': cookie,
  //       'user-agent': 'mercari_b/crosslisting',
  //       'x-csrf-token': csrfToken,
  //       'x-web-device-info': deviceInfo,
  //       'origin': 'https://www.mercari.com',
  //       'referer': 'https://www.mercari.com/login/',
  //       'sec-fetch-dest': 'empty',
  //       'sec-fetch-mode': 'cors',
  //       'sec-fetch-site': 'same-origin',
  //       'Authorization': 'Bearer ' + accessToken
  //     }
  //     const params = {
  //       email,
  //       password,
  //       smsConsent: true,
  //       recaptchaEnterpriseToken: captchaToken
  //     }
  //     let proxy = utils.getProxyRackProxy('US', city, proxyPort, MARKETS.mercari);
  //     if (!await utils.hasAvailableProxyIP(proxy)) {
  //       proxy = utils.getProxyRackProxy('US', null, proxyPort, MARKETS.mercari);
  //     }
  //     const resp = await axios.post(url, params, { headers, proxy, maxRedirects: 0 });
  //     if (resp.errors?.length > 0) {
  //       return res.status(400).json({ success: false, message: resp.errors[0] });
  //     }
  //     return res.json({ success: true, data: resp.data });
  //   } catch (e) {
  //     console.log(e.response?.data ?? e.response, { method: 'sendMercariSMSCode', email, password });
  //     let message = e.message;
  //     let code = null;
  //     if (e.response) {
  //       message = e.response.data.message;
  //       code = e.response.data.code;
  //     }
  //     return res.status(400).json({ success: false, message, errorCode: code });
  //   }
  // });
}

exports.resendMercariSMSCode = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }

  const { userId, email, password, cookie, csrfToken, deviceInfo, proxyPort, accessToken } = req.body;
  const resendEmail = await utils.redis.get(`mercari_email_from_${userId}`);
  if (resendEmail){
    await utils.redis.setex(`mercari_mfa_resend_code_${resendEmail}`, 10, "true");

    let result = await utils.redis.get(`mercari_mfa_resend_result_${resendEmail}`)
    while (!result) {
      result = await utils.redis.get(`mercari_mfa_resend_result_${resendEmail}`);
      await utils.waitInMilliSec(100);
    }
    return res.json({ success: true, message: result });
  } else {
    return res.status(400).json({ success: false, message: "Failed to resend code" });
  }
  
  // const validateResp = await utils.validateRequestBody(req.body, ['userId', 'cookie', 'csrfToken', 'deviceInfo', 'proxyPort']);
  // if (!validateResp.success) {
  //   return res.status(400).json(validateResp);
  // }
  // const { userId, cookie, csrfToken, deviceInfo, proxyPort, accessToken } = req.body;
  // const sql = 'SELECT city FROM users WHERE id=?'
  // pool.query(sql, [userId], async (err, results) => {
  //   if (err) throw err;
  //   const city = results[0]?.city;
  //   try {
  //     const url = 'https://www.mercari.com/v1/api';
  //     const headers = {
  //       'accept': 'application/json',
  //       'accept-encoding': 'gzip, deflate, br',
  //       'accept-language': 'en-US,en;q=0.9',
  //       'content-type': 'application/json',
  //       'cookie': cookie,
  //       "origin": "https://www.mercari.com",
  //       "referer": "https://www.mercari.com/login/",
  //       'user-agent': 'mercari_b/crosslisting',
  //       'x-csrf-token': csrfToken,
  //       'x-web-device-info': deviceInfo,
  //       'Authorization': 'Bearer ' + accessToken
  //     }
  //     const params = {
  //       operationName: "ResendMfaCode",
  //       variables: {
  //         input: {
  //           type: "sms" //Jin's comment: update this for email resend
  //         }
  //       },
  //       extensions: {
  //         persistedQuery: {
  //           version: 1,
  //           sha256Hash: "58b5b65d6bb150b91b75c680c23f678cb523b42066a23c94ac8df24b40a97757"
  //         }
  //       }
  //     }
  //     let proxy = utils.getProxyRackProxy('US', city, proxyPort, MARKETS.mercari);
  //     if (!await utils.hasAvailableProxyIP(proxy)) {
  //       proxy = utils.getProxyRackProxy('US', null, proxyPort, MARKETS.mercari);
  //     }
  //     const resp = await axios.post(url, params, { headers, proxy, maxRedirects: 0 });
  //     if (resp.errors?.length > 0) {
  //       return res.status(400).json({ success: false, message: resp.errors[0] });
  //     }
  //     return res.json({ success: true, data: resp.data });
  //   } catch (e) {
  //     console.log(e.response?.data, { method: 'resendMercariSMSCode' });
  //     return res.status(400).json({ success: false, message: e.message });
  //   }
  // });
}

exports.sendMercariVerifyCode = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['email', 'mfaCode']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }

  let { userId, email, password, mfaCode, cookie, csrfToken, deviceInfo, proxyPort } = req.body;
  await utils.redis.setex(`mercari_mfa_code_${email}`, 60, mfaCode)
  console.log(`Set code: ${mfaCode} for email: ${email}`)
  while (true) {
    //await utils.redis.setex(`mercari_data_${mercari_email}`, 60 * 1, JSON.stringify(data));
    const getData = await utils.redis.get(`mercari_data_${email}`);
    const errorData = await utils.redis.get(`mercari_error_${email}`);
    if (getData) {
      const { user } = JSON.parse(getData);
      return res.json({ success: true, data: user });
    }

    if (errorData) {
      const {status, message, success, code} = JSON.parse(errorData);
      return res.status(400).json({ success: false, message, errorCode: code });
    }
  }
  let sql = 'SELECT city FROM users WHERE id=?; SELECT id, mcrUserId FROM observers WHERE userId=?'
  pool.query(sql, [userId, userId], async (err, results) => {
    if (err) throw err;
    const city = results[0]?.city;
    try {
      const requestId = await utils.getCaptchaRequestId(URLs.CAPTCHA.ANTI.createTask, {
        clientKey: process.env.ANTI_CAPTCHA_API_KEY,
        task: {
          "type": "RecaptchaV3TaskProxyless",
          "websiteURL": "https://www.mercari.com/login/",
          "websiteKey": process.env.MERCARI_GOOGLE_CAPTCHA_KEY,
          "minScore": 0.9,
          "isEnterprise": true
        }
      });
      await utils.waitInMilliSec(10000);
      const captchaToken = await utils.getCaptchaToken(URLs.CAPTCHA.ANTI.getTaskResult, {
        clientKey: process.env.ANTI_CAPTCHA_API_KEY,
        taskId: requestId
      });

      const url = 'https://www.mercari.com/v1/login';

      const headers = {
        'accept': 'application/json',
        'accept-encoding': 'gzip, deflate, br',
        'accept-language': 'en-US,en;q=0.9',
        'content-type': 'application/json',
        'cookie': cookie,
        'user-agent': 'mercari_b/crosslisting',
        'x-csrf-token': csrfToken,
        'x-web-device-info': deviceInfo,
        'origin': 'https://www.mercari.com',
        'referer': 'https://www.mercari.com/login/',
        'sec-fetch-dest': 'empty',
        'sec-fetch-mode': 'cors',
        'sec-fetch-site': 'same-origin'
      }
      const params = {
        email,
        password,
        mfaCode,
        recaptchaEnterpriseToken: captchaToken
      }
      let proxy = utils.getProxyRackProxy('US', city, proxyPort, MARKETS.mercari);
      if (!await utils.hasAvailableProxyIP(proxy)) {
        proxy = utils.getProxyRackProxy('US', null, proxyPort, MARKETS.mercari);
      }
      const resp = await axios.post(url, params, { headers, proxy, maxRedirects: 0 });
      let cookies = _.split(cookie, '; ');
      cookies = utils.mergeCookies(cookies, setCookie.parse(resp.headers['set-cookie']));
      cookie = utils.generateCookieString(cookies);
      const { user } = resp.data;
      user.email = email;
      user.id = user.userId;

      if (user) {
        // Update mercari_accounts DB
        sql = 'INSERT INTO mercari_accounts (userId, mcrUserId, name, introduction, photo, ivCode, emailConfirmed, email, password, kycVerificationStatus, ' +
          'facebookVerified, smsVerified, hasAddress, mcrCreatedAt, hasConsentedLatestAgreements, csrfToken, deviceInfo, cookie) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
          'ON DUPLICATE KEY UPDATE userId=?, name=?, introduction=?, photo=?, ivCode=?, emailConfirmed=?, email=?, password=?, kycVerificationStatus=?, facebookVerified=?, ' +
          'smsVerified=?, hasAddress=?, mcrCreatedAt=?, hasConsentedLatestAgreements=?, csrfToken=?, deviceInfo=?, cookie=?, isExpired=0, expiredReason=NULL'
        const cryptr = new Cryptr(process.env.PWD_SECRET_KEY);
        const encryptedPwd = cryptr.encrypt(password);
        pool.query(sql, [userId, user.id, user.name, user.introduction, user.photo, user.ivCode, user.emailConfirmed, user.email, encryptedPwd, user.kycVerificationStatus,
          user.facebookVerified, user.smsVerified, user.hasAddress, user.created, user.hasConsentedLatestAgreements, csrfToken, deviceInfo, cookie,
          userId, user.name, user.introduction, user.photo, user.ivCode, user.emailConfirmed, user.email, encryptedPwd, user.kycVerificationStatus, user.facebookVerified,
          user.smsVerified, user.hasAddress, user.created, user.hasConsentedLatestAgreements, csrfToken, deviceInfo, cookie], async (err) => {
            if (err) throw err;
            const { accessToken, csrf } = await this.updateMercariAccessToken(userId, user.id, user.name, cookie);
          });


        sql = utils.getObserverQueryFromMarketId(results[1]?.[0]?.id, userId, results[1]?.[0]?.mcrUserId, user.id, "us", "mcrUserId", "mcrObservedAt");
        pool.query(sql, [], (err, result) => {
          if (err) throw err;
        });
        utils.writeLog('MR_' + user.name, 'You\'ve Linked Mercari Account Successfully!');
      }
      return res.json({ success: true, data: resp.data.user });
    } catch (e) {
      let message = e.message;
      let code = null;
      if (e.response) {
        console.log(e.response.data, { method: 'sendMercariVerifyCode' });
        message = e.response.data.message;
        code = e.response.data.code;
      }
      return res.status(400).json({ success: false, message, errorCode: code });
    }
  });
}

exports.getMercariClosets = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['mcrUserId', 'sortBy', 'sortType', 'page']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }

  const { mcrUserId, sortBy, sortType, page, keyword, hideExisting } = req.query;

  if (!isInt(mcrUserId)) {
    return res.status(400).json({ success: false, message: Strings.mcrInvalidSellerId });
  }
  if (!isInt(page)) {
    return res.status(400).json({ success: false, message: Strings.mcrInvalidPage });
  }
  try {
    if (hideExisting == 'true') {
      // get already imported items
      let sql = 'SELECT userId FROM mercari_accounts WHERE mcrUserId=?';
      const [results] = await promisePool.query(sql, [mcrUserId]);
      if (results.length === 0) {throw new Error(Strings.mcrAccountNotFound);}
      let { userId } = results[0];
      sql = `SELECT listedId FROM mercari_inventory WHERE area=? AND userId=? AND listedId IS NOT NULL AND listedId != ''`;
      let [existingIds] = await promisePool.query(sql, ['us', userId]);
      existingIds =  _.compact(_.map(existingIds, result => result.listedId));

      const {results: items, pagination} = await this.getAllMercariClosets(mcrUserId, true, sortBy, sortType, keyword)
      const filtered = items.filter((item) => {
        return !existingIds.includes(item.id.toString());
      })
      return res.json({ success: true, data: filtered, pagination });
    } else {
      const resp = await this.getMercariItemsInCloset(mcrUserId, page, sortBy, sortType, keyword);
      const { items, pagination } = resp;
      return res.json({ success: true, data: items, pagination });
    }
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getMercariItemsInCloset = async (mcrUserId, page = "1", sortBy = "created", sortType = "asc", keyword = "", pageSize = 40) => {
  const sql = 'SELECT userId, name AS mcrUsername, deviceInfo, accessToken, cookie, csrfToken, isExpired FROM mercari_accounts WHERE mcrUserId=?';
  const [results] = await promisePool.query(sql, [mcrUserId]);
  if (results.length === 0) {
    throw new Error(Strings.mcrAccountNotFound);
  }
  let { userId, mcrUsername, deviceInfo, cookie, accessToken, csrfToken, isExpired } = results[0];
  if (isExpired) {
    throw new Error(Strings.mcrAccountExpired);
  }
  let retryCount = 0;
  // let proxy = await utils.getPremiumResidentialProxy(userId, 'US', MARKETS.mercari)
  while (true) {
    try {
      if (retryCount > 5) {
        throw new Error(Strings.unknownError);
      }
      const headers = {
        'accept': '*/*',
        'accept-encoding': 'gzip, deflate, br',
        'accept-language': 'en-US,en;q=0.9',
        'content-type': 'application/json',
        'user-agent': 'mercari_b/crosslisting',
        'x-platform': 'web',
        'x-app-version': 1,
        'x-web-device-info': deviceInfo,
        'x-csrf-token': csrfToken,
        'authorization': 'Bearer ' + accessToken
      }

      const params = {
        operationName: 'userItemsQuery',
        variables: JSON.stringify({
          userItemsInput: {
            "sellerId": parseInt(mcrUserId),
            "status": "on_sale",
            "keyword": _.trim(keyword),
            "sortBy": sortBy,
            "sortType": sortType,
            "page": parseInt(page),
            "pageSize": pageSize
          }
        }),
        extensions: JSON.stringify({
          persistedQuery: {
            "version": 1,
            "sha256Hash": "de32fb1b4a2727c67de3f242224d5647a5db015cd5f075fc4aee10d9c43ecce7"
          }
        })
      }

      const url = 'https://www.mercari.com/v1/api';

      // const resp = await axios.get(url, { proxy, headers, params, maxRedirects: 0 });
      const resp = await axios.get(url, { headers, params, maxRedirects: 0 });
      const { errors } = resp.data;
      if (errors?.length > 0) {
        if (retryCount >= 5) {
          throw new Error(errors[0].message);
        }
        if (errors[0].message === 'Unauthorized') {
          const result = await this.updateMercariAccessToken(userId, mcrUserId, mcrUsername, cookie);
          csrfToken = result.csrf;
          accessToken = result.accessToken;
          retryCount++;
          continue;
          // throw new Error('Please re-link your Mercari account.');
        }
        if (errors[0]?.message === 'Unable to contact API' || errors[0]?.message === 'Listing is not available in your region') {
          // await utils.releaseProxyRack(proxy);
          await utils.waitInMilliSec(1000);
          retryCount++;
          continue;
        }
        if (errors[0]?.message === 'User information not found' || errors[0].message === 'Need to login') {
          const sql_update = 'UPDATE mercari_accounts SET isExpired=1, expiredReason=? WHERE mcrUserId=?';
          pool.query(sql_update, [errors[0]?.message, mcrUserId]);
          sendMercariExpiredFCM(userId);
        }
        throw new Error(errors[0].message);
      }
      return resp.data.data.userItems;
    } catch (e) {
      // console.log(e.response?.data ?? e.message, { method: "getMercariItemsInCloset", mcrUserId });
      if (e.response?.status === 403 || e.response?.status === 406 || e.response?.status === 503 ||
        e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
        if (retryCount >= 5) {
          let message = e.message;
          if (e.response.data?.errors) {
            console.log(e.response.data, { method: "getMercariClosets", mcrUserId });
            message = e.response.data?.errors[0]?.message;
          }
          throw new Error(message);
        }
        // if (retryCount % 2 === 1) {
        //   // Need to try again with another proxy
        //   await utils.releaseProxyRack(proxy);
        // } else {
        //   await utils.waitInMilliSec(2000);
        // }
        retryCount++;
      // } else if (e.response?.status === 562 || e.response?.status === 565) {
      //   if (retryCount >= 5) {
      //     throw new Error(Strings.proxyNotFound);
      //   }
      //   await utils.releaseProxyRack(proxy);
      //   retryCount++;
      } else {
        throw new Error(e.message);
      }
    }
  }
}

exports.getAllMercariClosets = async (mcrUserId, withMeta = false, sortBy = "created", sortType = "asc", keyword = "") => {
  const pageSize = 300;
  let page = 1;
  let results = [];

  while (true) {
    try {
      const { items, pagination } = await this.getMercariItemsInCloset(mcrUserId, page, sortBy, sortType, keyword, pageSize);
      results = [...results, ...items];
      page = pagination.currentPage + 1;

      if (!pagination.hasNext) {
        if (withMeta) {
          return {results, pagination}
        } else {
          return results;
        }
      }
    } catch (e) {
      throw new Error(e.message);
    }
  }
}

exports.getMercariItemDetails_api = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['mcrUserId', 'itemId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { mcrUserId, itemId, moreDetails } = req.query;
  try {
    const item = await this.getMercariItemDetails(mcrUserId, itemId);
    const title = item.name;
    const description = item.description;
    const condition = item.itemCondition;
    const brand = item.brand?.brandName ?? null;
    const tags = _.join(item.tags?.tags, ',');
    const listingPrice = `${item.price / 100}`;
    const originPrice = `${item.originalPrice / 100}`;
    const assets = item.photos;
    const categories = item.itemCategoryHierarchy
    const size = item.itemSize;
    const currency = 'USD';
    let shippingInfo = null, floorPrice, colorId, smartPricing;
    if (moreDetails) {
      const faileAfter = new Promise((res, rej) => setTimeout(() => rej(new Error("Something went wrong. We will try relisting this item again later")), 60000));
      const itemMoreDetails = await Promise.race([this.getAllMercariItemDetails(mcrUserId, itemId), faileAfter]);
      smartPricing = itemMoreDetails.isAutoPriceDrop;
      floorPrice = `${(itemMoreDetails.minPriceForAutoPriceDrop ?? 0) / 100}`;
      colorId = itemMoreDetails.customItemFieldsMetadata?.colorId;
      const shipFrom = itemMoreDetails.seller?.zipCode;
      const payer = itemMoreDetails.shippingPayer?.id;
      let packageWeight = null;
      const weight = itemMoreDetails.shippingPackageWeight?.weight;//{ lb: "", oz: "" };
      if (weight) {
        const lb = String(parseInt(weight / 16));
        const oz = String(weight % 16);
        packageWeight = { lb, oz }
      } else {
        const maxWeight = itemMoreDetails.shippingClasses?.[0]?.maxWeight;
        if (maxWeight) {
          const lb = String(parseInt(maxWeight / 16));
          const oz = String(maxWeight % 16);
          packageWeight = { lb, oz }
        }
      }
      const packageDimensions = itemMoreDetails.shippingPackageDimension;
      let delivery, localDeliveryPartnerId = null, shippingLabel = null;

      if (itemMoreDetails.shippingClasses?.length === 0) {
        if (itemMoreDetails.localDeliveryPayerId) {
          delivery = "mercari_local";
          localDeliveryPartnerId = itemMoreDetails.localDeliveryPartnerIds?.[0];
        } else {
          delivery = "ship_on_your_own";
        }
      } else {
        if (itemMoreDetails.localDeliveryPayerId) {
          delivery = "mercari_local_shipping";
          localDeliveryPartnerId = itemMoreDetails.localDeliveryPartnerIds?.[0];
        } else {
          delivery = "mercari_shipping";
        }
        shippingLabel = itemMoreDetails.shippingClasses[0].id;
      }
      shippingInfo = {};
      shippingInfo.shipFrom = shipFrom;
      shippingInfo.delivery = delivery;
      shippingInfo.payer = payer;
      shippingInfo.shippingLabel = shippingLabel;
      shippingInfo.local = localDeliveryPartnerId;
      shippingInfo.packageWeight = packageWeight;
      shippingInfo.packageDimensions = packageDimensions;
    }
    return res.json({
      success: true,
      data: {
        id: itemId,
        assets,
        itemDetails: { title, description, brand, condition, tags, categories, size, colorId, shippingInfo },
        prices: { listingPrice, originPrice, floorPrice, smartPricing, currency }
      }
    })
  } catch (e) {
    console.log(e.response?.data ?? e, { method: 'getMercariItemDetails', mcrUserId, itemId });
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getAllMercariItemDetails = async (mcrUserId, itemId, retryCount = 0) => {
  const sql = 'SELECT userId, name AS mcrUsername, csrfToken, deviceInfo, cookie, accessToken, isExpired FROM mercari_accounts WHERE mcrUserId=?'
  const [mcrAccounts] = await promisePool.query(sql, [mcrUserId]);

  if (mcrAccounts.length === 0) {
    throw new Error(Strings.mcrAccountNotFound);
  }

  let { userId, mcrUsername, csrfToken, deviceInfo, cookie, accessToken, isExpired } = mcrAccounts[0];
  if (isExpired) {
    throw new Error(Strings.mcrAccountExpired);
  }
  // let proxy = utils.getRandomSmartProxy();
  while (true) {
    try {
      if (retryCount > 5) {
        throw new Error("Oops, something went wrong. We will try relisting this item again later.");
      }
      // let httpsAgent = new HttpsProxyAgent({ host: proxy.host, port: proxy.port })

      const url = 'https://www.mercari.com/v1/api';
      const headers = {
        'accept': '*/*',
        'accept-encoding': 'gzip, deflate, compress',
        'accept-language': 'en-US,en;q=0.9',
        'content-type': 'application/json',
        'user-agent': 'mercari_b/crosslisting',
        'authorization': 'Bearer ' + accessToken,
        'cookie': cookie,
        'x-csrf-token': csrfToken,
        'x-web-device-info': deviceInfo,
        'x-app-version': 1,
        'x-platform': 'web'
      }
      const params = {
        operationName: 'sellFetchItemsDetails',
        variables: JSON.stringify({
          "itemId": itemId,
          "includeLocalItemAttributes": true
        }),
        extensions: JSON.stringify({
          "persistedQuery": {
            "version": 1,
            "sha256Hash": "d7b31ddc8e3a5adc4b0ff122fbb5afed17341dfd7f75407b460a4309d15cbf4d"
          }
        })
      }
      // const resp = await axios.get(url, { params, headers, maxRedirects: 0, httpsAgent, timeout: 60000, maxContentLength: 30000000 });
      const resp = await axios.get(url, { params, headers, maxRedirects: 0, timeout: 60000, maxContentLength: 30000000 });
      const { data, errors } = resp.data;
      if (errors) {
        // if (errors[0].message === 'Unable to contact API') {
        //   proxy = utils.getRandomSmartProxy();
        //   // proxy = utils.getCountryLvlProxy('US', utils.generateRandomNumber(10000, 13999));
        //   retryCount++;
        //   continue;
        // }
        if (retryCount >= 5) {
          throw new Error(errors[0].message);
        }
        if (errors[0].message === "Cannot destructure property 'id' of '{}' as it is null.") {
          return data.item;    
        }
        if (errors[0].message === 'Unauthorized') {
          const result = await this.updateMercariAccessToken(userId, mcrUserId, mcrUsername, cookie);
          accessToken = result.accessToken;
          csrfToken = result.csrf;
          retryCount++;
          continue;
        }
        if (errors[0]?.message === 'User information not found' || errors[0].message === 'Need to login') {
          const sql_update = 'UPDATE mercari_accounts SET isExpired=1, expiredReason=? WHERE mcrUserId=?';
          pool.query(sql_update, [errors[0]?.message, mcrUserId]);
          sendMercariExpiredFCM(userId);
        }
        console.log("Failed to fetch item details: ", errors[0]);
        throw new Error(errors[0].message);
      }
      return data.item;
    } catch (e) {
      if (e.response?.status === 403 || e.response?.status === 404 || e.response?.status === 406 || e.response?.status === 503 || e.response?.status === 562) {
        if (retryCount >= 5) {
          var message = e.message;
          if (e.response.data?.errors) {
            console.log(e.response.data, { method: "getAllMercariItemDetails", mcrUsername });
            message = e.response.data?.errors[0]?.message;
          }
          throw new Error(message);
        }
        // if (retryCount % 2 === 1) {
        //   // Need to try again with another proxy
        //   proxy = utils.getRandomSmartProxy();
        //   // proxy = utils.getCountryLvlProxy('US', utils.generateRandomNumber(10000, 13999));
        // } else {
        //   await utils.waitInMilliSec(2000);
        // }
        retryCount++;
      } else if (e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
        if (retryCount >= 5) {
          var message = e.message;
          if (e.response) {
            message = e.response.data?.errors[0]?.message;
          }
          throw new Error(message);
        }
        // if (retryCount % 2 === 1) {
        //   // proxy = utils.getCountryLvlProxy('US', utils.generateRandomNumber(10000, 13999));
        //   proxy = utils.getRandomSmartProxy();
        // } else {
        //   await utils.waitInMilliSec(2000);
        // }
        retryCount++;
      } else {
        console.log(e.response?.data ?? e, { method: 'getAllMercariItemDetails', mcrUsername, itemId });
        throw new Error(e.message);
      }
    }
  }
}

exports.getMercariItemDetails = async (mcrUserId, itemId, retryCount = 0) => {
  let sql = 'SELECT userId, name AS mcrUsername, cookie, accessToken, csrfToken, deviceInfo, isExpired FROM mercari_accounts WHERE mcrUserId=?';
  const [results] = await promisePool.query(sql, [mcrUserId]);
  if (results.length === 0) {
    throw new Error(Strings.mcrAccountNotFound);
  }
  let { userId, mcrUsername, cookie, accessToken, csrfToken, deviceInfo, isExpired } = results[0];
  if (isExpired) {
    throw new Error(Strings.mcrAccountExpired);
  }

  // let proxy = await utils.getPremiumResidentialProxy(userId, 'US', MARKETS.mercari);
  while (true) {
    try {
      if (retryCount > 5) {
        throw new Error(Strings.unknownError);
      }
      const url = 'https://www.mercari.com/v1/api';
      const headers = {
        'accept': '*/*',
        'accept-encoding': 'gzip, deflate, br',
        'accept-language': 'en-US,en;q=0.9',
        'content-type': 'application/json',
        'user-agent': 'mercari_b/crosslisting',
        'authorization': 'Bearer ' + accessToken,
        'cookie': cookie,
        'x-csrf-token': csrfToken,
        'x-web-device-info': deviceInfo,
        'x-app-version': 1,
        'x-platform': 'web'
      }
      const params = {
        operationName: 'productQuery',
        variables: JSON.stringify({
          "id": itemId,
        }),
        extensions: JSON.stringify({
          "persistedQuery": {
            "version": 1,
            "sha256Hash": "411cd03b47eec3bf1900cb65f76f2cbb5a926f95a563eca067014acb573ab211"
          }
        })
      }

      // const resp = await axios.get(url, { params, headers, proxy, maxRedirects: 0 });
      const resp = await axios.get(url, { params, headers, maxRedirects: 0 });
      const { data, errors } = resp.data;
      if (errors) {
        if (errors[0]?.message === 'Unauthorized') {
          const result = await this.updateMercariAccessToken(userId, mcrUserId, mcrUsername, cookie);
          csrfToken = result.csrf;
          accessToken = result.accessToken;
          retryCount++;
          continue;
        }
        if (errors[0]?.message === 'Unable to contact API' || errors[0]?.message === 'Listing is not available in your region') {
          // await utils.releaseProxyRack(proxy)
          await utils.waitInMilliSec(1000);
          retryCount++;
          continue;
        }
        if (errors[0]?.message === 'User information not found' || errors[0]?.message === 'Need to login') {
          const sql_update = 'UPDATE mercari_accounts SET isExpired=1, expiredReason=? WHERE mcrUserId=?';
          pool.query(sql_update, [errors[0]?.message, mcrUserId]);
          sendMercariExpiredFCM(userId);
        }
        throw new Error(errors[0].message);
      }
      const { item } = data;
      return item;
    } catch (e) {
      if (e.response?.status === 403 || e.response?.status === 406 || e.response?.status === 503 || e.response?.status === 562 || e.response?.status === 565 ||
        e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
        if (retryCount >= 5) {
          throw e;
        }
        // if (retryCount % 2 === 1) {
        //   // Need to try again with another proxy
        //   await utils.releaseProxyRack(proxy);
        // } else {
        //   await utils.waitInMilliSec(2000);
        // }
        retryCount++;
      } else {
        throw e;
      }
    }
  }
}

exports.getMercariSellQuery = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['mcrUserId', 'variables']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }

  let { mcrUserId, variables } = req.query;
  if (variables['sellInput']?.brandId) {
    variables['sellInput'].brandId = parseInt(variables['sellInput'].brandId);
  }
  if (variables['sellInput']?.categoryId) {
    variables['sellInput'].categoryId = parseInt(variables['sellInput'].categoryId);
  }
  if (variables['shouldFetchSuggestedPrice']) {
    variables['shouldFetchSuggestedPrice'] = variables['shouldFetchSuggestedPrice'] === 'true'
  }
  if (variables['shouldFetchCustomItemFields']) {
    variables['shouldFetchCustomItemFields'] = variables['shouldFetchCustomItemFields'] === 'true'
  }
  if (variables['searchCustomItemFieldsInput']?.brandId) {
    variables['searchCustomItemFieldsInput'].brandId = parseInt(variables['searchCustomItemFieldsInput']?.brandId);
  }
  if (variables['searchCustomItemFieldsInput']?.categoryId) {
    variables['searchCustomItemFieldsInput'].categoryId = parseInt(variables['searchCustomItemFieldsInput']?.categoryId);
  }
  if (variables['includeSell']) {
    variables['includeSell'] = variables['includeSell'] === 'true'
  }

  const sql = 'SELECT userId, name AS mcrUsername, csrfToken, deviceInfo, cookie, accessToken, isExpired FROM mercari_accounts WHERE mcrUserId=?';
  pool.query(sql, [mcrUserId], async (err, results) => {
    if (err) throw err;
    if (results.length === 0) {
      console.log(Strings.mcrAccountNotFound, { method: 'getMercariSellQuery', mcrUserId });
      return res.status(400).json({ success: false, message: Strings.mcrAccountNotFound });
    }
    
    let { userId, mcrUsername, csrfToken, deviceInfo, cookie, accessToken, isExpired } = results[0];
    if (isExpired) {
      return res.status(400).json({ success: false, message: Strings.mcrAccountExpired });
    }

    const url = 'https://www.mercari.com/v1/api';

    variables['includeSuggestedShippingOptions'] = true;

    const params = {
      operationName: 'sellQuery',
      variables: JSON.stringify(variables),
      extensions: JSON.stringify({
        persistedQuery: {
          version: 1,
          "sha256Hash": "9b894330e5e531ada357be708b3cbaa955cdf3c30cc6950979c991f97614a9d2"
        }
      })
    }
    // let proxy = await utils.getPremiumResidentialProxy(userId, 'US', MARKETS.mercari);
    let retryCount = 0;
    while (true) {
      try {
        if (retryCount > 5) {
          return res.status(400).json({ success: false, message: Strings.unknownError });
        }
        const headers = {
          'accept': '*/*',
          'accept-encoding': 'gzip, deflate, br',
          'accept-language': 'en-US,en;q=0.9',
          'content-type': 'application/json',
          'user-agent': 'mercari_b/crosslisting',
          'referer': 'https://www.mercari.com/sell/',
          'x-app-version': 1,
          'x-platform': 'web',
          'x-web-device-info': deviceInfo,
          'x-csrf-token': csrfToken,
          'authorization': 'Bearer ' + accessToken
        }
        // const resp = await axios.get(url, { headers, params, proxy, maxRedirects: 0 });
        const resp = await axios.get(url, { headers, params, maxRedirects: 0 });
        const { data, errors } = resp.data;
        if (errors) {
          console.error("===== err in sell qeury:", errors)
          if(retryCount >= 5){
            throw new Error("Mercari error:" + errors[0].message)  
          } else if (errors[0]?.message === 'Unable to contact API' || errors[0]?.message === 'Listing is not available in your region') {
            // await utils.releaseProxyRack(proxy);
            retryCount++;
            continue;
          }
          if (errors[0]?.message === 'Unauthorized') {
            const result = await this.updateMercariAccessToken(userId, mcrUserId, mcrUsername, cookie);
            csrfToken = result.csrf;
            accessToken = result.accessToken;
            console.log("===== update AccessToken in sell qeury:", {csrfToken, accessToken})
            retryCount++;
            continue;
          }
          if (errors[0]?.message === 'User information not found' || errors[0]?.message === 'Need to login') {
            const sql_update = 'UPDATE mercari_accounts SET isExpired=1, expiredReason=? WHERE mcrUserId=?';
            pool.query(sql_update, [errors[0]?.message, mcrUserId]);
            sendMercariExpiredFCM(userId);
          }
          utils.writeLog("MR_" + mcrUsername, JSON.stringify(errors[0]) + JSON.stringify({ method: 'getMercariSellQuery' }));
          return res.status(400).json({ success: false, message: errors[0]?.message });
        }
        return res.json({ success: true, data })
      } catch (e) {
        console.log(e.response?.data ?? e.message, { method: "getMercariSellQuery", mcrUserId })
        if (e.response?.status === 403 || e.response?.status === 406 || e.response?.status === 503 ||
          e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
          if (retryCount >= 5) {
            return res.status(400).json({ success: false, message: e.message });
          }
          // if (retryCount % 2 === 1) {
          //   // Need to try again with another proxy
          //   await utils.releaseProxyRack(proxy);
          // } else {
          //   await utils.waitInMilliSec(2000);
          // }
          retryCount++;
        } else if (e.response?.status === 562 || e.response?.status === 565) {
          if (retryCount >= 5) {
            return res.status(400).json({ success: false, message: Strings.proxyNotFound });
          }
          // await utils.releaseProxyRack(proxy);
          retryCount++;
        } else {
          console.log(e.response?.data ?? e, { method: 'getMercariSellQuery', mcrUsername });
          return res.status(400).json({ success: false, message: e.response?.data?.message ?? e.message });
        }
      }
    }
  });
}

exports.getMercariFloorPriceSuggestion = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['mcrUserId', 'variables']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { mcrUserId, variables } = req.query;
  const sql = 'SELECT userId, name AS mcrUsername, csrfToken, deviceInfo, cookie, accessToken, isExpired FROM mercari_accounts WHERE mcrUserId=?';
  pool.query(sql, [mcrUserId], async (err, results) => {
    if (err) throw err;
    if (results.length === 0) {
      console.log(Strings.mcrAccountNotFound, { method: 'getMercariFloorPriceSuggestion', mcrUserId });
      return res.status(400).json({ success: false, message: Strings.mcrAccountNotFound });
    }
    
    let { userId, mcrUsername, csrfToken, deviceInfo, cookie, accessToken, isExpired } = results[0];
    if (isExpired) {
      return res.status(400).json({ success: false, message: Strings.mcrAccountExpired });
    }

    const url = 'https://www.mercari.com/v1/api';

    const params = {
      operationName: 'floorPriceSuggestionQuery',
      variables: JSON.parse(variables),
      extensions: {
        persistedQuery: {
          version: 1,
          "sha256Hash": "ffbc2aa3b42afae4bcf1181c5e81c5ec63ccf54182e79eac1ad38da3b9a8e2cf"
        }
      }
    }
    // let proxy = await utils.getPremiumResidentialProxy(userId, 'US', MARKETS.mercari);
    let retryCount = 0;
    while (true) {
      try {
        if (retryCount > 5) {
          return res.status(400).json({ success: false, message: Strings.unknownError });
        }
        const headers = {
          'accept': '*/*',
          'accept-encoding': 'gzip, deflate, br',
          'accept-language': 'en-US,en;q=0.9',
          'content-type': 'application/json',
          'user-agent': 'mercari_b/crosslisting',
          'x-web-device-info': deviceInfo,
          'cookie': cookie,
          'x-csrf-token': csrfToken,
          'x-app-version': 1,
          'x-platform': 'web',
          'authorization': 'Bearer ' + accessToken
        }

        // const resp = await axios.post(url, params, { headers, proxy, maxRedirects: 0 });
        const resp = await axios.post(url, params, { headers, maxRedirects: 0 });
        const { data, errors } = resp.data;
        if (errors) {
          if (errors[0]?.message === 'Unauthorized') {
            const result = await this.updateMercariAccessToken(userId, mcrUserId, mcrUsername, cookie);
            csrfToken = result.csrf;
            accessToken = result.accessToken;
            retryCount++;
            continue;
          }
          if (errors[0]?.message === 'Unable to contact API' || errors[0]?.message === 'Listing is not available in your region') {
            // await utils.releaseProxyRack(proxy);
            await utils.waitInMilliSec(1000);
            retryCount++;
            continue;
          }
          if (errors[0]?.message === 'User information not found' || errors[0]?.message === 'Need to login') {
            const sql_update = 'UPDATE mercari_accounts SET isExpired=1, expiredReason=? WHERE mcrUserId=?';
            pool.query(sql_update, [errors[0]?.message, mcrUserId]);
            sendMercariExpiredFCM(userId);
          }
          return res.status(400).json({ success: false, message: errors[0]?.message });
        }
        return res.json({ success: true, data });
      } catch (e) {
        return res.status(400).json({ success: false, message: e.message });
      }
    }
  });
}

exports.publishOnMercari = async (params) => {
  let { userId, assets, mcrUserId, inventoryId, postPayload, area, publishType } = params;
  assets = _.filter(assets, asset => {
    const fileExt = _.last(_.split(asset, '.'));
    return IMAGE_EXTENSIONS.includes(_.toLower(fileExt));
  });
  assets = _.take(assets, UPLOAD_ASSETS_LIMIT.MERCARI.IMAGE);

  const inventoryAssetDir = 'public/assets/inventory/' + inventoryId;
  assets = await Bluebird.map(assets, async asset => {
    const fileExt = _.toLower(_.last(_.split(asset, '.')));
    if (fileExt !== 'jpeg' && fileExt !== 'jpg') {
      const filePath = inventoryAssetDir + '/' + asset;
      const jpgFilePath = filePath.slice(0, filePath.lastIndexOf('.')) + "_converted.jpg";
      await sharp(filePath).rotate().toFormat('jpeg', { quality: 95, mozjpeg: true }).resize(1024).toFile(jpgFilePath);
      return _.last(_.split(jpgFilePath, "/"));
    } else {
      return asset;
    }
  })

  const listingMarket = `${MARKETS.mercari}_${area}`
  const isAvailableToPublish = await utils.isAvailableToCrosslist(userId, inventoryId);

  if (!isAvailableToPublish) {
    throw new Error(Strings.outOfCredits);
  }
  if (postPayload.suggestedShippingClassIds?.length > 0) {
    postPayload.suggestedShippingClassIds = postPayload.suggestedShippingClassIds.map(id => parseInt(id));
  }

  if (postPayload.shippingClassIds?.length > 0) {
    postPayload.shippingClassIds = postPayload.shippingClassIds.map(id => parseInt(id));
  }

  if (!!postPayload.sizeId) {
    postPayload.sizeId = parseInt(postPayload.sizeId);
  }

  if (!!postPayload.delivery) {
    delete postPayload.delivery;
  }

  if (postPayload.localDeliveryPartnerIds?.length > 0) {
    postPayload.localDeliveryPartnerIds = postPayload.localDeliveryPartnerIds.map(id => parseInt(id));
  }

  if (!postPayload.suggestedShippingClassIds[0]) {
    delete postPayload.suggestedShippingClassIds;
  }
  postPayload.name = utils.removeInvisibleSpace(postPayload.name).trim();
  postPayload.description = utils.removeInvisibleSpace(postPayload.description).trim();

  if (!postPayload.shippingClassIds[0]) {
    postPayload.shippingClassIds = [0];
  }

  // convert price to integer
  postPayload.price =  Math.round(postPayload.price);
  // postPayload.offerConfig = { minPriceForSmartOffer: 0 }

  let sql = 'SELECT name AS mcrUsername, csrfToken, deviceInfo, cookie, accessToken, cookie, isExpired FROM mercari_accounts WHERE mcrUserId=?; ' +
    'SELECT listedMarkets, incompleteMarkets FROM inventory WHERE id=?; SELECT listedId FROM mercari_inventory WHERE inventoryId=? AND area=?';

  const [results] = await promisePool.query(sql, [mcrUserId, inventoryId, inventoryId, area]);
  if (results[0]?.length === 0) {
    throw new Error(Strings.mcrAccountNotFound);
  }
  if (results[1]?.length === 0) {
    throw new Error(Strings.inventoryDataNotFound);
  }
  const { listedMarkets: strListed } = results[1][0];
  let arrListed = strListed ? JSON.parse(strListed) : [];
  const listedId = results[2]?.[0]?.listedId;
  if (publishType !== PUBLISHING_TYPE.edit) {
    if (arrListed.includes(listingMarket) && !!listedId) {
      let arrIncompleteMarkets = results[1][0].incompleteMarkets ? JSON.parse(results[1][0].incompleteMarkets) : [];
      arrIncompleteMarkets = arrIncompleteMarkets.filter(value => value !== listingMarket);
      sql = 'UPDATE inventory SET status=?, incompleteMarkets=? WHERE id=?'
      pool.query(sql, [LISTING_STATUS.active, JSON.stringify(arrIncompleteMarkets), inventoryId]);
      return { id: listedId }
    }
  } else {
    postPayload.id = listedId;
    delete postPayload.suggestedShippingClassIds;
  }
  let { mcrUsername, csrfToken, deviceInfo, cookie, accessToken, isExpired } = results[0][0];
  if (isExpired) {
    throw new Error(Strings.mcrAccountExpired);
  }

  if (!(await fs.exists(inventoryAssetDir))) {
    throw new Error(Strings.errMediaNotFound);
  }

  // get Mercari sales fee and set it to publish param///////////////
  //
  const salesFeeInput = {
    "sellItem": {
      "price": postPayload.price,
      "shippingPayerId": postPayload.shippingPayerId,
      "shippingClassIds": postPayload.shippingClassIds,
    }
  }
  try {
    const salesFeeResp = await this.getMercariSmartSalesFee(salesFeeInput, userId, mcrUserId, mcrUsername, accessToken, csrfToken, deviceInfo, cookie);
    if (!salesFeeResp?.fees) {
      console.log("Could not fetch smart sales fee: ", salesFeeResp, { mcrUsername, salesFeeInput });
      utils.writeLog('MR_' + mcrUsername, 'Error: Could not fetch Smart Sales Fee - ' + JSON.stringify(salesFeeInput));
      throw new Error(Strings.mcrErrSmartSaleFee);
    }
    const salesFee = salesFeeResp.fees[0].calculatedFee;
    postPayload.salesFee = salesFee;
  } catch (e) {
    console.log("Could not fetch smart sales fee: ", e, { mcrUsername, salesFeeInput });
    utils.writeLog('MR_' + mcrUsername, 'Error: Could not fetch Smart Sales Fee - ' + utils.safeJsonStringify(e.response?.data ?? { message: e.message }) + JSON.stringify({ salesFeeInput }));
    throw (new Error(Strings.mcrErrSmartSaleFee));
  }
  //
  //////////////////////////////////////////////////

  let retryCount = 0;
  let tempMedias;
  // let proxy = await utils.getPremiumResidentialProxy(userId, 'US', MARKETS.mercari);
  while (true) {
    try {
      if (retryCount > 5) {
        throw new Error(Strings.unknownError);
      }
      if (!tempMedias) {
        tempMedias = await this.uploadMediaOnMercari(userId, mcrUsername, inventoryAssetDir, assets, csrfToken, deviceInfo, cookie, accessToken);
      }
      // await utils.waitInMilliSec(5000);
      const headers = {
        'accept': '*/*',
        'accept-encoding': 'gzip, deflate, br',
        'accept-language': 'en-US,en;q=0.9',
        'content-type': 'application/json',
        'authorization': 'Bearer ' + accessToken,
        'user-agent': 'mercari_b/crosslisting',
        'x-csrf-token': csrfToken,
        'x-web-device-info': deviceInfo,
        'x-app-version': 1,
        'x-platform': 'web',
      }

      const params = {
        operationName: publishType === PUBLISHING_TYPE.edit ? 'editListing' : 'createListing',
        extensions: {
          persistedQuery: {
            sha256Hash: publishType === PUBLISHING_TYPE.edit ? '53785e33b5b6ddeaedd8a31b9cfdccc0b00cd6e571810e369c87e5c74ddf591d' : '265dab5d0d382d3c83dda7d65e9ad111f47c27aa5d92c7d9a4bacd890d5e32c0',
            version: 1
          }
        },
        variables: {
          input: {
            ...postPayload,
            photoIds: tempMedias.uploadIds
          }
        }
      }
      // console.log("======params:", JSON.stringify(params));

      const url = 'https://www.mercari.com/v1/api';
      // const resp = await axios.post(url, params, { headers, proxy });
      const resp = await axios.post(url, params, { headers });
      const { data, errors } = resp.data;
      if (errors && errors.length > 0) {
        // console.log("======publish errors:", JSON.stringify(errors));
        if (errors[0]?.message === 'Unauthorized') {
          const result = await this.updateMercariAccessToken(userId, mcrUserId, mcrUsername, cookie);
          csrfToken = result.csrf;
          accessToken = result.accessToken;
          retryCount++;
          if (retryCount > 5) {
            throw new Error(errors[0].message);
          }
          continue;
        } else if (errors[0].message === 'Listing is not available in your region' || errors[0].message === 'Unable to contact API') {
          // await utils.releaseProxyRack(proxy);
          retryCount++;
          if (retryCount > 5) {
            throw new Error(errors[0].message);
          }
        } else {
          console.log(errors[0], { method: 'publishOnMercari', mcrUsername });
          // utils.writeLog('MR_' + mcrUsername, JSON.stringify(errors[0]) + JSON.stringify({ method: 'publishOnMercari', params, proxy }));
          utils.writeLog('MR_' + mcrUsername, JSON.stringify(errors[0]) + JSON.stringify({ method: 'publishOnMercari', params }));
          if (errors[0].message === 'Please add a valid credit or debit card to continue editing.') {
            throw new Error("Mercari requires a payment method to list items on their platform")
          }
          throw new Error(errors[0].message);
        }
      } else {
        if (publishType === PUBLISHING_TYPE.edit) {
          return data;
        } else {
          let queryParams = [];
          const [invenData] = await promisePool.query('SELECT listedMarkets, incompleteMarkets FROM inventory WHERE id=?', [inventoryId]);
          const { listedMarkets, incompleteMarkets } = invenData[0];

          let arrListedMarkets = listedMarkets ? JSON.parse(listedMarkets) : [];
          let arrIncompleteMarkets = incompleteMarkets ? JSON.parse(incompleteMarkets) : [];
          arrListedMarkets.push(listingMarket);
          arrIncompleteMarkets = arrIncompleteMarkets.filter(value => value !== listingMarket);

          sql = 'UPDATE inventory SET status=?, listedMarkets=?, incompleteMarkets=? WHERE id=?;';
          queryParams = [LISTING_STATUS.active, JSON.stringify(arrListedMarkets), JSON.stringify(arrIncompleteMarkets), inventoryId];

          sql += 'UPDATE mercari_inventory SET listedId=?, existing=1, delistStatus=NULL, updatedAt=NOW(), updatedBy="user" WHERE inventoryId=? AND area=?;';
          queryParams = [...queryParams, data.createListing.id, inventoryId, area];

          pool.query(sql, queryParams, (err) => {
            if (err) throw err;
          })
          console.log('Published on Mercari', { mcrUsername });
          utils.writeLog('MR_' + mcrUsername, 'Published On Mercari: ' + JSON.stringify(data));
          return data;
        }
      }
    } catch (e) {
      console.log(e.response?.data ?? e, { method: 'publishOnMercari', mcrUsername });
      if (e.response?.status === 403 || e.response?.status === 406 || e.response?.status === 503 ||
        e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
        if (retryCount >= 5) {
          throw new Error(e.message);
        }
        // if (retryCount % 2 === 1) {
        //   // Need to try again with another proxy
        //   await utils.releaseProxyRack(proxy);
        // } 
        await utils.waitInMilliSec(2000);
        retryCount++;
      } else if (e.response?.status === 562 || e.response?.status === 565) {
        if (retryCount >= 5) {
          throw new Error(Strings.proxyNotFound);
        }
        // await utils.releaseProxyRack(proxy);
        retryCount++;
      } else {
        utils.writeLog('MR_' + mcrUsername, utils.safeJsonStringify(e.response?.data ?? { message: e.message }) + JSON.stringify({ method: 'publishOnMercari' }));
        let message = e.message;
        if (message === "Please add a valid credit or debit card to continue editing.") {
          message = "Mercari requires a payment method to list items on their platform";
        }
        throw new Error(message);
      }
    }
  }
}

exports.getMercariSmartSalesFee = async (input, userId, mcrUserId, mcrUsername, accessToken, csrfToken, deviceInfo, cookie, retryCount = 0) => {
  // let proxy = await utils.getPremiumResidentialProxy(userId, 'US', MARKETS.mercari);
  while(true) {
    try {
      if (retryCount > 5) {
        throw new Error(Strings.unknownError);
      }
      const url = 'https://www.mercari.com/v1/api';
      const headers = {
        'accept': '*/*',
        'accept-encoding': 'gzip, deflate, br',
        'accept-language': 'en-US,en;q=0.9',
        'content-type': 'application/json',
        'user-agent': 'mercari_b/crosslisting',
        'authorization': 'Bearer ' + accessToken,
        'x-csrf-token': csrfToken,
        'x-web-device-info': deviceInfo,
        'x-app-version': 1,
        'x-platform': 'web'
      }
      const params = {
        operationName: 'smartSalesFeeQuery',
        variables: JSON.stringify({
          "input": input,
        }),
        extensions: JSON.stringify({
          "persistedQuery":{
            "version": 1,
            "sha256Hash": "d4ee60063d341014e36f33462b0fb62e54aee9174c09d02a2c00da815e7d00b7"
          }
        })
      }
      
      // const resp = await axios.get(url, { params, headers, proxy, maxRedirects: 0 });
      const resp = await axios.get(url, { params, headers, maxRedirects: 0 });
      const { data, errors } = resp.data;
      if (errors) {
        if (errors[0]?.message === 'Unauthorized') {
          const result = await this.updateMercariAccessToken(mcrUserId, mcrUsername, cookie);
          csrfToken = result.csrf;
          accessToken = result.accessToken;
          retryCount ++;
          continue;
        }
        if (errors[0]?.message === 'Unable to contact API' || errors[0]?.message === 'Listing is not available in your region') {
          // await utils.releaseProxyRack(proxy);
          await utils.waitInMilliSec(1000);
          retryCount++;
          continue;
        }
        if (errors[0]?.message === 'User information not found' || errors[0]?.message === 'Need to login') {
          const sql_update = 'UPDATE mercari_accounts SET isExpired=1, expiredReason=? WHERE mcrUserId=?';
          pool.query(sql_update, [errors[0]?.message, mcrUserId]);
          sendMercariExpiredFCM(userId);
        }
        console.log("Failed to fetch smart sales fee: ", errors[0]);
        utils.writeLog('MR_' + mcrUsername, 'Failed to fetch smart sales fee: ' + JSON.stringify(errors[0]));
        throw new Error(errors[0].message);
      }
      return data.smartSalesFee;
    } catch(e) {
      console.log(e.response?.data ?? e.message, { method: "getMercariSmartSalesFee", mcrUserId });
      if (e.response?.status === 403 || e.response?.status === 406 || e.response?.status === 503 ||
          e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
        if (retryCount >= 5) {
          var message = e.message;
          if (e.response.data?.errors) {
            console.log(e.response.data, { method: "getMercariSmartSalesFee", mcrUsername });
            message = e.response.data?.errors[0]?.message;
          }
          throw new Error(message);
        }
        // if (retryCount % 2 === 1) {
        //   // Need to try again with another proxy
        //   await utils.releaseProxyRack(proxy);
        // } else {
        //   await utils.waitInMilliSec(2000);
        // }
        retryCount ++;
      } else if (e.response?.status === 562 || e.response?.status === 565) {
        if (retryCount >= 5) {
          throw new Error(Strings.proxyNotFound);
        }
        // await utils.releaseProxyRack(proxy);
        retryCount ++;
      } else {
        retryCount ++;
        await utils.waitInMilliSec(2000);
        console.log(e, { method: 'getMercariSmartSalesFee', mcrUsername });
        if (retryCount >= 5) {
          throw new Error(e.message);
        }
      }
    }
  }
}

exports.publishOnMercari_api = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'mcrUserId', 'inventoryId', 'postPayload', 'area']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }

  let { inventoryId, area, publishType } = req.body;
  if (!publishType) {
    publishType = PUBLISHING_TYPE.add;
  }
  const listingMarket = `${MARKETS.mercari}_${area}`;
  try {
    const data = await this.publishOnMercari(req.body);
    if (publishType === PUBLISHING_TYPE.add) {
      utils.updatePublishLog(inventoryId, listingMarket, null);
    }
    return res.json({ success: true, data });
  } catch (e) {
    if (publishType === PUBLISHING_TYPE.add) {
      utils.updatePublishLog(inventoryId, null, { reason: e.message, market: listingMarket });
    }
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.uploadMediaOnMercari = (userId, mcrUsername, fileDir, s3Keys, csrfToken, deviceInfo, cookie, accessToken, retryCount = 0) => {
  return new Promise(async (res, rej) => {
    let fileNames = null;
    const startTimeInMS = Date.now();
    // let proxy = await utils.getPremiumResidentialProxy(userId, 'US', MARKETS.mercari);
    while (true) {
      if (Date.now() - startTimeInMS >= 90000) {
        utils.writeLog('MR_' + mcrUsername, Strings.mcrUploadMediaTimeout + JSON.stringify({ method: 'uploadMediaOnMercari', s3Keys }));
        return rej(new Error(Strings.mcrUploadMediaTimeout));
      }

      if (s3Keys.length === 0) {
        rej(new Error(Strings.errMediaNotFound));
        return;
      }

      try {
        fileNames = s3Keys;

        const url = 'https://www.mercari.com/v1/api';

        const operations = {
          operationName: 'uploadTempListingPhotos',
          variables: {
            input: {
              photos: _.times(fileNames.length, _.constant(null))
            }
          },
          extensions: {
            persistedQuery: {
              version: 1,
              sha256Hash: '9aa889ac01e549a01c66c7baabc968b0e4a7fa4cd0b6bd32b7599ce10ca09a10'
            }
          }
        }

        let map = {};
        _.times(fileNames.length, (id) => {
          map[id + 1] = [`variables.input.photos.${id}`]
        })

        let formData = new FormData();
        formData.append('operations', JSON.stringify(operations));
        formData.append('map', JSON.stringify(map));

        _.forEach(fileNames, (fileName, idx) => {
          const filePath = fileDir + '/' + fileName;
          formData.append(idx + 1, fs.createReadStream(filePath));
        })

        const headers = {
          'accept': '*/*',
          'accept-encoding': 'gzip, deflate, br, zstd',
          'accept-language': 'en-US,en;q=0.9',
          'apollo-require-preflight': true,
          'cookie': 'usprivacy=1---; ' + cookie,
          'Authorization': 'Bearer ' + accessToken,
          'user-agent': 'mercari_b/crosslisting',
          'origin': 'https://www.mercari.com',
          'x-csrf-token': csrfToken,
          'x-web-device-info': deviceInfo,
          'x-app-version': 1,
          'x-platform': 'web',
          'x-double-web': 1,
          ...formData.getHeaders()
        }

        // let resp = await axios.post(url, formData, { headers, maxRedirects: 0, proxy });
        let resp = await axios.post(url, formData, { headers, maxRedirects: 0 });

        const { errors } = resp.data;
        if (errors && errors.length > 0) {
          if (errors[0].message == 'Unexpected end of form' && retryCount < 5) {
            retryCount++;
            console.error('========== Retry Mercari media upload because of Unexpected end of form', mcrUsername);
            continue;
          }
          console.error('========== Mercari media upload error on mercariId:' + mcrUsername, { errors, headers, fileNames });
          utils.writeLog('MR_' + mcrUsername, JSON.stringify(errors[0]) + JSON.stringify(headers) + JSON.stringify({ method: 'uploadMediaOnMercari' }));
          return rej(new Error(errors[0].message))
        } else {
          return res(resp.data.data?.uploadTempListingPhotos);
        }
      } catch (e) {
        if (e.response?.status === 403 || e.response?.status === 406 || e.response?.status === 503 ||
          e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT' || e.code === 'EPIPE') {
          let retryLimit = 5;
          if (retryCount >= retryLimit) {
            utils.writeLog('MR_' + mcrUsername, JSON.stringify(e.response?.message ?? { message: e.message }) + JSON.stringify({ method: 'uploadMediaOnMercari' }));
            return rej(new Error(e.message));
          }

          // if (retryCount % 2 === 1) {
          //   // try again with another proxy
          //   console.log("===update proxy because of status:", e.response?.data, proxy);
          //   await utils.releaseProxyRack(proxy);
          //   await utils.waitInMilliSec(1500);
          // } else {
          //   // try again with same proxy
          //   console.log("===retry proxy because of status:", e.response?.data, proxy);
          // }
          await utils.waitInMilliSec(2000);
          retryCount++;
        } else if (e.response?.status === 562 || e.response?.status === 565) {
          if (retryCount >= 5) {
            return rej(new Error(Strings.proxyNotFound));
          }
          // await utils.releaseProxyRack(proxy);
          retryCount++;
        } else {
          console.log('Upload medias on Mercari failed: ', e.response?.data ?? e, { method: 'uploadMediaOnMercari', mcrUsername });
          return rej(new Error(e.message));
        }
      }
    }
  });
}

exports.delistOnMercari = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['inventoryId', 'area']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  try {
    const { inventoryId, area } = req.body;
    const strStatus = await this.delistItemOnMercariWithInvenId(inventoryId, area);
    return res.json({ success: true, data: { inventoryId, status: strStatus } });
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getMercariShippingLabels_api = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['mcrUserId', 'categoryId', 'dimension'])
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { mcrUserId, categoryId, packageSize, dimension, packageWeight } = req.query;
  const variables = {
    input: {
      categoryId: parseInt(categoryId),
      packageSize: parseInt(packageSize),
      packageWeight: parseInt(packageWeight),
      dimension: {
        width: parseInt(dimension.width),
        height: parseInt(dimension.height),
        length: parseInt(dimension.length),
      },
    }
  }
  try {
    const data = await this.getMercariShippingLabels(mcrUserId, variables);
    return res.json({ success: true, data });
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getMercariShippingLabels = async (mcrUserId, variables) => {
  const sql = 'SELECT userId, name AS mcrUsername, csrfToken, deviceInfo, accessToken, cookie, isExpired FROM mercari_accounts WHERE mcrUserId=?'
  const [results] = await promisePool.query(sql, [mcrUserId]);
  if (results.length === 0) return res.status(400).json({ success: false, message: Strings.mcrAccountNotFound })
  let { userId, mcrUsername, csrfToken, deviceInfo, accessToken, cookie, isExpired } = results[0];
  if (isExpired) {
    return res.status(400).json({ success: false, message: Strings.mcrAccountExpired })
  }

  const url = 'https://www.mercari.com/v1/api';
  const params = {
    operationName: 'availableShippingClassesV2',
    variables,
    extensions: {
      persistedQuery: {
        version: 1,
        sha256Hash: '032c65b73bb96c49c78809a6155de5a56d9d967956c448c6cca5f81defbfd690'
      }
    }
  }
  // let proxy = await utils.getPremiumResidentialProxy(userId, 'US', MARKETS.mercari);
  let retryCount = 0;
  while (true) {
    try {
      if (retryCount > 5) {
        throw new Error(Strings.unknownError);
      }
      const headers = {
        'accept': '*/*',
        'accept-encoding': 'gzip, deflate, br',
        'accept-language': 'en-US,en;q=0.9',
        'authorization': 'Bearer ' + accessToken,
        'content-type': 'application/json',
        'user-agent': 'mercari_b/crosslisting',
        'x-csrf-token': csrfToken,
        'x-web-device-info': deviceInfo,
        'x-app-version': 1,
        'x-platform': 'web'
      }
      // const resp = await axios.post(url, params, { headers, proxy });
      const resp = await axios.post(url, params, { headers });
      const { data, errors } = resp.data;
      if (errors) {
        if (errors[0]?.message === 'Unauthorized') {
          const result = await this.updateMercariAccessToken(userId, mcrUserId, mcrUsername, cookie);
          csrfToken = result.csrf;
          accessToken = result.accessToken;
          retryCount++;
          continue;
        }
        if (errors[0]?.message === 'Unable to contact API' || errors[0]?.message === 'Listing is not available in your region') {
          // await utils.releaseProxyRack(proxy);
          await utils.waitInMilliSec(1000);
          retryCount++;
          continue;
        }
        if (errors[0]?.message === 'User information not found' || errors[0]?.message === 'Need to login') {
          const sql_update = 'UPDATE mercari_accounts SET isExpired=1, expiredReason=? WHERE mcrUserId=?';
          pool.query(sql_update, [errors[0]?.message, mcrUserId]);
          sendMercariExpiredFCM(userId);
        }
        utils.writeLog('MR_' + mcrUsername, JSON.stringify(errors[0]) + JSON.stringify({ method: 'getMercariShippingLabels' }));
        throw new Error(errors[0]?.message);
      }
      return data?.availableShippingClassesV2?.shippingClasses ?? [];
    } catch (e) {
      // console.log(e.response?.data ?? e.message, { method: "getMercariShippingLabels", mcrUserId })
      if (e.response?.status === 403 || e.response?.status === 406 || e.response?.status === 503 ||
        e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
        if (retryCount >= 5) {
          utils.writeLog('MR_' + mcrUsername, utils.safeJsonStringify(e.response?.data ?? { message: e.message }) + JSON.stringify({ method: 'getMercariShippingLabels' }));
          throw e;
        }
        // if (retryCount % 2 === 1) {
        //   // Need to try again with another proxy
        //   await utils.releaseProxyRack(proxy);
        // } else {
        //   await utils.waitInMilliSec(2000);
        // }
        retryCount++;
      } else if (e.response?.status === 562 || e.response?.status === 565) {
        if (retryCount >= 5) {
          throw new Error(Strings.proxyNotFound);
        }
        // await utils.releaseProxyRack(proxy);
        retryCount++;
      } else {
        console.log(e.response?.data ?? e, { method: 'getMercariShippingLabels', mcrUsername });
        throw new Error(e.response?.data?.message ?? e.message);
      }
    }
  }
}

exports.getMercariSizes = async (req, res) => {
  const sizes = await fs.readJSON('mercari_apis/mercari-sizes.json');
  return res.json({ success: true, data: sizes });
}

exports.getMercariCategories = async (req, res) => {
  const categories = await fs.readJSON('mercari_apis/mercari-categories.json');
  return res.json({ success: true, data: categories });
}

exports.delistItemOnMercariWithInvenId = async (inventoryId, area, mode = 'delist') => {
  let sql = 'SELECT inv.listedMarkets, inv.incompleteMarkets, inv.delistFailedMarkets, ma.mcrUserId, ma.name AS mcrUsername FROM inventory inv LEFT JOIN mercari_accounts ma ON (inv.userId=ma.userId) WHERE inv.id=?; ' +
    'SELECT listedId FROM mercari_inventory WHERE inventoryId=? AND area=?'

  const [results] = await promisePool.query(sql, [inventoryId, inventoryId, area]);
  if (results[0].length === 0 || results[1].length === 0) {
    throw new Error(Strings.invItemNotFound);
  }
  let { listedMarkets, incompleteMarkets, delistFailedMarkets, mcrUserId, mcrUsername } = results[0][0];
  const { listedId } = results[1][0];
  const itemId = listedId;
  let arrListedMarkets = listedMarkets ? JSON.parse(listedMarkets) : [];
  const delistMarket = `${MARKETS.mercari}_${area}`
  let arrIncompleteMarkets = incompleteMarkets ? JSON.parse(incompleteMarkets) : [];
  let arrDelistFailedMarkets = delistFailedMarkets ? JSON.parse(delistFailedMarkets) : [];
  arrListedMarkets = arrListedMarkets.filter(item => item !== delistMarket);
  arrIncompleteMarkets.push(delistMarket);
  const strStatus = arrListedMarkets.length > 0 ? LISTING_STATUS.active : LISTING_STATUS.draft;
  if (!itemId) {
    sql = 'UPDATE inventory SET status=?, listedMarkets=?, incompleteMarkets=? WHERE id=?;';
    pool.query(sql, [strStatus, JSON.stringify(arrListedMarkets), JSON.stringify(arrIncompleteMarkets), inventoryId]);
    return strStatus;
  }
  try {
    await this.delistItemOnMercari(mcrUserId, itemId);
  } catch (e) {
    if ((mode === 'sold') && (e.message !== '')) {
      const delistFailedFile = utils.getMercariDelistFailedFile();
      let data = [{ date: moment().tz('America/New_York').format('YYYY-MM-DD HH:mm:ss'), mcrUserId, inventoryId, area, itemId, failedReason: e.message }];
      if (await fs.exists(delistFailedFile)) {
        const oldData = await utils.readJsonFromFile(delistFailedFile, 'MCR_' + mcrUsername, 'delistItemOnMercariWithInvenId');
        data = [...data, ...oldData];
      }
      await utils.writeJsonToFile(delistFailedFile, data, 'MCR_' + mcrUsername, 'delistItemOnMercariWithInvenId');
    }
    throw e;
  }
  sql = 'UPDATE mercari_inventory SET listedId=NULL, existing=0, delistStatus=? WHERE inventoryId=? AND area=?';
  pool.query(sql, [`delisted: ${listedId}`, inventoryId, area]);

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

exports.delistItemOnMercari = async (mcrUserId, itemId, retryCount = 0) => {
  const sql = 'SELECT userId, name AS mcrUsername, csrfToken, deviceInfo, cookie, accessToken, isExpired FROM mercari_accounts WHERE mcrUserId=?'
  const [results] = await promisePool.query(sql, [mcrUserId]);
  if (results.length === 0) {
    throw new Error(Strings.mcrAccountNotFound);
  }
  let { userId, mcrUsername, csrfToken, deviceInfo, cookie, accessToken, isExpired } = results[0];
  if (isExpired) {
    throw new Error(Strings.mcrAccountExpired);
  }

  // let proxy = await utils.getPremiumResidentialProxy(userId, 'US', MARKETS.mercari);
  while (true) {
    try {
      if (retryCount > 5) {
        throw new Error(Strings.unknownError);
      }
      const url = 'https://www.mercari.com/v1/api';
      const headers = {
        'accept': '*/*',
        'accept-encoding': 'gzip, deflate, br',
        'accept-language': 'en-US,en;q=0.9',
        'content-type': 'application/json',
        'authorization': 'Bearer ' + accessToken,
        'user-agent': 'mercari_b/crosslisting',
        'x-csrf-token': csrfToken,
        'x-web-device-info': deviceInfo,
      }
      const params = {
        operationName: 'UpdateItemStatusMutation',
        variables: {
          input: {
            id: itemId,
            status: 'cancel'
          }
        },
        extensions: {
          persistedQuery: {
            version: 1,
            sha256Hash: '55bd4e7d2bc2936638e1451da3231e484993635d7603431d1a2978e3d59656f8'
          }
        }
      }

      // const resp = await axios.post(url, params, { headers, proxy });
      const resp = await axios.post(url, params, { headers });
      const { errors } = resp.data;
      if (errors) {
        if (errors[0]?.message === 'Unauthorized') {
          const result = await this.updateMercariAccessToken(userId, mcrUserId, mcrUsername, cookie);
          csrfToken = result.csrf;
          accessToken = result.accessToken;
          retryCount++;
          continue;
        }
        if (errors[0]?.message === 'Unable to contact API' || errors[0]?.message === 'Listing is not available in your region') {
          // await utils.releaseProxyRack(proxy);
          await utils.waitInMilliSec(1000);
          retryCount++;
          continue;
        }
        if (errors[0]?.message === 'User information not found' || errors[0]?.message === 'Need to login') {
          const sql_update = 'UPDATE mercari_accounts SET isExpired=1, expiredReason=? WHERE mcrUserId=?';
          pool.query(sql_update, [errors[0]?.message, mcrUserId]);
          sendMercariExpiredFCM(userId);
        }
        // utils.writeLog('MR_' + mcrUsername, 'Delist on Mercari Error: ' + JSON.stringify({ error: errors[0], proxy }));
        utils.writeLog('MR_' + mcrUsername, 'Delist on Mercari Error: ' + JSON.stringify({ error: errors[0], itemId, mcrUserId }));
        throw new Error(errors[0]?.message);
      }
      utils.writeLog('MR_' + mcrUsername, 'Delist Item on Mercari: ' + JSON.stringify({ itemId }));
      return;
    } catch (e) {
      console.log(e.response?.data ?? e, { method: "delistItemOnMercariWithInvenId", mcrUsername, itemId });
      if (e.response?.status === 403 || e.response?.status === 406 || e.response?.status === 503 ||
        e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
        if (retryCount >= 5) {
          utils.writeLog('MR_' + mcrUsername, utils.safeJsonStringify(e.response?.data ?? { message: e.message }) + JSON.stringify({ method: 'delistItemOnMercariWithInvenId' }));
          throw new Error(e.message);
        }
        // if (retryCount % 2 === 1) {
        //   // Need to try again with another proxy
        //   await utils.releaseProxyRack(proxy);
        // } else {
        //   await utils.waitInMilliSec(2000);
        // }
        retryCount++;
      } else if (e.response?.status === 562 || e.response?.status === 565) {
        if (retryCount >= 5) {
          throw new Error(Strings.proxyNotFound);
        }
        // await utils.releaseProxyRack(proxy);
        retryCount++;
      } else {
        let message = e.message;
        if (e.response) {
          message = e.response.data.message;
        }
        throw new Error(message);
      }
    }
  }
}

exports.getMercariDeliveryAddresses = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['mcrUserId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }

  return res.json({ success: true, data: [] })
  // const { mcrUserId } = req.query;

  // const sql = 'SELECT userId, name AS mcrUsername, csrfToken, deviceInfo, cookie, accessToken FROM mercari_accounts WHERE mcrUserId=?';
  // pool.query(sql, [mcrUserId], async (err, results) => {
  //   if (err) throw err;
  //   if (results.length === 0) {
  //     console.log(Strings.mcrAccountNotFound, { method: 'getMercariDeliveryAddresses', mcrUserId });
  //     return res.status(400).json({ success: false, message: Strings.mcrAccountNotFound });
  //   }

  //   let { userId, mcrUsername, csrfToken, deviceInfo, cookie, accessToken } = results[0];

  //   const url = 'https://www.mercari.com/v1/api';
  //   const params = {
  //     "operationName": "sellUserInfoQuery",
  //     "variables": {},
  //     "extensions": {
  //       "persistedQuery": {
  //         "version": 1,
  //         "sha256Hash": "92475b776239ee6ba65fd0c6913896bb2b5af09baa3d44722718603a9a874725"
  //       }
  //     }
  //   }
  //   let proxy = await utils.getPremiumResidentialProxy(userId, 'US', MARKETS.mercari);
  //   let retryCount = 0;
  //   while(true) {
  //     try {
  //       if (retryCount > 5) {
  //         return res.status(400).json({ success: false, message: Strings.unknownError });
  //       }
  //       const headers = {
  //         'accept': '*/*',
  //         'accept-encoding': 'gzip, deflate, br',
  //         'accept-language': 'en-US,en;q=0.9',
  //         'content-type': 'application/json',
  //         'user-agent': 'mercari_b/crosslisting',
  //         'x-web-device-info': deviceInfo,
  //         'authorization': 'Bearer ' + accessToken,
  //         'x-csrf-token': csrfToken
  //       }
  //       const resp = await axios.post(url, params, { headers, proxy, maxRedirects: 0 });
  //       const { errors, data } = resp.data;
  //       if (errors) {
  //         if (errors[0]?.message === 'Unauthorized' || errors[0]?.message === 'Need to login') {
  //           const result = await this.updateMercariAccessToken(userId, mcrUserId, mcrUsername, cookie);
  //           csrfToken = result.csrf;
  //           accessToken = result.accessToken;
  //           retryCount ++;
  //           continue;
  //         }
  //         if (errors[0]?.message === 'Unable to contact API' || errors[0]?.message === 'Listing is not available in your region') {
  //           await utils.releaseProxyRack(proxy);
  //           await utils.waitInMilliSec(1000);
  //           retryCount ++;
  //           continue;
  //         }
  //         if (errors[0]?.message === 'User information not found') {
  //           const sql_update = 'UPDATE mercari_accounts SET isExpired=1, expiredReason=? WHERE mcrUserId=?';
  //           pool.query(sql_update, [errors[0]?.message, mcrUserId]);
  //         }
  //         utils.writeLog('MR_' + mcrUsername, JSON.stringify(errors[0]) + JSON.stringify({ method: 'getMercariDeliveryAddresses' }));
  //         return res.status(400).json({ success: false, message: errors[0]?.message });
  //       }

  //       // const resp = await axios.post(url, params, { headers, maxRedirects: 0 });
  //       return res.json({ success: true, data: data?.deliveryAddresses })
  //     } catch(e) {
  //       console.log(e.response?.data ?? e.message, { method: "getMercariDeliveryAddresses", mcrUserId });
  //       if (e.response?.status === 403 || e.response?.status === 406 || e.response?.status === 503 ||
  //           e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
  //         if (retryCount >= 5) {
  //           console.log(e.response?.data, { method: 'getMercariDeliveryAddresses' });
  //           return res.status(400).json({ success: false, message: e.message });
  //         }
  //         if (retryCount % 2 === 1) {
  //           // Need to try again with another proxy
  //           await utils.releaseProxyRack(proxy);
  //         } else {
  //           await utils.waitInMilliSec(2000);
  //         }
  //         retryCount ++;
  //       } else if (e.response?.status === 562 || e.response?.status === 565) {
  //         if (retryCount >= 5) {
  //           return res.status(400).json({ success: false, message: Strings.proxyNotFound });
  //         }
  //         await utils.releaseProxyRack(proxy);
  //         retryCount ++;
  //       } else {
  //         return res.status(400).json({ success: false, message: e.message });
  //       }
  //     }
  //   }
  // });
}

exports.getMercariLocalAvailablePartner = async (req, res) => {
  return res.json({ success: true, data: { localAvailablePartners: { availablePartnersList: [] } } });
  const validateResp = await utils.validateRequestBody(req.query, ['mcrUserId', 'zipCode']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }

  const { mcrUserId, zipCode } = req.query;

  const sql = 'SELECT userId, name AS mcrUsername, csrfToken, deviceInfo, accessToken, cookie FROM mercari_accounts WHERE mcrUserId=?';
  pool.query(sql, [mcrUserId], async (err, results) => {
    if (err) throw err;
    if (results.length === 0) {
      console.log(Strings.mcrAccountNotFound, { method: 'getMercariLocalAvailablePartner', mcrUserId });
      return res.status(400).json({ success: false, message: Strings.mcrAccountNotFound });
    }

    let { userId, mcrUsername, csrfToken, deviceInfo, accessToken, cookie } = results[0];
    const url = 'https://www.mercari.com/v1/api';

    const params = {
      operationName: "localDeliveryPartners",
      variables: {
        includeAutoOptIn: true,
        input: {
          itemCategoryId: null,
          zipCode: zipCode
        }
      },
      extensions: {
        persistedQuery: {
          version: 1,
          sha256Hash: "3095a20d28f33b9fee9bd5764b5cc3ec7dc04e36faf4c822a71e1ca03688b1b6"
        }
      }
    }
    let retryCount = 0;
    let proxy = await utils.getPremiumResidentialProxy(userId, 'US', MARKETS.mercari);
    while (true) {
      try {
        if (retryCount > 5) {
          return res.status(400).json({ success: false, message: Strings.unknownError });
        }
        const headers = {
          'accept': '*/*',
          'accept-encoding': 'gzip, deflate, br',
          'accept-language': 'en-US,en;q=0.9',
          'content-type': 'application/json',
          'user-agent': 'mercari_b/crosslisting',
          'x-web-device-info': deviceInfo,
          'authorization': 'Bearer ' + accessToken,
          'x-csrf-token': csrfToken,
          'x-app-version': 1,
          'x-platform': 'web'
        }
        const resp = await axios.post(url, params, { headers, proxy, maxRedirects: 0 });
        const { data, errors } = resp.data;
        if (errors) {
          if (errors[0]?.message === 'Unauthorized' || errors[0]?.message === 'Need to login') {
            const result = await this.updateMercariAccessToken(userId, mcrUserId, mcrUsername, cookie);
            csrfToken = result.csrf;
            accessToken = result.accessToken;
            retryCount++;
            continue;
          }
          if (errors[0]?.message === 'Unable to contact API' || errors[0]?.message === 'Listing is not available in your region') {
            await utils.releaseProxyRack(proxy);
            await utils.waitInMilliSec(1000);
            retryCount++;
            continue;
          }
          if (errors[0]?.message === 'User information not found') {
            const sql_update = 'UPDATE mercari_accounts SET isExpired=1, expiredReason=? WHERE mcrUserId=?';
            pool.query(sql_update, [errors[0]?.message, mcrUserId]);
          }
          utils.writeLog('MR_' + mcrUsername, JSON.stringify(errors[0]) + JSON.stringify({ method: 'getMercariLocalAvailablePartner' }));
          return res.status(400).json({ success: false, message: errors[0].message });
        }

        return res.json({ success: true, data });
      } catch (e) {
        console.log(e.response?.data ?? e, { method: 'getMercariLocalAvailablePartner', mcrUsername });
        if (e.response?.status === 403 || e.response?.status === 406 || e.response?.status === 503 ||
          e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
          if (retryCount >= 5) {
            return res.status(400).json({ success: false, message: e.message });
          }
          if (retryCount % 2 === 1) {
            // Need to try again with another proxy
            await utils.releaseProxyRack(proxy);
          } else {
            await utils.waitInMilliSec(2000);
          }
          retryCount++;
        } else if (e.response?.status === 562 || e.response?.status === 565) {
          if (retryCount >= 5) {
            return res.status(400).json({ success: false, message: Strings.proxyNotFound });
          }
          await utils.releaseProxyRack(proxy);
          retryCount++;
        } else {
          return res.status(400).json({ success: false, message: e.message });
        }
      }
    }
  });
}

exports.getMercariBundleItemsDetails = async (mcrUserId, bundleId, retryCount = 0) => {
  let sql = 'SELECT userId, name AS mcrUsername, cookie, accessToken, csrfToken, deviceInfo, isExpired FROM mercari_accounts WHERE mcrUserId=?';
  const [results] = await promisePool.query(sql, [mcrUserId]);
  if (results.length === 0) {
    throw new Error(Strings.mcrAccountNotFound);
  }
  let { userId, mcrUsername, cookie, accessToken, csrfToken, deviceInfo, isExpired } = results[0];
  if (isExpired) {
    throw new Error(Strings.mcrAccountExpired);
  }
  // let proxy = await utils.getPremiumResidentialProxy(userId, 'US', MARKETS.mercari);
  while (true) {
    try {
      if (retryCount > 5) {
        throw new Error(Strings.unknownError);
      }
      const url = 'https://www.mercari.com/v1/api';
      const headers = {
        'accept': '*/*',
        'accept-encoding': 'gzip, deflate, br',
        'accept-language': 'en-US,en;q=0.9',
        'content-type': 'application/json',
        'user-agent': 'mercari_b/crosslisting',
        'authorization': 'Bearer ' + accessToken,
        'cookie': cookie,
        'x-csrf-token': csrfToken,
        'x-web-device-info': deviceInfo,
        'x-app-version': 1,
        'x-platform': 'web'
      }
      const params = {
        operationName: 'bundleItemsDetailsQuery',
        extensions: {
          persistedQuery: {
            sha256Hash: 'b99c82521064b9bea205a0cf6e95ba313d05d8e44bbce0de2db2fb9ec5f02d22',
            version: 1
          }
        },
        variables: {
          input: {
            bundleItemId: bundleId
          }
        }
      }
      // const resp = await axios.post(url, params, { headers, proxy, maxRedirects: 0 });
      const resp = await axios.post(url, params, { headers, maxRedirects: 0 });
      const { data, errors } = resp.data;
      if (errors) {
        console.error("===== errors in get bundle item:", errors);
        if (errors[0]?.message === 'Unauthorized') {
          const result = await this.updateMercariAccessToken(userId, mcrUserId, mcrUsername, cookie);
          csrfToken = result.csrf;
          accessToken = result.accessToken;
          retryCount++;
          continue;
        }
        if (errors[0]?.message === 'Unable to contact API' || errors[0]?.message === 'Listing is not available in your region') {
          // await utils.releaseProxyRack(proxy)
          await utils.waitInMilliSec(1000);
          retryCount++;
          continue;
        }
        if (errors[0]?.message === 'User information not found' || errors[0]?.message === 'Need to login') {
          const sql_update = 'UPDATE mercari_accounts SET isExpired=1, expiredReason=? WHERE mcrUserId=?';
          pool.query(sql_update, [errors[0]?.message, mcrUserId]);
          sendMercariExpiredFCM(userId);
        }
        throw new Error(errors[0].message);
      }
      const { bundleItemsDetails } = data;
      const itemIds = bundleItemsDetails?.map(p => p.id);
      return itemIds;
    } catch (e) {
      if (e.response?.status === 403 || e.response?.status === 406 || e.response?.status === 503 || e.response?.status === 562 || e.response?.status === 565 ||
        e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
        if (retryCount >= 5) {
          throw e;
        }
        // if (retryCount % 2 === 1) {
        //   // Need to try again with another proxy
        //   await utils.releaseProxyRack(proxy);
        // } else {
        //   await utils.waitInMilliSec(2000);
        // }
        retryCount++;
      } else {
        throw e;
      }
    }
  }
}

exports.getMercariSaledItems = async (mcrUserId, retryCount = 0) => {
  let sql = 'SELECT userId, name AS mcrUsername, csrfToken, deviceInfo, accessToken, isExpired FROM mercari_accounts WHERE mcrUserId=?';
  const [results] = await promisePool.query(sql, [mcrUserId]);
  if (results.length === 0) {
    return [];
  }
  const { userId, accessToken, mcrUsername, csrfToken, deviceInfo, isExpired } = results[0];
  if (isExpired) {
    utils.writeLog('MR_' + mcrUsername, 'Mercari Saled Items: ' + Strings.mcrAccountExpired);
    return [];
  }
  // let proxy = await utils.getPremiumResidentialProxy(userId, 'US', MARKETS.mercari);
  while (true) {
    try {
      const headers = {
        'accept': '*/*',
        'accept-encoding': 'gzip, deflate, br',
        'accept-language': 'en-US,en;q=0.9',
        'authorization': 'Bearer ' + accessToken,
        'content-type': 'application/json',
        'user-agent': 'mercari_b/crosslisting',
        'x-csrf-token': csrfToken,
        'x-web-device-info': deviceInfo,
        'x-app-version': 1,
        'x-platform': 'web'
      }
      const params = {
        operationName: 'userItemsQuery',
        variables: JSON.stringify({
          userItemsInput: {
            "sellerId": _.parseInt(mcrUserId),
            "status": "trading",
            "keyword": "",
            "sortBy": "created",
            "sortType": "desc",
            "page": 1
          }
        }),
        extensions: JSON.stringify({
          persistedQuery: {
            version: 1,
            sha256Hash: "de32fb1b4a2727c67de3f242224d5647a5db015cd5f075fc4aee10d9c43ecce7"
          }
        })
      }
      const url = 'https://www.mercari.com/v1/api';
      // const resp = await axios.get(url, { headers, params, proxy });
      const resp = await axios.get(url, { headers, params });
      const saledItemIdsPromises = _.map(resp.data.data?.userItems?.items, async (item) => {
        if (item.itemType == "bundle") {
          // console.log("============== Found Mercari sold bundle:", {title:item.name, id: item.id});
          const productIds = await this.getMercariBundleItemsDetails(mcrUserId, item.id);
          // console.log("============== Get Mercari sold bundle's items:", productIds);
          utils.writeLog('MR_' + mcrUsername, 'Mercari Saled Bundle: ' + JSON.stringify({ title: item.name, productIds }));
          return productIds;
        } else {
          return item.id;
        }
      });
      let saledItemIds = await Promise.all(saledItemIdsPromises);
      saledItemIds = _.flatten(saledItemIds);
      utils.writeLog('MR_' + mcrUsername, 'Mercari Saled Items: ' + JSON.stringify(saledItemIds));
      return saledItemIds;
    } catch (e) {
      if (e.response?.status === 403 || e.response?.status === 406 || e.response?.status === 503 ||
        e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
        if (retryCount >= 5) {
          console.log(e.response?.data ?? e, { method: 'getMercariSaledItems', mcrUserId })
          utils.writeLog('MR_' + mcrUsername, utils.safeJsonStringify(e.response?.data ?? { message: e.message }) + JSON.stringify({ method: 'getMercariSaledItems' }));
          return [];
        }
        // if (retryCount % 2 === 1) {
        //   // Need to try again with another proxy
        //   await utils.releaseProxyRack(proxy);
        // } else {
        //   await utils.waitInMilliSec(2000);
        // }
        retryCount++;
      } else if (e.response?.status === 562 || e.response?.status === 565) {
        if (retryCount >= 5) {
          console.log(e.response?.data ?? e.message, { method: "getMercariSaledItems", mcrUserId });
          return [];
        }
        // await utils.releaseProxyRack(proxy);
        retryCount++;
      } else if (e.response?.data?.message === 'User information not found') {
        const title = Strings.mcrRelinkAccountRequired;
        const body = Strings.mcrAccountExpired;
        utils.sendFCM(userId, title, body, "mercari_expired", true);
        sql = 'UPDATE mercari_accounts SET isExpired=1 WHERE mcrUserId=?'
        pool.query(sql, [mcrUserId]);
        return [];
      } else {
        console.log(e.response?.data ?? e.message, { method: "getMercariSaledItems", mcrUserId });
        return [];
      }
    }
  }
}

exports.loadMercariNextCustomItemFields = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['mcrUserId', 'variables']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { mcrUserId, variables } = req.body;
  const sql = 'SELECT userId, name AS mcrUsername, csrfToken, deviceInfo, accessToken, cookie, isExpired FROM mercari_accounts WHERE mcrUserId=?';
  pool.query(sql, [mcrUserId], async (err, results) => {
    if (err) throw err;
    if (results.length === 0) {
      console.log(Strings.mcrAccountNotFound, { method: 'loadMercariNextCustomItemFields', mcrUserId });
      return res.status(400).json({ success: false, message: Strings.mcrAccountNotFound });
    }
    let { userId, mcrUsername, csrfToken, deviceInfo, accessToken, cookie, isExpired } = results[0];
    if (isExpired) {
      console.log(Strings.mcrAccountExpired, { method: 'loadMercariNextCustomItemFields', mcrUserId });
      return res.status(400).json({ success: false, message: Strings.isExpired });
    }
    let retryCount = 0;
    // let proxy = await utils.getPremiumResidentialProxy(userId, 'US', MARKETS.mercari);
    while (true) {
      try {
        if (retryCount > 5) {
          return res.status(400).json({ success: false, message: Strings.unknownError });
        }
        const url = 'https://www.mercari.com/v1/api';
        const headers = {
          'accept': '*/*',
          'accept-encoding': 'gzip, deflate, br',
          'accept-language': 'en-US,en;q=0.9',
          'content-type': 'application/json',
          'user-agent': 'mercari_b/crosslisting',
          'x-web-device-info': deviceInfo,
          'authorization': 'Bearer ' + accessToken,
          'x-csrf-token': csrfToken
        }

        const params = {
          operationName: 'loadNextCustomItemFieldsQuery',
          variables,
          extensions: {
            persistedQuery: {
              version: 1,
              "sha256Hash": "7a533c826c31343780b39908ea7dbe148c18ccd41ebe14ab97120adee16641a6"
            }
          }
        }
        // const resp = await axios.post(url, params, { headers, proxy });
        const resp = await axios.post(url, params, { headers });
        const { data, errors } = resp.data;
        if (errors) {
          if (errors[0]?.message === 'Unauthorized') {
            const result = await this.updateMercariAccessToken(userId, mcrUserId, mcrUsername, cookie);
            csrfToken = result.csrf;
            accessToken = result.accessToken;
            retryCount++;
            continue;
          }
          if (errors[0]?.message === 'Unable to contact API' || errors[0]?.message === 'Listing is not available in your region') {
            // await utils.releaseProxyRack(proxy);
            await utils.waitInMilliSec(1000);
            retryCount++;
            continue;
          }
          if (errors[0]?.message === 'User information not found' || errors[0]?.message === 'Need to login') {
            const sql_update = 'UPDATE mercari_accounts SET isExpired=1, expiredReason=? WHERE mcrUserId=?';
            pool.query(sql_update, [errors[0]?.message, mcrUserId]);
            sendMercariExpiredFCM(userId);
          }
          utils.writeLog('MR_' + mcrUsername, JSON.stringify(errors[0]) + JSON.stringify({ method: 'loadMercariNextCustomItemFields' }));
          return res.status(400).json({ success: false, message: errors[0].message });
        }
        return res.json({ success: true, data })
      } catch (e) {
        return res.status(400).json({ success: false, message: e.message });
      }
    }
  });
}

exports.updateMercariAccessToken = async (userId, mcrUserId, mcrUsername, cookie, retryCount = 0) => {
  // let proxy = await utils.getPremiumResidentialProxy(userId, 'US', MARKETS.mercari);
  while (true) {
    try {
      const url = 'https://www.mercari.com/v1/initialize';
      const headers = {
        cookie,
        Referer: 'https://www.mercari.com/',
        'user-agent': 'mercari_b/crosslisting'
      };
      // const resp = await axios.get(url, { headers, proxy });
      const resp = await axios.get(url, { headers });
      const { accessToken, csrf } = resp.data;
      const sql = 'UPDATE mercari_accounts SET accessToken=?, csrfToken=? WHERE mcrUserId=?'
      await promisePool.query(sql, [accessToken, csrf, mcrUserId]);
      return { accessToken, csrf };
    } catch (e) {
      if (e.response?.status === 403 || e.response?.status === 406 || e.response?.status === 503 ||
        e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
        if (retryCount >= 5) {
          utils.writeLog('MR_' + mcrUsername, utils.safeJsonStringify(e.response?.data ?? { message: e.message }) + JSON.stringify({ method: 'updateMercariAccessToken', mcrUserId }));
          var message = e.message;
          if (e.response.data?.errors) {
            console.log(e.response.data, { method: "updateMercariAccessToken", mcrUsername });
            message = e.response.data?.errors[0]?.message;
          }
          throw new Error(message);
        }
        // if (retryCount % 2 === 1) {
        //   // Need to try again with another proxy
        //   await utils.releaseProxyRack(proxy);
        // } else {
        //   await utils.waitInMilliSec(2000);
        // }
        retryCount++;
      } else if (e.response?.status === 562 || e.response?.status === 565) {
        if (retryCount >= 5) {
          throw new Error(Strings.proxyNotFound);
        }
        // await utils.releaseProxyRack(proxy);
        retryCount++;
      } else {
        retryCount++;
        await utils.waitInMilliSec(2000);
        console.log(e, { method: 'updateMercariAccessToken', mcrUsername });
        if (retryCount >= 5) {
          utils.writeLog('MR_' + mcrUsername, utils.safeJsonStringify(e.response?.data ?? { message: e.message }) + JSON.stringify({ method: "updateMercariAccessToken", mcrUserId }));
          throw new Error(e.message);
        }
      }
    }
  }
}
exports.getSoldItem = (inventoryId, area) => {
  return new Promise((res, rej) => {
    let sql = 'SELECT mi.listedId, mi.data, ma.userId, ma.mcrUserId, ma.name AS mcrUsername, ma.csrfToken, ma.deviceInfo, ma.cookie, ma.accessToken FROM mercari_inventory mi ' +
      'LEFT JOIN mercari_accounts ma ON (mi.userId=ma.userId) WHERE mi.inventoryId = ? AND mi.area = ?';
    pool.query(sql, [inventoryId, area], async (err, results) => {
      if (err) throw err;
      if (results.length === 0) return res(null);
      let { data, listedId, mcrUserId } = results[0];
      try {
        const itemDetails = await this.getMercariItemDetails(mcrUserId, listedId);
        return res(itemDetails)
      } catch (e) {
        const objData = data ? JSON.parse(data) : null;
        if (objData === null)
          return res(null);
        else
          return res(objData);
      }
    });
  })
}

exports.getBasicAccessToken = async (retryCount = 0) => {
  let httpsAgent = await utils.getRandomProxyAgent('US');
  while (true) {
    try {
      const url = 'https://www.mercari.com/v1/initialize';
      const headers = {
        'referer': 'https://www.mercari.com/',
        'user-agent': 'mercari_b/crosslisting'
      }
      const resp = await axios.get(url, { httpsAgent, headers });
      const { accessToken } = resp.data;
      return accessToken;
    } catch (e) {
      if (e.response?.status === 403 || e.response?.status === 406 || e.response?.status === 503 ||
        e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
        if (retryCount >= 5) {
          throw e;
        }
        if (retryCount % 2 === 1) {
          httpsAgent = await utils.getRandomProxyAgent('US');
        }
        retryCount++;
      } else {
        throw e;
      }
    }
  }
}

exports.isInvalidListingId = async (itemId, area, accessToken, retryCount = 0) => {
  let httpsAgent = await utils.getRandomProxyAgent(area);
  while (true) {
    try {
      const url = 'https://www.mercari.com/v1/api';
      const headers = {
        'accept': '*/*',
        'accept-encoding': 'gzip, deflate, br',
        'accept-language': 'en-US,en;q=0.9',
        'content-type': 'application/json',
        'user-agent': 'mercari_b/crosslisting',
        'authorization': 'Bearer ' + accessToken,
      }
      const params = {
        operationName: 'productQuery',
        variables: JSON.stringify({
          "id": itemId,
        }),
        extensions: JSON.stringify({
          "persistedQuery": {
            "version": 1,
            "sha256Hash": "411cd03b47eec3bf1900cb65f76f2cbb5a926f95a563eca067014acb573ab211"
          }
        })
      }

      const resp = await axios.get(url, { params, headers, httpsAgent, maxRedirects: 0 });
      const { errors, data } = resp.data;
      const { item } = data;
      if (item && item.numLikes !== null && item.numLikes !== undefined) {
        const numLikes = parseInt(item.numLikes);
        const sql = 'UPDATE mercari_inventory SET likeCount=? WHERE listedId=?'
        pool.query(sql, [numLikes, itemId], (err) => {
          if (err) throw err;
        })
      }
      const isInvalid = errors?.[0]?.message === "Not found" || data?.item?.status === "cancel";
      const status = isInvalid ? (data?.item?.status || errors?.[0]?.message || 'Invalid') : null;
      return { isInvalid, itemId, market: MARKETS.mercari, status }
    } catch (e) {
      if (e.response?.status === 403 || e.response?.status === 406 || e.response?.status === 503 ||
        e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
        if (retryCount >= 5) {
          return { isInvalid: false }
        }
        if (retryCount % 2 === 1) {
          httpsAgent = await utils.getRandomProxyAgent('US');
        }
        retryCount++;
      } else {
        return { isInvalid: false }
      }
    }
  }
}

exports.getOldEnoughMercariItem = async (mcrUserId, mcrUsername, maxAge) => {
  try {
    const relistFile = utils.getMercariRelistFile(mcrUserId);
    const blockedFile = utils.getMercariBlockedFile(mcrUserId);
    const [relistData, blockedData] = await Promise.all([
      utils.readJsonFromFile(relistFile, 'MR_' + mcrUsername, 'getOldEnoughMercariItem'),
      utils.readJsonFromFile(blockedFile, 'MR_' + mcrUsername, 'getOldEnoughMercariItem')
    ])

    if (blockedData && utils.dateDiffInDays(new Date(blockedData.updatedAt), new Date()) >= 2) {
      await utils.writeJsonToFile(blockedFile, { items: [], updatedAt: new Date() }, 'MR_' + mcrUsername, 'getOldEnoughMercariItem');
    }

    if (relistData && (relistData.items?.length > 0 || utils.dateDiffInHours(new Date(relistData.updatedAt), new Date()) < 1)) {
      return relistData.items?.[0];
    }

    let page = 1;
    let availableItems = [];
    while (true) {
      const resp = await this.getMercariItemsInCloset(mcrUserId, page);
      const { items, pagination } = resp;
      let oldItems = items.map(item => {
        if (item.status !== 'on_sale') return null;
        if (blockedData?.items.includes(item.id)) return null;
        let createdAt = item.photos[0]?.imageUrl?.split("?")[1];
        if (!createdAt) {
          createdAt = item.updated;
        }
        if (utils.dateDiffInDays(new Date(createdAt * 1000), new Date()) < maxAge) return null;

        return { id: item.id, title: item.name, picture: item.photos[0].thumbnail, createdAt, price: item.price };
      });
      oldItems = _.compact(oldItems);
      if (oldItems.length === 0) {
        if (pagination.hasNext) {
          page = pagination.currentPage + 1;
          continue;
        }
        break;
      };
      availableItems = _.clone(oldItems);
      break;
    }

    //remove relists blacklist items
    let sql = `SELECT itemId as id  FROM relisting_blacklist WHERE marketUserId=? AND market=?`;
    const [results] = await promisePool.query(sql, [`${mcrUserId}`, MARKETS.mercari]);
    availableItems = _.differenceBy(availableItems, results, 'id');
    if (availableItems.length === 0) {
      utils.writeLog('MR_' + mcrUsername, 'No old item to relist: ' + JSON.stringify({ maxAge }));
    }
    await utils.writeJsonToFile(relistFile, { items: availableItems, updatedAt: new Date() }, 'MR_' + mcrUsername, 'getOldEnoughMercariItem')
    return availableItems[0];
  } catch (e) {
    throw e;
  }
}

exports.runMercariRelist = async (userId, mcrUserId, mcrUsername, maxAge, skipItemsWithLikes) => {
  const relistFile = utils.getMercariRelistFile(mcrUserId);
  let oldItem;
  try {
    oldItem = await this.getOldEnoughMercariItem(mcrUserId, mcrUsername, maxAge);
    if (oldItem?.id) {
      if (await fs.exists(relistFile)) {
        const data = await utils.readJsonFromFile(relistFile, 'MR_' + mcrUsername, 'runMercariRelist')
        if (data && data.items.length > 0) {
          await utils.writeJsonToFile(relistFile, { updatedAt: data.updatedAt, items: data.items.filter(item => item.id !== oldItem.id) })
        }
      }
      const { id: newItemId, title, picture } = await this.relistMercariItem(mcrUserId, oldItem.id, skipItemsWithLikes);
      try {
        await this.delistItemOnMercari(mcrUserId, oldItem.id);
        await this.replaceRelistedIdInOTLSetting(userId, oldItem.id, newItemId);
        return { success: true, data: { oldItemId: oldItem.id, newItemId, title, picture } };
      } catch (e) { }

      try {
        await this.delistItemOnMercari(mcrUserId, newItemId);
        return { success: true };
      } catch (e) {
        console.log("Duplicated Mercari relisting: ", { oldItemId: oldItem.id, newItemId });
        utils.writeLog("MR_" + mcrUsername, "Duplicated relisting: " + JSON.stringify({ oldItemId: oldItem.id, newItemId }));
        const duplicatedIdFile = utils.getMercariDuplicatedIdFile();
        let data = [{ oldId: oldItem.id, newId: newItemId, mcrUserId, duplicatedDate_EST: moment().tz('America/New_York').format('YYYY-MM-DD HH:mm:ss') }];
        if (await fs.exists(duplicatedIdFile)) {
          const oldData = await utils.readJsonFromFile(duplicatedIdFile, 'MR_' + mcrUsername, 'delistItemOnMercari');
          data = [...data, ...oldData];
        }
        await utils.writeJsonToFile(duplicatedIdFile, data, 'MR_' + mcrUsername, 'delistItemOnMercari');
        return { success: true }
      }
    } else {
      return { success: true };
    }
  } catch (e) {
    return { success: false, message: e.message, data: oldItem };
  }
}

exports.relistMercariItem = async (mcrUserId, itemId, skipItemsWithLikes, retryCount = 0) => {
  let itemDetails, photoIds;

  const sql = 'SELECT userId, name AS mcrUsername, csrfToken, deviceInfo, cookie, accessToken, isExpired FROM mercari_accounts WHERE mcrUserId=?'
  const [mcrAccounts] = await promisePool.query(sql, [mcrUserId]);

  if (mcrAccounts.length === 0) {
    throw new Error("Cannot find the linked Mercari account.");
  }

  let { userId, mcrUsername, csrfToken, deviceInfo, cookie, accessToken, isExpired } = mcrAccounts[0];
  if (isExpired) {
    throw new Error(Strings.mcrAccountExpired);
  }

  // get original price from inventory
  let sqlInventory = 'SELECT data FROM mercari_inventory WHERE listedId=?;';
  const [invData] = await promisePool.query(sqlInventory, [itemId]);
  let originPrice = null;
  if(invData.length !== 0){
    originPrice = parseInt(JSON.parse(invData[0].data).prices.listingPrice * 100);
  }

  const downloadDir = 'public/relists/mercari/' + mcrUserId + '/' + itemId;
  await fs.ensureDir(downloadDir);
  // let proxy = await utils.getPremiumResidentialProxy(userId, 'US', MARKETS.mercari);
  const faileAfter = new Promise((res, rej) => setTimeout(() => rej(new Error("Something went wrong. We will try relisting this item again later")), 60000));
  while (true) {
    try {
      if (retryCount > 5) {
        throw new Error("Oops, something went wrong. We will try relisting this item again later");
      }
      if (!itemDetails) {
        itemDetails = await Promise.race([this.getAllMercariItemDetails(mcrUserId, itemId), faileAfter]);
        if(originPrice){
          itemDetails.price = originPrice;
        }
      }
      if (itemDetails.status !== 'on_sale') {
        throw new Error(Strings.notForSale)
      }
      // check the item likes
      if (skipItemsWithLikes && itemDetails.numLikes) {
        throw new Error(Strings.skipRelistingForLikes);
      }
      const headers = {
        'accept': '*/*',
        'accept-encoding': 'gzip, deflate, br',
        'accept-language': 'en-US,en;q=0.9',
        'content-type': 'application/json',
        'cookie': cookie,
        'authorization': 'Bearer ' + accessToken,
        'user-agent': 'mercari_b/crosslisting',
        'x-csrf-token': csrfToken,
        'x-web-device-info': deviceInfo,
        'x-app-version': 1,
        'x-platform': 'web'
      }
      if (!photoIds || photoIds?.length === 0) {
        const photos = itemDetails.photos.map(p => p.imageUrl);
        const fileNames = await Bluebird.map(photos, async photoUrl => {
          try {
            const fileName = _.head(_.split(_.last(_.split(photoUrl, '/')), '?'));
            await utils.downloadFile(photoUrl, downloadDir, fileName);
            return fileName;
          } catch (e) {
            throw e;
          }
        })

        photoIds = await this.uploadMediaOnMercari(userId, mcrUsername, downloadDir, fileNames, csrfToken, deviceInfo, cookie, accessToken);
      }
      const postPayload = {
        name: itemDetails.name,
        description: itemDetails.description
      }
      if (itemDetails.brand) {
        postPayload['brandId'] = itemDetails.brand.id
      }
      if (itemDetails.isAutoPriceDrop) {
        postPayload['isAutoPriceDrop'] = true;
        postPayload['minPriceForAutoPriceDrop'] = itemDetails.minPriceForAutoPriceDrop > itemDetails.price * 0.95 ? Math.floor(itemDetails.price * 0.95) : itemDetails.minPriceForAutoPriceDrop;
      }
      postPayload['localDeliveryPartnerIds'] = itemDetails['localDeliveryPartnerIds'];
      if (postPayload['localDeliveryPartnerIds']?.length > 0) {
        if (postPayload['localDeliveryPartnerIds'][0] === 20000) {
          postPayload['localDeliveryPartnerIds'] = [10000];
        } else if (postPayload['localDeliveryPartnerIds'][0] === 3) {
          postPayload['localDeliveryPartnerIds'] = [4];
        }
      }
      postPayload['localDeliveryPayerId'] = itemDetails['localDeliveryPayerId'];
      if (itemDetails['shippingClasses'].length === 0) {
        postPayload['isShippingSoyo'] = true;
        postPayload['shippingClassIds'] = [0];
      } else {
        const shippingClassId = itemDetails['shippingClasses'][0]?.id;
        const shippingClassName = itemDetails['shippingClasses'][0]?.name;
        const carrierDisplayName = itemDetails['shippingClasses'][0]?.carrierDisplayName;
        const dimensionWidth = itemDetails['shippingPackageDimension']?.width ?? 0;
        const dimensionLength = itemDetails['shippingPackageDimension']?.length ?? 0;
        const dimensionHeight = itemDetails['shippingPackageDimension']?.height ?? 0;
        const variables = {
          input: {
            categoryId: itemDetails['itemCategory'].id,
            packageSize: dimensionWidth * dimensionLength * dimensionHeight,
            packageWeight: itemDetails['shippingClasses']?.[0]?.maxWeight ?? (itemDetails['shippingPackageWeight']?.weight ?? 0),
            dimension: {
              width: dimensionWidth,
              height: dimensionLength,
              length: dimensionHeight,
            },
          }
        }
        const labels = await this.getMercariShippingLabels(mcrUserId, variables);
        const newShippingLabel = labels.find(label => parseFloat(label.name) === parseFloat(shippingClassName) && _.snakeCase(label.carrierDisplayName).includes(_.snakeCase(carrierDisplayName)));

        if (newShippingLabel) {
          postPayload['shippingClassIds'] = [newShippingLabel.id];
          postPayload['suggestedShippingClassIds'] = [newShippingLabel.id];
        } else {
          if (labels.length > 0) {
            // if not found matching shipping select first shipping
            postPayload['shippingClassIds'] = [labels[0].id];
            postPayload['suggestedShippingClassIds'] = [labels[0].id];
          } else {
            postPayload['shippingClassIds'] = itemDetails['shippingClasses'].map(s => s.id);
            postPayload['suggestedShippingClassIds'] = [itemDetails['shippingClasses'][0]?.id];
          }
        }
      }

      postPayload['shippingPayerId'] = itemDetails['shippingPayer'].id;
      postPayload['shippingPackageWeight'] = itemDetails['shippingPackageWeight']?.weight;
      postPayload['shippingWeightUnit'] = itemDetails['shippingPackageWeight']?.unit;

      const { length, width, height, unit } = itemDetails['shippingPackageDimension'];
      if (length || width || height) {
        postPayload['shippingDimensionUnit'] = unit;
        postPayload['shippingPackageLength'] = length;
        postPayload['shippingPackageWidth'] = width;
        postPayload['shippingPackageHeight'] = height;
      }
      if (itemDetails['tags']?.['tags']?.length > 0) {
        postPayload['tags'] = itemDetails['tags']['tags'];
      }
      if (itemDetails['itemSize']) {
        postPayload['sizeId'] = itemDetails['itemSize'].id
      }
      postPayload['metadataValueId'] = itemDetails['metadataValueId'];
      postPayload['conditionId'] = itemDetails['itemCondition'].id;
      if (itemDetails['customItemFieldsMetadata']) {
        postPayload['colorId'] = itemDetails['customItemFieldsMetadata'].colorId;
      }

      postPayload['categoryId'] = itemDetails['itemCategory'].id;
      postPayload['price'] = itemDetails['price'];
      postPayload['zipCode'] = itemDetails['seller'].zipCode;
      if (!postPayload['zipCode']) {
        throw new Error('Invalid zip code detected.');
      }
      postPayload['offerConfig'] = {
        isAutoCounterOffer: false,
        isAutoAcceptOffer: false,
        minPriceForSmartOffer: 0
      }
      if (itemDetails.offerConfig && itemDetails.offerConfig.autoAccept?.minPrice > 0 && itemDetails.offerConfig.autoAccept?.minPrice < itemDetails.price) {
        const minPrice = itemDetails.offerConfig.autoAccept?.minPrice;
        postPayload['offerConfig'] = {
          isAutoCounterOffer: itemDetails['offerConfig'].autoCounter?.userStatus === 1,
          isAutoAcceptOffer: itemDetails['offerConfig'].autoAccept?.userStatus === 1,
          minPriceForSmartOffer: minPrice < itemDetails.price * 0.75 ? Math.floor(itemDetails.price * 0.75) : minPrice
        }
      }
      const sellItem = {
        "price": postPayload.price,
        "categoryId": postPayload.categoryId,
        "conditionId": postPayload.conditionId,
        "zipCode": postPayload.zipCode,
        "shippingPayerId": postPayload.shippingPayerId,
        "shippingClassIds": postPayload.shippingClassIds,
        "localDeliveryPartnerIds": postPayload.localDeliveryPartnerIds,
        "shippingPackageWeight": postPayload.shippingPackageWeight,
        "shippingWeightUnit": postPayload.shippingWeightUnit,
        "shippingDimensionUnit": 'INCH',
      }
      if (postPayload.brandId) {
        sellItem['brandId'] = postPayload.brandId;
      }
      if (postPayload.sizeId) {
        sellItem['sizeId'] = postPayload.sizeId;
      }
      if (postPayload.shippingDimensionUnit) {
        sellItem['shippingDimensionUnit'] = postPayload.shippingDimensionUnit;
      }
      if (postPayload.isAutoPriceDrop) {
        sellItem['isAutoPriceDrop'] = postPayload.isAutoPriceDrop;
      }
      if (postPayload.minPriceForAutoPriceDrop) {
        sellItem['minPriceForAutoPriceDrop'] = postPayload.minPriceForAutoPriceDrop;
      }
      if (postPayload.offerConfig) {
        sellItem['offerConfig'] = postPayload.offerConfig;
      }
      let shippingDeliveryType;
      if (sellItem['localDeliveryPartnerIds']?.length > 0) {
        if (postPayload['shippingClassIds']?.length > 0 && postPayload['shippingClassIds'][0] !== 0) {
          shippingDeliveryType = 'MERCARI_AND_LOCAL'
        } else {
          shippingDeliveryType = 'LOCAL';
        }
      } else {
        if (postPayload['shippingClassIds']?.length > 0 && postPayload['shippingClassIds'][0] !== 0) {
          shippingDeliveryType = 'MERCARI';
        } else {
          shippingDeliveryType = 'SOYO';
        }
      }

      if (shippingDeliveryType) {
        sellItem['shippingDeliveryType'] = shippingDeliveryType;
      }

      // get Mercari sales fee and set it to publish param
      //
      const salesFeeInput = {
        "sellItem": {
          "price": postPayload.price,
          "shippingPayerId": postPayload.shippingPayerId,
          "shippingClassIds": postPayload.shippingClassIds,
        }
      }
      try {
        const salesFeeResp = await this.getMercariSmartSalesFee(salesFeeInput, userId, mcrUserId, mcrUsername, accessToken, csrfToken, deviceInfo, cookie);
        if (!salesFeeResp?.fees) {
          console.log("Could not fetch smart sales fee: ", salesFeeResp, { mcrUsername, salesFeeInput });
          utils.writeLog('MR_' + mcrUsername, 'Error: Could not fetch Smart Sales Fee - ' + JSON.stringify(salesFeeInput));
          throw new Error(Strings.mcrErrSmartSaleFee);
        }
        const salesFee = salesFeeResp.fees[0].calculatedFee;
        postPayload.salesFee = salesFee;
      } catch (e) {
        console.log("Could not fetch smart sales fee: ", e, { mcrUsername, salesFeeInput });
        utils.writeLog('MR_' + mcrUsername, 'Error: Could not fetch Smart Sales Fee - ' + utils.safeJsonStringify(e.response?.data ?? { message: e.message }) + JSON.stringify({ salesFeeInput }));
        throw (new Error(Strings.mcrErrSmartSaleFee));
      }
      //
      //////////////////////////////////////////////////
      
      const params = {
        operationName: 'createListing',
        extensions: {
          persistedQuery: {
            sha256Hash: '265dab5d0d382d3c83dda7d65e9ad111f47c27aa5d92c7d9a4bacd890d5e32c0',
            version: 1
          }
        },
        variables: {
          input: {
            ...postPayload,
            photoIds: photoIds.uploadIds
          }
        }
      }

      // const resp = await axios.post('https://www.mercari.com/v1/api', params, { headers, proxy });
      const resp = await axios.post('https://www.mercari.com/v1/api', params, { headers });
      const { data, errors: createListingErrors } = resp.data;
      if (createListingErrors && createListingErrors.length > 0) {
        if(retryCount >= 5){
          throw new Error(createListingErrors[0].message)  
        } else if (createListingErrors[0].message === 'Listing is not available in your region' || createListingErrors[0].message === 'Unable to contact API') {
          // await utils.releaseProxyRack(proxy);
          retryCount++;
          continue;
        } else if (createListingErrors[0].message === 'Unauthorized') {
          const result = await this.updateMercariAccessToken(userId, mcrUserId, mcrUsername, cookie);
          csrfToken = result.csrf;
          accessToken = result.accessToken;
          retryCount++;
          continue;
        } else if (createListingErrors[0]?.message === 'User information not found' || createListingErrors[0].message === 'Need to login') {
          const sql_update = 'UPDATE mercari_accounts SET isExpired=1, expiredReason=? WHERE mcrUserId=?';
          pool.query(sql_update, [createListingErrors[0]?.message, mcrUserId]);
          sendMercariExpiredFCM(userId);
        }
        throw new Error(createListingErrors[0].message)
      }
      const newId = data.createListing.id;
      return { id: newId, title: postPayload['name'], picture: 'https://u-mercari-images.mercdn.net/photos/' + newId + '_1.jpg' };
    } catch (e) {
      throw e;
    } finally {
      fs.rm(downloadDir, { recursive: true, force: true });
    }
  }
}

exports.updateMercariCategories = async () => {
  const mercariJSON = await fs.readJSON('mercari_apis/mercari-categories.json');
  const departments = mercariJSON.filter(i => i.parentId === null);
  const vectorPromises = [];
  departments.forEach(department => {
    const categories = mercariJSON.filter(i => i.parentId === department.id);
    categories.forEach(category => {
      const subCategories = mercariJSON.filter(i => i.parentId === category.id);
      if (subCategories?.length > 0) {
        subCategories.forEach(subCate => {
          vectorPromises.push(new Promise(async (res) => {
            const hierarchy = `${department.name} > ${category.name} > ${subCate.name}`;
            
          }));
        })
      } else {
        vectorPromises.push(new Promise(async (res) => {
          const hierarchy = `${department.name} > ${category.name} > Other`;
          
        }))
      }
    })
  })

  const data = await Bluebird.map(vectorPromises, async promise => {
    return await promise;
  }, { concurrency: 20 })
  await fs.writeJSON('mercari_apis/mercari-embeddings.json', data);
  console.log("Done");
}

exports.runMercariOTL = async (userId, mcrUserId, mcrUsername, discountPercentage, maxDiscountAllowedPercentage, minLikersForOffer) => {
  try {
    let sql = 'SELECT userId, name AS mcrUsername, deviceInfo, accessToken, cookie, csrfToken, isExpired FROM mercari_accounts WHERE mcrUserId=?';
    const [results] = await promisePool.query(sql, [mcrUserId]);
    if (results.length === 0) {
      throw new Error(Strings.mcrAccountNotFound);
    }
    const { mcrUsername, deviceInfo, cookie, accessToken, csrfToken, isExpired } = results[0];
    if (isExpired) {
      throw new Error(Strings.mcrAccountExpired);
    }

    const [offerableItems, individuals] = await Promise.all([
      this.getOfferableMercariItems(userId, mcrUserId, 1),
      this.getMercariIndividualOTL(userId, mcrUserId, false),
    ]);

    // get individual settings
    const individualSettings = individuals?.filter(i => i.offerSetting?.sendOTL != false) ?? [];
    // get OTL blacklist
    const blacklist = individuals?.filter(i => i.offerSetting?.sendOTL == false)?.map(b => b.item?.id) ?? [];

    let offeredItemCount = 0;
    for (const offerableItem of offerableItems) {
      // get individual setting
      const individualSetting = individualSettings.find(i => offerableItem.id == i.item?.id);

      // check individual filter
      let applyingMinLikers = minLikersForOffer;
      const offerFilters = individualSetting?.offerSetting?.offerFilters;
      if (offerFilters) {
        if (individualSetting?.offerSetting?.likes) {
          applyingMinLikers = individualSetting?.offerSetting?.likes ?? minLikersForOffer;
        }
        if (individualSetting?.offerSetting?.days) {
          const dateFilter = individualSetting?.offerSetting?.days;
          let createdAt = offerableItem.photos[0]?.imageUrl?.split("?")[1];
          if (!createdAt) {
            createdAt = item.updated;
          }
          // skip OTL if item is not meet individual date filter
          if (utils.dateDiffInDays(new Date(createdAt * 1000), new Date()) < dateFilter) {
            continue;
          }
        }
      }

      const promotedOption = await this.getMercariPromotedOption(offerableItem.id, userId, mcrUserId, mcrUsername, csrfToken, deviceInfo, cookie, accessToken);
      const lastOfferToLikers = promotedOption?.lastOfferToLikers;
      const itemLikersCount = promotedOption?.itemLikers?.users?.length;
      // console.log("-----00000:", {itemLikersCount, expireAt: lastOfferToLikers.expireAt * 1000, now: Date.now()})
      if (!itemLikersCount || (lastOfferToLikers && (lastOfferToLikers.expireAt * 1000 > Date.now()))) {
        continue;
      }
      const isItemOfferToLikable = await this.getMercariItemOfferToLikable(offerableItem.id, userId, mcrUserId, mcrUsername, csrfToken, deviceInfo, cookie, accessToken);
      const isItemInActiveOffer = await this.checkItemInActiveOffer(offerableItem.id, userId, mcrUserId, mcrUsername, csrfToken, deviceInfo, cookie, accessToken);
      // console.log("-----11111:", {isItemOfferToLikable})
      if (!isItemOfferToLikable || !!isItemInActiveOffer){
        continue;
      }
      
      // get Mercari Offer info
      const offerToLikerBounds = await this.getMercariOfferToLikerInit(offerableItem.id, userId, mcrUserId, mcrUsername, csrfToken, deviceInfo, cookie, accessToken);
      // console.log("-----22222:", {offerToLikerBounds, applyingMinLikers})
      // skip OTL in these cases
      if (!offerToLikerBounds
        || blacklist.includes(offerableItem.id)
        || (offerableItem.numLikes < applyingMinLikers)) {
        continue;
      }

      // set individual setting if exists or use global settting if not exists
      const applyingDiscountPercentage = individualSetting?.offerSetting?.discountPercentage ?? discountPercentage;
      const applyingMaxDiscountAllowedPercentage = individualSetting?.offerSetting?.maxDiscountAllowedPercentage ?? maxDiscountAllowedPercentage;

      const { lowerLimitCents, higherLimitCents, suggestedPriceCents } = offerToLikerBounds;
      const lastOfferedPrice = Math.floor(higherLimitCents / 9 * 10); // higherLimit is 90% of last offered price
      let newOfferPrice;
      if (applyingDiscountPercentage == 10) {
        newOfferPrice = higherLimitCents;
      } else {
        newOfferPrice = Math.floor(lastOfferedPrice * (100 - applyingDiscountPercentage) / 100);
      }
      const minimumOfferPrice = Math.floor(offerableItem.price * (100 - applyingMaxDiscountAllowedPercentage) / 100);
      // console.log("-----33333:", {newOfferPrice, lowerLimitCents, minimumOfferPrice})
      if ((newOfferPrice >= minimumOfferPrice) && (newOfferPrice >= lowerLimitCents)) {
        try {
          const numOffersForLikersCreated = await this.createOfferToItem(offerableItem.id, newOfferPrice, userId, mcrUserId, mcrUsername, csrfToken, deviceInfo, cookie, accessToken);

          // update offers count in mercari_daily_stats
          const todayDate = moment().tz('America/New_York').format('YYYY-MM-DD');
          const todayStats = await utils.getMercariDailyStats(mcrUserId, todayDate);
          if (todayStats == null) {
            sql = `INSERT INTO mercari_daily_stats (userId, mcrUserId, offers) VALUES (${userId}, ${mcrUserId}, ${numOffersForLikersCreated});`;
          } else {
            sql = `UPDATE mercari_daily_stats SET offers=offers+${numOffersForLikersCreated} WHERE mcrUserId=${mcrUserId} AND DATE(CONVERT_TZ(createdAt, 'UTC', 'America/New_York'))="${todayDate}";`;
          }
          // insert into mercari_otl_logs table
          sql += `INSERT INTO mercari_otl_logs (userId, mcrUserId, listingId, title, img, numOfLikers, listingPrice, offerPrice, discountPercentage) VALUES ` +
            `(?, ?, ?, ?, ?, ?, ?, ?, ?);`
          await promisePool.query(sql, [userId, mcrUserId, offerableItem.id, offerableItem.name, offerableItem.photos[0]?.thumbnail, numOffersForLikersCreated, offerableItem.price / 100, newOfferPrice / 100, discountPercentage]);

          offeredItemCount = offeredItemCount + 1;
          // console.log("==========Sent Mercari offer:", {mcrUserId, item: offerableItem.name, itemId:offerableItem.id, numOfLikers: numOffersForLikersCreated});
          utils.writeLog('MR_' + mcrUsername, `Sent offer to ${numOffersForLikersCreated} likers:` + JSON.stringify({ item: offerableItem.name, itemId: offerableItem.id, newOfferPrice }));
          await utils.waitInMilliSec(30 * 1000); // wait 30 second for the next offer to avoid detecting as a bot
        } catch (e) {
          if (!e.message.includes("Offer to likers is not available.")) {
            console.log("===== Failed to create Mercari offer:", { mcrUserId, item: offerableItem.name, itemId: offerableItem.id, likers: offerableItem.numLikes, applyingMinLikers, error_message: e.message });
          }
          utils.writeLog('MR_' + mcrUsername, "Failed to send offer to Likers. " + e.message + JSON.stringify({ method: 'runMercariOTL', item: offerableItem.name, itemId: offerableItem.id }));
        }
      }
    }
    // return
    return { success: true, offeredItemCount };
  } catch (e) {
    if (!e.message.includes("Offer to likers is not available.")) {
      console.error("===== Error in runMercariOTL:", { mcrUserId, error_message: e.message });
    }
    utils.writeLog('MR_' + mcrUsername, "Failed in mercari OTL:" + e.message + JSON.stringify({ method: 'runMercariOTL' }));
    return { success: false, message: e.message };
  }
}

exports.getOfferableMercariItems = async (userId, mcrUserId, minLikers = 1) => {
  try {
    // const [activeOffers, likedItems] = await Promise.all([
    //   this.getMercariActiveOffersToLikers(mcrUserId),
    //   this.getMercariLikedItems(mcrUserId, minLikers),
    // ]);
    // const activeOfferItemIds = activeOffers?.map(a => a.itemId);
    // const activeOfferItemsSet = new Set(activeOfferItemIds);
    // const offerableItems = likedItems?.filter(item => !activeOfferItemsSet?.has(item.id));
    // return offerableItems;

    const [likedItems] = await Promise.all([
      this.getMercariLikedItems(mcrUserId, minLikers),
    ]);

    return likedItems;
  } catch (e) {
    throw e;
  }
}

exports.getMercariActiveOffersToLikers = async (mcrUserId) => {
  const sql = 'SELECT userId, name AS mcrUsername, deviceInfo, accessToken, cookie, csrfToken, isExpired FROM mercari_accounts WHERE mcrUserId=?';
  const [results] = await promisePool.query(sql, [mcrUserId]);
  if (results.length === 0) {
    throw new Error(Strings.mcrAccountNotFound);
  }
  let { userId, mcrUsername, deviceInfo, cookie, accessToken, csrfToken, isExpired } = results[0];
  if (isExpired) {
    throw new Error(Strings.mcrAccountExpired);
  }
  let retryCount = 0;
  // let proxy = await utils.getPremiumResidentialProxy(userId, 'US', MARKETS.mercari)
  while (true) {
    try {
      if (retryCount > 5) {
        throw new Error(Strings.unknownError);
      }
      const headers = {
        'accept': '*/*',
        'accept-encoding': 'gzip, deflate, br',
        'accept-language': 'en-US,en;q=0.9',
        'content-type': 'application/json',
        'user-agent': 'mercari_b/crosslisting',
        'x-platform': 'web',
        'x-app-version': 1,
        'x-web-device-info': deviceInfo,
        'x-csrf-token': csrfToken,
        'authorization': 'Bearer ' + accessToken
      }

      const params = {
        operationName: 'activeOfferToLikers',
        variables: {},
        extensions: {
          persistedQuery: {
            version: 1,
            sha256Hash: "f0bae9f96665b04548befa0413ec3ce3614ef0bd393718b529b28b0158a51690"
          }
        }
      }

      const url = 'https://www.mercari.com/v1/api';

      // const resp = await axios.post(url, params, { headers, proxy, maxRedirects: 0 });
      const resp = await axios.post(url, params, { headers, maxRedirects: 0 });
      const { errors } = resp.data;
      if (errors?.length > 0) {
        if (retryCount >= 5) {
          throw new Error(errors[0].message);
        }
        if (errors[0].message === 'Unauthorized') {
          const result = await this.updateMercariAccessToken(userId, mcrUserId, mcrUsername, cookie);
          csrfToken = result.csrf;
          accessToken = result.accessToken;
          retryCount++;
          continue;
          // throw new Error('Please re-link your Mercari account.');
        }
        if (errors[0]?.message === 'Unable to contact API' || errors[0]?.message === 'Listing is not available in your region') {
          // await utils.releaseProxyRack(proxy);
          await utils.waitInMilliSec(1000);
          retryCount++;
          continue;
        }
        if (errors[0]?.message === 'User information not found' || errors[0].message === 'Need to login') {
          const sql_update = 'UPDATE mercari_accounts SET isExpired=1, expiredReason=? WHERE mcrUserId=?';
          pool.query(sql_update, [errors[0]?.message, mcrUserId]);
          sendMercariExpiredFCM(userId);
        }
        throw new Error(errors[0].message);
      }
      return resp.data.data?.activeOfferToLikers?.offersList;
    } catch (e) {
      if (e.response?.status === 403 || e.response?.status === 406 || e.response?.status === 503 ||
        e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
        if (retryCount >= 5) {
          let message = e.message;
          if (e.response.data?.errors) {
            console.log(e.response.data, { method: "getMercariActiveOffersToLikers", mcrUserId });
            message = e.response.data?.errors[0]?.message;
          }
          throw new Error(message);
        }
        // if (retryCount % 2 === 1) {
        //   // Need to try again with another proxy
        //   await utils.releaseProxyRack(proxy);
        // } else {
        //   await utils.waitInMilliSec(2000);
        // }
        retryCount++;
      } else if (e.response?.status === 562 || e.response?.status === 565) {
        if (retryCount >= 5) {
          throw new Error(Strings.proxyNotFound);
        }
        // await utils.releaseProxyRack(proxy);
        retryCount++;
      } else {
        throw new Error(e.message);
      }
    }
  }
}

// timestamp is in seconds (typical UNIX timestamp)
function isThreeDaysPassed_seconds(timestampSec) {
  const nowSec = Math.floor(Date.now() / 1000);
  const THREE_DAYS_SEC = 3 * 24 * 60 * 60; // 259200 sec
  return nowSec > (timestampSec + THREE_DAYS_SEC);
}

exports.getMercariLikedItems = async (mcrUserId, minLikers) => {
  const pageSize = 300;
  const itemCountLimit = 2000;
  let page = 1;
  let results = [];

  while (true) {
    try {
      const { items, pagination } = await this.getMercariItemsInCloset(mcrUserId, page, "num_likes", "desc", "", pageSize);
      const likedItems = items.filter(item => parseInt(item.numLikes) >= parseInt(minLikers));
      const filteredItems = likedItems.filter(item => {
        // "latestPromote": {
        //     "kind": "offer_to_likers",
        //     "timestamp": 1752067176,
        //     "__typename": "ItemLatestPromote"
        // },
        let offerable = true;
        if (item.latestPromote && item.latestPromote?.kind == "offer_to_likers") {
          offerable = isThreeDaysPassed_seconds(item.latestPromote?.timestamp);
        }
        return JSON.parse(item.isPromotable) && offerable;
      });
      results = [...results, ...filteredItems];
      page = pagination.currentPage + 1;

      if (!pagination.hasNext || likedItems.length == 0 || results.length > itemCountLimit) {
        return results;
      }
    } catch (e) {
      throw new Error(e.message);
    }
  }
}

exports.getMercariPromotedOption = async (itemId, userId, mcrUserId, mcrUsername, csrfToken, deviceInfo, cookie, accessToken) => {
  let retryCount = 0;
  // let proxy = await utils.getPremiumResidentialProxy(userId, 'US', MARKETS.mercari)
  while (true) {
    try {
      if (retryCount > 5) {
        throw new Error(Strings.unknownError);
      }
      const headers = {
        'accept': '*/*',
        'accept-encoding': 'gzip, deflate, br',
        'accept-language': 'en-US,en;q=0.9',
        'content-type': 'application/json',
        'user-agent': 'mercari_b/crosslisting',
        'x-platform': 'web',
        'x-app-version': 1,
        'x-web-device-info': deviceInfo,
        'x-csrf-token': csrfToken,
        'authorization': 'Bearer ' + accessToken
      }

      const params = {
        operationName: 'promoteOptionsQuery',
        variables: {
          itemId,
          likersLimit: 11
        },
        extensions: {
          persistedQuery: {
            version: 1,
            sha256Hash: "7a039f53f7fe47ba6415c204233d63f6ccbcb5de04d548c1d8f224803a5afc70"
          }
        }
      }

      const url = 'https://www.mercari.com/v1/api';

      // const resp = await axios.post(url, params, { headers, proxy, maxRedirects: 0 });
      const resp = await axios.post(url, params, { headers, maxRedirects: 0 });

      // Sample response ///////////////////
      //
      // {
      //     "data": {
      //         "lastOfferToLikers": {
      //             "uuid": "AVW5AwywMi5vGb6UA86Jkc",
      //             "buyerId": 454759286,
      //             "sellerId": 338271831,
      //             "itemId": "m65837599940",
      //             "price": 10252,
      //             "created": 1755107940,
      //             "updated": 1755107940,
      //             "expireAt": 1755194340,
      //             "__typename": "OfferDetails"
      //         },
      //         "itemLikers": {
      //             "users": [
      //                 {
      //                     "id": 870336063,
      //                     "name": "YayaC",
      //                     "photo": "https://u-mercari-images.mercdn.net/members/870336063.jpg?1599152330",
      //                     "__typename": "UserLiker"
      //                 },
      //                 {
      //                     "id": 387463579,
      //                     "name": "Jose",
      //                     "photo": "https://u-web-assets.mercdn.net/assets/common/member_photo_noimage.png",
      //                     "__typename": "UserLiker"
      //                 },
      //             ],
      //             "__typename": "ItemLikersResponse"
      //         },
      //         "mostRecentPriceDrop": {
      //             "promotedAt": 1753841721.332,
      //             "promoteType": "seventy_two_hour",
      //             "__typename": "ItemPromotion"
      //         }
      //     }
      // }
      //
      ////////////////////////////////////////////////////////////////////////

      const { errors } = resp.data;
      if (errors?.length > 0) {
        if (retryCount >= 5) {
          throw new Error(errors[0].message);
        }
        if (errors[0].message === 'Unauthorized') {
          const result = await this.updateMercariAccessToken(userId, mcrUserId, mcrUsername, cookie);
          csrfToken = result.csrf;
          accessToken = result.accessToken;
          retryCount++;
          continue;
          // throw new Error('Please re-link your Mercari account.');
        }
        if (errors[0]?.message === 'Unable to contact API' || errors[0]?.message === 'Listing is not available in your region') {
          // await utils.releaseProxyRack(proxy);
          await utils.waitInMilliSec(1000);
          retryCount++;
          continue;
        }
        if (errors[0]?.message === 'User information not found' || errors[0].message === 'Need to login') {
          const sql_update = 'UPDATE mercari_accounts SET isExpired=1, expiredReason=? WHERE mcrUserId=?';
          pool.query(sql_update, [errors[0]?.message, mcrUserId]);
        }
        if (errors[0].message.includes("You can make an offer again in") || errors[0].message.includes("(once every 3 days)") ){
          return false;
        }
        console.log("===== Mercari Checking Offerable error:", {mcrUserId, itemId, error: JSON.stringify(errors)});
        return false;
      }
      return resp.data.data;
    } catch (e) {
      if (e.response?.status === 403 || e.response?.status === 406 || e.response?.status === 503 ||
        e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
        if (retryCount >= 5) {
          let message = e.message;
          if (e.response.data?.errors) {
            console.log(e.response.data, { method: "getMercariPromotedOption", mcrUserId });
            message = e.response.data?.errors[0]?.message;
          }
          throw new Error(message);
        }
        // if (retryCount % 2 === 1) {
        //   // Need to try again with another proxy
        //   await utils.releaseProxyRack(proxy);
        // } else {
        //   await utils.waitInMilliSec(2000);
        // }
        retryCount++;
      } else if (e.response?.status === 562 || e.response?.status === 565) {
        if (retryCount >= 5) {
          throw new Error(Strings.proxyNotFound);
        }
        // await utils.releaseProxyRack(proxy);
        retryCount++;
      } else {
        console.log("===== Exception in getMercariPromotedOption:", { mcrUserId, error_message: e.message });
        throw new Error(e.message);
      }
    }
  }
}

exports.checkItemInActiveOffer = async (itemId, userId, mcrUserId, mcrUsername, csrfToken, deviceInfo, cookie, accessToken) => {
  let retryCount = 0;
  // let proxy = await utils.getPremiumResidentialProxy(userId, 'US', MARKETS.mercari)
  while (true) {
    try {
      if (retryCount > 5) {
        throw new Error(Strings.unknownError);
      }
      const headers = {
        'accept': '*/*',
        'accept-encoding': 'gzip, deflate, br',
        'accept-language': 'en-US,en;q=0.9',
        'content-type': 'application/json',
        'user-agent': 'mercari_b/crosslisting',
        'x-platform': 'web',
        'x-app-version': 1,
        'x-web-device-info': deviceInfo,
        'x-csrf-token': csrfToken,
        'authorization': 'Bearer ' + accessToken
      }

       const params = {
        operationName: 'isItemInActiveOffer',
        variables: {
          input: {
            itemId
          }
        },
        extensions: {
          persistedQuery: {
            version: 1,
            sha256Hash: "1c02917431fe827a61d94aa371861d6e15ab1ed33e45d94c45adc9900b61b0b4"
          }
        }
      }

      const url = 'https://www.mercari.com/v1/api';

      // const resp = await axios.post(url, params, { headers, proxy, maxRedirects: 0 });
      const resp = await axios.post(url, params, { headers, maxRedirects: 0 });
      
      ///////////////////////////////////
      // response data
      // {
      //   "data": {
      //     "isItemInActiveOffer": {
      //       "hasActiveOffer": false,
      //       "__typename": "IsItemInActiveOfferResponse"
      //     }
      //   }
      // }
      ///////////////////////////////////////

      const { errors, data } = resp.data;
      if (errors?.length > 0) {
        if (retryCount >= 5) {
          throw new Error(errors[0].message);
        }
        if (errors[0].message === 'Unauthorized') {
          const result = await this.updateMercariAccessToken(userId, mcrUserId, mcrUsername, cookie);
          csrfToken = result.csrf;
          accessToken = result.accessToken;
          retryCount++;
          continue;
          // throw new Error('Please re-link your Mercari account.');
        }
        if (errors[0]?.message === 'Unable to contact API' || errors[0]?.message === 'Listing is not available in your region') {
          // await utils.releaseProxyRack(proxy);
          await utils.waitInMilliSec(1000);
          retryCount++;
          continue;
        }
        if (errors[0]?.message === 'User information not found' || errors[0].message === 'Need to login') {
          const sql_update = 'UPDATE mercari_accounts SET isExpired=1, expiredReason=? WHERE mcrUserId=?';
          pool.query(sql_update, [errors[0]?.message, mcrUserId]);
        }
        if (errors[0].message.includes("You can make an offer again in") || errors[0].message.includes("(once every 3 days)") ){
          return false;
        }
        console.log("===== checkItemInActiveOffer error:", {mcrUserId, itemId, error: JSON.stringify(errors)});
        return false;
      }
      return data?.isItemInActiveOffer?.hasActiveOffer;
    } catch (e) {
      if (e.response?.status === 403 || e.response?.status === 406 || e.response?.status === 503 ||
        e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
        if (retryCount >= 5) {
          let message = e.message;
          if (e.response.data?.errors) {
            console.log(e.response.data, { method: "checkItemInActiveOffer", mcrUserId });
            message = e.response.data?.errors[0]?.message;
          }
          throw new Error(message);
        }
        // if (retryCount % 2 === 1) {
        //   // Need to try again with another proxy
        //   await utils.releaseProxyRack(proxy);
        // } else {
        //   await utils.waitInMilliSec(2000);
        // }
        retryCount++;
      } else if (e.response?.status === 562 || e.response?.status === 565) {
        if (retryCount >= 5) {
          throw new Error(Strings.proxyNotFound);
        }
        // await utils.releaseProxyRack(proxy);
        retryCount++;
      } else {
        console.log("===== Exception in checkItemInActiveOffer:", { mcrUserId, error_message: e.message });
        throw new Error(e.message);
      }
    }
  }
}

exports.getMercariItemOfferToLikable = async (itemId, userId, mcrUserId, mcrUsername, csrfToken, deviceInfo, cookie, accessToken) => {
  let retryCount = 0;
  // let proxy = await utils.getPremiumResidentialProxy(userId, 'US', MARKETS.mercari)
  while (true) {
    try {
      if (retryCount > 5) {
        throw new Error(Strings.unknownError);
      }
      const headers = {
        'accept': '*/*',
        'accept-encoding': 'gzip, deflate, br',
        'accept-language': 'en-US,en;q=0.9',
        'content-type': 'application/json',
        'user-agent': 'mercari_b/crosslisting',
        'x-platform': 'web',
        'x-app-version': 1,
        'x-web-device-info': deviceInfo,
        'x-csrf-token': csrfToken,
        'authorization': 'Bearer ' + accessToken
      }

      const params = {
        operationName: 'offerToLikerable',
        variables: {
          itemId
        },
        extensions: {
          persistedQuery: {
            version: 1,
            sha256Hash: "37bcc049bd1bf9241387cf44f4a2742a653f2e3dca8150c26d00aa27e30cc825"
          }
        }
      }

      const url = 'https://www.mercari.com/v1/api';

      // const resp = await axios.post(url, params, { headers, proxy, maxRedirects: 0 });
      const resp = await axios.post(url, params, { headers, maxRedirects: 0 });
      const { errors } = resp.data;
      if (errors?.length > 0) {
        if (retryCount >= 5) {
          throw new Error(errors[0].message);
        }
        if (errors[0].message === 'Unauthorized') {
          const result = await this.updateMercariAccessToken(userId, mcrUserId, mcrUsername, cookie);
          csrfToken = result.csrf;
          accessToken = result.accessToken;
          retryCount++;
          continue;
          // throw new Error('Please re-link your Mercari account.');
        }
        if (errors[0]?.message === 'Unable to contact API' || errors[0]?.message === 'Listing is not available in your region') {
          // await utils.releaseProxyRack(proxy);
          await utils.waitInMilliSec(1000);
          retryCount++;
          continue;
        }
        if (errors[0]?.message === 'User information not found' || errors[0].message === 'Need to login') {
          const sql_update = 'UPDATE mercari_accounts SET isExpired=1, expiredReason=? WHERE mcrUserId=?';
          pool.query(sql_update, [errors[0]?.message, mcrUserId]);
        }
        if (errors[0].message.includes("You can make an offer again in") || errors[0].message.includes("(once every 3 days)") ){
          return false;
        }
        console.log("===== Mercari Checking Offerable error:", {mcrUserId, itemId, error: JSON.stringify(errors)});
        return false;
      }
      return resp.data.data?.offer?.offerToLikerable;
    } catch (e) {
      if (e.response?.status === 403 || e.response?.status === 406 || e.response?.status === 503 ||
        e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
        if (retryCount >= 5) {
          let message = e.message;
          if (e.response.data?.errors) {
            console.log(e.response.data, { method: "getMercariItemOfferToLikable", mcrUserId });
            message = e.response.data?.errors[0]?.message;
          }
          throw new Error(message);
        }
        // if (retryCount % 2 === 1) {
        //   // Need to try again with another proxy
        //   await utils.releaseProxyRack(proxy);
        // } else {
        //   await utils.waitInMilliSec(2000);
        // }
        retryCount++;
      } else if (e.response?.status === 562 || e.response?.status === 565) {
        if (retryCount >= 5) {
          throw new Error(Strings.proxyNotFound);
        }
        // await utils.releaseProxyRack(proxy);
        retryCount++;
      } else {
        console.log("===== Exception in getMercariItemOfferToLikable:", { mcrUserId, error_message: e.message });
        throw new Error(e.message);
      }
    }
  }
}

exports.getMercariOfferToLikerInit = async (itemId, userId, mcrUserId, mcrUsername, csrfToken, deviceInfo, cookie, accessToken) => {
  let retryCount = 0;
  // let proxy = await utils.getPremiumResidentialProxy(userId, 'US', MARKETS.mercari)
  while (true) {
    try {
      if (retryCount > 5) {
        throw new Error(Strings.unknownError);
      }
      const headers = {
        'accept': '*/*',
        'accept-encoding': 'gzip, deflate, br',
        'accept-language': 'en-US,en;q=0.9',
        'content-type': 'application/json',
        'user-agent': 'mercari_b/crosslisting',
        'x-platform': 'web',
        'x-app-version': 1,
        'x-web-device-info': deviceInfo,
        'x-csrf-token': csrfToken,
        'authorization': 'Bearer ' + accessToken
      }

      const params = {
        operationName: 'offerToLikerInit',
        variables: {
          itemId
        },
        extensions: {
          persistedQuery: {
            version: 1,
            sha256Hash: "babbde0d58f82b3803f24247c0e9f007688c75e3c3b9cbef96a7b33f055cc64a"
          }
        }
      }

      const url = 'https://www.mercari.com/v1/api';

      // const resp = await axios.post(url, params, { headers, proxy, maxRedirects: 0 });
      const resp = await axios.post(url, params, { headers, maxRedirects: 0 });
      const { errors } = resp.data;
      if (errors?.length > 0) {
        if (retryCount >= 5) {
          throw new Error(errors[0].message);
        }
        if (errors[0].message === 'Unauthorized') {
          const result = await this.updateMercariAccessToken(userId, mcrUserId, mcrUsername, cookie);
          csrfToken = result.csrf;
          accessToken = result.accessToken;
          retryCount++;
          continue;
          // throw new Error('Please re-link your Mercari account.');
        }
        if (errors[0]?.message === 'Unable to contact API' || errors[0]?.message === 'Listing is not available in your region') {
          // await utils.releaseProxyRack(proxy);
          await utils.waitInMilliSec(1000);
          retryCount++;
          continue;
        }
        if (errors[0]?.message === 'User information not found' || errors[0].message === 'Need to login') {
          const sql_update = 'UPDATE mercari_accounts SET isExpired=1, expiredReason=? WHERE mcrUserId=?';
          pool.query(sql_update, [errors[0]?.message, mcrUserId]);
          sendMercariExpiredFCM(userId);
        }
        console.log("====== error in MercariOfferToLikerInit:", errors[0]?.message);
        throw new Error(errors[0]?.message);
      }
      const offerToLikerBounds = resp.data.data?.offerToLikerBounds;
      return offerToLikerBounds;
    } catch (e) {
      if (e.response?.status === 403 || e.response?.status === 406 || e.response?.status === 503 ||
        e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
        if (retryCount >= 5) {
          let message = e.message;
          if (e.response.data?.errors) {
            console.log(e.response.data, { method: "getMercariOfferToLikerInit", mcrUserId });
            message = e.response.data?.errors[0]?.message;
          }
          throw new Error(message);
        }
        // if (retryCount % 2 === 1) {
        //   // Need to try again with another proxy
        //   await utils.releaseProxyRack(proxy);
        // } else {
        //   await utils.waitInMilliSec(2000);
        // }
        retryCount++;
      } else if (e.response?.status === 562 || e.response?.status === 565) {
        if (retryCount >= 5) {
          throw new Error(Strings.proxyNotFound);
        }
        // await utils.releaseProxyRack(proxy);
        retryCount++;
      } else {
        console.log("===== Exception in getMercariOfferToLikerInit:", { mcrUserId, error_message: e.message });
        throw new Error(e.message);
      }
    }
  }
}

exports.createOfferToItem = async (itemId, offerPrice, userId, mcrUserId, mcrUsername, csrfToken, deviceInfo, cookie, accessToken) => {
  let retryCount = 0;
  // let proxy = await utils.getPremiumResidentialProxy(userId, 'US', MARKETS.mercari)
  while (true) {
    try {
      if (retryCount > 5) {
        throw new Error(Strings.unknownError);
      }
      const headers = {
        'accept': '*/*',
        'accept-encoding': 'gzip, deflate, br',
        'accept-language': 'en-US,en;q=0.9',
        'content-type': 'application/json',
        'user-agent': 'mercari_b/crosslisting',
        'x-platform': 'web',
        'x-app-version': 1,
        'x-web-device-info': deviceInfo,
        'x-csrf-token': csrfToken,
        'authorization': 'Bearer ' + accessToken
      }

      const params = {
        operationName: 'createOfferToLikers',
        variables: {
          input: {
            itemId: itemId,
            offerPrice: offerPrice
          }
        },
        extensions: {
          persistedQuery: {
            version: 1,
            sha256Hash: "00c320abe9a24e864ad765b06b0276517b423e12f66203a27ffd9edd95ff36e6"
          }
        }
      }

      const url = 'https://www.mercari.com/v1/api';

      // const resp = await axios.post(url, params, { headers, proxy, maxRedirects: 0 });
      const resp = await axios.post(url, params, { headers, maxRedirects: 0 });
      const { errors } = resp.data;
      if (errors?.length > 0) {
        if (retryCount >= 5) {
          throw new Error(errors[0].message);
        }
        if (errors[0].message === 'Unauthorized') {
          const result = await this.updateMercariAccessToken(userId, mcrUserId, mcrUsername, cookie);
          csrfToken = result.csrf;
          accessToken = result.accessToken;
          retryCount++;
          continue;
          // throw new Error('Please re-link your Mercari account.');
        }
        if (errors[0]?.message === 'Unable to contact API' || errors[0]?.message === 'Listing is not available in your region') {
          // await utils.releaseProxyRack(proxy);
          await utils.waitInMilliSec(1000);
          retryCount++;
          continue;
        }
        if (errors[0]?.message === 'User information not found' || errors[0].message === 'Need to login') {
          const sql_update = 'UPDATE mercari_accounts SET isExpired=1, expiredReason=? WHERE mcrUserId=?';
          pool.query(sql_update, [errors[0]?.message, mcrUserId]);
          sendMercariExpiredFCM(userId);
        }
        throw new Error(errors[0].message);
      }
      return resp.data.data?.createOfferToLikers?.numOffersCreated;
    } catch (e) {
      if (e.response?.status === 403 || e.response?.status === 406 || e.response?.status === 503 ||
        e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
        if (retryCount >= 5) {
          let message = e.message;
          if (e.response.data?.errors) {
            console.log(e.response.data, { method: "createOfferToItem", mcrUserId });
            message = e.response.data?.errors[0]?.message;
          }
          throw new Error(message);
        }
        // if (retryCount % 2 === 1) {
        //   // Need to try again with another proxy
        //   await utils.releaseProxyRack(proxy);
        // } else {
        //   await utils.waitInMilliSec(2000);
        // }
        retryCount++;
      } else if (e.response?.status === 562 || e.response?.status === 565) {
        if (retryCount >= 5) {
          throw new Error(Strings.proxyNotFound);
        }
        // await utils.releaseProxyRack(proxy);
        retryCount++;
      } else {
        // console.log("===== Exception in createOfferToItem:", { mcrUserId, error_message: e.message });
        throw new Error(e.message);
      }
    }
  }
}

exports.getMercariSellerDashboardQuery = async (mcrUserId) => {
  const sql = 'SELECT userId, name AS mcrUsername, deviceInfo, accessToken, cookie, csrfToken, isExpired FROM mercari_accounts WHERE mcrUserId=?';
  const [results] = await promisePool.query(sql, [mcrUserId]);
  if (results.length === 0) {
    throw new Error(Strings.mcrAccountNotFound);
  }
  let { userId, mcrUsername, deviceInfo, cookie, accessToken, csrfToken, isExpired } = results[0];
  if (isExpired) {
    throw new Error(Strings.mcrAccountExpired);
  }
  let retryCount = 0;
  // let proxy = await utils.getPremiumResidentialProxy(userId, 'US', MARKETS.mercari)
  while (true) {
    try {
      if (retryCount > 5) {
        throw new Error(Strings.unknownError);
      }
      const headers = {
        'accept': '*/*',
        'accept-encoding': 'gzip, deflate, br',
        'accept-language': 'en-US,en;q=0.9',
        'content-type': 'application/json',
        'user-agent': 'mercari_b/crosslisting',
        'x-platform': 'web',
        'x-app-version': 1,
        'x-web-device-info': deviceInfo,
        'x-csrf-token': csrfToken,
        'authorization': 'Bearer ' + accessToken
      }

      const params = {
        operationName: 'sellerDashboardQuery',
        variables: {},
        extensions: {
          persistedQuery: {
            version: 1,
            sha256Hash: "854b6c66574448aa32a67c9088c84557b08ad35380f83ba559f8a67b5f83d2c6"
          }
        }
      }

      const url = 'https://www.mercari.com/v1/api';

      // const resp = await axios.post(url, params, { headers, proxy, maxRedirects: 0 });
      const resp = await axios.post(url, params, { headers, maxRedirects: 0 });

      const { errors, data } = resp.data;
      if (errors?.length > 0) {
        if (retryCount >= 5) {
          throw new Error(errors[0].message);
        }
        if (errors[0].message === 'Unauthorized') {
          const result = await this.updateMercariAccessToken(userId, mcrUserId, mcrUsername, cookie);
          csrfToken = result.csrf;
          accessToken = result.accessToken;
          retryCount++;
          continue;
          // throw new Error('Please re-link your Mercari account.');
        }
        if (errors[0]?.message === 'Unable to contact API' || errors[0]?.message === 'Listing is not available in your region') {
          // await utils.releaseProxyRack(proxy);
          await utils.waitInMilliSec(1000);
          retryCount++;
          continue;
        }
        if (errors[0]?.message === 'User information not found' || errors[0].message === 'Need to login') {
          const sql_update = 'UPDATE mercari_accounts SET isExpired=1, expiredReason=? WHERE mcrUserId=?';
          pool.query(sql_update, [errors[0]?.message, mcrUserId]);
          sendMercariExpiredFCM(userId);
        }
        throw new Error(errors[0].message);
      }
      return data;
    } catch (e) {
      if (e.response?.status === 403 || e.response?.status === 406 || e.response?.status === 503 ||
        e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
        if (retryCount >= 5) {
          let message = e.message;
          if (e.response.data?.errors) {
            console.log(e.response.data, { method: "getMercariSellerDashboardQuery", mcrUserId });
            message = e.response.data?.errors[0]?.message;
          }
          throw new Error(message);
        }
        // if (retryCount % 2 === 1) {
        //   // Need to try again with another proxy
        //   await utils.releaseProxyRack(proxy);
        // } else {
        //   await utils.waitInMilliSec(2000);
        // }
        retryCount++;
      } else if (e.response?.status === 562 || e.response?.status === 565) {
        if (retryCount >= 5) {
          throw new Error(Strings.proxyNotFound);
        }
        // await utils.releaseProxyRack(proxy);
        retryCount++;
      } else {
        throw new Error(e.message);
      }
    }
  }
}

exports.updateMercariDailyStats = async (userId, mcrUserId) => {
  try {
    const dashboardData = await this.getMercariSellerDashboardQuery(mcrUserId);
    const { sellerListingData, sellerAnalytics } = dashboardData;

    let sql;
    let queryParmas;

    const todayDate = moment().tz('America/New_York').format('YYYY-MM-DD');
    const todayStats = await utils.getMercariDailyStats(mcrUserId, todayDate);    
    const yesterdayDate = moment().tz('America/New_York').subtract(1, 'days').format('YYYY-MM-DD');
    const yersterdayStats = await utils.getMercariDailyStats(mcrUserId, yesterdayDate);

    const dailySales = yersterdayStats != null ? (sellerAnalytics["allTime"].compSales - yersterdayStats?.totalSales) : sellerAnalytics["last24Hours"].compSales;

    if (todayStats == null) {
      sql = 'INSERT INTO mercari_daily_stats (userId, mcrUserId, offers, relists, sales, totalSales, totalRevenue, totalProfit, last24hSales, last24hRevenue, last24hProfit, numActiveListings, numOpenOrders) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);'
      queryParmas = [
        userId, mcrUserId, 0, 0, dailySales,
        sellerAnalytics["allTime"].compSales, sellerAnalytics["allTime"].revenue, sellerAnalytics["allTime"].profit,
        sellerAnalytics["last24Hours"].compSales, sellerAnalytics["last24Hours"].revenue, sellerAnalytics["last24Hours"].profit,
        sellerListingData.numActiveListings, sellerListingData.numOpenOrders
      ]
    } else {
      sql = 'UPDATE mercari_daily_stats SET sales=?, totalSales=?, totalRevenue=?, totalProfit=?, last24hSales=?, last24hRevenue=?, last24hProfit=?, numActiveListings=?, numOpenOrders=?, updatedAt=NOW() WHERE mcrUserId=? AND DATE(CONVERT_TZ(createdAt, "UTC", "America/New_York"))=?'
      queryParmas = [
        dailySales,
        sellerAnalytics["allTime"].compSales, sellerAnalytics["allTime"].revenue, sellerAnalytics["allTime"].profit,
        sellerAnalytics["last24Hours"].compSales, sellerAnalytics["last24Hours"].revenue, sellerAnalytics["last24Hours"].profit,
        sellerListingData.numActiveListings, sellerListingData.numOpenOrders, mcrUserId, todayDate
      ]
    }
    await promisePool.query(sql, queryParmas);
  } catch (e) {
    console.log("===== failed to update mercari daily stats:", { mcrUserId, message: e.message });
  }
}

exports.getMercariTodayStats_api = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['mcrUserId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { userId, mcrUserId, userTodayInUTC, needToUpdate } = req.query;

  // update mercari daily stats
  if (!!needToUpdate) {
    await this.updateMercariDailyStats(userId, mcrUserId);
  }

  const todayDateInEST = moment.utc(userTodayInUTC ?? moment.utc()).tz('America/New_York').format('YYYY-MM-DD');
  // get daily stats
  const todayStats = await utils.getMercariDailyStats(mcrUserId, todayDateInEST);
  if (todayStats == null) {
    return res.json({
      success: true,
      data: {
        offers: 0,
        relists: 0,
        sales: 0,
        last24hSales: 0,
        last24hProfit: 0,
        last24hRevenue: 0,
        totalSales: 0,
        totalRevenue: 0,
        totalProfit: 0,
        numActiveListings: 0,
        numOpenOrders: 0
      }
    });
  } else {
    return res.json({
      success: true,
      data: todayStats
    });
  }
}

exports.getMercariYesterdayStats_api = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId', 'mcrUserId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { userId, mcrUserId } = req.query;

  try {
    const userLocalDate = await utils.getUserLocalDate(userId);
    const yesterdayDate = moment(userLocalDate).subtract(1, 'days').format('YYYY-MM-DD');

    const sql = "SELECT * FROM mercari_daily_stats WHERE mcrUserId=? AND DATE(CONVERT_TZ(createdAt, 'UTC', 'America/New_York'))=?";
    const [dailyStats] = await promisePool.query(sql, [mcrUserId, yesterdayDate]);
    
    if (dailyStats.length === 0) {
      return res.json({
        success: true,
        data: {
          offers: 0,
          relists: 0,
          sales: 0,
          totalSales: 0,
          totalRevenue: 0,
          totalProfit: 0,
          last24hSales: 0,
          last24hRevenue: 0,
          last24hProfit: 0,
          numActiveListings: 0,
          numOpenOrders: 0,
          date: yesterdayDate
        }
      });
    }

    return res.json({ success: true, data: { ...dailyStats[0], date: yesterdayDate } });
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getMercariWeeklyStats_api = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['mcrUserId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { userId, mcrUserId } = req.query;

  // get weekly stats
  let sql = "SELECT *, DATE_FORMAT(CONVERT_TZ(createdAt, 'UTC', 'America/New_York'), '%m/%d') as logTime FROM mercari_daily_stats WHERE mcrUserId=?";
  const [results] = await promisePool.query(sql, [mcrUserId]);
  return res.json({
    success: true,
    data: results
  })
}

exports.getMercariOTLLogs_api = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['mcrUserId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { mcrUserId } = req.query;

  let sql = `SELECT *, TIMESTAMPDIFF(SECOND, createdAt, NOW()) diff FROM mercari_otl_logs WHERE mcrUserId=? ORDER BY diff ASC;`;
  const [results] = await promisePool.query(sql, [mcrUserId]);
  return res.json({
    success: true,
    data: results
  });
}

exports.getMercariRelistLogs_api = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { userId } = req.query;

  let sql = `SELECT id, title, picture as img, error, TIMESTAMPDIFF(SECOND, createdAt, NOW()) diff FROM relisting_logs WHERE userId=? AND market="Mercari" AND createdAt >= DATE_SUB(NOW(), INTERVAL 1 DAY) ORDER BY diff ASC;`;
  const [results] = await promisePool.query(sql, [userId]);
  return res.json({
    success: true,
    data: results
  });
}

exports.getMercariIndividualOTL_api = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ["userId", "mcrUserId"]);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { userId, mcrUserId } = req.query;

  try {
    const individuals = await this.getMercariIndividualOTL(userId, mcrUserId, true);
    return res.status(200).json({ success: true, individuals });
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getMercariIndividualOTL = async (userId, mcrUserId, bUpdateImg = false) => {
  const sql = "SELECT offerSetting FROM mercari_otl_settings WHERE userId=?";
  const [results] = await promisePool.query(sql, [userId]);
  if (results.length == 0) return [];

  const offerSetting = results[0].offerSetting ? JSON.parse(results[0].offerSetting) : {};
  const updatedIndividuals = offerSetting?.individuals?.map(async (it) => {
    const { id } = it.item
    try {
      if (bUpdateImg) {
        const resp = await this.getMercariItemDetails({ mcrUserId, id });
        const image = resp?.photos[0]?.thumbnail;
        //return the item but change the img from the item.item to the image from the response
        return {
          ...it,
          item: {
            ...it.item,
            img: image
          }
        }
      } else {
        return it;
      }
    } catch (error) {
      return it;
    }
  });

  if (updatedIndividuals) {
    const individuals = await Promise.all(updatedIndividuals)
    return individuals;
  } else {
    return [];
  }
}

exports.saveMercariIndividualOTL_api = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, [
    "userId",
    "items",
    "offerSetting",
  ]);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { userId, items, offerSetting } = req.body;

  let sql = 'SELECT * FROM mercari_otl_settings WHERE userId=?';
  const [results] = await promisePool.query(sql, [userId]);
  let curOfferSetting = results?.[0]?.offerSetting;

  let individualOTLs = [];
  if (curOfferSetting) {
    curOfferSetting = JSON.parse(curOfferSetting);
    individualOTLs = curOfferSetting?.individuals ?? [];
  }
  items.forEach((item) => {
    const index = individualOTLs.findIndex((o) => o.item.id === item.id);
    if (index !== -1) {
      individualOTLs.splice(index, 1, { item, offerSetting });
    } else {
      individualOTLs.push({ item, offerSetting });
    }
  });
  // utils.writeLog(
  //   pmUsername,
  //   "Saved Individual OTL: " + JSON.stringify(individualOTLs)
  // );

  if (curOfferSetting) {
    curOfferSetting = { ...curOfferSetting, individuals: individualOTLs };
  } else {
    curOfferSetting = {
      exceptions: [],
      individuals: individualOTLs,
    };
  }

  sql = "UPDATE mercari_otl_settings SET enabled=?, offerSetting=? WHERE userId=?";
  pool.query(
    sql,
    [1, JSON.stringify(curOfferSetting), userId],
    async (err) => {
      if (err) {
        throw err;
      }

      return res.status(200).json({ success: true });
    }
  );
};

exports.deleteMercariIndividualOTL_api = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, [
    "userId",
    "itemId",
  ]);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { userId, itemId } = req.body;
  let sql = 'SELECT * FROM mercari_otl_settings WHERE userId=?';
  const [results] = await promisePool.query(sql, [userId]);
  let offerSetting = results?.[0]?.offerSetting;
  if (!offerSetting)
    return res.status(400).json({
      success: false,
      message: "Cannot find the individual OTL with this item",
    });
  offerSetting = JSON.parse(offerSetting);
  let individuals = offerSetting.individuals;
  const index = individuals.findIndex((i) => i.item.id === itemId);
  if (index === -1) {
    return res.status(400).json({
      success: false,
      message: "Cannot find the individual OTL with this item",
    });
  }
  individuals.splice(index, 1);
  offerSetting = { ...offerSetting, individuals };
  // utils.writeLog(pmUsername, "Deleted Individual OTL: " + itemId);
  sql = "UPDATE mercari_otl_settings SET offerSetting=? WHERE userId=?";
  pool.query(sql, [JSON.stringify(offerSetting), userId], async (err) => {
    if (err) throw err;
    return res.json({ success: true });
  });
};

exports.replaceRelistedIdInOTLSetting = async (userId, oldId, newId) => {
  try {
    let sql = 'SELECT offerSetting FROM mercari_otl_settings WHERE userId=?';
    const [results] = await promisePool.query(sql, [userId]);
    if (results.length == 0) return false;
    let { offerSetting } = results[0];
    if (!offerSetting) {
      return true;
    }
    offerSetting = JSON.parse(offerSetting);
    if (!offerSetting.individuals) {
      return true;
    }
    const index = offerSetting.individuals?.findIndex((ind) => ind.item.id === oldId);
    if (index === -1 || index === undefined) {
      return true;
    }
    offerSetting.individuals[index].item.id = newId;
    sql = 'UPDATE mercari_otl_settings SET offerSetting=? WHERE userId=?';
    await promisePool.query(sql, [JSON.stringify(offerSetting), userId]);
    return true;
  } catch (e) {
    console.log("===== err replacing relisted id in Mercari OTL setting:", { userId, oldId, newId, message: e.message });
  }
};

exports.getFutureRelistings = async (userId) => {
  let sql = 'SELECT enabled, maxAge, relistedCount FROM relisting_settings WHERE userId=? AND market=?; ' +
            'SELECT mcrUserId, name AS mcrUsername, isExpired FROM mercari_accounts WHERE userId=?;' + 
            'SELECT oldItemId FROM relisting_logs WHERE userId=? AND market=? LIMIT 10; ' +
            'SELECT itemId FROM relisting_blacklist WHERE userId=? AND market=?'
  const [[settings, mcrAccounts, relistingLogs, blackLists]] = await promisePool.query(sql, [userId, MARKETS.mercari, userId, userId, MARKETS.mercari, userId, MARKETS.mercari]);
  const futureRelistingKeys = Object.keys(FUTURE_RELISTING_IN_DAYS);
  const emptyRelistings = _.zipObject(futureRelistingKeys, [[], [], []]);
  if (settings.length === 0 || mcrAccounts.length === 0) {
    return emptyRelistings;
  }
  const { enabled, maxAge, relistedCount } = settings[0];
  if (!enabled) {
    return emptyRelistings;
  }
  const { mcrUserId, mcrUsername, isExpired } = mcrAccounts[0];
  if (isExpired) {
    return emptyRelistings;
  }
  const blackItemIds = blackLists.map(b => b.itemId);
  const futureRelistsFile = utils.getMercariFutureRelistFile(mcrUserId);
  const futureRelistData = await utils.readJsonFromFile(futureRelistsFile, 'MR_' + mcrUsername, 'getFutureRelistings');
  if (!futureRelistData || !moment().isSame(moment(futureRelistData.updatedAt), 'day')) {
    // Get future relistings
    const blockedData = await utils.readJsonFromFile(utils.getMercariBlockedFile(mcrUserId), 'MR_' + mcrUsername, 'getFutureRelistings');
    
    let page = 1;
    let availableItems = [];
    const maxCountIn7Days = relistedCount === 10 ? 60 : 70;
    while (true) {
      const resp = await this.getMercariItemsInCloset(mcrUserId, page);
      const { items, pagination } = resp;
      let oldItems = items.map(item => {
        if (item.status !== 'on_sale') return null;
        if (blockedData?.items.includes(item.id)) return null;
        if (blackItemIds?.includes(item.id)) return null;
        let createdAt = item.photos[0]?.imageUrl?.split("?")[1];
        if (!createdAt) {
          createdAt = item.updated;
        }
        if (utils.dateDiffInDays(new Date(createdAt * 1000), new Date()) < maxAge) return null;

        return { 
          id: item.id,
          title: item.name,
          picture: item.photos[0].thumbnail,
          createdAt,
          price: (item.price / 100).toFixed(2),
          currency: 'USD',
          market: MARKETS.mercari,
          country: 'us'
        };
      });
      availableItems.push(..._.compact(oldItems));
      if (availableItems.length >= maxCountIn7Days || !pagination.hasNext) {
        availableItems = _.take(availableItems, maxCountIn7Days);
        break;
      }
      page = pagination.currentPage + 1;
    }
    
    sql = 'SELECT relistedCount FROM relisting_settings WHERE userId=? AND market=?'
    const [relistingSettings] = await promisePool.query(sql, [userId, MARKETS.mercari]);
    const todayRelistingCount = 10 - relistingSettings[0].relistedCount;
    const tmwRelistingCount = 10;
    const in5DaysRelistingCount = 50;
    const todayRelistings = _.take(availableItems, todayRelistingCount);
    const tmwRelistings = _.slice(availableItems, todayRelistingCount, todayRelistingCount + tmwRelistingCount);
    const in5DaysRelistings = _.slice(availableItems, todayRelistingCount + tmwRelistingCount, todayRelistingCount + tmwRelistingCount + in5DaysRelistingCount);
    const futureRelistings = { 
      [futureRelistingKeys[0]]: todayRelistings, 
      [futureRelistingKeys[1]]: tmwRelistings, 
      [futureRelistingKeys[2]]: in5DaysRelistings, 
      updatedAt: new Date() 
    }
    await utils.writeJsonToFile(futureRelistsFile, futureRelistings, "MR_" + mcrUsername, 'getFutureRelistings')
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
    await utils.writeJsonToFile(futureRelistsFile, futureRelistings, "MR_" + mcrUsername, 'getFutureRelistings')
    return futureRelistings;
  }
}

const sendMercariExpiredFCM = (userId) => {
  const title = Strings.mcrRelinkAccountRequired;
  const body = Strings.mcrAccountExpired;
  utils.sendFCM(userId, title, body, 'mercari_expired', true)
}

const validateMercariAccount = async (mcrUserId, userId) => {
  //check if mercari account is already connected to another user or belongs to the current user
  let sql = 'SELECT userId, isExpired FROM mercari_accounts WHERE mcrUserId=?';
  const [results] = await promisePool.query(sql, [mcrUserId]);
  if (results.length > 0) {
    const existingAccount = results[0];
    if (existingAccount.userId !== userId) {
      throw new Error(`This Mercari account is already linked to another user.`);
    }
  }

  //check if there is already a connected mercari account for the user
  sql = 'SELECT mcrUserId, isExpired FROM mercari_accounts WHERE userId=?';
  const [userResults] = await promisePool.query(sql, [userId]);
  if (userResults.length > 0) {
    const userAccount = userResults[0];
    if (userAccount.mcrUserId !== mcrUserId) {
      throw new Error(`You have already linked a different Mercari account. Please unlink it first before linking a new one.`);
    }
  }

  return true;
}

exports.importMercariFromPauseAccount = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'mcrUserId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  let { userId, mcrUserId } = req.body;

  userId = Number(userId);

  try {
    await validateMercariAccount(mcrUserId, userId);
    const allPauseAccounts = await utils.getAllPausedAccounts(userId, MARKETS.mercari);
    let targetPauseAccount = allPauseAccounts.find(acc => acc.mcrUserId === mcrUserId);
    if (!targetPauseAccount) {
      return res.status(400).json({ success: false, message: Strings.mcrAccountNotFound });
    }
    let { name, photo, ivCode, email, isExpired } = targetPauseAccount;
    //remove id of targetPauseAccount to avoid duplicate key error
    delete targetPauseAccount.id;
    //insert into mercari_accounts
    let sql = 'INSERT INTO mercari_accounts (userId, mcrUserId, name, introduction, photo, ivCode, emailConfirmed, email, password, kycVerificationStatus, facebookVerified, smsVerified, hasAddress, mcrCreatedAt, hasConsentedLatestAgreements, csrfToken, deviceInfo, cookie, accessToken) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
    await promisePool.query(sql, [
      userId, mcrUserId, name, targetPauseAccount.introduction, photo, ivCode,
      targetPauseAccount.emailConfirmed, email, targetPauseAccount.password, targetPauseAccount.kycVerificationStatus,
      targetPauseAccount.facebookVerified, targetPauseAccount.smsVerified, targetPauseAccount.hasAddress,
      targetPauseAccount.mcrCreatedAt, targetPauseAccount.hasConsentedLatestAgreements,
      targetPauseAccount.csrfToken, targetPauseAccount.deviceInfo, targetPauseAccount.cookie, targetPauseAccount.accessToken
    ]);

    sql = 'SELECT id, mcrUserId FROM observers WHERE userId=?'
    const [observerResults] = await promisePool.query(sql, [userId]);

    sql = utils.getObserverQueryFromMarketId(observerResults?.[0]?.id, userId, observerResults?.[0]?.mcrUserId, mcrUserId, "us", "mcrUserId", "mcrObservedAt");
    console.log("===== sql to insert observer mercari account:", sql);
    pool.query(sql, [], (err, result) => {
      if (err) throw err;
    });
    await utils.deletePausedAccount(targetPauseAccount, MARKETS.mercari);
    return res.status(200).json({ success: true, data: { name, photo, ivCode, email, isExpired, mcrUserId }});
  } catch (e) {
    console.error("===== error in importMercariFromPauseAccount:", e);
    let message = e.message;  
    if (e?.response?.data?.message) {
      message = e.response.data.message;
    }
    return res.status(400).json({ success: false, message: e.message });
  }
}