"use strict"
const axios = require("axios");
const _ = require("lodash")
const utils = require("../utils");
const setCookie = require('set-cookie-parser');
const FormData = require('form-data');
const Cryptr = require('cryptr');
const { LISTING_STATUS, MARKETS, IMAGE_EXTENSIONS, UPLOAD_ASSETS_LIMIT, PUBLISHING_TYPE, URLs, FUTURE_RELISTING_IN_DAYS } = require('../consts');
const { pool, promisePool } = require('../db_connection');
const fs = require("fs-extra")
const HtmlParser = require('node-html-parser')
const https = require('https');
const {Strings} = require('../strings');
const path = require("path");
const mime = require('mime-types');
const Bluebird = require('bluebird');
const baseUrl = "https://www.etsy.com/"
const baseApiUrl = baseUrl + "api/v3/ajax/"
const USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36"
const { connect } = require('puppeteer-real-browser');
const moment = require('moment-timezone');
axios.defaults.httpsAgent = new https.Agent({ rejectUnauthorized: false });
axios.defaults.maxContentLength = Infinity;
axios.defaults.withCredentials = true;

const getGlobalCookie = () => {
    if (!fs.existsSync("etsy_apis/etsy_cookies.txt")) {
        return "";
    }
    return fs.readFileSync("etsy_apis/etsy_cookies.txt").toString();
}

const fetchEtsyProfilePhoto = async (shopName) => {
  try {
    if (!shopName) {
      return null;
    }

    const cleanShopName = shopName.replace(/^@/, "");
    const shopUrl = `https://www.etsy.com/shop/${cleanShopName}`;
    
    const response = await axios.get(shopUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 14_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/14.0 Mobile/15E148 Safari/604.1',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
      timeout: 10000,
      validateStatus: (status) => status < 500,
    });

    if (response.status === 404 || response.status !== 200) {
      return null;
    }

    const htmlContent = response.data;

    let shopIconMatch = htmlContent.match(/<img[^>]+class="[^"]*shop-icon-external[^"]*"[^>]+src="([^"]+)"/i);
    if (shopIconMatch && shopIconMatch[1]) {
      console.log("[Etsy] Found shop icon:", shopIconMatch[1]);
      return shopIconMatch[1];
    }

    shopIconMatch = htmlContent.match(/<img[^>]+class="[^"]*shop-icon-external[^"]*"[^>]+srcset="([^"]+)"/i);
    if (shopIconMatch && shopIconMatch[1]) {
      const srcset = shopIconMatch[1];
      const urlMatch = srcset.match(/(https:\/\/i\.etsystatic\.com\/[^\s]+)/);
      if (urlMatch && urlMatch[1]) {
        console.log("[Etsy] Found shop icon from srcset:", urlMatch[1]);
        return urlMatch[1];
      }
    }

    const etsyImgMatch = htmlContent.match(/https:\/\/i\.etsystatic\.com\/[^"'\s]*isla[^"'\s]*/i);
    if (etsyImgMatch && etsyImgMatch[0]) {
      console.log("[Etsy] Found Etsy image (isla):", etsyImgMatch[0]);
      return etsyImgMatch[0];
    }

    const anyEtsyImgMatch = htmlContent.match(/https:\/\/i\.etsystatic\.com\/[^"'\s]+/i);
    if (anyEtsyImgMatch && anyEtsyImgMatch[0]) {
      console.log("[Etsy] Found Etsy image:", anyEtsyImgMatch[0]);
      return anyEtsyImgMatch[0];
    }

    return null;
  } catch (error) {
    console.error("[Etsy] fetchEtsyProfilePhoto: Error:", error?.message);
    return null;
  }
}

const setGlobalCookie = (cookie) => {
    if (cookie) {
        fs.writeFileSync("etsy_apis/etsy_cookies.txt", cookie);
    }
}

exports.solveEtsyReCaptcha = async (websiteUrl) => {
    try {
        return await utils.solveCaptchaToken({
            type: 'RecaptchaV3TaskProxyless',
            websiteURL: websiteUrl,
            websiteKey: process.env.ETSY_GOOGLE_CAPTCHA_KEY,
            pageAction: "sign_in",
            minScore: 0.7,
            isEnterprise: true,
        })
    } catch (e) {
        throw e;
    }
}

exports.revalidateCookie = async (url, cookie, proxy, etUserId) => {
    let page, browser;
    try {
        console.log("===== revalidateCookie started", {etUserId})
        const connRes = await connect({
            headless: false, // must to be or will be detected by datadome
            turnstile: true,
            connectOption: {
                defaultViewport: null, // make the viewport as large as the browser window
            },
            args: [
                '--start-maximized',
                '--incognito',
                '--no-sandbox', 
                '--disable-setuid-sandbox',
                '--disable-dev-shm-usage',
                '--disable-accelerated-2d-canvas',
                '--no-first-run',
                '--no-zygote',
                '--disable-gpu',
            ], // start the browser in a maximized window
            proxy:{
                host: proxy.host,
                port: proxy.port,
                username: proxy.auth.username,
                password: proxy.auth.password
            },
        });
        browser = connRes.browser;
        page = connRes.page;
        await page.setUserAgent(USER_AGENT);
        let cookieObjs = cookie.split("; ").map((c) => {
            const getDomain = (cookieName) => {
                switch (cookieName) {
                    case "et-v1-1-1-_etsy_com":
                    case "sr":
                    case "uaid":
                    case "ua":
                        return "www.etsy.com"
                    case "session-key-www":
                        return ".www.etsy.com"
                    default:
                        return ".etsy.com";
                }
            }
            const cookieNameVal = c.split("=")
            return {name: cookieNameVal[0], value: cookieNameVal[1], domain: getDomain(cookieNameVal[0]), path: "/"}
        })
        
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

        await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 120000 });
        const allCookies = await page.cookies();
        const datadomeCookie = allCookies.find(c => c.name === 'datadome');

        cookieObjs = cookieObjs.filter(c => c.name !== 'datadome');
        if (datadomeCookie) {
            cookieObjs.push({
                name: datadomeCookie.name,
                value: datadomeCookie.value,
                domain: '.etsy.com',
                path: '/',
            });
        }
        await page.setCookie(...cookieObjs); // reset final cookie set

        // pretend to be a human
        await utils.waitInMilliSec(5000);
        await page.mouse.move(200, 300);
        await utils.waitInMilliSec(1000);
        await page.mouse.click(250, 320);
        await utils.waitInMilliSec(1000);
        await page.keyboard.type('shoes');
        await utils.waitInMilliSec(1000);

        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 120000 });
        
        // wait for captcha to be resolved
        await utils.waitInMilliSec(8000);

        const csrfToken = await page.$eval("[name='csrf_nonce']", n => n.getAttribute('content'));
        const logging = await page.evaluate('window.__etsy_logging.defaults')

        const cookies= await page.cookies();
        
        // const cookieStr = utils.generateCookieString(cookies.filter(c => c.domain.includes('.etsy.com')));
        const cookieStr = utils.generateCookieString(cookies);

        await page.close();
        await browser.close();
        page = null;
        browser = null;

        if (etUserId) {
            const sql = 'UPDATE etsy_accounts SET cookie=? WHERE etUserId=?';
            await promisePool.query(sql, [cookieStr, etUserId]);
        }
        console.log("===== revalidateCookie finished:", {etUserId, csrfToken})
        return [csrfToken, logging, cookieStr];
    } catch (e) {
        console.error("===== Exception in revalidateCookie:", {etUserId, message: e.message});
        if (page) {
            await page.close();
            page = null;
        }
        if (browser) {
            await browser.close();
        }
        throw e;
    }
}

exports.getCSRFTokenAndLogging = async (url, cookie, proxy, etUserId = null) => {
    let retryCount = 0;
    let cookieStr = cookie;
    while (true) {
        try {
            let headers = {
                'User-Agent': USER_AGENT,
                "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
                "Accept-Encoding": "gzip, deflate, br, zstd",
                "Accept-Language": "en-US,en;q=0.9",
                "upgrade-insecure-requests": 1,
                Cookie: cookieStr
            }
            const csrfResp = await axios.get(url, { headers, proxy });
            const rootDOM = HtmlParser.parse(csrfResp.data);
            const csrfToken = rootDOM.querySelector("[name='csrf_nonce']").getAttribute("content")
            
            const identifyStr = '__etsy_logging.defaults';
            const startIndex = csrfResp.data.indexOf(identifyStr);
            let slicedStr = csrfResp.data.slice(startIndex + identifyStr.length + 1);
            slicedStr =  slicedStr.slice(0, slicedStr.indexOf("};") + 1)
            const logging = JSON.parse(slicedStr);

            cookieStr = this.mergeCookies(cookieStr, this.getCookieFromHeaders(csrfResp.headers));
            if (etUserId) {
                const sql = 'UPDATE etsy_accounts SET cookie=? WHERE etUserId=?';
                await promisePool.query(sql, [cookieStr, etUserId]);
            }
            
            return [csrfToken, logging, cookieStr]
        } catch (e) {
            let message;
            if (e.response?.status === 401) {
                message = Strings.etAccountExpired;
            } else if (e.response?.status === 403 && e.response?.headers?.server === 'DataDome' && retryCount < 1) {
                console.log("===== Failed to get csrftoken without Puppeteer. Trying to get token with Puppeteer")
                const res = await this.revalidateCookie(baseUrl + `your/shops/me/tools/listings`, cookie, proxy, etUserId)
                return res;
                //// solving Datadome captcha for Etsy with 2Captcha is not working
                //     console.log("=====ETsy entered in DATADOME!!!!!!!!!!!!!!!!!!!:")
                //     const parsedCookie = setCookie.parse(e.response.headers['set-cookie'], { decodeValues: true });
                //     const cid = parsedCookie.find(c => c.name === 'datadome')?.value;
                //     const respData = e.response.data;
                //     const identifyStr = "var dd={";
                //     const slicedStr = respData.slice(respData.indexOf(identifyStr) + identifyStr.length - 1);
                //     const dataDomeData = JSON.parse(slicedStr.slice(0, slicedStr.indexOf("}") + 1).replace(/'/g, "\""));
                //     if (dataDomeData.t === 'bv') {
                //         // Proxy banned
                //         await utils.releaseProxyRack(proxy);
                //         retryCount ++;
                //         continue;
                //     }
                //     const captchaUrl = `https://${dataDomeData.host}/captcha/?initialCid=${dataDomeData.cid}&hash=${dataDomeData.hsh}&t=fe&s=${dataDomeData.s}&referer=${dataDomeData.rr}&e=${dataDomeData.e}&cid=${cid}&dm=jd`
                //     let httpsAgent = await utils.getHttpsProxyAgent(etUserId, MARKETS.etsy);
                //     const datadomeCookie = await solveEtsyDatadomeCaptcha(captchaUrl, httpsAgent.proxy, url);
                //     cookieStr = utils.generateCookieString(utils.mergeCookies(setCookie.parse(cookieStr.split("; ")), setCookie.parse(datadomeCookie.cookie)))
                //     retryCount ++;
                //     continue;
            } else if (( e.response?.status === 407 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 429 || 
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                await utils.releaseProxyRack(proxy);
                retryCount ++;
                continue;
            } else {
                message = e.response?.data?.error ?? e.message
            }
            console.log("===== Etsy CSRF err:", e.response?.data || e.message, {etUserId, retryCount, message});
            throw e;
        }
    }
}

exports.feedEtsyData = async (req, res) => {
    const validateRes = await utils.validateRequestBody(req.body, ['email', 'password', 'userId', 'area', 'cookie', 'shopId', 'etUsername', 'etUserId']);
    if (!validateRes.success) {
        return res.status(400).json(validateRes);
    }
    const { cookie:originalCookie, userId, email, password, area, shopId, etUsername, etUserId, img } = req.body;
    const cookie = originalCookie.split('; ')?.filter(c => !c.includes("web_home_hub"))?.join("; ")
    try {
        const cryptr = new Cryptr(process.env.ETSY_PWD_SECRET_KEY);
        const encryptedPwd = cryptr.encrypt(password);
        
        let sql = "SELECT id, etUserId FROM observers WHERE userId=?;"
        const [results] = await promisePool.query(sql, [userId])
        sql = 'INSERT INTO etsy_accounts (userId, etUserId, etUsername, shopId, img, email, password, country, cookie, expiresAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
                ON DUPLICATE KEY UPDATE userId=?, etUsername=?, img=?, email=?, password=?, country=?, cookie=?, expiresAt=?, isExpired=0; ' ;   
        sql += utils.getObserverQueryFromMarketId(results?.[0]?.id, userId, results?.[0]?.etUserId, etUserId, area, "etUserId", "etObservedAt");
        await promisePool.query(sql, [userId, etUserId, etUsername, shopId, img, email, encryptedPwd, area, cookie, utils.addDaysToDate(new Date(), 7),
                                        userId, etUsername, img, email, encryptedPwd, area, cookie, utils.addDaysToDate(new Date(), 7), userId, area])
        return res.json({success: true, data:{shopId, img, etUserId, etUsername}});
    } catch (e) {
        console.log('Feed Etsy Data: ', e, { method: 'feedEtsyData', userId, email });
        return res.status(400).json({ success: false, message: e.message });
    }
}

exports.loginEtsy_api = async (req, res) => {
    const validateRes = await utils.validateRequestBody(req.body, ['email', 'password', 'userId', 'area']);
    if (!validateRes.success) {
        return res.status(400).json(validateRes);
    }

    const { userId, email, password, area } = req.body;
    let sql = 'SELECT * FROM etsy_accounts WHERE (userId=? AND country=?) OR (email=? AND country=?); SELECT id, etUserId FROM observers WHERE userId=?';
    pool.query(sql, [userId, area, email, area, userId, userId], async (err, results) => {
        if (err) throw err;
        try { 
            if (results[0].length > 0) {
                return res.status(400).json({ success: false, message: `Your Etsy account(${results[0][0].etUsername}) is already linked to another user.` });
            }
            const resp = await this.loginEtsy(userId, email, password, area);
            if(!resp || resp.hasOwnProperty("message")) return res.status(400).json({success: false, message: resp?.message ?? Strings.errRetry, data: resp?.data})
            if(resp === Strings.errNoShopInfo ) return res.status(400).json({success: false, message: Strings.errNoShopInfo})
            return res.json({ success: true, data: resp });
        } catch (e) {
            console.log('Login Etsy api: ', e, { method: 'loginEtsy_api', userId, email });
            return res.status(400).json({ success: false, message: e.message });
        }
    })
}

exports.getCookieFromHeaders = (headers) => {
    const respCookies = setCookie.parse(headers['set-cookie'], { decodeValues: true });
    return _.join(_.map(respCookies, c => `${c.name}=${c.value}`), '; ');
}

exports.mergeCookies = (oldCookie, newCookie) => {
    let cookie = newCookie;
    oldCookie.split("; ").forEach((oc) => {
      const ocArr = oc.split("=");
      const nc = newCookie.split("; ").find((nc) => nc.split("=")[0] === ocArr[0]);
      if (!nc) {
        if (cookie) {
          cookie += "; ";
        }
        cookie += oc;
      }
    });
    return cookie.trim();
}

const getEtsyData = async (redirectUrl, cookie, userId, email, password, area, proxy) => {
    let retryCount = 0;
    while (true) {
        try {
            if (!redirectUrl) {
                redirectUrl = "https://www.etsy.com/?ref_login_action=signin-header"
            }
            let headers = {
                'User-Agent': USER_AGENT,
                "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
                "Accept-Encoding": "gzip, deflate, br",
                "Accept-Language": "en-US,en;q=0.5",
                Cookie: cookie,
                Host: "www.etsy.com",
                Referer: baseUrl,
                }
                const resp1 = await axios.get(redirectUrl, {headers, proxy})
                const rootDOM1 = HtmlParser.parse(resp1.data)
                cookie = this.mergeCookies(cookie, this.getCookieFromHeaders(resp1.headers));
            // console.log("===== Etsy data 2 1:", resp1.data)
            const shopUrl = rootDOM1.querySelector("[aria-describedby='ge-tooltip-label-shop']")?.getAttribute("href")
            
            if (!shopUrl)
                return Strings.errNoShopInfo;
                 headers = {
                    ...headers,
                    Cookie: cookie
                }
        
            let resp2 = await axios.get(shopUrl, {headers, proxy, maxRedirects: 0, validateStatus: (status) => { return status >=200 && status < 303 }})
            if (resp2.headers['location']) {
                cookie = this.mergeCookies(cookie, this.getCookieFromHeaders(resp2.headers));
                resp2 = await axios.get(resp2.headers['location'], { headers: { ...headers, cookie }, proxy, maxRedirects: 0, validateStatus: (status) => { return status >=200 && status < 303 }})
                if (resp2.headers['location']) {
                    cookie = this.mergeCookies(cookie, this.getCookieFromHeaders(resp2.headers));
                    resp2 = await axios.get(resp2.headers['location'], { headers: { ...headers, cookie }, proxy, maxRedirects: 0, validateStatus: (status) => { return status >=200 && status < 303 }})
                }
            }

            const rootDOM2 = HtmlParser.parse(resp2.data)
            // console.log("Root DOM2: ", rootDOM2)
            const scriptText = rootDOM2.querySelectorAll("script")?.find((scriptEl) => scriptEl.innerText.includes("shop_id")).innerText
            if (!scriptText)
                return Strings.errNoShopInfo;
            const shopId = scriptText.split('shop_id":')?.[1]?.split(",")?.[0]?.replace(/\"/g, "")
            const etUsername = scriptText.split('shop_name":')?.[1]?.split(",")?.[0]?.replace(/\"/g, "")
            const etUserId = scriptText.split('user_id":')?.[1]?.split(",")?.[0]?.replace(/\"/g, "")
            
            // Fetch profile photo from public shop page
            let img = null;
            try {
              img = await fetchEtsyProfilePhoto(etUsername);
            } catch (e) {
              console.error('[Etsy] Failed to fetch profile photo in loginEtsy:', e.message);
            }

            const respCookies = this.mergeCookies(cookie, this.getCookieFromHeaders(resp2.headers))
            const cryptr = new Cryptr(process.env.ETSY_PWD_SECRET_KEY);
            const encryptedPwd = cryptr.encrypt(password);
            
            let sql = "SELECT id, etUserId FROM observers WHERE userId=?;"
            const [results] = await promisePool.query(sql, [userId])
            sql = 'INSERT INTO etsy_accounts (userId, etUserId, etUsername, shopId, img, email, password, country, cookie, expiresAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
                    ON DUPLICATE KEY UPDATE userId=?, etUsername=?, img=?, email=?, password=?, country=?, cookie=?, expiresAt=?, isExpired=0; ' ;   
            sql += utils.getObserverQueryFromMarketId(results?.[0]?.id, userId, results?.[0]?.etUserId, etUserId, area, "etUserId", "etObservedAt");
            await promisePool.query(sql, [userId, etUserId, etUsername, shopId, img, email, encryptedPwd, area, respCookies, utils.addDaysToDate(new Date(), 7),
                                            userId, etUsername, img, email, encryptedPwd, area, respCookies, utils.addDaysToDate(new Date(), 7), userId, area])
            return { shopId, img, etUserId, etUsername }
        } catch (e) {
            console.log(e.response ?? e, { method: "getEtsyData", email, password })
            if ((e.response?.status === 403 || e.response?.status === 407 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 429 || 
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                await utils.releaseProxyRack(proxy);
                retryCount ++;
                continue;
            }
            throw e;
        }
    }

}

exports.getCSRFs = async (proxy, cookie = "") => {
    if (!cookie) {
        cookie = getGlobalCookie();
    }
    try {
        const headers = {
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
            "Accept-Encoding": "gzip, deflate, br, zstd",
            "Accept-Language": "en-US,en;q=0.5",
            "upgrade-insecure-requests": 1,
            'User-Agent': USER_AGENT,
        }
        if(cookie) {
            headers.cookie = cookie
            console.log("CSRF headers: ", headers);
        }
        // console.log("Headers: ", headers);
        const resp = await axios.get(baseUrl + "signin", {headers, proxy})
        const cookieStr = this.mergeCookies(cookie, this.getCookieFromHeaders(resp.headers));
        const rootDOM = HtmlParser.parse(resp.data)
        const scriptTexts = rootDOM.querySelectorAll("script").map((scriptEl) => scriptEl.innerText)
        const scriptText = scriptTexts.find((text) => text.includes("csrf_nonce"))
        const splitText = scriptText.split("\"csrf_nonce\":")[1]
        const csrfToken = splitText.split(",")[0].replace(/\"/g, "")
        const nnc = rootDOM.querySelector("[name='_nnc']").getAttribute("value")
    
        const page_guid = scriptTexts.find((text) => text.includes("page_guid"))?.split("\"page_guid\":")[1]?.split(",")[0].replace(/\"/g, "")
        const detected_currency_code = scriptTexts.find((text) => text.includes("detected_currency_code"))?.split("\"detected_currency_code\":")[1]?.split(",")[0].replace(/\"/g, "")
        const detected_language = scriptTexts.find((text) => text.includes("detected_language"))?.split("\"detected_language\":")[1]?.split(",")[0].replace(/\"/g, "")
        const detected_region = scriptTexts.find((text) => text.includes("detected_region"))?.split("\"detected_region\":")[1]?.split(",")[0].replace(/\"/g, "")
        const detected_locale = detected_currency_code + "|" + detected_language + "|" + detected_region

        setGlobalCookie(cookieStr);
    
        return {csrfToken, nnc, cookieStr, page_guid, detected_locale}
    } catch (e) {
        console.log("===========Etsy csrf error:",e);
        throw e;
    }
}

exports.getLoginRequiredData = async (proxy, oldCookieStr, retryCount = 0) => {
    let browser, page, chromeTmpDataDir;
    while(true) {
        try {
            const connRes = await connect({
                args: [
                    '--start-maximized',
                    '--incognito',
                    '--no-sandbox',
                    '--disable-dev-shm-usage',
                    '--disable-accelerated-2d-canvas',
                    '--no-first-run',
                    '--no-zygote',
                    // '--single-process',
                    '--disable-gpu'
                ],
                proxy: {
                    host: proxy.host,
                    port: proxy.port,
                    username: proxy.auth.username,
                    password: proxy.auth.password
                }
            });
            browser = connRes.browser;
            page = connRes.page;
            // let chromeSpawnArgs = browser.process().spawnargs;
            // for (let i = 0; i < chromeSpawnArgs.length; i++) {
            //     if (chromeSpawnArgs[i].indexOf("--user-data-dir=") === 0) {
            //         chromeTmpDataDir = chromeSpawnArgs[i].replace("--user-data-dir=", "");
            //     }
            // }
            // page = _.first(await browser.pages());
            // page = await browser.newPage();
            if (!!oldCookieStr) {
                const oldCookies = setCookie.parse(oldCookieStr.split("; ")).map(c => ({ ...c, domain: ".etsy.com" }))
                await page.setCookie(...oldCookies)
            }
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
            await page.goto(baseUrl + "signin", { waitUntil: 'load', timeout: 60000 });
            for (let i = 0; i < 30; i++) {
                await utils.waitInMilliSec(1000);
                try {
                    if (await page.evaluate('!!window.current_omar?.serializeToCookie')) {
                        break;
                    }
                } catch {}
            }
            
            await page.evaluate(() => {
                window.addSRCookie = function() {
                    window.current_omar.serializeToCookie("/api/v3/ajax/bespoke/member/neu/specs/Join_Neu_Controller")
                }
            })

            
            await page.evaluate(`addSRCookie()`);
            
            const [html, cookies, nnc] = await Promise.all([
                page.content(),
                page.cookies(),
                page.$eval("[name='_nnc']", n => n.getAttribute('value'))
            ])
            // console.log("Html: ", html);
            const identifyStr = 'Etsy.Context.data=assign(Etsy.Context.data ? Etsy.Context.data : {}';
            const startIndex = html.indexOf(identifyStr);
            let slicedStr = html.slice(startIndex + identifyStr.length + 2);
            slicedStr =  slicedStr.slice(0, slicedStr.indexOf("})") + 1)
            const jsonData = JSON.parse(slicedStr);
            const csrfToken = jsonData['csrf_nonce'];
            const page_guid = jsonData['page_guid'];
            const currencyCode = jsonData.locale_settings.currency.code;
            const language = jsonData.locale_settings.language.code;
            const region = jsonData.locale_settings.region.code;
            let detected_locale = 'USD|en-US|US';
            if (currencyCode && language && region) {
                detected_locale = currencyCode + '|' + language + '|' + region;
            }
            const cookieStr = utils.generateCookieString(cookies.filter(c => c.domain.includes('.etsy.com')));
            setGlobalCookie(cookieStr);
            await page.close();
            await browser.close();
            if (!!chromeTmpDataDir) {
                fs.remove(chromeTmpDataDir);
            }
            page = null;
            browser = null;
            return { csrfToken, nnc, cookieStr, page_guid, detected_locale }
        } catch (e) {
            console.log(e);
            if(retryCount > 3){
                throw e;
            }
            if (page) {
                await page.close();
                page = null;
            }
            if (browser) {
                await browser.close();
                if (!!chromeTmpDataDir) {
                    fs.remove(chromeTmpDataDir);
                }
                browser = null;
            }
            if (e.message.includes("failed to find element matching selector") && retryCount < 2) {
                await utils.releaseProxyRack(proxy);
                retryCount ++;
                continue;
            }
            await utils.releaseProxyRack(proxy);
            retryCount ++;
            continue;
        }
    }
    
}

exports.loginEtsy = async (userId, email, password, area) => {
    let csrfToken, nnc, cookieStr, pageGuid, detectedLocale, captchaToken;
    let retryCount = 0;
    const proxy = await utils.getPremiumResidentialProxy(userId, area, MARKETS.etsy);
    try {
        // const resp = await this.getCSRFs(proxy);
        const resp = await this.getLoginRequiredData(proxy);
        console.log("========crsfs result:", resp);
        csrfToken = resp.csrfToken
        nnc = resp.nnc
        cookieStr = resp.cookieStr
        pageGuid = resp.page_guid
        detectedLocale = resp.detected_locale
    } catch (e) {
        throw e;  
    }
    while (true) {
        try {
            await utils.waitInMilliSec(2000);
            captchaToken = await this.solveEtsyReCaptcha(baseUrl + "signin")
            if (!captchaToken) {
                return
            }

            const headers = {
                "Accept":"*/*",
                "Accept-Encoding":"gzip, deflate, br, zstd",
                "Accept-Language":"en-US,en;q=0.9",
                "content-type": "application/json",
                'User-Agent': USER_AGENT,
                "x-csrf-token": csrfToken,
                Cookie: cookieStr,
                Origin: baseUrl.slice(0, -1),
                Referer: baseUrl + "signin",
                "X-Requested-With": "XMLHttpRequest",
                "x-recs-primary-location": baseUrl + "signin",
                "x-recs-primary-referrer": baseUrl + "signin",
                "x-etsy-protection": 1,
                "x-page-guid": pageGuid,
                "x-detected-locale": detectedLocale,
                "dpr": 1,
                "downlink": 1.05,
                "rtt": 1000,
                "priority": "u=1, i",
            }

            const url = baseApiUrl + "bespoke/member/neu/specs/Join_Neu_Controller"
            const params = {
                "log_performance_metrics": false,
                "specs": {
                    "Join_Neu_Controller": [
                        "Join_Neu_ApiSpec_Page",
                        {
                            "state":{
                                "with_action_context": false,
                                "initial_state": "sign-in",
                                "persistent": true,
                                "from_page": baseUrl,
                                "from_action": "",
                                "form_action": (area === 'gb' ? '/uk' : "") + "/signin?from_page=https%3A%2F%2Fwww.etsy.com%2F&from_action=",
                                "workflow": {
                                    "identifier": "",
                                    "type": ""
                                },
                                "view_type": "page",
                                "password": password,
                                "show_social_sign_in": false,
                                "login_only": false,
                                "is_from_etsyapp": false,
                                "submit_attempt":"sign-in",
                                "should_use_new_password_skin": false,
                                "should_show_order_tracking": false,
                                "workflow_identifier": "",
                                "workflow_type": "",
                                "third_party_authenticator": "",
                                "_nnc": nnc,
                                "email": email,
                                "first_name": "",
                                "enterprise_recaptcha_token": captchaToken,
                                "enterprise_recaptcha_token_key_type": "score",
                                "google_user_id": "",
                                "google_code": "",
                                "facebook_user_id": "",
                                "facebook_access_token": ""
                            }
                        }
                    ]
                },
                "runtime_analysis": false
            }
            const resp = await axios.post(url, params, { headers, proxy });
            const output = resp.data?.output?.Join_Neu_Controller
            cookieStr = this.mergeCookies(cookieStr, this.getCookieFromHeaders(resp.headers))
            if(output){
                const rootDOM = HtmlParser.parse(output)
                if(output.includes("twofactor_token")){
                    const message = rootDOM.querySelector("#join-neu-form p").innerText
                    nnc = rootDOM.querySelector("#join-neu-form [name='_nnc']").getAttribute("value")
                    return {message: message ?? "Please enter security code", data: {nnc, csrfToken, cookie: cookieStr, captchaToken, proxy, pageGuid, detectedLocale }}
                }
                if(output.includes("aria-join_neu_email_field-error")) {
                    const message = rootDOM.querySelector("#join-neu-form #aria-join_neu_email_field-error").innerText
                    if (!!message) {
                        return { message }
                    }
                } 
                if(output.includes("aria-join_neu_password_field-error")) {
                    const message = rootDOM.querySelector("#join-neu-form #aria-join_neu_password_field-error").innerText
                    if (!!message) {
                        return { message }
                    }
                } 
                if (output.includes("js-recaptcha-load-error") && retryCount < 3) {
                    console.log("Etsy Recaptcha Load error");
                    retryCount ++;
                    continue;
                } 
                console.log("Output: ", output);
                return { message: Strings.errRetry }
            }
            return await getEtsyData(resp.data?.abort_render_data?.redirect_to_url, cookieStr, userId, email, password, area, proxy)
        } catch(e) {
            console.log("======error in etsy login", { error: e, method: "loginEtsy", email, password, proxy })
            if(retryCount > 3){
                const message = e.response?.data?.error ?? e.message
                throw new Error(message);
            }
            if (e.response?.status === 403 && e.response?.headers?.server === 'DataDome' && retryCount < 3) {
                const parsedCookie = setCookie.parse(e.response.headers['set-cookie'], { decodeValues: true });
                const cid = parsedCookie.find(c => c.name === 'datadome')?.value;
                const respData = e.response.data;
                const identifyStr = "var dd={";
                const slicedStr = respData.slice(respData.indexOf(identifyStr) + identifyStr.length - 1);
                const dataDomeData = JSON.parse(slicedStr.slice(0, slicedStr.indexOf("}") + 1).replace(/'/g, "\""));
                if (dataDomeData.t === 'bv') {
                    // Proxy banned
                    await utils.releaseProxyRack(proxy);
                    loginRequiredData = null;
                    retryCount ++;
                    continue;
                }
                const captchaUrl = `https://${dataDomeData.host}/captcha/?initialCid=${dataDomeData.cid}&hash=${dataDomeData.hsh}&t=fe&s=${dataDomeData.s}&referer=${dataDomeData.rr}&e=${dataDomeData.e}&cid=${cid}&dm=jd`
                const datadomeCookie = await solveEtsyDatadomeCaptcha(captchaUrl, proxy);
                cookieStr = utils.generateCookieString(utils.mergeCookies(setCookie.parse(cookieStr.split("; ")), setCookie.parse(datadomeCookie.cookie)))
                loginRequiredData = null;
                retryCount ++;
                continue;
            }
            if ((e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 429 || 
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                await utils.releaseProxyRack(proxy);
                retryCount ++;
                continue;
            }
            retryCount ++;
            continue
        }
    }
}

exports.verifyEtsyCode = async (req, res) => {
    const validateRes = await utils.validateRequestBody(req.body, ['email', 'password', 'userId', 'area', 'code', 'nnc', 'cookie', 'proxy']);
    if (!validateRes.success) {
        return res.status(400).json(validateRes);
    }

    let { userId, email, password, area, code, proxy, csrfToken, nnc, pageGuid, detectedLocale, cookie } = req.body;
    let retryCount = 0;
    while (true) {
        try {
            const url = baseApiUrl + "bespoke/member/neu/specs/Join_Neu_Controller"
            const params = {
                "log_performance_metrics": false,
                "specs": {
                    "Join_Neu_Controller": [
                        "Join_Neu_ApiSpec_Page",
                        {
                            "state": {
                                "with_action_context": false,
                                "initial_state": "sign-in",
                                "persistent": "true",
                                "from_page": baseUrl,
                                "from_action": "signin-header",
                                "form_action": "",
                                "workflow": {
                                    "identifier": "",
                                    "type": ""
                                },
                                "view_type": "page",
                                "password": "",
                                "show_social_sign_in": false,
                                "login_only": false,
                                "is_from_etsyapp": false,
                                "submit_attempt": "handle_twofactor",
                                "should_use_new_password_skin": false,
                                "should_show_order_tracking": false,
                                "workflow_identifier": "",
                                "workflow_type": "",
                                "third_party_authenticator": "",
                                "_nnc": nnc,
                                "twofactor_token": code
                            }
                        }
                    ]
                },
                "runtime_analysis": false
            }
            const headers = {
                "Accept":"*/*",
                "Accept-Encoding":"gzip, deflate, br, zstd",
                "Accept-Language":"en-US,en;q=0.9",
                "content-type": "application/json",
                'User-Agent': USER_AGENT,
                "x-csrf-token": csrfToken,
                Cookie: cookie,
                Host: "www.etsy.com",
                Origin: baseUrl.slice(0, -1),
                Referer: baseUrl + "signin?dd_referrer=",
                "X-Requested-With": "XMLHttpRequest",
                "x-recs-primary-location": "https://www.etsy.com/signin?dd_referrer=",
                "x-recs-primary-referrer": "https://www.etsy.com/signin",
                "x-etsy-protection": 1,
                "x-page-guid": pageGuid,
                "x-detected-locale": detectedLocale,
                "downlink": 0.7,
                "rtt": 1000,
                "dpr": 1,
                "priority": "u=1, i"
            }
            const resp = await axios.post(url, params, { proxy, headers });
    
            const output = resp.data?.output?.Join_Neu_Controller
            if(resp.data?.output?.Join_Neu_Controller){
                if(output.includes("aria--error")){
                    const rootDOM = HtmlParser.parse(output)
                    const message = rootDOM.querySelector("#aria--error").innerText
                    return res.status(400).json({success: false, message: message ?? Strings.errRetry})
                }
            }
            const cookieStr = this.mergeCookies(cookie, this.getCookieFromHeaders(resp.headers))
            const etsyData = await getEtsyData(resp.data?.abort_render_data?.redirect_to_url, cookieStr, userId, email, password, area, proxy);
            if(!etsyData) return res.status(400).json({success: false, message: Strings.errRetry})
            if(etsyData === Strings.errNoShopInfo) return res.status(400).json({success: false, message: Strings.errNoShopInfo})
            return res.json({success: true, data: etsyData})
        } catch (e) {
            if (e.response?.status === 403 && e.response?.headers?.server === 'DataDome' && retryCount < 3) {
                const parsedCookie = setCookie.parse(e.response.headers['set-cookie'], { decodeValues: true });
                const cid = parsedCookie.find(c => c.name === 'datadome')?.value;
                const respData = e.response.data;
                const identifyStr = "var dd={";
                const slicedStr = respData.slice(respData.indexOf(identifyStr) + identifyStr.length - 1);
                const dataDomeData = JSON.parse(slicedStr.slice(0, slicedStr.indexOf("}") + 1).replace(/'/g, "\""));
                if (dataDomeData.t === 'bv') {
                    // Proxy banned
                    await utils.releaseProxyRack(proxy);
                    retryCount ++;
                    continue;
                }
                const captchaUrl = `https://${dataDomeData.host}/captcha/?initialCid=${dataDomeData.cid}&hash=${dataDomeData.hsh}&t=fe&s=${dataDomeData.s}&referer=${dataDomeData.rr}&e=${dataDomeData.e}&cid=${cid}&dm=jd`
                const datadomeCookie = await solveEtsyDatadomeCaptcha(captchaUrl, proxy);
                cookie = utils.generateCookieString(utils.mergeCookies(setCookie.parse(cookie.split("; ")), setCookie.parse(datadomeCookie.cookie)))
                retryCount ++;
                continue;
            }
            if ((e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 429 || 
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                await utils.releaseProxyRack(proxy);
                retryCount ++;
                continue;
            }
            const message = e.response?.data?.error ?? e.message
            return res.status(400).json({ success: false, message });
        }
    }
}

const solveEtsyDatadomeCaptcha = async (captchaUrl, proxy) => {
    try {
        // const requestId = await utils.getCaptchaRequestId('https://api.capsolver.com/createTask', {
        //     clientKey: process.env.CAPSOLVER_API_KEY,
        //     "task": {
        //         "type": "DatadomeSliderTask",
        //         "websiteURL": baseUrl,
        //         "captchaUrl": captchaUrl,
        //         "proxyType": proxy.protocol,
        //         "proxyAddress": proxy.host,
        //         "proxyPort": proxy.port,
        //         "proxyLogin": proxy.auth.username,
        //         "proxyPassword": proxy.auth.password, 
        //         "userAgent": USER_AGENT
        //     },
        // });
        // const captchaToken = await utils.getCaptchaToken('https://api.capsolver.com/getTaskResult', {
        //     clientKey: process.env.CAPSOLVER_API_KEY,
        //     taskId: requestId
        // }, true);
        // return captchaToken;
        if (captchaUrl.includes("&t=bv&")) {
            throw new Error(Strings.errRetry);
        }
        const captchaParams = {
            "clientKey": process.env.TWO_CAPTCHA_API_KEY,
            "task": {
                "type": "DataDomeSliderTask",
                "websiteURL": baseUrl + "signin",
                "captchaUrl": captchaUrl,
                "proxyType": "https",
                "proxyAddress": proxy.host,
                "proxyPort": proxy.port,
                "proxyLogin": proxy.auth.username,
                "proxyPassword": proxy.auth.password,
                // "proxy": `${proxy.host}:${proxy.port}:${proxy.auth.username}:${proxy.auth.password}`,
                "userAgent": USER_AGENT
            }
        }
        const taskId = await utils.getCaptchaRequestId(URLs.CAPTCHA.TWO.createTask, captchaParams);
        if (!taskId) {
            throw new Error(Strings.errRetry);
        }
        console.log("task id: ", taskId)
        await utils.waitInMilliSec(3000);
        const solution = await utils.getCaptchaToken(URLs.CAPTCHA.TWO.getTaskResult, { clientKey: process.env.TWO_CAPTCHA_API_KEY, taskId }, true);
        if (!solution) {
            throw new Error(Strings.errRetry);
        }
        solution.cookie;
        return solution;
    } catch (e) {
        console.log("======error insolve captcha:", e)
        throw e;
    }
}

exports.getEtsyClosets_api = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ['etUserId']);
    if (!validateResp.success) {
        return res.status(400).json(validateResp);
    }
    const { etUserId, query, sectionId, offset, hideExisting } = req.query;
    try {
        if (hideExisting == 'true') {
            // get already imported items
            let sql = 'SELECT userId, country as area FROM etsy_accounts WHERE etUserId=?';
            const [results] = await promisePool.query(sql, [etUserId]);
            if (results.length === 0) {throw new Error(Strings.etAccountNotFound)}
            const { userId, area } = results[0];
            sql = `SELECT listedId FROM etsy_inventory WHERE area=? AND userId=? AND listedId IS NOT NULL AND listedId != ''`;
            let [existingIds] = await promisePool.query(sql, [area, userId]);

            const items = await this.getAllEtsyClosets(etUserId, query);
            const filtered = items.filter((item) => {
                return !existingIds.includes(item.id.toString());
            })
            return res.json({ success: true, data: {items: filtered, offset: null} });
        } else {
            const data = await this.getEtsyClosets(etUserId, query, sectionId, offset ?? 0);
            return res.json({ success: true, data });
        }
    } catch (e) {
        return res.status(400).json({ success: false, message: e.message });
    }
}

exports.getEtsyClosets = async (etUserId, query, sectionId, offset, limit = 40, sortBy = "ending_date", sortOrder = "ascending") => {
    const sql = 'SELECT cookie, shopId, isExpired FROM etsy_accounts WHERE etUserId=?';
    const [results] = await promisePool.query(sql, [etUserId]);
    if (results.length === 0) {
        throw new Error(Strings.etAccountNotFound)
    }
    const { cookie, shopId, isExpired } = results[0];
    if (isExpired) {
        throw new Error(Strings.etAccountExpired);
    }
    let retryCount = 0;
    let httpsAgent = await utils.getHttpsProxyAgent(etUserId, MARKETS.etsy);
    while (true) {
        try {
            const url = `${baseApiUrl}shop/${shopId}/listings/search?limit=${limit}&offset=${offset}&sort_field=${sortBy}&sort_order=${sortOrder}&state=active&language_id=0&query=${query ?? ''}&shop_section_id=${sectionId ?? ''}&listing_tag=&is_featured=&shipping_profile_id=&return_policy_id=&production_partner_id=&is_retail=true&is_retail_only=&is_pattern=&is_pattern_only=&is_digital=&channels=&is_waitlisted=&has_video=`;
            const headers = {
                'User-Agent': USER_AGENT,
                cookie
            }
            const resp = await axios.get(url, { headers, httpsAgent });
            const items = resp.data.map((item) => ({
                id: item.listing_id,
                title: item.title,
                description: item.description,
                currency: item.currency_code,
                price: item.price,
                imageUrl: item.images[0],
                isAvailable: item.is_available,
                createdAt: item.create_date
            }))
            return { items, offset: items.length === 0 ? null : parseInt(offset) + items.length }
        } catch (e) {
            let message;
            if (e.response?.status === 401) {
                message = Strings.etAccountExpired;
                const expiredSql = 'UPDATE etsy_accounts SET isExpired=? WHERE etUserId=?'
                pool.query(expiredSql, [true, etUserId]);
            } else if ((e.response?.status === 403 || e.response?.status === 407 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 429 || 
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                httpsAgent = await utils.updateProxy(etUserId, MARKETS.etsy);
                retryCount ++;
                continue;
            } else {
                message = e.response?.data?.error ?? e.message
            }
            throw new Error(message);
        }
    }
}

exports.getAllEtsyClosets = async (etUserId, query) => {
    const sectionId = null, limit = 100;
    let offset = 0;
    let results = [];
    
    while(true){
      try {
        const {items, offset: nextOffset} = await this.getEtsyClosets(etUserId, query, sectionId, offset, limit);
        results = [...results, ...items];
        offset = nextOffset;

        if (!offset){
          return results;
        }
      } catch(e) {
        throw new Error(e.message);
      }
    }
}

exports.getEtsyItemDetails = async (etUserId, itemId, returnAll = false) => {
    const sql = 'SELECT cookie, shopId, isExpired FROM etsy_accounts WHERE etUserId=?';
    const [results] = await promisePool.query(sql, [etUserId])
    if (results.length === 0) throw new Error(Strings.etAccountNotFound); 
    const { cookie, shopId, isExpired } = results[0];
    if (isExpired) {
        throw new Error(Strings.etAccountExpired);
    }
    let retryCount = 0;
    let httpsAgent = await utils.getHttpsProxyAgent(etUserId, MARKETS.etsy);
    while (true) {
        try {
            const headers = {
                cookie,
                'User-Agent': USER_AGENT
            }
            const resp = await axios.get(baseApiUrl + `bespoke/shop/${shopId}/listings/${itemId}/form`, { headers, httpsAgent });
            const {listing} = resp.data;
            if (returnAll) {
                return listing;
            }
            return {
                id: listing.listing_id, 
                title: listing.title,
                description: listing.description,
                price: listing.price, 
                category: listing.full_path_taxonomy_names[listing.full_path_taxonomy_names.length - 1], 
                categoryId: listing.taxonomy_id,
                categoryPath: listing.full_path_taxonomy_names,
                photos: listing.images.map(image => image), 
                tags: listing.tags, 
                materials: listing.materials, 
                currency: listing.currency_code,
                who_made: listing.who_made,
                when_made: listing.when_made,
                is_supply: listing.is_supply,
                is_vintage: listing.is_vintage,
                is_handmade: listing.is_handmade,
                is_digital: listing.is_digital,
                should_auto_renew: listing.should_auto_renew,
                is_personalizable: listing.is_personalizable,
                personalization_char_count_max: listing.personalization_char_count_max,
                personalization_is_required: listing.personalization_is_required,
                personalization_instructions: listing.personalization_instructions,
                attributes: listing.attributes,
                quantity: listing.quantity,
                sku: listing.inventory?.sku,
                type: listing.type,
                source_shipping_profile_id: listing.source_shipping_profile_id,
                return_policy_id: listing.return_policy_id,
                tariffNumber: listing.shipping_customs_settings?.tariff_code,
                item_weight: listing.item_weight,
                item_weight_unit: listing.item_weight_unit,
                item_length: listing.item_length,
                item_width: listing.item_width,
                item_height: listing.item_height,
                item_dimensions_unit: listing.item_dimensions_unit,
                production_partner_ids: listing.production_partner_ids,
                section_id: listing.section_id,
                section_name: listing.section_name,
                files: listing.files,
                has_variation_pricing: listing.has_variation_pricing,
                has_variation_quantity: listing.has_variation_quantity,
                has_variation_sku: listing.has_variation_sku,
                has_variations: listing.has_variations,
                variations: listing.variations
            };
        } catch (e) {
            let message;
            if (e.response?.status === 401) {
                message = Strings.etAccountExpired;
            } else if ((e.response?.status === 403 || e.response?.status === 407 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 429 || 
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                httpsAgent = await utils.updateProxy(etUserId, MARKETS.etsy);
                retryCount ++;
                continue;
            } else {
                message = e.response?.data?.error ?? e.message
            }
            throw new Error(message);
        }
    }
}

exports.getEtsyItemDetails_api = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ['etUserId', 'itemId']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { etUserId, itemId } = req.query;
    try {
        const itemDetails = await this.getEtsyItemDetails(etUserId, itemId);
        return res.json({ success: true, data: itemDetails });
    } catch (e) {
        return res.status(400).json({ success: false, message: e.message });
    }
}

exports.getEtsyItemTags = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ['title', 'description']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { title, description } = req.query;
    try {
        const tags = generateEtsyTags(title, description, 13);
        const strTags = tags.join(", ");
        return res.json({ success: true, data: strTags });
    } catch (e) {
        return res.status(400).json({ success: false, message: e.message });
    }
}

exports.getEtsyCategories = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ['etUserId', 'query']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { etUserId, query } = req.query;
    let retryCount = 0;
    let httpsAgent = await utils.getHttpsProxyAgent(etUserId, MARKETS.etsy);
    while (true) {
        try {
            const headers = {
                'User-Agent': USER_AGENT
            }
            const resp = await axios.get(baseApiUrl + `bespoke/public/search/seller-listing-category?q=${query}&limit=5&taxonomy_hash=eb3a8d4`, { headers, httpsAgent });
            const data = resp.data
            return res.json({
                success: true,
                data: data.map(({node}) => ({label: node.name, value: node.id, fullPath: node.full_path_names}))
            })
        } catch(e) {
            if ((e.response?.status === 403 || e.response?.status === 407 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 429 || 
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                httpsAgent = await utils.updateProxy(etUserId, MARKETS.etsy);
                retryCount ++;
                continue;
            }
            const message = e.response?.data?.error ?? e.message
            return res.status(400).json({ success: false, message });
        }
    }
    
}

exports.getEtsyItemMaker = (req, res) => {
    const data = [
        {
            label: "I did",
            value: "i_did",
        },
        {
            label: "A member of my shop",
            value: "collective",
        },
        {
            label: "Another company or person",
            value: "someone_else",
        },
    ]
    return res.json({success: true, data})
}

exports.getEtsyItemUse = (req, res) => {
    const data = [
        {
            label: "A finished product",
            value: "false",
        },
        {
            label: "A supply or tool to make things",
            value: "true",
        },
    ]
    return res.json({success: true, data})
}

exports.getEtsyItemMakeAt = (req, res) => {
    const data = [
        {
            label: "Made to order",
            value: "made_to_order",
        },
        {
            label: "2020 - 2026",
            value: "2020_2026",
        },
        {
            label: "2010 - 2019",
            value: "2010_2019",
        },
        {
            label: "2006 - 2009",
            value: "2006_2009",
        },
        {
            label: "Before 2006",
            value: "before_2006",
        },
        {
            label: "2000 - 2005",
            value: "2000_2005",
        },
        {
            label: "1990s",
            value: "1990s",
        },
        {
            label: "1980s",
            value: "1980s",
        },
        {
            label: "1970s",
            value: "1970s",
        },
        {
            label: "1960s",
            value: "1960s",
        },
        {
            label: "1950s",
            value: "1950s",
        },
        {
            label: "1940s",
            value: "1940s",
        },
        {
            label: "1930s",
            value: "1930s",
        },
        {
            label: "1920s",
            value: "1920s",
        },
        {
            label: "1910s",
            value: "1910s",
        },
        {
            label: "1900 - 1909",
            value: "1900s",
        },
    ]
    return res.json({success: true, data})
}

exports.getEtsyRenewalOptions = async (req, res) => {
    const data = [
        {
            label: "Automatic",
            value: "automatic",
        },
        {
            label: "Manual",
            value: "manual",
        },
    ]
    return res.json({success: true, data})
}

exports.getEtsyTypeOptions = async (req, res) => {
    const data = [
        {
            label: "Physical",
            value: "physical",
        },
        {
            label: "Digital",
            value: "download",
        },
    ]
    return res.json({success: true, data})
}

exports.getEtsyProperties = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ['etUserId', 'categoryId']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { etUserId, categoryId } = req.query;
    let retryCount = 0;
    let httpsAgent = await utils.getHttpsProxyAgent(etUserId, MARKETS.etsy);
    while (true) {
        try{
            const headers = {
                'User-Agent': USER_AGENT,
            }
            const { data } = await axios.get(baseApiUrl + `public/taxonomy/${categoryId}/properties?hide_legacy_properties=true&taxonomy_hash=eb3a8d4`, { headers, httpsAgent })
            return res.json({
                success: true,
                data: data.map((d) => ({
                    label: d.displayName, 
                    value: d.propertyId, 
                    isRequired: d.isRequired, 
                    supportsVariations: d.supportsVariations, 
                    isMultiValued: d.isMultiValued, 
                    maximumValuesAllowed: d.maximumValuesAllowed, 
                    possibleValues: d.possibleValues.map((pV) => ({label: pV.name, value: pV.id}))
                }))
            })
        } catch(e) {
            if ((e.response?.status === 403 || e.response?.status === 407 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 429 || 
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                httpsAgent = await utils.updateProxy(etUserId, MARKETS.etsy);
                retryCount ++;
                continue;
            }
            const message = e.response?.data?.error ?? e.message
            return res.status(400).json({ success: false, message });
        }
    }
    
}

exports.getEtsyShippingProfilesData = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ['etUserId']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { etUserId } = req.query;
    const sql = 'SELECT cookie, shopId, isExpired FROM etsy_accounts WHERE etUserId=?';
    const [results] = await promisePool.query(sql, [etUserId])
    if (results.length === 0) return res.status(400).json({ success: false, message: Strings.etAccountNotFound }); 
    const { cookie, shopId, isExpired } = results[0];
    if (isExpired) {
        return res.status(400).json({ success: false, message: Strings.etAccountExpired }); 
    }
    let retryCount = 0;
    let httpsAgent = await utils.getHttpsProxyAgent(etUserId, MARKETS.etsy);
    while (true) {
        try {
            const headers = {
                cookie,
                'User-Agent': USER_AGENT,
            }
            const { data } = await axios.get(baseApiUrl + `bespoke/shop/${shopId}/shipping-profiles-data?location=listing-manager`, { headers, httpsAgent })
            return res.json({
                success: true,
                data
            })
        } catch (e) {
            let message;
            if (e.response?.status === 401) {
                message = Strings.etAccountExpired;
            } else if ((e.response?.status === 403 || e.response?.status === 407 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 429 || 
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                httpsAgent = await utils.updateProxy(etUserId, MARKETS.etsy);
                retryCount ++;
                continue;
            } else {
                message = e.response?.data?.error ?? e.message
            }
            return res.status(400).json({ success: false, message });
        }
    }
}

exports.getEtsyCountries = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ['etUsername']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { etUsername } = req.query;
    const countries = await utils.readJsonFromFile(path.join(__dirname, "etsy_countries.json"), `ET_${etUsername}`, "getEtsyCountries")
    if(countries?.length > 0) return res.json({success: true, data: [{name: "Everywhere Else", country_id: 0}, ...countries]})
    return res.status(400).json({success: false, message: Strings.errRequest})
}

exports.getEtsyFixedDeliveryServices = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ['etUsername']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { etUsername } = req.query;
    const deliveryServices = await utils.readJsonFromFile(path.join(__dirname, "etsy_manual_delivery_services.json"), `ET_${etUsername}`, "getEtsyFixedDeliveryServices")
    if(!deliveryServices || Object.entries(deliveryServices).length === 0) return res.status(400).json({success: false, message: Strings.errRequest})
    return res.status(200).json({success: true, data: deliveryServices})
}

exports.getEtsyGeoNameSuggest = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ['etUserId', 'query']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    let { etUserId, query } = req.query;
    let retryCount = 0;
    let httpsAgent = await utils.getHttpsProxyAgent(etUserId, MARKETS.etsy);
    while (true) {
        try{
            const headers = {
                'User-Agent': USER_AGENT
            }
            const {data} = await axios.get(baseUrl + `geonamessuggest_ajax.php?search_query=${query}&language=en-GB`, {headers, httpsAgent})
            return res.json({
                success: true,
                data: data.results.map((r) => ({label: r.placename, value: r.geonamesid}))
            })
        } catch(e) {
            if ((e.response?.status === 403 || e.response?.status === 407 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 429 || 
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                httpsAgent = await utils.updateProxy(etUserId, MARKETS.etsy);
                retryCount ++;
                continue;
            }
            const message = e.response?.data?.error ?? e.message
            return res.status(400).json({ success: false, message });
        }
    }
}

exports.getEtsyPartnerQuestionData = async (req, res) => {
    const workingReason = [
        {
            label: "I don’t have the technical ability or equipment to make it entirely by myself",
            value: "no_skills_or_equipment",
        },
        {
            label: "I have outgrown my current production space",
            value: "outgrown_space",
        },
        {
            label: "I need help meeting demand for this product",
            value: "high_demand",
        },
        {
            label: "Other",
            value: "other",
        },
    ]

    const designRole = [
        {
            label: "I design everything myself",
            value: "I_design_everything",
        },
        {
            label: "I design everything, but get technical help (e.g. CAD, pattern making, etc.)",
            value: "I_get_technical_help",
        },
        {
            label: "I collaborate with my shop members to design my products",
            value: "collaborate_with_shop_members",
        },
        {
            label: "I collaborate with my production partner to design my products",
            value: "collaborate_with_prod_partner",
        },
        {
            label: "I contract with independent designers and have rights to their work",
            value: "contract_with_independent_designers",
        },
    ]

    const productionRole = [
        {
            label: "They make a component of my product, and I do the rest",
            value: "they_make_component",
        },
        {
            label: "They create a finished product that I then alter/customise",
            value: "I_alter_finished_product",
        },
        {
            label: "They create a finished product, then I add branding and packaging",
            value: "I_add_branding_and_packaging",
        },
        {
            label: "They do everything for me",
            value: "they_do_everything",
        },
    ]
    return res.json({success: true, data: {workingReason, designRole, productionRole}})
}

exports.createEtsyProductionPartner = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.body, ['etUserId', 'partnerName', 'showName', 'locationId', 'about', 'workingReason', 'designRole', 'productionRole']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    let { etUserId, partnerName, showName, descriptiveTitle, locationId, about, workingReason, workingReasonOther, designRole, productionRole } = req.body;
    const sql = 'SELECT cookie, userId, shopId, etUsername, country, isExpired FROM etsy_accounts WHERE etUserId=?';
    const [results] = await promisePool.query(sql, [etUserId]);
    if (results.length === 0) return res.status(400).json({ success: false, message: Strings.etAccountNotFound }); 
    const { etUsername, shopId, cookie, userId, country, isExpired } = results[0];
    if (isExpired) {
        return res.status(400).json({ success: false, message: Strings.etAccountExpired }); 
    }
    let retryCount = 0;
    let proxy = await utils.getPremiumResidentialProxy(userId, country, MARKETS.etsy);
    while (true) {
        try{
            const [csrfToken] = await this.getCSRFTokenAndLogging(baseUrl + `your/shops/me/tools/listings`, cookie, proxy, etUserId)
            if(!csrfToken) throw new Error("csrf not found")
            const headers = {
                cookie,
                "X-CSRF-TOKEN": csrfToken,
                'User-Agent': USER_AGENT
            }
            const params = {
                business_name: partnerName,
                show_business_name: showName,
                descriptive_title: descriptiveTitle ?? "",
                location_id: locationId,
                about_production_partner: about,
                why_working_with_partner: workingReason,
                why_working_with_partner_other: workingReasonOther ?? "",
                role_in_design_process: designRole,
                partners_role: productionRole,
            }
            const { data } = await axios.post(baseApiUrl + `shop/${shopId}/production-partner/create`, params, { headers, proxy })
            return res.json({
                success: true,
                data
            })
        } catch(e) {
            let message;
            if (e.response?.status === 401) {
                message = Strings.etAccountExpired;
            } if ((e.response?.status === 403 || e.response?.status === 407 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 429 || 
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                await utils.releaseProxyRack(proxy);
                retryCount ++;
                continue;
            } else {
                message = e.response?.data?.error ?? e.message
            }
            utils.writeLog("ET_" + etUsername, utils.safeJsonStringify(e.response?.data ?? { message: e.message }) + JSON.stringify({ method: 'createEtsyProductionPartner', userId, etUserId }));
            return res.status(400).json({ success: false, message });
        }
    }
}

exports.createEtsySection = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.body, ['etUserId', 'name']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    let { etUserId, name } = req.body;
    const sql = 'SELECT cookie, shopId, userId, country, isExpired FROM etsy_accounts WHERE etUserId=?';
    const [results] = await promisePool.query(sql, [etUserId]);
    if (results.length === 0) return res.status(400).json({ success: false, message: Strings.etAccountNotFound }); 
    const { shopId, cookie, userId, country, isExpired } = results[0];
    if (isExpired) {
        return res.status(400).json({ success: false, message: Strings.etAccountExpired }); 
    }
    let retryCount = 0;
    let proxy = await utils.getPremiumResidentialProxy(userId, country, MARKETS.etsy);
    while (true) {
        try {
            const [csrfToken] = await this.getCSRFTokenAndLogging(baseUrl + `your/shops/me/tools/listings`, cookie, proxy, etUserId)
            if(!csrfToken) throw new Error("csrf not found")
            const headers = {
                cookie,
                "X-CSRF-TOKEN": csrfToken,
                "X-Requested-With": "XMLHttpRequest",
                'User-Agent': USER_AGENT
            }
            const params = {
                name
            }
            const {data} = await axios.post(baseApiUrl + `shop/${shopId}/sections`, params, {headers, proxy})
            return res.json({
                success: true,
                data
            })
        } catch(e) {
            let message;
            if (e.response?.status === 401) {
                message = Strings.etAccountExpired;
            } else if ((e.response?.status === 403 || e.response?.status === 407 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 429 || 
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                await utils.releaseProxyRack(proxy);
                retryCount ++;
                continue;
            } else {
                message = e.response?.data?.error ?? e.message
            }
            return res.status(400).json({ success: false, message });
        }
    }
    
}

exports.getEtsyMailClasses = (req, res) => {
    const data = [
        {
            label: "USPS Priority Mail Express",
            value: {
                "mail_class_id": "usps|priority_express",
                "mail_class_name": "USPS Priority Mail Express",
                "mail_class": "priority_express",
                "delivery_time": "1-2 days",
                "shipping_carrier_id": 1,
                "shipping_carrier_slug": "usps",
                "shipping_carrier_name": "USPS",
                "is_domestic": true,
                "is_usa": false,
                "description": "Includes Delivery and Signature Confirmation, $100 insurance.",
                "max_savings": 16.89999999999999857891452847979962825775146484375,
                "insurance_included": 100
            }
        },
        {
            label: "USPS Priority Mail",
            value: {
                "mail_class_id": "usps|priority",
                "mail_class_name": "USPS Priority Mail",
                "mail_class": "priority",
                "delivery_time": "1-3 days",
                "shipping_carrier_id": 1,
                "shipping_carrier_slug": "usps",
                "shipping_carrier_name": "USPS",
                "is_domestic": true,
                "is_usa": false,
                "description": "Includes Delivery Confirmation, $100 insurance.",
                "max_savings": 46.89999999999999857891452847979962825775146484375,
                "insurance_included": 100
            }
        },
        {
            label: "USPS First-Class Mail",
            value: {
                "mail_class_id": "usps|first_class",
                "mail_class_name": "USPS First-Class Mail",
                "mail_class": "first_class",
                "delivery_time": "1-5 days",
                "shipping_carrier_id": 1,
                "shipping_carrier_slug": "usps",
                "shipping_carrier_name": "USPS",
                "is_domestic": true,
                "is_usa": false,
                "description": "Etsy's rate includes Delivery Confirmation. USPS charges extra for it.",
                "max_savings": 35.7000000000000028421709430404007434844970703125,
                "insurance_included": null
            }
        },
        {
            label: "USPS Media Mail",
            value: {
                "mail_class_id": "usps|media_mail",
                "mail_class_name": "USPS Media Mail",
                "mail_class": "media_mail",
                "delivery_time": "2-8 days",
                "shipping_carrier_id": 1,
                "shipping_carrier_slug": "usps",
                "shipping_carrier_name": "USPS",
                "is_domestic": true,
                "is_usa": false,
                "description": "<a href=\"https:\/\/www.etsy.com\/shipping\/help\/us-media-mail\" target=\"_blank\">Only for sending educational media.<\/a> Etsy's rate includes Delivery Confirmation. USPS charges extra for it.",
                "max_savings": null,
                "insurance_included": null
            }
        },
        {
            label: "USPS Parcel Select Ground",
            value: {
                "mail_class_id": "usps|parcel_select",
                "mail_class_name": "USPS Parcel Select Ground",
                "mail_class": "parcel_select",
                "delivery_time": "2-5 days",
                "shipping_carrier_id": 1,
                "shipping_carrier_slug": "usps",
                "shipping_carrier_name": "USPS",
                "is_domestic": true,
                "is_usa": false,
                "description": "Includes Delivery Confirmation.",
                "max_savings": null,
                "insurance_included": null
            }
        },
        {
            label: "USPS Priority Mail Express International",
            value: {
                "mail_class_id": "usps|priority_express_international",
                "mail_class_name": "USPS Priority Mail Express International",
                "mail_class": "priority_express_international",
                "delivery_time": "3-5 days",
                "shipping_carrier_id": 1,
                "shipping_carrier_slug": "usps",
                "shipping_carrier_name": "USPS",
                "is_domestic": false,
                "is_usa": false,
                "description": "Includes Delivery Confirmation, $200 insurance.",
                "max_savings": null,
                "insurance_included": 200
            }
        },
        {
            label: "USPS Priority Mail International",
            value: {
                "mail_class_id": "usps|priority_international",
                "mail_class_name": "USPS Priority Mail International",
                "mail_class": "priority_international",
                "delivery_time": "6-10 days",
                "shipping_carrier_id": 1,
                "shipping_carrier_slug": "usps",
                "shipping_carrier_name": "USPS",
                "is_domestic": false,
                "is_usa": false,
                "description": "Includes Delivery Confirmation, indemnity insurance.",
                "max_savings": 9.800000000000000710542735760100185871124267578125,
                "insurance_included": null
            },
        },
        {
            label: "Standard International",
            value: {
                "mail_class_id":"usps|first_class_international_package",
                "mail_class_name":"Standard International",
                "mail_class":"first_class_international_package",
                "delivery_time":"","shipping_carrier_id":1,
                "shipping_carrier_slug":"usps",
                "shipping_carrier_name":"USPS",
                "is_domestic":false,
                "is_usa":false,
                "description":"Includes Delivery Confirmation to <a href=\"\/shipping\/help\/international-first-class-mail#additional-services\" target=\"_blank\">select countries<\/a>.","max_savings":null,
                "insurance_included":null,
                "alternate_name":"Global Postal Shipping or USPS First Class International"
            }
        }
    ]
    return res.json({success: true, data})
}

exports.getEtsyUpgradesDeliveryServices = async (req, res) => {
    const data = {
        domestic: [
            {
                label: "USPS Priority Mail (1-3 business days)",
                value: "1-priority",
            },
            {
                label: "USPS First-Class Mail (1-5 business days)",
                value: "1-first_class",
            },
            {
                label: "USPS Media Mail (2-8 business days)",
                value: "1-media_mail",
            },
            {
                label: "USPS Parcel Post (2-8 business days)",
                value: "1-parcel_post",
            },
            {
                label: "USPS Parcel Select Ground (2-5 business days)",
                value: "1-parcel_select",
            },
            {
                label: "USPS Priority Mail Express (1-2 business days)",
                value: "1-priority_express",
            },
            {
                label: "FedEx Home Delivery® (1-7 business days)",
                value: "3-home_delivery",
            },
            {
                label: "FedEx Express Saver® (3 business days)",
                value: "3-express_saver",
            },
            {
                label: "FedEx First Overnight® (1 business day)",
                value: "3-first_overnight",
            },
            {
                label: "FedEx Ground® (1-5 business days)",
                value: "3-ground",
            },
            {
                label: "FedEx Priority Overnight® (1 business day)",
                value: "3-priority_overnight",
            },
            {
                label: "FedEx SmartPost® (2-7 business days)",
                value: "3-smart_post",
            },
            {
                label: "FedEx Standard Overnight® (1 business day)",
                value: "3-standard_overnight",
            },
            {
                label: "FedEx 2Day® (2 business days)",
                value: "3-two_day",
            },
            {
                label: "FedEx 2Day® AM (2 business days)",
                value: "3-two_day_am",
            },
            {
                label: "FedEx Freight® Priority (1-3 business days)",
                value: "3-freight_priority",
            },
            {
                label: "FedEx Freight® Economy (3-6 business days)",
                value: "3-freight_economy",
            },
            {
                label: "UPS Expedited® (2 business days)",
                value: "2-expedited",
            },
            {
                label: "UPS Express® (1 business day)",
                value: "2-express",
            },
            {
                label: "UPS® Ground (1-5 business days)",
                value: "2-ground",
            },
            {
                label: "UPS® Ground Saver (2-3 business days)",
                value: "2-ground_saver",
            },
            {
                label: "UPS Next Day Air® (1 business day)",
                value: "2-next_day_air",
            },
            {
                label: "UPS Next Day Air Saver® (1 business day)",
                value: "2-next_day_air_saver",
            },
            {
                label: "UPS 2nd Day Air A.M.® (2 business days)",
                value: "2-second_day_air_am",
            },
            {
                label: "UPS 3 Day Select® (3 business days)",
                value: "2-three_day_select",
            },
            {
                label: "UPS 2nd Day Air® (2 business days)",
                value: "2-two_day",
            },
            {
                label: "UPS® Express Early (1-3 business days)",
                value: "2-express_early",
            },
            {
                label: "UPS Next Day Air® Early (1 business day)",
                value: "2-next_day_air_early",
            },
            {
                label: "UPS® Freight (1-5 business days)",
                value: "2-freight",
            },
            {
                label: "UPS SurePost® (2-6 business days)",
                value: "2-surepost",
            },
            {
                label: "DHL Expedited (2-5 business days)",
                value: "4-dhl_expedited",
            },
            {
                label: "DHL Expedited Max (2-3 business days)",
                value: "4-dhl_expedited_max",
            },
            {
                label: "DHL Ground (3-8 business days)",
                value: "4-dhl_ground",
            },
        ],
        international: [
            {
                label: "USPS Priority Mail International (6-10 business days)",
                value: "1-priority_international",
            },
            {
                label: "USPS Priority Mail Express International (3-5 business days)",
                value: "1-priority_express_international",
            },
            {
                label: "USPS First Class Mail International (times vary)",
                value: "1-first_class_international",
            },
            {
                label: "USPS Express Mail International (1-3 business days)",
                value: "1-express_international",
            },
            {
                label: "FedEx International Economy® (2-5 business days)",
                value: "3-international_economy",
            },
            {
                label: "FedEx International Priority® (1-3 business days)",
                value: "3-international_priority",
            },
            {
                label: "FedEx International Ground® (2-7 business days)",
                value: "3-international_ground",
            },
            {
                label: "FedEx International First® (1-3 business days)",
                value: "3-international_first",
            },
            {
                label: "UPS® Standard",
                value: "2-international_standard",
            },
            {
                label: "UPS Worldwide Expedited® (2-5 business days)",
                value: "2-worldwide_expedited",
            },
            {
                label: "UPS Worldwide Saver® (1-3 business days)",
                value: "2-worldwide_saver",
            },
            {
                label: "UPS Worldwide Express® (1-3 business days)",
                value: "2-worldwide_express",
            },
            {
                label: "UPS Worldwide Express®(NA1)",
                value: "2-worldwide_express_na1",
            },
            {
                label: "DHL EXPRESS 9:00 (1 business day)",
                value: "4-express_9_00",
            },
            {
                label: "DHL EXPRESS 10:00 (1 business day)",
                value: "4-express_10_30",
            },
            {
                label: "DHL EXPRESS 12:00 (1 business day)",
                value: "4-express_12_00",
            },
            {
                label: "DHL Express Worldwide (1-5 business days)",
                value: "4-express_worldwide",
            },
            {
                label: "DHL EXPRESS ENVELOPE (1 business day)",
                value: "4-express_envelope",
            },
        ],
    }
    return res.json({success: true, data})
}

exports.getEtsyShopSummary = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ['etUserId']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    let { etUserId } = req.query;
    const sql = 'SELECT cookie, shopId, isExpired FROM etsy_accounts WHERE etUserId=?';
    const [results] = await promisePool.query(sql, [etUserId])
    if (results.length === 0) return res.status(400).json({ success: false, message: Strings.etAccountNotFound }); 
    const { shopId, cookie, isExpired } = results[0];
    if (isExpired) {
        return res.status(400).json({ success: false, message: Strings.etAccountExpired }); 
    }
    let retryCount = 0;
    let httpsAgent = await utils.getHttpsProxyAgent(etUserId, MARKETS.etsy);
    while (true) {
        try {
            const headers = {
                cookie,
                'User-Agent': USER_AGENT
            }
            const {data} = await axios.get(baseApiUrl + `shop/${shopId}/summary`, {headers, httpsAgent})
            return res.json({
                success: true,
                data,
            })
        } catch(e) {
            let message;
            if (e.response?.status === 401) {
                message = Strings.etAccountExpired;
            } else if ((e.response?.status === 403 || e.response?.status === 407 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 429 || 
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                httpsAgent = await utils.updateProxy(etUserId, MARKETS.etsy);
                retryCount ++;
                continue;
            } else {
                message = e.response?.data?.error ?? e.message;
            }
            return res.status(400).json({ success: false, message });
        }
    }
}

exports.createEtsyReturnsPolicy = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.body, ['etUserId', 'acceptsExchanges', 'acceptsReturns']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    let { etUserId, acceptsExchanges, acceptsReturns, returnDeadline } = req.body;
    const sql = 'SELECT cookie, userId, shopId, etUsername, country, isExpired FROM etsy_accounts WHERE etUserId=?';
    const [results] = await promisePool.query(sql, [etUserId])
    if (results.length === 0) return res.status(400).json({ success: false, message: Strings.etAccountNotFound }); 
    const { etUsername, shopId, cookie, userId, country, isExpired } = results[0];
    if (isExpired) {
        return res.status(400).json({ success: false, message: Strings.etAccountExpired }); 
    }
    let retryCount = 0;
    let proxy = await utils.getPremiumResidentialProxy(userId, country, MARKETS.etsy);
    while (true) {
        try{
            const [csrfToken] = await this.getCSRFTokenAndLogging(baseUrl + `your/shops/me/tools/listings`, cookie, proxy, etUserId)
            if (!csrfToken) throw new Error("csrf not found")
            const headers = {
                cookie,
                "x-csrf-token": csrfToken,
                'User-Agent': USER_AGENT
            }
            const params = {
                return_policy: {
                    accepts_exchanges: acceptsExchanges,
                    accepts_returns: acceptsReturns,
                    return_deadline: !acceptsExchanges && !acceptsReturns ? null : returnDeadline,
                }
            }
            const {data} = await axios.post(baseApiUrl + `shop/${shopId}/returns/create-policy`, params, {headers, proxy})
            return res.json({
                success: true,
                data,
            })
        } catch(e) {
            let message;
            if (e.response?.status === 401) {
                message = Strings.etAccountExpired;
            } else if ((e.response?.status === 403 || e.response?.status === 407 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 429 || 
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                await utils.releaseProxyRack(proxy);
                retryCount ++;
                continue;
            } else {
                message = e.response?.data?.error ?? e.message;
            }
            utils.writeLog("ET_" + etUsername, utils.safeJsonStringify(e.response?.data ?? { message: e.message }) + JSON.stringify({ method: 'createEtsyReturnsPolicy', userId, etUserId }));
            return res.status(400).json({ success: false, message });
        }
    }

}

exports.getEtsyReturnTimeFrame = (req, res) => {
    const timeFrame = [
        {
            label: "7 days of delivery",
            value: "7",
        },
        {
            label: "14 days of delivery",
            value: "14",
        },
        {
            label: "21 days of delivery",
            value: "21",
        },
        {
            label: "30 days of delivery",
            value: "30",
        },
        {
            label: "45 days of delivery",
            value: "45",
        },
        {
            label: "60 days of delivery",
            value: "60",
        },
        {
            label: "90 days of delivery",
            value: "90",
        },
    ]
    return res.json({success: true, data: timeFrame})
}

exports.getEtsyShippingType = (req, res) => {
    const data = [
        {
            label: "Calculate them for me (Recommended)",
            value: "calculated",
        },
        {
            label: "I'll enter fixed prices manually",
            value: "manual",
        },
    ]
    return res.json({success: true, data})
}

exports.getEtsyShippingProcessingTime = (req, res) => {
    const data = [
        {
            label: "1 day",
            value: "1-1",
        },
        {
            label: "1-2 days",
            value: "1-2",
        },
        {
            label: "1-3 days",
            value: "1-3",
        },
        {
            label: "3-5 days",
            value: "3-5",
        },
        {
            label: "5-7 days",
            value: "5-7",
        },
        {
            label: "Custom range",
            value: "custom",
        },
    ]
    return res.json({success: true, data})
}

exports.getEtsyPostalAddresses = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ['etUserId']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { etUserId } = req.query;
    const sql = 'SELECT cookie, userId, etUsername, country, isExpired FROM etsy_accounts WHERE etUserId=?';
    const [results] = await promisePool.query(sql, [etUserId]);
    if (results.length === 0) return res.status(400).json({ success: false, message: Strings.etAccountNotFound }); 
    const { cookie, isExpired } = results[0];
    if (isExpired) {
        return res.status(400).json({ success: false, message: Strings.etAccountExpired }); 
    }
    let retryCount = 0;
    let httpsAgent = await utils.getHttpsProxyAgent(etUserId, MARKETS.etsy);
    while (true) {
        try {
            const headers = {
                cookie,
                'User-Agent': USER_AGENT,
            }
            const resp = await axios.get(baseApiUrl + `users/${etUserId}/postal_addresses?limit=50`, {headers, httpsAgent})
            const {data} = resp.data
            return res.json({
                success: true,
                data: data.map(address => ({label: `${address.recipient_name}\n${address.line1}\n${address.city}, ${address.postal_code}\n${address.country_code}`, value: address.id, countryCode: address.country_code}))
            })
        } catch(e) {
            let message;
            if (e.response?.status === 401) {
                message = Strings.etAccountExpired;
            } else if ((e.response?.status === 403 || e.response?.status === 407 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 429 || 
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                httpsAgent = await utils.updateProxy(etUserId, MARKETS.etsy);
                retryCount ++;
                continue;
            } else {
                message = e.response?.data?.error ?? e.message;
            }
            
            return res.status(400).json({ success: false, message });
        }
    }
}

exports.getEtsyShippingLabels = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ['labelType']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { labelType } = req.query;
    const shippingLabels = await fs.readJSON('etsy_apis/etsy-shipping-labels.json');
    const label = shippingLabels.data?.find(label => label.label_type === labelType);
    return res.json({
        success: true,
        data: label?.seller_price
    })
}

exports.sendEtsyBeacon = async (etUserId, cookie, shopId, logging) => {
    let httpsAgent = await utils.getHttpsProxyAgent(etUserId, MARKETS.etsy);
    let retryCount = 0;
    while (true) {
        try {
            const headers = {
                cookie,
                'User-Agent': USER_AGENT,
                "Content-Type": "text/plain;charset=UTF-8",
            }
            const edit_session_id = `create:${shopId}:${Date.now()}:0`
            const payload = {
                "events": [
                    {
                        "attempted_send_beacon": true,
                        "edit_session_id": edit_session_id,
                        "event_name": "listing_edit_image_upload_init",
                        "guid": logging.page_guid,
                        "mode": "create",
                        "num_images": 1,
                        "shop_shop_id": shopId
                    }
                ],
                "shared": {...logging}
            }
            await axios.post(baseUrl + "bcn/beacon", payload, {headers, httpsAgent})
            return edit_session_id;
        } catch (e) {
            if ((e.response?.status === 403 || e.response?.status === 407 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 429 || 
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                httpsAgent = await utils.updateProxy(etUserId, MARKETS.etsy);
                retryCount ++;
                continue;
            }
            return null
        }
    }
    
}

exports.publishEtsyPhotos = async (etUserId, csrfToken, fileDir, assets, isFile = false) => {
    const sql = 'SELECT cookie, shopId, isExpired FROM etsy_accounts WHERE etUserId=?'
    const [results] = await promisePool.query(sql, [etUserId]);
    if (results.length === 0) throw new Error(Strings.etAccountNotFound);
    const { cookie, shopId, isExpired } = results[0];
    if (isExpired) {
        throw new Error(Strings.etAccountExpired); 
    }
    const photoIds = await Bluebird.map(assets, async asset => {
        let retryCount = 0;
        let httpsAgent = await utils.getHttpsProxyAgent(etUserId, MARKETS.etsy);
        while (true) {
            try {
                const fileName = _.last(_.split(asset, '/'));
                const filePath = fileDir + '/' + fileName;
                const formData = new FormData()
                formData.append("Content-Type", mime.lookup(filePath) ? mime.lookup(filePath) : "image/png")
                formData.append(isFile ? "name" : "filename", fileName)
                formData.append("Content-Disposition", "form-data")
                formData.append(isFile ? "file" : "image", fs.createReadStream(filePath))
                const headers = {
                    cookie,
                    'User-Agent': USER_AGENT,
                    "Content-Type": "multipart/form-data",
                    "X-CSRF-TOKEN": csrfToken,
                    ...formData.getHeaders()
                }
                const resp = await axios.post(`${baseApiUrl}shop/${shopId}/${isFile ? "mission-control/listing-editor/files" : "listings/images"}`, formData, { headers, httpsAgent })
                return isFile ? resp.data.file_id : resp.data.image_id;
            } catch (e) {
                let message;
                if (e.response?.status === 401) {
                    message = Strings.etAccountExpired;
                }
                if ((e.response?.status === 403 || e.response?.status === 407 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 429 || 
                    e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                    httpsAgent = await utils.updateProxy(etUserId, MARKETS.etsy);
                    retryCount ++;
                    continue;
                } else {
                    message = e.response?.data?.error ?? e.message;
                }
                throw new Error(message);
            }
        }
    })
    return photoIds;
}

const getEtsyMarketplaceMessaging = async (etUserId, cookie, itemMaker, itemUse, itemMakeAt) => {
    let retryCount = 0;
    let httpsAgent = await utils.getHttpsProxyAgent(etUserId, MARKETS.etsy);
    while (true) {
        try {
            const headers = {
                cookie,
                'User-Agent': USER_AGENT,
            }
            const resp = await axios.get(baseApiUrl + `public/shops/marketplace-messaging?who_made=${itemMaker}&when_made=${itemMakeAt}&is_supply=${itemUse}`, {headers, httpsAgent})
            return resp.data
        } catch (e) {
            if ((e.response?.status === 403 || e.response?.status === 407 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 429 || 
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                httpsAgent = await utils.updateProxy(etUserId, MARKETS.etsy);
                retryCount ++;
                continue;
            }
            return null
        }
    }
    
}

const downloadEtsyFiles = async (files, inventoryId) => {
    const invDir = 'public/assets/inventory/' + inventoryId;
    await Bluebird.map(files, async file => {
        try {
            let fileName = _.last(_.split(file, '/'));
            const signedUrl = await utils.getS3SignedUrl(file); 
            await utils.downloadFile(signedUrl, invDir, fileName);
            return fileName;
        } catch (e) {
            return null;
        }
    })
}

exports.publishOnEtsy = async (params) => {
    let { userId, etUserId, postPayload, assets, inventoryId, area, publishType } = params;
    assets = _.filter(assets, asset => {
        const fileExt = _.last(_.split(asset, '.'));
        return IMAGE_EXTENSIONS.includes(_.toLower(fileExt));
    });
    assets = _.take(assets, UPLOAD_ASSETS_LIMIT.ETSY.IMAGE);
    
    const listingMarket = `${MARKETS.etsy}_${area}`
    const isAvailableToPublish = await utils.isAvailableToCrosslist(userId, inventoryId);
    if (!isAvailableToPublish) {
        utils.updatePublishLog(inventoryId, null, { reason: Strings.outOfCredits, market: listingMarket });
        throw new Error(Strings.outOfCredits);
    }

    const { 
        title, 
        description, 
        itemMaker, 
        itemUse, 
        itemMakeAt, 
        renewal, 
        type, 
        materials, 
        tags, 
        personalization, 
        category, 
        otherProperties, 
        listingPrice,
        quantity, 
        sku, 
        tariffNumber, 
        weight,
        weightLb,
        weightOz,
        length, 
        height, 
        width, 
        productionPartners, 
        section, 
        returns, 
        delivery 
    } = postPayload
    let sql = 'SELECT cookie, etUsername, country, shopId, isExpired FROM etsy_accounts WHERE etUserId=?; ' + 
                'SELECT listedMarkets, incompleteMarkets FROM inventory WHERE id=?; SELECT listedId FROM etsy_inventory WHERE inventoryId=? AND area=?';
    const [results] = await promisePool.query(sql, [etUserId, inventoryId, inventoryId, area]);
    if (results[0]?.length === 0) throw new Error(Strings.etAccountNotFound); 
    if (results[1]?.length === 0 ){
        throw new Error(Strings.inventoryDataNotFound);
    }
    const { etUsername, cookie: prevCookie, shopId, isExpired } = results[0][0];
    let cookie = prevCookie;
    if (isExpired) {
        throw new Error(Strings.etAccountExpired); 
    }
    const { listedMarkets: strListed } = results[1][0];
    const listedId = results[2]?.[0]?.listedId;
    if (publishType !== PUBLISHING_TYPE.edit) {
        let arrListed = strListed ? JSON.parse(strListed) : [];
        if (arrListed.includes(listingMarket) && !!listedId) {
            let arrIncompleteMarkets = results[1][0].incompleteMarkets ? JSON.parse(results[1][0].incompleteMarkets) : [];
            arrIncompleteMarkets = arrIncompleteMarkets.filter(value => value !== listingMarket);
            sql = 'UPDATE inventory SET status=?, incompleteMarkets=? WHERE id=?'
            pool.query(sql, [LISTING_STATUS.active, JSON.stringify(arrIncompleteMarkets), inventoryId]);
            return;
        }
    }
    let postParams, csrfToken, logging;
    let httpsAgent = await utils.getHttpsProxyAgent(etUserId, MARKETS.etsy);
    let retryCount = 0;
    while (true) {
        try {
            const proxy = await utils.getPremiumResidentialProxy(userId, area, MARKETS.etsy);
            console.log("===== invoke getCSRFTokenAndLogging in Etsy Publishing:", {etUserId})
            const result = await this.getCSRFTokenAndLogging(baseUrl + `your/shops/me/tools/listings`, cookie, proxy, etUserId)
            csrfToken = result[0];
            logging = result[1];
            cookie = result[2];
             
            const edit_session_id = await this.sendEtsyBeacon(etUserId, cookie, shopId, logging)
            if(!edit_session_id) {
                throw new Error(Strings.etAccountNotFound); 
            }
            const downloadDir = 'public/assets/inventory/' + inventoryId;
            if (!(await fs.exists(downloadDir))) {
                throw new Error(Strings.errMediaNotFound);
            }
            let photos = await this.publishEtsyPhotos(etUserId, csrfToken, downloadDir, assets)
            let files = postPayload.files?.map((file) => file.s3Key) ?? []
            if(files.length > 0) {
                await downloadEtsyFiles(files, inventoryId)
                files = await this.publishEtsyPhotos(etUserId, csrfToken, downloadDir, files, true)
            }
            if(!photos || photos.length === 0 || !files) throw new Error(Strings.errImageUpload);
            const marketPlaceMessaging = await getEtsyMarketplaceMessaging(etUserId, cookie, itemMaker, itemUse, itemMakeAt)
            if(!marketPlaceMessaging) throw new Error(Strings.errRequest);
            const {is_handmade, is_supply, is_vintage} = marketPlaceMessaging
            
            let updatedAttributes;
            if (publishType === PUBLISHING_TYPE.edit) {
                updatedAttributes = otherProperties.map((attribute) => {
                    delete attribute.property_name
                    // delete attribute.ott_value_qualifier
                    attribute.values = attribute.values.map((value) => {
                        delete value.value_id
                    return value
                    })
                    attribute.values = attribute.values.filter(value => value.ott_value_id != 0);
                    return attribute
                });
                updatedAttributes = updatedAttributes.filter(attribute => attribute.values.length > 0);
            }
            postParams = {
                "edit_session_id": edit_session_id,
                "quantity": parseInt(quantity),
                "who_made": itemMaker,
                "when_made": itemMakeAt,
                "is_supply": is_supply,
                "core_details": {
                    "when_made": itemMakeAt,
                    "who_made": itemMaker,
                    "is_supply": is_supply,
                    "is_handmade": is_handmade,
                    "is_vintage": is_vintage,
                    "listing_readiness": null,
                    "listing_readiness_expanded": [],
                    "listing_readiness_free_text": "",
                    "has_listing_readiness_survey_response": false,
                    "listing_type": type,
                    "production_partner_ids": productionPartners,
                    "marketplace_category": null,
                    "has_shipping_profile": type !== "physical" ? null : true,   //double check
                    "has_variations": type !== "physical" ? null : false,         //temperarily do not support variations
                    "digital_fulfillment": type !== "physical" && itemMakeAt === "made_to_order" ? 1 : 0,
                    "how_made": null,
                    "what_tools": null,
                    "what_content": null
                },
                "price": Math.round(parseFloat(listingPrice) * 100),
                "file_ids": files,
                "title": utils.removeInvisibleSpace(title).trim(),
                "description": utils.removeInvisibleSpace(description).trim(),
                // "digital_fulfillment": type !== "physical" && itemMakeAt === "made_to_order" ? 1 : 0,
                "tags": tags.length === 0 ? [] : _.compact(tags.split(",").map(item => item.trim())),
                "materials": materials.length === 0 ? [] : materials.split(","),
                "taxonomy_id": parseInt(category),
                "variations": { // temperarily do not support variations
                    "tables": [], // implement it later
                    "configuration": {
                        "configuration_properties": [], // implement it later 
                        "quantity": parseInt(quantity), //check if correct (sum of quantity in variation is supposed)
                        "sku": sku,
                        "price": Math.round(parseFloat(listingPrice) * 100),
                        "readiness_state_id": null,
                        // "min_price": listingPrice, //check if correct (min of prices in variation is supposed)
                    },
                    "images": []
                },
                "translations": [],
                "attributes": publishType !== PUBLISHING_TYPE.edit ? otherProperties : updatedAttributes,
                "item_weight": area == "us" ? (!!weight ? parseFloat(weight) : null) : (!!weightLb ? parseFloat(weightLb) : null),
                "item_weight_unit": area == "us" ? "oz" : "kg",
                "item_length": !!length ? parseFloat(length) : null ,
                "item_width": !!width ? parseFloat(width) : null,
                "item_height": !!height ? parseFloat(height) : null,
                "item_dimensions_unit": area == "us" ? "in" : "cm",
                "should_auto_renew": renewal === "automatic",
                "display_unit_price": false,
                "compliance_summary": null,
                "channels": [ //double check this field
                    "etsy.com"
                ],
                "publish": true,
                "is_waitlist_enabled": false,
                "should_advertise": true,
                "video": { // double check this field
                    "video_type": "empty",
                    "videos_were_deleted": false
                },
                "listing_images": photos.map((photo) => ({"image_id": photo, "alt_text": null})),
                "shipping_customs_settings": (!!tariffNumber && type === "physical") ? {
                    "tariff_code": tariffNumber
                } : null,
                "return_policy_id": type !== "physical" ? null : returns,
                "is_make_an_offer_enabled": true,
                "production_cost": null,
                "sku": sku,
                "personalization": {
                    "is_personalizable": !!personalization?.enabled,
                    "personalization_instructions": personalization?.instruction,
                    "personalization_char_count_max": personalization?.charLimit,
                    "personalization_is_required": personalization?.required,
                    "personalization_price_diff": null
                },
                "section_id": section,
                "source_shipping_profile_id": type !== "physical" ? null : delivery,
                "item_weight_primary": !!weightLb ? weightLb : null,
                "item_weight_secondary": (area == "us" && !!weightOz) ? weightOz : null,
                "pattern": {
                    "title": null,
                    "description": null,
                    "is_title_edit_enabled": false,
                    "is_description_edit_enabled": false
                },
                "eligibility": {
                    "flags": {
                        "listing_process.pattern_settings": true,
                        "listing_process.listing_translations": true,
                        "listing_process.primary_and_secondary_item_weight": true,
                        "listing_process.sunset_legacy": true,
                        "grace.back_in_stock_notifications": false,
                        "perso_engine.query_taxo_classifier_seldon.seller_use_seldon": true,
                        "shipping_cost_preview_in_modern_listing_form": false,
                        "listing_process.how_its_made_properties": false
                    }
                }
            }
            break;
        } catch (e) {
            console.error("===== Etsy publish err:", e.message);
            if (e.message === 'Invalid nonce' && retryCount < 3) {
                httpsAgent = await utils.updateProxy(etUserId, MARKETS.etsy);
                retryCount ++;
                continue;
            }
            break;
        }
    }
    
    if (!postParams) {
        throw new Error(Strings.unknownError);
    }
    retryCount = 0;
    
    while (true) {
        try {
            const headers = {
                "Accept": "*/*",
                "Accept-Encoding": "gzip, deflate, br, zstd",
                "Accept-Language": "en-US,en;q=0.9",
                "Cache-Control": "no-cache",
                "Content-Type": "application/json",
                "Referer": baseApiUrl + `bespoke/shop/${shopId}/listing-editor-data/create`,
                "X-Transform-Response": "camel-case",
                "X-Detected-Locale": logging.detected_currency_code + "|" + logging.detected_language + "|" + logging.detected_region,

                cookie,
                "User-Agent": USER_AGENT,
                "X-Page-GUID": logging.page_guid,
                "X-Requested-With": "XMLHttpRequest",
                "x-csrf-token": csrfToken,
            }
            let endpoint;
            if (publishType === PUBLISHING_TYPE.edit){
                endpoint = baseApiUrl + `bespoke/shop/${shopId}/listing-editor-data/${listedId}`;
                // console.log("=====endpoint:", endpoint);
                // console.log("=====payload:", postParams);
                await axios.patch(endpoint, postParams, {headers, httpsAgent});
                utils.writeLog('ET_' + etUsername, 'Updated On Etsy: ' + JSON.stringify({inventoryId, editedId: listedId}));
                break;
            }

            endpoint = baseApiUrl + `bespoke/shop/${shopId}/listing-editor-data/create`;
            const resp = await axios.post(endpoint, postParams, {headers, httpsAgent})
            const {listing} = resp.data;
            const {listingId: postId, title, url} = listing;
            let queryArr = [];
            let queryParams = [];
            
            const { listedMarkets, incompleteMarkets } = await new Promise((resolve) => {
                const sql = 'SELECT listedMarkets, incompleteMarkets FROM inventory WHERE id=?'
                pool.query(sql, [inventoryId], (err, results) => {
                    if (err) throw err;
                    resolve(results[0]);
                });
            });

            let arrListedMarkets = listedMarkets ? JSON.parse(listedMarkets) : [];
            let arrIncompleteMarkets = incompleteMarkets ? JSON.parse(incompleteMarkets) : [];
            
            arrListedMarkets.push(listingMarket);
            arrIncompleteMarkets = arrIncompleteMarkets.filter( value => value !== listingMarket);

            let strStatus = LISTING_STATUS.active;
            queryArr.push('UPDATE inventory SET status=?, listedMarkets=?, incompleteMarkets=? WHERE id=?');
            queryParams = [strStatus, JSON.stringify(arrListedMarkets), JSON.stringify(arrIncompleteMarkets), inventoryId];
            
            queryArr.push('UPDATE etsy_inventory SET listedId=?, existing=1, delistStatus=NULL, updatedAt=NOW(), updatedBy="user" WHERE inventoryId=?');
            queryParams = [...queryParams, postId, inventoryId]
            await promisePool.query(_.join(queryArr, ';'), queryParams)
            utils.writeLog('ET_' + etUsername, 'Published On Etsy: ' + JSON.stringify({ inventoryId, postId }));
            break;
        } catch(e) {
            let message = e.message;
            if (e.response?.status === 401) {
                message = Strings.etAccountExpired;
            } else if ((e.response?.status === 403 || e.response?.status === 407 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 429 || 
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                httpsAgent = await utils.updateProxy(etUserId, MARKETS.etsy);
                retryCount ++;
                continue;
            } else {
                if (e.response?.data?.error) {
                    message = e.response?.data?.error;
                } else {
                    message = e.response?.data[0]?.message ? e.response?.data[0]?.message + "\n type: " + e.response?.data[0]?.type + "\n errors from: " + e.response?.data[0]?.path : e.message;
                    message = e.response?.data?.errors[0]?.message ? e.response?.data?.errors[0]?.message + "\n type: " + e.response?.data?.errors[0]?.type + "\n errors from: " + e.response?.data?.errors[0]?.path : message;
                }
                if (message.includes("Oh dear, you cannot sell this item on Etsy")){
                    message = message + "\n It appears that the Production Partner for the item was not selected correctly."
                }
            }
            console.log("=============etsy publish err:", e.response?.data ?? message);
            utils.writeLog("ET_" + etUsername, utils.safeJsonStringify(e.response?.data ?? { message }) + JSON.stringify({ method: 'publishOnEtsy', userId, etUserId }));
            throw new Error(message);
        }
    }
}

exports.publishOnEtsy_api = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.body, ['userId', 'etUserId', 'postPayload', 'assets', 'inventoryId', 'area']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { inventoryId, area } = req.body;
    const listingMarket = `${MARKETS.etsy}_${area}`;
    try {
        await this.publishOnEtsy(req.body);
        utils.updatePublishLog(inventoryId, listingMarket, null);
        return res.json({ success: true, data: Strings.publishSuccess })
    } catch (e) {
        utils.updatePublishLog(inventoryId, null, { reason: e.message, market: listingMarket });
        return res.status(400).json({ success: false, message: e.message });
    }
}

exports.delistOnEtsy = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.body, ['inventoryId', 'area']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { inventoryId, area } = req.body;
    try {
        const status = await this.delistItemOnEtsyWithInvenId(inventoryId, area);
        return res.json({ success: true, data: { inventoryId, status } });
    } catch(e) {
        console.log(e)
        return res.status(400).json({ success: false, message: e.message });
    }
}


exports.delistItemOnEtsyWithInvenId = async (inventoryId, area, mode="delist") => {
    let sql = 'SELECT inventory.listedMarkets, inventory.incompleteMarkets, inventory.delistFailedMarkets, etUserId, etUsername ' + 
              'FROM inventory LEFT JOIN etsy_accounts ON (inventory.userId=etsy_accounts.userId) WHERE inventory.id=? AND country=?;';
    sql += 'SELECT listedId FROM etsy_inventory WHERE inventoryId=? AND area=?;'

    const [results] = await promisePool.query(sql, [inventoryId, area, inventoryId, area]);
    if (results[0].length === 0 || results[1].length === 0){
        throw new Error(Strings.invItemNotFound);
    }
    let { etUserId, etUsername, listedMarkets, incompleteMarkets, delistFailedMarkets } = results[0][0];
    const { listedId } = results[1][0];
    let arrListedMarkets = listedMarkets ? JSON.parse(listedMarkets) : [];
    let arrIncompleteMarkets = incompleteMarkets ? JSON.parse(incompleteMarkets) : [];
    let arrDelistFailedMarkets = delistFailedMarkets ? JSON.parse(delistFailedMarkets) : [];
    const delistMarket = `${MARKETS.etsy}_${area}`
    arrListedMarkets = arrListedMarkets.filter(item => item !== delistMarket);
    arrIncompleteMarkets.push(delistMarket);
    const strStatus = arrListedMarkets.length > 0 ? LISTING_STATUS.active : LISTING_STATUS.draft;

    if (!listedId) {
        sql = 'UPDATE inventory SET status=?, listedMarkets=?, incompleteMarkets=? WHERE id=?;';
        pool.query(sql, [strStatus, JSON.stringify(arrListedMarkets), JSON.stringify(arrIncompleteMarkets), inventoryId]);
        return strStatus;
    }
    try {
        await this.delistItemOnEtsy(etUserId, listedId);
        sql = 'UPDATE etsy_inventory SET listedId=NULL, existing=0, delistStatus=? WHERE inventoryId=? AND area=?';
        pool.query(sql, [`delisted: ${listedId}`, inventoryId, area]);

        if(mode === 'delist'){
            sql = 'UPDATE inventory SET status=?, listedMarkets=?, incompleteMarkets=? WHERE id=?;';
            pool.query(sql, [strStatus, JSON.stringify(arrListedMarkets), JSON.stringify(arrIncompleteMarkets), inventoryId]);
        }
        if (arrDelistFailedMarkets.includes(delistMarket)) {
            arrDelistFailedMarkets = arrDelistFailedMarkets.filter(item=> item !== delistMarket);
            sql = 'UPDATE inventory SET delistFailedMarkets=? WHERE id=?;';
            pool.query(sql, [JSON.stringify(arrDelistFailedMarkets), inventoryId]);
        }
        return strStatus;
    } catch (e) {
        if ((mode === 'sold') && (e.message !== '')) {
            const delistFailedFile = utils.getEtsyDelistFailedFile();
            let data = [{ date: moment().tz('America/New_York').format('YYYY-MM-DD HH:mm:ss'), etUserId, inventoryId, area, itemId:listedId, failedReason: e.message }];
            if (await fs.exists(delistFailedFile)) {
              const oldData = await utils.readJsonFromFile(delistFailedFile, 'ET_' + etUsername, 'delistItemOnEtsyWithInvenId');
              data = [...data, ...oldData];
            }
            await utils.writeJsonToFile(delistFailedFile, data, 'ET_' + etUsername, 'delistItemOnEtsyWithInvenId');
        }
        throw e;
    }
}  

exports.delistItemOnEtsy = async (etUserId, listedId) => {
    const sql = 'SELECT etUsername, cookie, shopId, userId, country, isExpired FROM etsy_accounts WHERE etUserId=?'
    const [results] = await promisePool.query(sql, [etUserId]);
    if (results.length === 0) {
        throw new Error(Strings.etAccountNotFound);
    }
    let { etUsername, cookie, shopId, userId, country, isExpired } = results[0];
    if (isExpired) {
        throw new Error(Strings.etAccountExpired); 
    }
    let headers = {
        cookie,
        "User-Agent": USER_AGENT,
    }
    let retryCount = 0;
    let proxy = await utils.getPremiumResidentialProxy(userId, country, MARKETS.etsy);
    while (true) {
        try {
            console.log("===== invoke getCSRFTokenAndLogging in Etsy Delist:", {etUserId})
            const result = await this.getCSRFTokenAndLogging(baseUrl + `your/shops/me/tools/listings`, cookie, proxy, etUserId)
            const csrfToken = result[0];
            cookie = result[2];
            headers = {
                ...headers,
                "x-csrf-token": csrfToken,
                cookie
            }
            await axios.delete(baseApiUrl + `shop/${shopId}/listings/${listedId}`, { headers, proxy })
            utils.writeLog('ET_' + etUsername, 'Delist Item on Etsy: ' + JSON.stringify({ listedId }));
            break;
        } catch (e) {
            let message;
            if (e.response?.status === 401) {
                message = Strings.etAccountExpired
            } else if ((e.response?.status === 403 || e.response?.status === 407 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 429 || 
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                await utils.releaseProxyRack(proxy);
                retryCount ++;
                continue;
            } else {
                message = e.response?.data?.error ?? e.message;
            }
            throw new Error(message);
        }
    }
}

exports.getEtsySaledItems = async (etUserId) => {
    let sql = 'SELECT userId, cookie, etUsername, shopId, country, isExpired FROM etsy_accounts WHERE etUserId=?';
    const [results] = await promisePool.query(sql, [etUserId]);
    if (results.length === 0) {
        utils.writeLog('ET_' + etUserId, Strings.etAccountNotFound + JSON.stringify({ method: 'getEtsySaledItems' }));
        return []
    }
    const { userId, cookie, etUsername, shopId, country, isExpired } = results[0];
    if (isExpired) {
        utils.writeLog('ET_' + etUsername, Strings.etAccountExpired + JSON.stringify({ method: 'getEtsySaledItems' }));
        return []; 
    }
    let retryCount = 0;
    let httpsAgent = await utils.getHttpsProxyAgent(etUserId, MARKETS.etsy);
    while (true) {
        try {
            const url = `${baseApiUrl}shop/${shopId}/listings/search?limit=20&offset=0&sort_field=state_date&sort_order=descending&state=sold_out&language_id=0&query=&shop_section_id=&listing_tag=&is_featured=&shipping_profile_id=&return_policy_id=&production_partner_id=&is_retail=true&is_retail_only=&is_pattern=&is_pattern_only=&is_digital=&channels=&is_waitlisted=&has_video=`
            const headers = {
                "User-Agent": USER_AGENT,
                Cookie: cookie,
            }
            const resp = await axios.get(url, { headers, httpsAgent });
            const { data } = resp;
            const saledItems = data.filter(i => i.state == 2).map(soldItems => soldItems.listing_id)

            const cookieStr = this.mergeCookies(cookie, this.getCookieFromHeaders(resp.headers));
            sql = 'UPDATE etsy_accounts SET cookie=? WHERE etUserId=?';
            pool.query(sql, [cookieStr, etUserId]);
            utils.writeLog('ET_' + etUsername, "Etsy Saled Items:" + JSON.stringify(saledItems));
            return saledItems
        } catch (e) {
            if (e.response?.status === 401) {
                const title = `${Strings.etRelinkAccountRequired}`;
                const body = Strings.etAccountExpired;
                utils.sendFCM(userId, title, body, "etsy_expired", true);
                sql = 'UPDATE etsy_accounts SET isExpired=? WHERE etUserId=?'
                pool.query(sql, [true, etUserId]);
            } else if ((e.response?.status === 403 || e.response?.status === 407 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 429 || 
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                httpsAgent = await utils.updateProxy(etUserId, MARKETS.etsy);
                retryCount ++;
                continue;
            }
            utils.writeLog("ET_" + etUsername, utils.safeJsonStringify(e.response?.data ?? { message: e.message }) + JSON.stringify({ method: 'getEtsySaledItems', etUserId }))
            return []
        }
    }
}  

exports.getEtsySaledItemsWithOrder = async (etUserId) => {
    let sql = 'SELECT userId, cookie, etUsername, shopId, country, isExpired FROM etsy_accounts WHERE etUserId=?';
    const [results] = await promisePool.query(sql, [etUserId]);
    if (results.length === 0) {
        utils.writeLog('ET_' + etUserId, Strings.etAccountNotFound + JSON.stringify({ method: 'getEtsySaledItems' }));
        return []
    }
    const { userId, cookie, etUsername, shopId, country, isExpired } = results[0];
    if (isExpired) {
        utils.writeLog('ET_' + etUsername, Strings.etAccountExpired + JSON.stringify({ method: 'getEtsySaledItems' }));
        return []; 
    }
    let retryCount = 0;
    let httpsAgent = await utils.getHttpsProxyAgent(etUserId, MARKETS.etsy);
    while (true) {
        try {
            const url = `${baseApiUrl}bespoke/shop/${shopId}/mission-control/orders/data?filters[buyer_id]=all&filters[channel]=all&filters[completed_status]=all&filters[completed_date]=last_30_days&filters[destination]=all&filters[ship_date]=all&filters[shipping_label_eligibility]=false&filters[shipping_label_status]=all&filters[has_buyer_notes]=false&filters[is_marked_as_gift]=false&filters[is_personalized]=false&filters[has_shipping_upgrade]=false&filters[order_state_id]=1228218584974&limit=20&offset=0&search_terms=&sort_by=ship_date&sort_order=desc&objects_enabled_for_normalization[order_state]=true`
            const headers = {
                "User-Agent": USER_AGENT,
                Cookie: cookie,
            }
            const resp = await axios.get(url, { headers, httpsAgent });
            const { data } = resp;
            
            let orders = data?.orders_search?.orders?.filter(i => !i.is_canceled);
            
            // Filter sold item within 3 days
            orders = orders.filter(o => utils.dateDiffInMinutes(new Date(o.order_date), new Date()) <= 3 * 60 * 24);

            const saledItems = _.compact(_.flatten(orders?.map(o => o.transactions.map(t => t.listing_id))));

            const cookieStr = this.mergeCookies(cookie, this.getCookieFromHeaders(resp.headers));
            sql = 'UPDATE etsy_accounts SET cookie=? WHERE etUserId=?';
            pool.query(sql, [cookieStr, etUserId]); 
            
            utils.writeLog('ET_' + etUsername, "Etsy Saled Items:" + JSON.stringify(saledItems));
            return saledItems
        } catch (e) {
            if (e.response?.status === 401) {
                const title = `${Strings.etRelinkAccountRequired}`;
                const body = Strings.etAccountExpired;
                utils.sendFCM(userId, title, body, "etsy_expired", true);
                sql = 'UPDATE etsy_accounts SET isExpired=? WHERE etUserId=?'
                pool.query(sql, [true, etUserId]);
            } else if ((e.response?.status === 403 || e.response?.status === 407 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 429 || 
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                httpsAgent = await utils.updateProxy(etUserId, MARKETS.etsy);
                retryCount ++;
                continue;
            }
            console.error("===== Exception in getEtsySaledItems:", e)
            utils.writeLog("ET_" + etUsername, utils.safeJsonStringify(e.response?.data ?? { message: e.message }) + JSON.stringify({ method: 'getEtsySaledItems', etUserId }))
            return []
        }
    }
}  

exports.getSoldItem = async (inventoryId, area) => {
    return new Promise((res) => {
        let sql = 'SELECT ei.data, ei.listedId, ea.etUserId FROM etsy_inventory ei LEFT JOIN etsy_accounts ea ' + 
                'ON (ei.userId=ea.userId) WHERE ei.inventoryId = ? AND ei.area = ? AND ea.country=?';
        pool.query(sql, [inventoryId, area, area], async (err, results) => {
            if (err) throw err;
            if (results.length === 0) return res(null);
            let { data, listedId, etUserId } = results[0];
            try {
                const itemDetails = await this.getEtsyItemDetails(etUserId, listedId);
                return res(itemDetails);
            } catch(e) {
                console.log(e, { method: 'getSoldItem in Etsy', inventoryId });
                const objData = data ? JSON.parse(data) : null;
                if (objData === null)
                    return res(null);
                else
                    return res(objData);
            }
        });
    })
}

exports.isInvalidListingId = async (itemId, area, retryCount = 0) => {
    let httpsAgent = await utils.getRandomProxyAgent(area);
    while(true) {
        try {
            const headers = {
                'User-Agent': USER_AGENT,
                "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
                "Accept-Encoding": "gzip, deflate, br",
                "Accept-Language": "en-US,en;q=0.5",
                Host: "www.etsy.com",
            }
            const resp = await axios.get(baseUrl + `listing/${itemId}`, { headers, httpsAgent });
            const rootDOM = HtmlParser.parse(resp.data)
            const isInvalid = !rootDOM.querySelector("[data-selector='add-to-cart-button']");
            const status = isInvalid ? 'Not Available' : null;
            return { isInvalid, itemId, market: MARKETS.etsy, status }
        } catch (e) {
            if (e.response?.status === 404) {
                if(JSON.stringify(e.response?.data ?? e.message).includes("Sorry, the item listing you are looking for does not exist.")){
                    return { isInvalid: true, itemId, market: MARKETS.etsy, status: 'Not Found' }
                } else {
                    return { isInvalid: false }
                }
            } else if (e.response?.status === 403 || e.response?.status === 407 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 429 || 
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
                if (retryCount >= 5) {
                    return { isInvalid: false }
                }
                if (retryCount % 2 === 1) {
                    httpsAgent = await utils.getRandomProxyAgent(area);
                }
                retryCount ++;
            } else {
                return { isInvalid: false }
            }
        }
    }
}

exports.getOldEnoughEtsyItem = async (etUserId, etUsername, maxAge) => {
    try {
      const relistFile = utils.getEtsyRelistFile(etUserId);
      const blockedFile = utils.getEtsyBlockedFile(etUserId);
      const [relistData, blockedData] = await Promise.all([
        utils.readJsonFromFile(relistFile, 'ET_' + etUsername, 'getOldEnoughEtsyItems'),
        utils.readJsonFromFile(blockedFile, 'ET_' + etUsername, 'getOldEnoughEtsyItems')
      ])
      if (blockedData && utils.dateDiffInDays(new Date(blockedData.updatedAt), new Date()) >= 2) {
        await utils.writeJsonToFile(blockedFile, { items: [], updatedAt: new Date() }, 'ET_' + etUsername, 'getOldEnoughEtsyItem');
      }
      if (relistData && (relistData.items?.length > 0 || utils.dateDiffInHours(new Date(relistData.updatedAt), new Date()) < 1)) {
        return relistData.items?.[0];
      }

      let offset = 0;
      let availableItems = [];
  
      while(true) {
        let resp = await this.getEtsyClosets(etUserId, null, null, offset);
        if (!resp) {
          break;
        }
        const {items, offset: nextOffset} = resp
        const oldItems = items.filter(item => item.isAvailable && !blockedData?.items.includes(item.id) && utils.dateDiffInDays(new Date(item.createdAt * 1000), new Date()) >= maxAge);
        if (oldItems.length === 0 && nextOffset) {
          offset = nextOffset;
          continue;
        }
        
        availableItems = _.clone(oldItems);
        break;
      }

      //remove relists blacklist items
      let sql = `SELECT itemId as id  FROM relisting_blacklist WHERE marketUserId=? AND market=?`;
      const [results] = await promisePool.query(sql, [`${etUserId}`, MARKETS.etsy]);
      availableItems = _.differenceBy(availableItems, results, 'id');
      if (availableItems.length === 0) {
        utils.writeLog('ET_' + etUsername, 'No old item to relist: ' + JSON.stringify({ maxAge }));
      }
      await utils.writeJsonToFile(relistFile, { items: availableItems, updatedAt: new Date() }, 'ET_' + etUsername, 'getOldEnoughEtsyItem');
      return availableItems[0];
    } catch(e) {
      throw e;
    }
  }
  

exports.runEtsyRelist = async (etUserId, etUsername, cookie, maxAge, userId, country, skipItemsWithLikes) => {
    const relistFile = utils.getEtsyRelistFile(etUserId);
    let oldItem;
    try {
        oldItem = await this.getOldEnoughEtsyItem(etUserId, etUsername, maxAge);
        if (oldItem?.id) {
            if (await fs.exists(relistFile)) {
                const data = await utils.readJsonFromFile(relistFile, 'ET_' + etUsername, 'scheduleEtsyRelists')
                if (data && data.items.length > 0) {
                    await utils.writeJsonToFile(relistFile, { updatedAt: data.updatedAt, items: data.items.filter(item => item.id !== oldItem.id) })
                }
            }
            const proxy = await utils.getPremiumResidentialProxy(userId, country, MARKETS.etsy);
            console.log("===== invoke getCSRFTokenAndLogging in Etsy Re-list:", {etUserId})
            const [csrfToken, logging] = await this.getCSRFTokenAndLogging(baseUrl + `your/shops/me/tools/listings`, cookie, proxy, etUserId)
            const { id: newItemId, title, picture } = await this.relistEtsyItem(etUserId, oldItem.id, csrfToken, logging, skipItemsWithLikes);
            try {
                await this.delistItemOnEtsy(etUserId, oldItem.id)
                return { success: true, data: { oldItemId: oldItem.id, newItemId, title, picture } };
            } catch (e) {}
            try {
                await this.delistItemOnEtsy(etUserId, newItemId);
                return { success: true }
            } catch (e) {}
            console.log("Duplicated Etsy relisting: ", { oldItemId: oldItem.id, newItemId });
            utils.writeLog("ET_" + etUsername, "Duplicated relisting: " + JSON.stringify({ oldItemId: oldItem.id, newItemId }));
            const duplicatedIdFile = utils.getEtsyDuplicatedIdFile();
            let data = [{ oldId: oldItem.id, newId: newItemId, etUserId, duplicatedDate_EST: moment().tz('America/New_York').format('YYYY-MM-DD HH:mm:ss')}];
            if (await fs.exists(duplicatedIdFile)) {
                const oldData = await utils.readJsonFromFile(duplicatedIdFile, 'ET_' + etUsername, 'delistItemOnEtsy');
                data = [...data, ...oldData];
            }
            await utils.writeJsonToFile(duplicatedIdFile, data, 'ET_' + etUsername, 'delistItemOnEtsy');
            return { success: true }
        } else {
            return { success: true };
        }
    } catch (e) {
        return { success: false, message: e.response?.data?.error ?? e.message, data: oldItem };
    }
}

exports.relistEtsyItem = async (etUserId, itemId, csrfToken, logging, skipItemsWithLikes) => {
    const sql = 'SELECT etUsername, shopId, cookie, country, isExpired FROM etsy_accounts WHERE etUserId=?'
    const [results] = await promisePool.query(sql, [etUserId]);
    if (results.length === 0) throw new Error(Strings.etAccountNotFound);
    const { etUsername, shopId, cookie, country, isExpired } = results[0];
    if (isExpired) {
        throw new(Strings.etAccountExpired); 
    }
    const downloadDir = 'public/relists/etsy/' + etUserId + '/' + itemId;
    await fs.ensureDir(downloadDir);
    let itemDetails;
    try {
      if (!itemDetails) {
          itemDetails = await this.getEtsyItemDetails(etUserId, itemId, true);
      }
      if (itemDetails && !itemDetails.is_available) {
          throw new Error(Strings.notForSale);
      }
      // check the item likes
      if (skipItemsWithLikes && itemDetails.in_cart_count) {
        throw new Error(Strings.skipRelistingForLikes);
      }
      await this.sendEtsyBeacon(etUserId, cookie, shopId, logging);
      // Download images
      const imageNames = await Bluebird.map(itemDetails.images, async image => {
        try {
            const fileName = _.last(_.split(image, '/'));
            await utils.downloadFile(image, downloadDir, fileName);
            return fileName;
        } catch (e) {
            throw e;
        }
      })
      const photos = await this.publishEtsyPhotos(etUserId, csrfToken, downloadDir, imageNames);
      let files = itemDetails.files
      if(files.length > 0) {
        const fileNames = await Bluebird.map(files, async file => {
            try {
                const fileName = _.last(_.split(file, '/'));
                await utils.downloadFile(file, downloadDir, fileName);
                return fileName;
            } catch (e) {
                throw e;
            }
        });
        files = await this.publishEtsyPhotos(etUserId, csrfToken, downloadDir, fileNames, true);
      }
      let updatedAttributes = itemDetails.attributes.map((attribute) => {
        delete attribute.property_name
        // delete attribute.ott_value_qualifier
        attribute.values = attribute.values.map((value) => {
          delete value.value_id
          delete value.value
          return value
        })
        attribute.values = attribute.values.filter(value => value.ott_value_id != 0);
        return attribute
      });
      updatedAttributes = updatedAttributes.filter(attribute => attribute.values.length > 0);
  
      const params = {
        "_nnc": csrfToken,
        "api_context": "listing_edit_form",
        "attributes": updatedAttributes,
        "currency_code": itemDetails.currency_code,
        "currency_symbol": itemDetails.currency_symbol,
        "description": itemDetails.description,
        "digital_fulfillment": itemDetails.digital_fulfillment,
        "display_unit_price": itemDetails.display_unit_price,
        "file_ids": files,
        "files": files,
        "formatted_html_price": `<span class='currency-symbol'>${itemDetails.currency_symbol}</span><span class='currency-value'>${itemDetails.price}</span>`,
        "formatted_html_price_raw": `<span class='currency-value'>${itemDetails.price}</span>`,
        "formatted_price": `${itemDetails.currency_symbol}${itemDetails.price}`,
        "formatted_price_raw": `${itemDetails.price}`,
        "image_ids": photos,
        "inventory": itemDetails.inventory,
        "is_creation": true,
        "is_csp_aware": true,
        "is_handmade": itemDetails.is_handmade,
        "is_onboarding": false, // check it
        "is_pattern": itemDetails.is_pattern,
        "is_personalizable": itemDetails.is_personalizable,
        "is_retail": itemDetails.is_retail,
        "is_supply": itemDetails.is_supply,
        "is_taxable": true,
        "is_vintage": itemDetails.is_vintage,
        "is_waitlist_enabled": itemDetails.is_waitlist_enabled,
        "item_dimensions_unit": itemDetails.item_dimensions_unit,
        "item_weight": !!itemDetails.item_weight ? parseFloat(itemDetails.item_weight) : null,
        "item_length": !!itemDetails.item_length ? parseFloat(itemDetails.item_length) : null,
        "item_width": !!itemDetails.item_width ? parseFloat(itemDetails.item_width) : null,
        "item_height": !!itemDetails.item_height ? parseFloat(itemDetails.item_height): null,
        "item_weight_unit": itemDetails.item_weight_unit,
        "listing_images": photos.map((photo) => ({"image_id": photo})),
        "materials": itemDetails.materials,
        "non_taxable": itemDetails.non_taxable,
        "personalization_char_count_max": itemDetails.personalization_char_count_max,
        "personalization_field_collection": [
            {
                "personalization_char_count_max": itemDetails.personalization_char_count_max,
                "personalization_instructions": itemDetails.personalization_instructions,
                "personalization_is_required": itemDetails.personalization_is_required
            }
        ],
        "personalization_instructions": itemDetails.personalization_instructions,
        "personalization_is_required":  itemDetails.personalization_is_required,
        "price": itemDetails.price,
        "domestic_price": itemDetails.has_domestic_price ? itemDetails.domestic_price : null,
        "production_partner_ids": itemDetails.production_partner_ids,
        "publish": true,
        "publish_details": itemDetails.publish_details,
        "quantity": itemDetails.quantity,
        "return_policy_id": itemDetails.return_policy_id,
        "section_id": itemDetails.section_id,
        "shipping": itemDetails.shipping,
        "shipping_customs_settings": itemDetails.shipping_customs_settings,
        "shipping_profile_id": itemDetails.source_shipping_profile_id, //null,
        "should_advertise": true,
        "should_auto_renew": itemDetails.should_auto_renew,
        "source_shipping_profile_id": itemDetails.source_shipping_profile_id,
        "tags": itemDetails.tags,
        "taxonomy_id": itemDetails.taxonomy_id,
        "title": itemDetails.title,
        "translations": itemDetails.translations,
        "type": itemDetails.type,
        "variation_images": itemDetails.variation_images,
        "video": itemDetails.video,
        "when_made": itemDetails.when_made,
        "who_made": itemDetails.who_made
      }
      params.inventory.channels = params.inventory?.channels?.map((channel) => {
        let updatedChannel = channel;
        if(channel?.price){
          updatedChannel = {...updatedChannel, price: channel.price.currency_formatted_raw};
        } 
        if(channel?.domestic_price){
          updatedChannel = {...updatedChannel, domestic_price: channel.domestic_price.currency_formatted_raw};
        }
        if(channel?.us_price){
          updatedChannel = {...updatedChannel, us_price: channel.us_price.currency_formatted_raw};
        }
        return updatedChannel
      })
      
      params.inventory.children = params.inventory?.children?.map((children) => {
        children.channels = children?.channels?.map((channel) => {
            if(channel?.price){
                updatedChannel = {...updatedChannel, price: channel.price.currency_formatted_raw};
            } 
            if(channel?.domestic_price){
                updatedChannel = {...updatedChannel, domestic_price: channel.domestic_price.currency_formatted_raw};
            }
            if(channel?.us_price){
                updatedChannel = {...updatedChannel, us_price: channel.us_price.currency_formatted_raw};
            }
            return updatedChannel
        })
        return children
      })
  
      const headers = {
        cookie,
        "User-Agent": USER_AGENT,
        "X-Page-GUID": logging.page_guid,
        "X-Requested-With": "XMLHttpRequest",
      }
      
      const httpsAgent = await utils.getHttpsProxyAgent(etUserId, MARKETS.etsy);
      const resp = await axios.post(baseApiUrl + `shop/${shopId}/listings`, params, { headers, httpsAgent });
      const { listing_id: id, title } = resp.data
      return { id, title, picture: itemDetails.images[0] }
    } catch(e) {
      console.error(e.response?.data ?? e, { params: JSON.stringify(params), method: 'relistEtsyItem', itemId })
      // console.log("#####################etsy relisting error: ", e)
      throw e;
    } finally {
        fs.rm(downloadDir, { recursive: true, force: true });
    }
}

exports.getFutureRelistings = async (userId) => {
    let sql = 'SELECT enabled, maxAge, relistedCount FROM relisting_settings WHERE userId=? AND market=?; ' +
              'SELECT etUserId, etUsername, country, isExpired FROM etsy_accounts WHERE userId=?;' + 
              'SELECT oldItemId FROM relisting_logs WHERE userId=? AND market=? LIMIT 10; ' +
              'SELECT itemId FROM relisting_blacklist WHERE userId=? AND market=?'
    const [[settings, etAccounts, relistingLogs, blackLists]] = await promisePool.query(sql, [userId, MARKETS.etsy, userId, userId, MARKETS.etsy, userId, MARKETS.etsy]);
    const futureRelistingKeys = Object.keys(FUTURE_RELISTING_IN_DAYS);
    const emptyRelistings = _.zipObject(futureRelistingKeys, [[], [], []]);
    if (settings.length === 0 || etAccounts.length === 0) {
        return emptyRelistings;
    }
    const { enabled, maxAge, relistedCount } = settings[0];
    if (!enabled) {
        return emptyRelistings;
    }
    const { etUserId, etUsername, country, isExpired } = etAccounts[0];
    if (isExpired) {
        return emptyRelistings;
    }
    const maxRelistingCount = 10;
    const blackItemIds = blackLists.map(b => b.itemId);
    const futureRelistsFile = utils.getEtsyFutureRelistFile(etUserId);
    const futureRelistData = await utils.readJsonFromFile(futureRelistsFile, 'ET_' + etUsername, 'getFutureRelistings');
    if (!futureRelistData || !moment().isSame(moment(futureRelistData.updatedAt), 'day')) {
        const blockedData = await utils.readJsonFromFile(utils.getEtsyBlockedFile(etUserId), 'ET_' + etUsername, 'getFutureRelistings');
        const maxCountIn7Days = relistedCount >= maxRelistingCount ? 6 * maxRelistingCount : 7 * maxRelistingCount;
        let offset = 0;
        let availableItems = [];
        while(true) {
            let resp = await this.getEtsyClosets(etUserId, null, null, offset);
            if (!resp) {
                break;
            }
            const {items, offset: nextOffset} = resp
            const oldItems = items.map(item => {
                if (!item.isAvailable || 
                    blockedData?.items.includes(item.id) || 
                    blackItemIds?.includes(item.id) || 
                    utils.dateDiffInDays(new Date(item.createdAt * 1000), new Date()) < maxAge) {
                    return null;
                }
                return {
                    id: item.id,
                    title: item.title,
                    price: item.price,
                    currency: item.currency,
                    picture: item.imageUrl,
                    createdAt: item.createdAt,
                    market: MARKETS.etsy,
                    country
                };
            })
            availableItems.push(..._.compact(oldItems));
            if (availableItems.length >= maxCountIn7Days || !nextOffset) {
                availableItems = _.take(availableItems, maxCountIn7Days);
                break;
            }
            offset = nextOffset;
        }
        sql = 'SELECT relistedCount FROM relisting_settings WHERE userId=? AND market=?'
        const [relistingSettings] = await promisePool.query(sql, [userId, MARKETS.etsy]);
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
        await utils.writeJsonToFile(futureRelistsFile, futureRelistings, "ET_" + etUsername, 'getFutureRelistings')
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
        await utils.writeJsonToFile(futureRelistsFile, futureRelistings, "ET_" + etUsername, 'getFutureRelistings')
        return futureRelistings;
    }
}
  
exports.updateEtsyCategories = async () => {
    const lv1Categories = await fs.readJSON('etsy_apis/etsy_categories.json');
    const queryArr = [];
    const queryParams = [];
    lv1Categories.forEach(lv1Cate => {
        if (lv1Cate.regions.length === 0) {
            queryArr.push('INSERT INTO etsy_categories (category) VALUES (?)')
            queryParams.push([`${lv1Cate.data.name}`]);
        } else {
            const lv2Categories = lv1Cate.regions;
            lv2Categories.forEach(lv2Cate => {
                if (lv2Cate.regions.length === 0) {
                    queryArr.push('INSERT INTO etsy_categories (category) VALUES (?)')
                    queryParams.push([`${lv1Cate.data.name} > ${lv2Cate.data.name}`]);
                } else {
                    const lv3Categories = lv2Cate.regions;
                    lv3Categories.forEach(lv3Cate => {
                        if (lv3Cate.regions.length === 0) {
                            queryArr.push('INSERT INTO etsy_categories (category) VALUES (?)')
                            queryParams.push([`${lv1Cate.data.name} > ${lv2Cate.data.name} > ${lv3Cate.data.name}`]);
                        } else {
                            const lv4Categories = lv3Cate.regions;
                            lv4Categories.forEach(lv4Cate => {
                                if (lv4Cate.regions.length === 0) {
                                    queryArr.push('INSERT INTO etsy_categories (category) VALUES (?)')
                                    queryParams.push([`${lv1Cate.data.name} > ${lv2Cate.data.name} > ${lv3Cate.data.name} > ${lv4Cate.data.name}`]);
                                } else {
                                    const lv5Categories = lv4Cate.regions;
                                    lv5Categories.forEach(lv5Cate => {
                                        if (lv5Cate.regions.length === 0) {
                                            queryArr.push('INSERT INTO etsy_categories (category) VALUES (?)')
                                            queryParams.push([`${lv1Cate.data.name} > ${lv2Cate.data.name} > ${lv3Cate.data.name} > ${lv4Cate.data.name} > ${lv5Cate.data.name}`]);
                                        } else {
                                            lv5Cate.regions.forEach(lv6Cate => {
                                                queryArr.push('INSERT INTO etsy_categories (category) VALUES (?)')
                                                queryParams.push([`${lv1Cate.data.name} > ${lv2Cate.data.name} > ${lv3Cate.data.name} > ${lv4Cate.data.name} > ${lv5Cate.data.name} > ${lv6Cate.data.name}`]);
                                            })
                                        }
                                    })
                                }
                            })
                        }
                    })
                }
            })
        }
    })
    pool.query(_.join(queryArr, '; '), _.flatten(queryParams), (err) => {
        if (err) throw err;
        console.log("Etsy category update done");
    })
}

const validateEtsyAccount = async (etUserId, userId, country) => {
  //check if the grailed account exists
  let sql = 'SELECT id FROM etsy_accounts WHERE etUserId=?';
  const [results] = await promisePool.query(sql, [etUserId]);
  if (results.length > 0) {
    if (results[0].userId !== userId) {
      throw new Error("This Etsy account is already linked.");
    } else {
      throw new Error("This Etsy account is already linked to your profile.");
    }
  }

  //check if the user has another etsy account in the same country
  sql = 'SELECT id FROM etsy_accounts WHERE userId=? AND country=?';
  const [userEtsyAccounts] = await promisePool.query(sql, [userId, country]);
  if (userEtsyAccounts.length > 0) {
    throw new Error("You have already linked another Etsy account in this country.");
  }

  return true;
}

exports.importEtsyFromPauseAccount = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'etUserId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  let { userId, etUserId } = req.body;

  userId = Number(userId);

  try {
    const allPauseAccounts = await utils.getAllPausedAccounts(userId, MARKETS.etsy);
    let targetPauseAccount = allPauseAccounts.find(acc => acc.etUserId === etUserId);
    if (!targetPauseAccount) {
      return res.status(400).json({ success: false, message: Strings.etAccountNotFound });
    }
    let { id, etUsername, email, img, country, isExpired } = targetPauseAccount;

    await validateEtsyAccount(etUserId, userId, country);

     //remove id of targetPauseAccount to avoid duplicate key error
    delete targetPauseAccount.id;

    //insert into etsy_accounts
    let sql = 'INSERT INTO etsy_accounts (userId, email, password, etUserId, etUsername, shopId, img, country, cookie, proxy, proxyPort, isExpired)'
            + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
    const params = [ userId, targetPauseAccount.email, targetPauseAccount.password, targetPauseAccount.etUserId, 
                     targetPauseAccount.etUsername, targetPauseAccount.shopId, targetPauseAccount.img, targetPauseAccount.country, 
                     targetPauseAccount.cookie, targetPauseAccount.proxy, targetPauseAccount.proxyPort, targetPauseAccount.isExpired ];
    await promisePool.query(sql, params);
    
    sql = 'SELECT id, etUserId FROM observers WHERE userId=?'
    const [observerResults] = await promisePool.query(sql, [userId]);
    
    sql = utils.getObserverQueryFromMarketId(observerResults?.[0]?.id, userId, observerResults?.[0]?.etUserId, userId, country, "etUserId", "etObservedAt");
    
    pool.query(sql, [], (err, result) => {
        if (err) throw err;
    });

    await utils.deletePausedAccount(targetPauseAccount, MARKETS.etsy);

    return res.status(200).json({ success: true, data: { id, etUserId, etUsername, email, img, country, isExpired }});
  } catch (e) {
    console.error("===== error in importMercariFromPauseAccount:", e);
    let message = e.message;  
    if (e?.response?.data?.message) {
      message = e.response.data.message;
    }
    return res.status(400).json({ success: false, message: e.message });
  }
}

// Generate up to `maxTags` Etsy-style tags from title + description.
const generateEtsyTags = (title = '', description = '', maxTags = 13) => {
    const STOPWORDS = new Set([
        'a','an','the','and','or','for','to','of','in','on','with','by','is','are','it','this','that','from','at','as','be','was','were','has','have','but','if','not','your','our','you','i','we',
        'all','any','so','do','does','did','just','like','about','there','here','what','when','where','who','how','my','me','he','she','they','them','his','her','its','their',
        'one','two','three','four','five','six','seven','eight','nine','ten', 'condition', 'label', 'sub'
    ]);

    const normalize = (str) => {
        if (!str) return '';
        // remove html, punctuation (keep spaces and alphanumerics), lowercase
        const noHtml = str.replace(/<[^>]*>/g, ' ');
        return noHtml.replace(/[^a-z0-9\s]/gi, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
    }

    const pushUnique = (arr, val) => {
        if (!val) return;
        const v = val.trim();
        if (!v) return;
        if (!arr.includes(v)) arr.push(v);
    }

    const titleText = normalize(title);
    const descText = normalize(description);

    const tags = [];

    // Prefer meaningful words/phrases from title first
    const titleWords = titleText.split(' ').filter(w => w && w.length > 1 && !STOPWORDS.has(w));
    // single words from title
    for (const w of titleWords) {
        if (tags.length >= maxTags) break;
        pushUnique(tags, w);
    }

    // then single words from description
    const descWords = descText.split(' ').filter(w => w && w.length > 1 && !STOPWORDS.has(w));
    for (const w of descWords) {
        if (tags.length >= maxTags) break;
        pushUnique(tags, w);
    }

    // two-word phrases from title (keep order)
    for (let i = 0; i < titleWords.length - 1 && tags.length < maxTags; i++) {
        const phrase = `${titleWords[i]} ${titleWords[i+1]}`.trim();
        if (phrase.length > 0 && phrase.length <= 40) pushUnique(tags, phrase);
    }
    
    // fill remaining with two/three word phrases from description (adjacent)
    for (let n = 2; n <= 3 && tags.length < maxTags; n++) {
        for (let i = 0; i + n <= descWords.length && tags.length < maxTags; i++) {
            const phrase = descWords.slice(i, i + n).join(' ');
            if (phrase.length > 0 && phrase.length <= 40) pushUnique(tags, phrase);
        }
    }

    // final cleanup: remove numeric-only tokens and trim to maxTags
    const cleaned = tags.map(t => t.replace(/\s+/g, ' ').trim()).filter(t => t && !/^\d+$/.test(t));
    return cleaned.slice(0, maxTags);
}