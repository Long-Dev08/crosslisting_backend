"use strict"
const puppeteer = require('puppeteer-extra');
const axios = require("axios");
const _ = require("lodash")
const utils = require("../utils");
const setCookie = require('set-cookie-parser');
const FormData = require('form-data');
const Cryptr = require('cryptr');
const { LISTING_STATUS, MARKETS, UPLOAD_ASSETS_LIMIT, IMAGE_EXTENSIONS, PUBLISHING_TYPE, FUTURE_RELISTING_IN_DAYS, GRAILED_COUNTRIES } = require('../consts');
const { pool, promisePool } = require('../db_connection');
const fs = require("fs-extra")
const https = require('https');
const {Strings} = require('../strings');
const Bluebird = require('bluebird');
const imageType = require('image-type');
const baseUrl = "https://www.grailed.com/"
const baseApiUrl = baseUrl + "api/"
const stealth = require('puppeteer-extra-plugin-stealth')()
const moment = require('moment-timezone');
puppeteer.use(stealth);

axios.defaults.httpsAgent = new https.Agent({ rejectUnauthorized: false });
axios.defaults.maxContentLength = Infinity;

exports.loginGrailed_api = async (req, res) => {
    const validateRes = await utils.validateRequestBody(req.body, ['email', 'password', 'userId', 'area']);

    if (!validateRes.success) {
        return res.status(400).json(validateRes);
    }

    const { userId, email, password, area } = req.body;
    let sql = 'SELECT * FROM grailed_accounts WHERE (userId=? AND country=?) OR (email=? AND country=?); SELECT city FROM users WHERE id=?; SELECT id, gdUserId FROM observers WHERE userId=?';
    pool.query(sql, [userId, area, email, area, userId, userId], async (err, results) => {
        if (err) throw err;
        try { 
            if (results[0].length > 0) {
                return res.status(400).json({ success: false, message: `Your Grailed account(${results[0][0].gdUsername}) is already linked to another user.` });
            }
            const { city } = results[1][0];
            const resp = await this.loginGrailed(userId, email, password, area, results[2]?.[0]);
            if(!resp) return
            const {id, username, token, avatar_url} = resp
            if (!id || !token) {
                return res.status(404).json({ success: false, message: Strings.gdLoginFailed });
            }
            return res.json({ success: true, data: { gdUsername: username, email, gdUserId: id, img: avatar_url } });
        } catch (e) {
            if(e.response?.data?.error?.message === "Invalid credentials"){
                return res.status(404).json({ success: false, message: Strings.gdLoginFailed });
            }
            console.log('Login Grailed api: ', e, { method: 'loginGrailed_api', userId, email });
            return res.status(400).json({ success: false, message: e.message });
        }
    })
}

exports.loginGrailed = async (userId, email, password, area, observerResult, retryCount = 0) => {
    let cookieStr, csrfToken, captchaToken;
    let proxy = await utils.getPremiumResidentialProxy(userId, area, MARKETS.grailed);
    let browser, page, chromeTmpDataDir;
    const MAX_RETRIES = 5;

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

    try {
        while (retryCount <= MAX_RETRIES) {        
            try {
                if (!cookieStr || !csrfToken) {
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
                        ]
                    })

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

                    await page.goto(baseUrl, { waitUntil: 'load', timeout: 60000 });
                    const cookies = await page.cookies();

                    csrfToken = cookies.find(cookie => cookie.name === "csrf_token")?.value
                    cookies.forEach(cookie => cookieStr += `${cookie.name}=${cookie.value}; `)
                    cookieStr = cookieStr.slice(0, -2)

                    await cleanup();
                }
            
                const headers = {
                    Cookie: cookieStr,
                    "X-CSRF-Token": csrfToken,
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/92.0.4515.159 Safari/537.36',
                    'Accept': 'application/json',
                    'origin': 'https://www.grailed.com',
                    'referer': 'https://www.grailed.com/',
                }
                if (!captchaToken) {
                    captchaToken = await this.solveGrailedCaptcha(baseUrl, process.env.GRAILED_GOOGLE_CAPTCHA_KEY)
                }
                const params = {
                    recaptcha_token: captchaToken,
                    recaptcha_type: "invisible",
                    email,
                    password,
                    identity_provider: "email",
                }
                const resp = await axios.post(baseApiUrl + "sign_in", params, { proxy, headers });
                const {data: {user, token}} = resp.data
                let respCookies = setCookie.parse(resp.headers['set-cookie'], { decodeValues: true });
                respCookies = _.join(_.map(respCookies, c => `${c.name}=${c.value}`), '; ');
                const cryptr = new Cryptr(process.env.GRAILED_PWD_SECRET_KEY);
                const encryptedPwd = cryptr.encrypt(password);
                
                let sql = 'INSERT INTO grailed_accounts (userId, gdUserId, gdUsername, img, email, password, country, cookie, token, expiresAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
                            ON DUPLICATE KEY UPDATE userId=?, gdUsername=?, img=?, email=?, password=?, country=?, cookie=?, token=?, expiresAt=?, isExpired=0; ' ;   
                sql += utils.getObserverQueryFromMarketId(observerResult?.id, userId, observerResult?.gdUserId, user.id, area, "gdUserId", "gdObservedAt");
                await promisePool.query(sql, [userId, user.id, user.username, user.avatar_url, email, encryptedPwd, area, respCookies, token, utils.addDaysToDate(new Date(), 7),
                                            userId, user.username, user.avatar_url, email, encryptedPwd, area, respCookies, token, utils.addDaysToDate(new Date(), 7)])
                return {...user, token, cookie: respCookies}
            } catch (e) {
                await cleanup();
                if (e.response?.status === 403 || e.response?.status === 407 || e.response?.status === 502 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || 
                    e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
                    if (retryCount >= 5) {
                        console.log(e.response?.data ?? e, { method: "loginGrailed", userId, email, password });
                        throw e;
                    }
                    if (retryCount % 2 === 1) {
                        if (retryCount >= 3) {
                            await utils.releaseProxyRack(proxy);
                        }
                    } 
                    retryCount ++;
                    await utils.waitInMilliSec(1000);
                } else {
                    utils.releaseProxyRack(proxy);
                    throw e;
                }
            }
        }
    } finally {
        // Unregister process handlers when all done
        process.off('exit', cleanup);
        process.off('SIGINT', handleExit);
        process.off('SIGTERM', handleExit);
    }
}

exports.reloginGrailed = async (userId, gdUserId) => {
    let sql = "SELECT userId, email, password, country, expiredReason FROM grailed_accounts WHERE gdUserId = ?; SELECT id, gdUserId FROM observers WHERE userId=?";
    const [results] = await promisePool.query(sql, [gdUserId, gdUserId, userId]);
    if (results[0].length === 0) return false;
    const { email, password, country, expiredReason } = results[0][0];
    if (expiredReason === "Invalid credentials") {
        return false;
    }
    const cryptr = new Cryptr(process.env.GRAILED_PWD_SECRET_KEY);
    const decryptedPwd = cryptr.decrypt(password);
    try {
        const loginRes = await this.loginGrailed(userId, email, decryptedPwd, country, results[1]?.[0]);
        return loginRes?.cookie;
    } catch (e) {
        if (e.response?.data?.error?.message === "Invalid credentials") {
            const title = Strings.gdRelinkAccountRequired;
            const body = Strings.gdAccountExpired;
            utils.sendFCM(userId, title, body, "grailed_expired", true);
            sql = 'UPDATE grailed_accounts SET expiredReason=?, isExpired=1, expiresAt=NOW() WHERE gdUserId=?'
            pool.query(sql, ["Invalid credentials", gdUserId]);
        }
        return null;
    }
};

exports.solveGrailedCaptcha = async (url, siteKey) => {
    try {
        return await utils.solveCaptchaToken({
            type: 'RecaptchaV2TaskProxyless',
            websiteURL: url,
            websiteKey: siteKey,
            websiteSToken: null,
            recaptchaDataSValue: null,
            isInvisible: true
        })
    } catch (e) {
        throw e;
    }
}

exports.getGrailedClosets_api = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ['gdUserId']);
    if (!validateResp.success) {
    return res.status(400).json(validateResp);
    }
    const { gdUserId, page, hideExisting, text } = req.query;
    try {
        if (hideExisting == 'true' || text) {
            // get already imported items
            let sql = 'SELECT userId, country as area FROM grailed_accounts WHERE gdUserId=?';
            const [results] = await promisePool.query(sql, [gdUserId]);
            if (results.length === 0) { throw new Error(Strings.gdAccountNotFound);}
            const { userId, area } = results[0];
            sql = `SELECT listedId FROM grailed_inventory WHERE area=? AND userId=? AND listedId IS NOT NULL AND listedId != ''`;
            let [existingIds] = await promisePool.query(sql, [area, userId]);
            existingIds =  _.compact(_.map(existingIds, result => result.listedId));
            
            const {results: items, nextPage, isLastPage} = await this.getAllGrailedClosets(gdUserId, true);
            const filtered = items.filter((item) => {
                let bFilter = true;
                if (text) {
                    const lowerQuery = text.toLowerCase();
                    bFilter = bFilter && item.title?.toLowerCase().includes(lowerQuery);
                }
                if (hideExisting == 'true') {
                    bFilter = bFilter && !existingIds.includes(item.id.toString());
                }
                return bFilter;
            })
            return res.json ({ success: true, data: {items: filtered, nextPage, isLastPage} });
        } else {
            const data = await this.getGrailedClosets(gdUserId, page);
            return res.json({ success: true, data });
        }
    } catch (e) {
        let message;
        if (e.response?.status === 401) {
            message = Strings.gdAccountExpired;
        } else {
            message = e.response?.data?.message ?? e.message;
        }
        return res.status(400).json({ success: false, message });
    }
}

exports.getGrailedClosets = async (gdUserId, page) => {
    const sql = 'SELECT userId, cookie, country FROM grailed_accounts WHERE gdUserId=?';
    const [results] = await promisePool.query(sql, [gdUserId]);
    if (results.length === 0) {
        throw new Error(Strings.gdAccountNotFound);
    }

    const { userId, cookie, country } = results[0];
    // const proxy = await utils.getPremiumResidentialProxy(userId, country, MARKETS.grailed);
    let httpsAgent = await utils.getHttpsProxyAgent(gdUserId, MARKETS.grailed);
    let retryCount = 0;
    while (true) {
        try {
            const url = `${baseApiUrl}users/${gdUserId}/wardrobe?page=${page ?? 1}&limit=80`; //limit 99 is maximum
            const headers = {
                'accept': 'application/json',
                'accept-language': 'en-US,en;q=0.9',
                'accept-encoding': 'gzip, deflate, br',
                cookie,
                'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/107.0.0.0 Safari/537.36'
            }
            const resp = await axios.get(url, { headers, httpsAgent });
            const { data, metadata } = resp.data;
            if(!data || data.length === 0) return {items: [], nextPage: null, isLastPage: true}
            const items = data.map((d => ({
                id: d.id, 
                published: d.published,
                review_state: d.review_state,
                sold: d.sold,
                createdAt: d.created_at,
                title: d.title, 
                price: d.price, 
                description: d.description, 
                size: d.pretty_size, 
                category: d.category, 
                condition: d.condition, 
                brand: d.designer_names, 
                imageUrl: d.cover_photo.url,
                currency: d.currency
            })))
            return { items, nextPage: page ? parseInt(page) + 1 : 2, isLastPage: metadata.is_last_page }
        } catch (e) {
            if ((e.response?.status === 403 || e.response?.status === 407 || e.response?.status === 502 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 ||
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                // await utils.releaseProxyRack(proxy);
                httpsAgent = await utils.updateProxy(gdUserId, MARKETS.grailed);
                retryCount ++;
                continue;
            }
            throw e;
        }
    }
}

exports.getAllGrailedClosets = async (gdUserId, withMeta = false) => {
    let page = null;
    let results = [];
    
    while(true){
      try {
        const {items, nextPage, isLastPage} = await this.getGrailedClosets(gdUserId, page);
        results = [...results, ...items];
        page = nextPage;
        
        if (isLastPage || !nextPage){
            if (withMeta) {
                return {results, nextPage, isLastPage}
            } else {
                return results;
            }
        }
      } catch(e) {
        throw new Error(e.message);
      }
    }
}

exports.getGrailedItemDetails = async (gdUserId, itemId, returnAll = false) => {
    const sql = 'SELECT cookie, userId, country FROM grailed_accounts WHERE gdUserId=?';
    const [results] = await promisePool.query(sql, [gdUserId])
    if (results.length === 0) throw new Error(Strings.gdAccountNotFound); 
    const { cookie, userId, country } = results[0];
    let retryCount = 0;
    // const proxy = await utils.getPremiumResidentialProxy(userId, country, MARKETS.grailed);
    let httpsAgent = await utils.getHttpsProxyAgent(gdUserId, MARKETS.grailed);
    while(true) {
        try {
            const headers = {
                'accept': 'application/json',
                'accept-language': 'en-US,en;q=0.9',
                'accept-encoding': 'gzip, deflate, br',
                cookie,
                'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/107.0.0.0 Safari/537.36'
            }
            const resp = await axios.get(baseApiUrl + `listings/${itemId}`, { headers, httpsAgent });
            const { data } = resp.data
            if (returnAll) {
                return data;
            }
            return {
                id: data.id, 
                title: data.title, 
                description: data.description, 
                size: data.size, 
                exact_size: data.exact_size, 
                pretty_size: data.pretty_size, 
                price: data.price, 
                floorPrice: data.minimumPrice,
                department: data.department, 
                category: data.category, 
                subCategoryLabel: data.subcategory,
                subCategory: data.category_path,
                photos: data.photos.map(photo => photo.url), 
                brands: data.designers, 
                brandLabel: data.designer_names, 
                buyNow: data.buy_now, 
                makeOffer: data.make_offer, 
                minimum_price: data.minimum_price, 
                shipping_label: data.shipping_label, 
                shipping: data.shipping,
                return_address: data.return_address,
                currency: data.currency, 
                condition: data.condition, 
                colors: data.traits.filter(t => t.name === "color")?.map(trait => trait.value), 
                countryOfOrigin: data.traits.find(t => t.name === "country_of_origin")?.value, 
                tags: data.hashtags ?? [], 
                measurements: data.measurements
            };
        } catch (e) {
            if (e.response?.status === 401) {
                throw new Error(Strings.gdAccountExpired);
            } else if ((e.response?.status === 403 || e.response?.status === 407 || e.response?.status === 502 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 ||
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                // await utils.releaseProxyRack(proxy);
                httpsAgent = await utils.updateProxy(gdUserId, MARKETS.grailed);
                retryCount ++;
                continue;
            }
            throw e;
        }
    }
}

exports.getGrailedItemDetails_api = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ['gdUserId', 'itemId']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { gdUserId, itemId } = req.query;
    try {
        const itemDetails = await this.getGrailedItemDetails(gdUserId, itemId);
        return res.json({ success: true, data: itemDetails })
    } catch (e) {
        if (e.response?.status === 401) {
            return res.status(400).json({ success: false, message: Strings.gdAccountExpired });
        }
        return res.status(400).json({ success: false, message: e.message });
    }
}

exports.getGrailedCategories = async (userId, country, cookie, gdUserId) => {
    // const proxy = await utils.getPremiumResidentialProxy(userId, country, MARKETS.grailed);
    let httpsAgent = await utils.getHttpsProxyAgent(gdUserId, MARKETS.grailed);
    try {
        const headers = {
            cookie,
            'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/107.0.0.0 Safari/537.36'
        }
        const resp = await axios.get(baseApiUrl + "config/categories", { headers, httpsAgent });
        const { data } = resp.data
        return data;
    } catch (e) {
        return null;
    }
}

exports.getGrailedCategories_api = async (req, res) => {
    const GRAILED_CATEGORIES = await fs.readJSON('grailed_apis/grailed-categories.json');
    const categories = Object.entries(GRAILED_CATEGORIES.categories).map(([cateKey, cateValue]) => ({
        label: `${_.capitalize(cateValue.name)}`, 
        value: cateValue.path, 
        department:cateValue.department, 
        subCategories: cateValue.subcategories.map((sC => ({label: sC.name, value: sC.path, labelType: sC.label_recommendation}))), 
        sizes: GRAILED_CATEGORIES.sizes[cateKey].map(size => ({label: size.text, value: size.value})) 
    }))
    return res.json({ success: true, data: categories });
}

exports.getGrailedBrands = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ['gdUserId', "query", "department"]);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { gdUserId, query, department } = req.query;
    const sql = 'SELECT cookie, userId, country FROM grailed_accounts WHERE gdUserId=?';
    pool.query(sql, [gdUserId], async (err, results) => {
        if (err) throw err;
        if (results.length === 0) return res.status(400).json({ success: false, message: Strings.gdAccountNotFound }); 
        const { cookie, userId, country } = results[0];
        let retryCount = 0;
        // const proxy = await utils.getPremiumResidentialProxy(userId, country, MARKETS.grailed);
        let httpsAgent = await utils.getHttpsProxyAgent(gdUserId, MARKETS.grailed);
        while(true) {
            try {
                const params = {
                    query,
                    "page": 0,
                    "hitsPerPage": 20,
                    "filters": `departments:${department}`,
                    "facetFilters": ["marketplace:grailed"],
                }
                const url = "https://mnrwefss2q-2.algolianet.com/1/indexes/Designer_production/query?x-algolia-agent=Algolia for JavaScript (4.14.3); Browser"
                const headers = {
                    cookie,
                    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/107.0.0.0 Safari/537.36',
                    'x-algolia-api-key': 'bc9ee1c014521ccf312525a4ef324a16',
                    'x-algolia-application-id': 'MNRWEFSS2Q',
                    'Content-Type': 'application/json'
                }
                const resp = await axios.post(url, params, {headers, httpsAgent})
                const {hits} = resp.data
                return res.json({
                    success: true,
                    data: hits.map(hit => ({label: hit.name, value: {departments: hit.departments, id: hit.id, logo_url: hit.logo_url, name: hit.name, slug: hit.slug}}))
                })
            } catch (e) {
                if (e.response?.status === 401) {
                    return res.status(400).json({ success: false, message: Strings.gdAccountExpired });
                } else if ((e.response?.status === 403 || e.response?.status === 407 || e.response?.status === 502 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 ||
                    e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                    // await utils.releaseProxyRack(proxy);
                    httpsAgent = await utils.updateProxy(gdUserId, MARKETS.grailed);
                    retryCount ++;
                    continue;
                }
                return res.status(400).json({ success: false, message: e.response?.data?.message ?? e.message });
            }
        }
    })
}

exports.getGrailedColors = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ['gdUserId', "query"]);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { gdUserId, query } = req.query;
    try {
        const data = await this.getGrailedColorsFromAlgolia(gdUserId, query);
        return res.json({
            success: true,
            data
        })
    } catch (e) {
        if (e.response?.status === 401) {
            return res.status(400).json({ success: false, message: Strings.gdAccountExpired });
        }
        return res.status(400).json({ success: false, message: e.response?.data?.message ?? e.message });
    }
}

exports.getGrailedColorsFromAlgolia = async (gdUserId, query) => {
    const sql = 'SELECT cookie, userId, country FROM grailed_accounts WHERE gdUserId=?';
    const [results] = await promisePool.query(sql, [gdUserId]);
    if (results.length === 0) throw new Error(Strings.gdAccountNotFound); 
    const { cookie, userId, country } = results[0];
    let retryCount = 0;
    // const proxy = await utils.getPremiumResidentialProxy(userId, country, MARKETS.grailed);
    let httpsAgent = await utils.getHttpsProxyAgent(gdUserId, MARKETS.grailed);
    while (true) {
        try {
            const params = {
                query,
                "page": 0,
                "hitsPerPage": 10,
            };
            const url = "https://mnrwefss2q-1.algolianet.com/1/indexes/Color_production/query?x-algolia-agent=Algolia for JavaScript (4.14.3); Browser"
            const headers = {
                cookie,
                'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/107.0.0.0 Safari/537.36',
                'x-algolia-api-key': 'bc9ee1c014521ccf312525a4ef324a16',
                'x-algolia-application-id': 'MNRWEFSS2Q',
                'Content-Type': 'application/json'
            }
            const resp = await axios.post(url, params, {headers, httpsAgent})
            const { hits } = resp.data
            const colors =  hits?.map(hit => hit.value);
            return colors;
        } catch (e) {
            if ((e.response?.status === 403 || e.response?.status === 407 || e.response?.status === 502 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 ||
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                // await utils.releaseProxyRack(proxy);
                httpsAgent = await utils.updateProxy(gdUserId, MARKETS.grailed);
                retryCount ++;
                continue;
            }
            throw e;
        }
    }
}

exports.getGrailedExactSize = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ["category"]);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    let { category } = req.query;
    const grailedSizes = await fs.readJSON('grailed_apis/grailed-exact-sizes.json');
    const exactSizes = []
    grailedSizes[category.toLowerCase()]?.forEach((sizeRegion) => {
        exactSizes.push({ label: sizeRegion.name, value: sizeRegion.name })
        sizeRegion.exact_sizes.forEach(exactSize => {
            exactSizes.push({label: exactSize.display_size, value: exactSize.size_id, parent: sizeRegion.name})
        })
    });
    return res.json({
        success: true,
        data: exactSizes
    })
}

exports.getGrailedConditions = async (req, res) => {
    const conditions = [
        {
            label: "New/Never Worn",
            value: "is_new",
        },
        {
            label: "Gently Used",
            value: "is_gently_used",
        },
        {
            label: "Used",
            value: "is_used",
        },
        {
            label: "Very Worn",
            value: "is_worn",
        },
    ]
    return res.json({success: true, data: conditions})
}

exports.getGrailedCountries = async (req, res) => {
    const countries = GRAILED_COUNTRIES;
    return res.json({success: true, data: countries})
}

exports.getGrailedShippingRegions = async (req, res) => {
    const { countryCode } = req.query;
    const shippingRegions = [
        {label: "United Kingdom", value: {code: "uk", amount: "0", enabled: false}},
        {label: "Australia / NZ", value: {code: "au", amount: "0", enabled: false}},
        {label: "Other", value: {code: "other", amount: "0", enabled: false}},
        {label: "Canada", value: {code: "ca", amount: "0", enabled: false}},
        {label: "Europe", value: {code: "eu", amount: "0", enabled: false}},
        {label: "Asia", value: {code: "asia", amount: "0", enabled: false}}
    ]
  
    if(countryCode !== "US") shippingRegions.push({label: "United States", value: {code: "us", amount: "0", enabled: false}})

    return res.json({success: true, data: shippingRegions})
}

exports.getGrailedMeasurements = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ['category']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const {category} = req.query
    const measurements = {
        "tops": [{label: "Chest", value: 1}, {label: "Length", value: 2}, {label: "Shoulders", value: 3}, {label: "Sleeve Length", value: 4}, {label: "Hem", value: 5}],
        "bottoms": [{label: "Waist", value: 6}, {label: "Inseam", value: 7}, {label: "Leg Opening", value: 8}, {label: "Front Rise", value: 9}, {label: "Thigh", value: 10}, {label: "Knee", value: 11}],
        "outerwear": [{label: "Chest", value: 12}, {label: "Length", value: 13}, {label: "Shoulders", value: 14}, {label: "Sleeve Length", value: 15}, {label: "Hem", value: 16}],
        "womens_tops": [{label: "Bust", value: 17}, {label: "Length", value: 18}, {label: "Shoulders", value: 19}, {label: "Waist", value: 20}, {label: "Sleeve Length", value: 21}],
        "womens_bottoms": [{label: "Waist", value: 22}, {label: "Hip", value: 23}, {label: "Inseam/Length", value: 24}, {label: "Leg Opening", value: 25}, {label: "Front Rise", value: 26}],
        "womens_outerwear": [{label: "Bust",value: 27}, {label: "Length",value: 28}, {label: "Shoulders",value: 29}, {label: "Waist",value: 30}, {label: "Sleeve Length", value: 31}],
        "womens_dresses": [{label: "Bust", value: 32}, {label: "Length", value: 33}, {label: "Shoulders", value: 34}, {label: "Waist", value: 35 }, {label: "Sleeve Length", value: 36}],
        "womens_footwear": [{label: "Heel Height", value: 37}],
        "womens_bags_luggage": [{label: "Height", value: 38}, {label: "Width", value: 39}, {label: "Depth", value: 40}, {label: "Strap Drop", value: 41}],
        "womens_jewelry": [{label: "Chain Length", value: 42}],
    }

    return res.json({success: true, data: measurements[category] ?? []})
}

exports.getGrailedPostalAddresses = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ['gdUserId']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { gdUserId } = req.query;
    const sql = 'SELECT cookie, userId, gdUsername, country FROM grailed_accounts WHERE gdUserId=?';
    const [results] = await promisePool.query(sql, [gdUserId]);
    if (results.length === 0) return res.status(400).json({ success: false, message: Strings.gdAccountNotFound }); 
    const { gdUsername, cookie, userId, country } = results[0];
    let retryCount = 0;
    // const proxy = await utils.getPremiumResidentialProxy(userId, country, MARKETS.grailed);
    let httpsAgent = await utils.getHttpsProxyAgent(gdUserId, MARKETS.grailed);
    while (true) {
        try {
            const headers = {
                cookie,
                'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/107.0.0.0 Safari/537.36',
            }
            const resp = await axios.get(baseApiUrl + `users/${gdUserId}/postal_addresses?limit=50`, { headers, httpsAgent })
            const {data} = resp.data
            return res.json({
                success: true,
                data: data.map(address => ({
                    label: `${address.recipient_name}\n${address.line1}\n${address.city}, ${address.postal_code}\n${address.country_code}`, 
                    value: address.id, 
                    countryCode: address.country_code
                }))
            })
        } catch (e) {
            if (e.response?.status === 401) {
                return res.status(400).json({ success: false, message: Strings.gdAccountExpired });    
            } else if ((e.response?.status === 403 || e.response?.status === 407 || e.response?.status === 502 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 ||
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                // await utils.releaseProxyRack(proxy);
                httpsAgent = await utils.updateProxy(gdUserId, MARKETS.grailed);
                retryCount ++;
                continue;
            }
            return res.status(400).json({ success: false, message: e.response?.data?.message ?? e.message });
        }
    }
}

exports.getGrailedShippingLabels = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ['labelType']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { labelType } = req.query;
    const shippingLabels = await fs.readJSON('grailed_apis/grailed-shipping-labels.json');
    const label = shippingLabels.data?.find(label => label.label_type === labelType);
    return res.json({
        success: true,
        data: label?.seller_price
    })
}

exports.publishGrailedPhotos = async (userId, cookie, fileDir, assets, country, gdUserId) => {
    try {
        // const proxy = await utils.getPremiumResidentialProxy(userId, country, MARKETS.grailed);
        let httpsAgent = await utils.getHttpsProxyAgent(gdUserId, MARKETS.grailed);
        const imageUrls = await Bluebird.map(assets, async (asset) => {
            let retryCount = 0;
            while (true) {
                try {
                    let headers = {
                        cookie,
                        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/107.0.0.0 Safari/537.36',
                    }
                    const getResp = await axios.get(baseApiUrl + `photos/presign/listing`, { headers, httpsAgent });
                    const { data } = getResp.data
                    const formData = new FormData()
                    
                    Object.entries(data.fields).forEach((field) => formData.append(field[0], field[1]))
                    formData.append("Content-Type", "image/png")
        
                    const fileName = _.last(_.split(asset, '/'));
                    const filePath = fileDir + '/' + fileName;
                    if (imageType(await fs.readFile(filePath))) {
                        formData.append('file', fs.createReadStream(filePath))
                    }
                    const contentLength = await new Promise((res, rej) => {
                        formData.getLength((err, length) => {
                            if(err){
                                rej(err)
                            } else {
                                res(length)
                            }
                        })
                    })
                    headers = {
                        ...headers,
                        Origin: "https://www.grailed.com",
                        Referer: "https://www.grailed.com/",
                        "Content-Length": contentLength,
                        ...formData.getHeaders()
                    }
        
                    await axios.post(data.url + "/", formData, {headers, httpsAgent})
                    return data.image_url
                } catch (e) {
                    if (e.response?.status === 401) {
                        throw new Error(Strings.gdAccountExpired);
                    } else if ((e.response?.status === 403 || e.response?.status === 407 || e.response?.status === 502 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 ||
                        e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                        // await utils.releaseProxyRack(proxy);
                        httpsAgent = await utils.updateProxy(gdUserId, MARKETS.grailed);
                        retryCount ++;
                        continue;
                    }
                    throw e;
                }
            }
        })
        return imageUrls
    } catch (e) {
        throw e;
    }
}

exports.publishOnGrailed = async (params) => {
    let { userId, gdUserId, postPayload, assets, inventoryId, area, publishType } = params;
    assets = _.filter(assets, asset => {
        const fileExt = _.last(_.split(asset, '.'));
        return IMAGE_EXTENSIONS.includes(_.toLower(fileExt));
    });
    assets = _.take(assets, UPLOAD_ASSETS_LIMIT.GRAILED.IMAGE);

    const listingMarket = `${MARKETS.grailed}_${area}`
    const isAvailableToPublish = await utils.isAvailableToCrosslist(userId, inventoryId);
    if (!isAvailableToPublish) {
        throw new Error(Strings.outOfCredits);
    }
    postPayload.title = utils.removeInvisibleSpace(postPayload.title).trim();
    postPayload.description = utils.removeInvisibleSpace(postPayload.description).trim();

    const { 
        categoryPath, 
        condition, 
        description, 
        brands, 
        makeOffer, 
        shippingAddressId, 
        shipping, 
        price, 
        countryCode: accountCountry, 
        offerFreeShipping, 
        size, 
        exactSize, 
        title, 
        color, 
        tags, 
        measurements, 
        minimumPrice, 
        labelType,
        countryOfOrigin
    } = postPayload
    let sql = 'SELECT cookie, gdUsername, isExpired, country FROM grailed_accounts WHERE gdUserId=?; ' + 
                'SELECT listedMarkets, incompleteMarkets FROM inventory WHERE id=?; SELECT listedId FROM grailed_inventory WHERE inventoryId=? AND area=?';
    
    const [results] = await promisePool.query(sql, [gdUserId, inventoryId, inventoryId, area]);
    if (results[0]?.length === 0) throw new Error(Strings.gdAccountNotFound);
    if (results[1]?.length === 0) {
        throw new Error(Strings.inventoryDataNotFound);
    }
    const { listedMarkets: strListed } = results[1][0];
    const listedId = results[2]?.[0]?.listedId;
    if (publishType !== PUBLISHING_TYPE.edit) {
        let arrListed = strListed ? JSON.parse(strListed) : [];
        if (arrListed.includes(listingMarket) && !!listedId){
            let arrIncompleteMarkets = results[1][0].incompleteMarkets ? JSON.parse(results[1][0].incompleteMarkets) : [];
            arrIncompleteMarkets = arrIncompleteMarkets.filter(value => value !== listingMarket);
            sql = 'UPDATE inventory SET status=?, incompleteMarkets=? WHERE id=?'
            pool.query(sql, [LISTING_STATUS.active, JSON.stringify(arrIncompleteMarkets), inventoryId]);
            return;
        }
    }
    let { gdUsername, cookie, isExpired, country: marketCountry } = results[0][0];
    if (isExpired) {
        cookie = await this.reloginGrailed(userId, gdUserId);
        if (cookie) {
            throw new Error(Strings.gdRelinkedAccountRetry);
        } else {
            throw new Error(Strings.gdAccountExpired);
        }
    }
    const downloadDir = 'public/assets/inventory/' + inventoryId ;
    if (!(await fs.exists(downloadDir))) {
        throw new Error(Strings.errMediaNotFound);
    }
    let photos = await this.publishGrailedPhotos(userId, cookie, downloadDir, assets, area, gdUserId)
    if(!photos || photos.length === 0) throw new Error(Strings.errImageUpload);
    if (marketCountry === "gb") {
        shipping["uk"] = {...shipping["uk"], enabled: true};
    } else {
        shipping[marketCountry] = { ...shipping[marketCountry], enabled: true }
    }

    // const proxy = await utils.getPremiumResidentialProxy(userId, area, MARKETS.grailed);
    let httpsAgent = await utils.getHttpsProxyAgent(gdUserId, MARKETS.grailed);
    let retryCount = 0;
    while (true) {
        try {
            const params = {
                buynow: true,
                category_path: categoryPath,
                condition,
                description,
                designers: brands,
                duplicate_listing: false,
                exact_size: categoryPath.includes("womens_") ? exactSize : null,
                hashtags: tags ?? [],
                hidden_from_algolia: false,
                makeoffer: makeOffer,
                measurements,
                minimum_price: minimumPrice,
                photos: photos.map(photo => ({height: 600, width: 1200, id: null, rotate: 0, url: photo})),
                price: parseInt(Math.round(price)).toString(),
                product_id: null,
                return_address_id: shippingAddressId,
                shipping,
                shipping_label: accountCountry === "US" ? {free_shipping: offerFreeShipping, label_type: labelType, signature_confirmation_type: ""} : {},
                size,
                title,
                traits: [
                    {name: "color", value: color},
                    {name: "country_of_origin", value: countryOfOrigin}
                ]
            }
            
            const csrfToken = this.getValueFromCookie(cookie, 'csrf_token')
            const jwt = this.getValueFromCookie(cookie, "grailed_jwt");
            const headers = {
                cookie,
                "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:109.0) Gecko/20100101 Firefox/115.0",
                "X-CSRF-Token": csrfToken,
                "Authorization": "Bearer " + jwt
            }
            let url = baseApiUrl + `listings`;
            if (publishType === PUBLISHING_TYPE.edit){
                url = url + "/" + listedId;
            }
            let resp;
            if (publishType === PUBLISHING_TYPE.edit){
                params["id"] = listedId;
                resp = await axios.put(url, params, {headers, httpsAgent});
            } else {
                resp = await axios.post(url, params, {headers, httpsAgent});
            }
            if (publishType === PUBLISHING_TYPE.edit) {
                utils.writeLog('GD_' + gdUsername, 'Updated On Grailed: ' + JSON.stringify({inventoryId, editedId: listedId}));
                return {id: listedId};
            } else {
                const {data: {id: postId}} = resp.data
                let queryArr = [];
                let queryParams = [];

                const [invenData] = await promisePool.query('SELECT listedMarkets, incompleteMarkets FROM inventory WHERE id=?', [inventoryId]);
                const { listedMarkets, incompleteMarkets } = invenData[0];

                let arrListedMarkets = listedMarkets ? JSON.parse(listedMarkets) : [];
                let arrIncompleteMarkets = incompleteMarkets ? JSON.parse(incompleteMarkets) : [];
                
                arrListedMarkets.push(listingMarket);
                arrIncompleteMarkets = arrIncompleteMarkets.filter( value => value !== listingMarket);

                let strStatus = LISTING_STATUS.active;
                queryArr.push('UPDATE inventory SET status=?, listedMarkets=?, incompleteMarkets=? WHERE id=?');
                queryParams = [strStatus, JSON.stringify(arrListedMarkets), JSON.stringify(arrIncompleteMarkets), inventoryId];
                
                queryArr.push('UPDATE grailed_inventory SET listedId=?, existing=1, delistStatus=NULL, updatedAt=NOW(), updatedBy="user" WHERE inventoryId=? AND area=?');
                queryParams = [...queryParams, postId, inventoryId, area]

                await promisePool.query(_.join(queryArr, ';'), queryParams)
                utils.writeLog('GD_' + gdUsername, 'Published On Grailed: ' + JSON.stringify({inventoryId, postId}));

                return;
            }
        } catch(e) {
            console.log(e.response?.data?.error, { method: "publishOnGrailed" });
            if (e.response?.status === 401 ) {
                cookie = await this.reloginGrailed(userId, gdUserId);
                if (cookie) {
                    throw new Error(Strings.gdRelinkedAccountRetry);
                } else {
                    throw new Error(Strings.gdAccountExpired);
                }
            } else if ((e.response?.status === 403 || e.response?.status === 407 || e.response?.status === 502 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565) && retryCount < 3) {
                // await utils.releaseProxyRack(proxy);
                httpsAgent = await utils.updateProxy(gdUserId, MARKETS.grailed);
                retryCount ++;
                continue;
            } 
            const msg = e.response?.data?.error?.message
            if (msg){
                throw new Error(msg);
            } else {
                throw e;
            }
        }
    }
}

exports.publishOnGrailed_api = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.body, ['userId', 'gdUserId', 'postPayload', 'assets', 'inventoryId', 'area']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    let { inventoryId, area, publishType } = req.body;
    if (!publishType){
        publishType = PUBLISHING_TYPE.add;
    }
    const listingMarket = `${MARKETS.grailed}_${area}`;
    try {
        await this.publishOnGrailed(req.body);
        if (publishType === PUBLISHING_TYPE.add)
            utils.updatePublishLog(inventoryId, listingMarket, null);
        return res.json({ success: true, data: Strings.publishSuccess })
    } catch (e) {
        if (publishType === PUBLISHING_TYPE.add)
            utils.updatePublishLog(inventoryId, null, { reason: e.message, market: listingMarket });
        return res.status(400).json({ success: false, message: e.message });
    }
}

exports.delistOnGrailed = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.body, ['inventoryId', 'reason', 'area']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { inventoryId, reason, notes, area } = req.body;
    if (reason === "other" && !notes) {
        return res.status(400).json({ success: false, message: "Please add a comment" });
    }
    try {
        const status = await this.delistItemOnGrailedWithInvenId(inventoryId, reason, notes, area);
        return res.json({ success: true, data: { inventoryId, status } });
    } catch(e) {
        console.log(e)
        return res.status(400).json({ success: false, message: e.message });
    }
}


exports.delistItemOnGrailedWithInvenId = async (inventoryId, reason, notes, area, mode="delist") => {
    let sql = 'SELECT inventory.userId, inventory.listedMarkets, inventory.incompleteMarkets, inventory.delistFailedMarkets, gdUsername, cookie, gdUserId ' + 
              'FROM inventory LEFT JOIN grailed_accounts ON (inventory.userId=grailed_accounts.userId) WHERE inventory.id=? AND country=?;';
    sql += 'SELECT listedId FROM grailed_inventory WHERE inventoryId=? AND area=?;'

    const [results] = await promisePool.query(sql, [inventoryId, area, inventoryId, area]);
    if (results[0].length === 0 || results[1].length === 0) throw new Error(Strings.invItemNotFound);
    let { gdUsername, userId, cookie, gdUserId, listedMarkets, incompleteMarkets, delistFailedMarkets } = results[0][0];
    const { listedId } = results[1][0];
    let arrListedMarkets = listedMarkets ? JSON.parse(listedMarkets) : [];
    let arrIncompleteMarkets = incompleteMarkets ? JSON.parse(incompleteMarkets) : [];
    let arrDelistFailedMarkets = delistFailedMarkets ? JSON.parse(delistFailedMarkets) : [];
    const delistMarket = `${MARKETS.grailed}_${area}`
    arrListedMarkets = arrListedMarkets.filter(item => item !== delistMarket);
    arrIncompleteMarkets.push(delistMarket);

    const strStatus = arrListedMarkets.length > 0 ? LISTING_STATUS.active : LISTING_STATUS.draft;
    if (!listedId) {
        sql = 'UPDATE inventory SET status=?, listedMarkets=?, incompleteMarkets=? WHERE id=?;';
        pool.query(sql, [strStatus, JSON.stringify(arrListedMarkets), JSON.stringify(arrIncompleteMarkets), inventoryId]);
        return strStatus;
    }
    try {
        await this.delistItemOnGrailed(gdUserId, listedId, reason, notes);
        sql = 'UPDATE grailed_inventory SET listedId=NULL, existing=0, delistStatus=? WHERE inventoryId=? AND area=?';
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
        utils.writeLog('GD_' + gdUsername, 'Delist Item on Grailed: ' + JSON.stringify({ listedId }));
        return strStatus
    } catch (e) {
        if ((mode === 'sold') && (e.message !== '')) {
            const delistFailedFile = utils.getGrailedDelistFailedFile();
            let data = [{ date: moment().tz('America/New_York').format('YYYY-MM-DD HH:mm:ss'), gdUserId, inventoryId, area, itemId: listedId, failedReason: e.message }];
            if (await fs.exists(delistFailedFile)) {
              const oldData = await utils.readJsonFromFile(delistFailedFile, 'GD_' + gdUsername, 'delistItemOnGrailedWithInvenId');
              data = [...data, ...oldData];
            }
            await utils.writeJsonToFile(delistFailedFile, data, 'GD_' + gdUsername, 'delistItemOnGrailedWithInvenId');
        }
        throw e;
    }
}

exports.delistItemOnGrailed = async (gdUserId, listedId, reason, notes) => {
    let sql = 'SELECT userId, cookie, country FROM grailed_accounts WHERE gdUserId=?'
    const [results] = await promisePool.query(sql, [gdUserId]);
    if (results.length === 0) {
        throw new Error(Strings.gdAccountNotFound);
    }
    let { userId, cookie, country } = results[0];
    // const proxy = await utils.getPremiumResidentialProxy(userId, country, MARKETS.grailed);
    let httpsAgent = await utils.getHttpsProxyAgent(gdUserId, MARKETS.grailed);
    let retryCount = 0;
    while (true) {
        try {
            const params = {
                reason,
                notes: notes ?? ""
            }
            const csrfToken = this.getValueFromCookie(cookie, 'csrf_token');
            const jwt = this.getValueFromCookie(cookie, 'grailed_jwt');
            const headers = {
                cookie,
                "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:109.0) Gecko/20100101 Firefox/115.0",
                "X-CSRF-Token": csrfToken,
                "Authorization": "Bearer " + jwt
            }
            await axios.delete(baseApiUrl + `listings/${listedId}`, { data: params, headers, httpsAgent })
            break;
        } catch (e) {
            if (e.response?.status === 401 && retryCount < 3) {
                cookie = await this.reloginGrailed(userId, gdUserId);
                if (cookie) {
                    retryCount ++;
                    continue;
                } else {
                    sql = 'UPDATE grailed_accounts SET expiresAt=NOW(), isExpired=? WHERE gdUserId=?'
                    pool.query(sql, [true, gdUserId]);
                }
                throw new Error(Strings.gdAccountExpired);
            } else if ((e.response?.status === 403 || e.response?.status === 407 || e.response?.status === 502 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 ||
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                // await utils.releaseProxyRack(proxy);
                httpsAgent = await utils.updateProxy(gdUserId, MARKETS.grailed);
                retryCount ++;
                continue;
            }
            throw e;
        }
    }
}

exports.getGrailedSaledItems = async (gdUserId) => {
    let sql = 'SELECT userId, cookie, gdUsername, country, isExpired FROM grailed_accounts WHERE gdUserId=?';
    const [results] = await promisePool.query(sql, [gdUserId])
    if (results.length === 0) {
        utils.writeLog('GD_' + gdUserId, Strings.gdAccountNotFound + JSON.stringify({ method: 'getGrailedSaledItems' }));
        return []
    }
    let { userId, cookie, gdUsername, country, isExpired } = results[0];
    if (isExpired) {
        return [];
    }
    let retryCount = 0;
    // const proxy = await utils.getPremiumResidentialProxy(userId, country, MARKETS.grailed);
    let httpsAgent = await utils.getHttpsProxyAgent(gdUserId, MARKETS.grailed);
    while(true) {
        try {
            const url = `${baseApiUrl}users/${gdUserId}/transactions/sales?limit=20`
            const resp = await axios.get(url, { headers: { Cookie: cookie}, httpsAgent });
            const { data } = resp;
            const saledItems = data.data.map(soldItems => soldItems.listings.map(listing => listing.id))
            utils.writeLog("GD_" + gdUsername, "Grailed Saled Items: " + JSON.stringify(saledItems.flat()));
            return saledItems.flat();
        } catch (e) {
            if (e.response?.status === 401 && retryCount < 3) {
                cookie = await this.reloginGrailed(userId, gdUserId)
                if (cookie) {
                    retryCount ++;
                    continue;
                } else {
                    sql = `UPDATE grailed_accounts SET expiresAt=NOW(), isExpired=? WHERE gdUserId=?`
                    pool.query(sql, [true, gdUserId]);
                    const title = Strings.gdRelinkAccountRequired;
                    const body = `Your Grailed account is expired in Crosslisting. Please re-link your Grailed account.`;
                    utils.sendFCM(userId, title, body, 'grailed_expired', true);
                }
            } else if ((e.response?.status === 403 || e.response?.status === 407 || e.response?.status === 404 || e.response?.status === 502 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 ||
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                // await utils.releaseProxyRack(proxy);
                httpsAgent = await utils.updateProxy(gdUserId, MARKETS.grailed);
                retryCount ++;
                continue;
            }
            console.error("===== getGrailedSaledItems:", {message: e.message, gdUserId})
            utils.writeLog("GD_" + gdUsername, utils.safeJsonStringify(e.response?.data ?? { message: e.message }) + JSON.stringify({ method: 'getGrailedSaledItems', gdUserId }));
            return []
        }
    }
}  
  
exports.getSoldItem = (inventoryId, area) => {
    return new Promise((res) => {
        let sql = 'SELECT gi.data, gi.listedId, ga.gdUserId FROM grailed_inventory gi LEFT JOIN grailed_accounts ga ON ' + 
                  '(gi.userId=ga.userId) WHERE gi.inventoryId = ? AND gi.area = ? AND ga.country = ?';
        pool.query(sql, [inventoryId, area, area], async (err, results) => {
            if (err) throw err;
            if (results.length === 0) return res(null);
            let { data, listedId, gdUserId } = results[0];
            try {
                const itemDetails = await this.getGrailedItemDetails(gdUserId, listedId);
                return res(itemDetails);
            } catch(e) {
                console.log(e, { method: 'getSoldItem in Grailed', inventoryId});
                const objData = data ? JSON.parse(data) : null;
                if(objData === null ) 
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
                "accept": "application/json",
                "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:92.0) Gecko/20100101 Firefox/92.0",
                "accept-language": "en-US,en;q=0.9",
                "accept-encoding": "gzip, deflate, br"
            }
            const url = 'https://www.grailed.com/api/listings/' + itemId
            const resp = await axios.get(url, { headers, httpsAgent });
            const { data } = resp.data;
            if (data && data.follower_count !== null && data.follower_count !== undefined) {
                const numLikes = parseInt(data.follower_count);
                const sql = 'UPDATE grailed_inventory SET likeCount=? WHERE listedId=?'
                pool.query(sql, [numLikes, itemId], (err) => {
                    if (err) throw err;
                })
            }
            const isInvalid = !!resp.data?.data?.deleted;
            const status = isInvalid ? (resp.data?.data?.deleted ? 'Deleted' : 'Invalid') : null;
            return { isInvalid, itemId, market: MARKETS.grailed, status }
        } catch (e) {
            if (e.response?.data?.error?.error_id === "not_found") {
                return { isInvalid: true, itemId, market: MARKETS.grailed, status: 'Not Found' };
            } else if (e.response?.status === 403 || e.response?.status === 407 || e.response?.status === 404 || e.response?.status === 502 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 ||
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

exports.runGrailedRelist = async (userId, gdUserId, gdUsername, maxAge, skipItemsWithLikes) => {
    const relistFile = utils.getGrailedRelistFile(gdUserId);
    let oldItem;
    try {
        oldItem = await this.getOldEnoughGrailedItem(gdUserId, gdUsername, maxAge);
        if (oldItem?.id) {
            if (await fs.exists(relistFile)) {
                const data = await utils.readJsonFromFile(relistFile, 'GD_' + gdUsername, 'scheduleGrailedRelists')
                if (data && data.items.length > 0) {
                    await utils.writeJsonToFile(relistFile, { updatedAt: data.updatedAt, items: data.items.filter(item => item.id !== oldItem.id) })
                }
            }
            const { id: newItemId, title, picture } = await this.relistGrailedItem(gdUserId, oldItem.id, skipItemsWithLikes);
            try {
                await this.delistItemOnGrailed(gdUserId, oldItem.id, "relisting", "");
                return { success: true, data: { oldItemId: oldItem.id, newItemId, title, picture } };
            } catch (e) {}
            try {
                await this.delistItemOnGrailed(gdUserId, newItemId, "relisting", "");
                return { success: true }
            } catch (e) {}
            utils.writeLog('GD_' + gdUsername, "Duplicated relisting: " + JSON.stringify({ oldItemId: oldItem.id, newItemId }));
            const duplicatedIdFile = utils.getGrailedDuplicatedIdFile();
            let data = [{ oldId: oldItem.id, newId: newItemId, gdUserId, duplicatedDate_EST: moment().tz('America/New_York').format('YYYY-MM-DD HH:mm:ss') }];
            if (await fs.exists(duplicatedIdFile)) {
                const oldData = await utils.readJsonFromFile(duplicatedIdFile, 'GD_' + gdUsername, 'delistItemOnGrailed');
                data = [...data, ...oldData];
            }
            await utils.writeJsonToFile(duplicatedIdFile, data, 'GD_' + gdUsername, 'delistItemOnGrailed');
            return { success: true }
        } else {
            return { success: true };
        }
    } catch (e) {
        if (e.response?.status === 401) {
            const newCookie = await this.reloginGrailed(userId, gdUserId);
            if (!newCookie) {
                return { success: false, message: Strings.gdAccountExpired }
            }
        }
        return { success: false, message: e.response?.data?.error?.message ?? e.message, data: oldItem };
    }
}

exports.getOldEnoughGrailedItem = async (gdUserId, gdUsername, maxAge) => {
    try {
      const relistFile = utils.getGrailedRelistFile(gdUserId);
      const blockedFile = utils.getGrailedBlockedFile(gdUserId);
      const [relistData, blockedData] = await Promise.all([
        utils.readJsonFromFile(relistFile, 'GD_' + gdUsername, 'getOldEnoughGrailedItems'),
        utils.readJsonFromFile(blockedFile, 'GD_' + gdUsername, 'getOldEnoughGrailedItems'),
      ])
      if (blockedData && utils.dateDiffInDays(new Date(blockedData.updatedAt), new Date()) >= 2) {
        await utils.writeJsonToFile(blockedFile, { items: [], updatedAt: new Date() }, 'GD_' + gdUsername, 'getOldEnoughGrailedItem');
      }
      if (relistData && (relistData.items?.length > 0 || utils.dateDiffInHours(new Date(relistData.updatedAt), new Date()) < 1)) {
        return relistData.items?.[0];
      }
      let page = 1;
      let availableItems = [];
  
      while(true) {
        let resp = await this.getGrailedClosets(gdUserId, page);
        if (!resp) {
          break;
        }
        const {items, nextPage} = resp
  
        const oldItems = items.filter(item => item.published && !item.sold && !blockedData?.items.includes(item.id) && utils.dateDiffInDays(new Date(item.createdAt), new Date()) >= maxAge);
        if (oldItems.length === 0 && nextPage) {
          page = nextPage;
          continue;
        }
        availableItems = _.clone(oldItems);
        break;
      }

      //remove relists blacklist items
      let sql = `SELECT itemId as id  FROM relisting_blacklist WHERE marketUserId=? AND market=?`;
      const [results] = await promisePool.query(sql, [`${gdUserId}`, MARKETS.grailed]);
      availableItems = _.differenceBy(availableItems, results, 'id');
      if (availableItems.length === 0) {
        utils.writeLog('GD_' + gdUsername, 'No old item to relist: ' + JSON.stringify({ maxAge }));
      }
      await utils.writeJsonToFile(relistFile, { items: availableItems, updatedAt: new Date() }, 'GD_' + gdUsername, 'getOldEnoughGrailedItem');
      return availableItems[0];
    } catch(e) {
      throw e;
    }
}

exports.relistGrailedItem = async (gdUserId, itemId, skipItemsWithLikes) => {
    const sql = 'SELECT userId, gdUsername, cookie, country FROM grailed_accounts WHERE gdUserId=?'
    const [results] = await promisePool.query(sql, [gdUserId]);
    if (results.length === 0) throw new Error(Strings.gdAccountNotFound)
    const { userId, gdUsername, cookie, country } = results[0];
    // const proxy = await utils.getPremiumResidentialProxy(userId, country, MARKETS.grailed);
    let httpsAgent = await utils.getHttpsProxyAgent(gdUserId, MARKETS.grailed);
    const downloadDir = 'public/relists/grailed/' + gdUserId + '/' + itemId;
    await fs.ensureDir(downloadDir);
    let itemDetails;
    try {
        if (!itemDetails) {
            itemDetails = await this.getGrailedItemDetails(gdUserId, itemId, true);
        }
        // check the item likes
        if (skipItemsWithLikes && itemDetails.follower_count) {
            throw new Error(Strings.skipRelistingForLikes);
        }
        
        if (itemDetails && itemDetails.sold) {
            utils.writeLog("GD_" + gdUsername, "Item is sold; " + JSON.stringify({itemId}));
            throw new Error("The item is not for sale.")
        }
        const fileNames = await Bluebird.map(itemDetails.photos, async photo => {
            let retryCount = 0;
            while (true) {
                try {
                    const fileName = _.last(_.split(photo.url, '/'));
                    const proxy = await utils.getRandomSmartProxy(country);
                    await utils.downloadFile(photo.url, downloadDir, fileName, proxy)
                    return fileName;
                } catch (e) {
                    if (retryCount > 10) {
                        throw e;
                    }
                    retryCount ++;
                }
            }
        })
        if (fileNames.indexOf(undefined) !== -1) {
            throw new Error(Strings.retryRelisting);
        }
        const photoUrls = await this.publishGrailedPhotos(userId, cookie, downloadDir, fileNames, country);

        if (itemDetails?.seller?.country_code === "US" && itemDetails.shipping_label?.seller_price) {
            itemDetails.shipping['us'] = { "amount": parseInt(itemDetails.shipping_label.seller_price), "enabled": true }
        }
        const params = {
            ...itemDetails,
            price: itemDetails.price_drops?.[0] ?? itemDetails.price,
            buynow: itemDetails.buy_now,
            duplicate_listing: false,
            makeoffer: itemDetails.make_offer,
            photos: photoUrls.map(photoUrl => ({height: 600, width: 1200, id: null, rotate: 0, url: photoUrl})),
            return_address_id: itemDetails.return_address.id,
        }

        const csrfToken = this.getValueFromCookie(cookie, 'csrf_token');
        const jwt = this.getValueFromCookie(cookie, "grailed_jwt");
        
        const headers = {
            cookie,
            "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:109.0) Gecko/20100101 Firefox/115.0",
            "X-CSRF-Token": csrfToken,
            "Authorization": "Bearer " + jwt
        }
        
        const resp = await axios.post(baseApiUrl + `listings`, params, { headers, httpsAgent });
        const { data: { id, title } } = resp.data;
        return { id, title, picture: photoUrls[0] }
    } catch(e) {
        throw e;
    } finally {
        fs.rm(downloadDir, { recursive: true, force: true });
    }
}

exports.getValueFromCookie = (cookie, name) => {
    const cookieArr = setCookie.parse(cookie.split("; "))
    return cookieArr.find(c => c.name === name)?.value;
}

exports.updateGrailedCategories = async () => {
    const GRAILED_CATEGORIES = await fs.readJSON('grailed_apis/grailed-categories.json');
    const { categories } = GRAILED_CATEGORIES;
    const queryArr = [];
    const queryParams = [];
    Object.entries(categories).forEach(([cateKey, cateVal]) => {
        cateVal.subcategories.forEach(subCate => {
            queryArr.push('INSERT INTO grailed_categories (category) VALUES (?)');
            queryParams.push([`${_.upperFirst(cateVal.department)} > ${_.upperFirst(cateVal.name)} > ${_.upperFirst(subCate.name)}`]);
        })
    })
    pool.query(_.join(queryArr, '; '), _.flatten(queryParams), (err) => {
        if (err) throw err;
        console.log("Update grailed category done");
    })
}

exports.getFutureRelistings = async (userId) => {
    let sql = 'SELECT enabled, maxAge, relistedCount FROM relisting_settings WHERE userId=? AND market=?; ' +
            'SELECT gdUserId, gdUsername, country, isExpired FROM grailed_accounts WHERE userId=?;' + 
            'SELECT oldItemId FROM relisting_logs WHERE userId=? AND market=? LIMIT 20; ' +
            'SELECT itemId FROM relisting_blacklist WHERE userId=? AND market=?; ' +
            'SELECT relistingCount FROM users WHERE id=?'
    const [[settings, gdAccounts, relistingLogs, blackLists, users]] = await promisePool.query(sql, [userId, MARKETS.grailed, userId, userId, MARKETS.grailed, userId, MARKETS.grailed, userId]);
    const futureRelistingKeys = Object.keys(FUTURE_RELISTING_IN_DAYS);
    const emptyRelistings = _.zipObject(futureRelistingKeys, [[], [], []]);
    if (settings.length === 0 || gdAccounts.length === 0 || users.length === 0) {
        return emptyRelistings;
    }
    const { enabled, maxAge, relistedCount } = settings[0];
    if (!enabled) {
        return emptyRelistings;
    }
    const { gdUserId, gdUsername, country, isExpired } = gdAccounts[0];
    if (isExpired) {
        return emptyRelistings;
    }
    const { relistingCount: maxRelistingCount } = users[0];
    const blackItemIds = blackLists.map(b => b.itemId);
    const futureRelistsFile = utils.getGrailedFutureRelistFile(gdUserId);
    const futureRelistData = await utils.readJsonFromFile(futureRelistsFile, 'GD_' + gdUsername, 'getFutureRelistings');
    if (!futureRelistData || !moment().isSame(moment(futureRelistData.updatedAt), 'day')) {
        const blockedData = await utils.readJsonFromFile(utils.getGrailedBlockedFile(gdUserId), 'GD_' + gdUsername, 'getFutureRelistings');
        const maxCountIn7Days = relistedCount >= maxRelistingCount ? 6 * maxRelistingCount : 7 * maxRelistingCount;
        let page = 1;
        let availableItems = [];
        while(true) {
            let resp = await this.getGrailedClosets(gdUserId, page);
            if (!resp) {
                break;
            }
            const { items, nextPage } = resp
            const oldItems = items.map(item => {
                if (!item.published || 
                    item.sold || 
                    blockedData?.items.includes(item.id) || 
                    blackItemIds?.includes(item.id) ||
                    utils.dateDiffInDays(new Date(item.createdAt), new Date()) < maxAge) {
                    return null;
                }
                return {
                    id: item.id,
                    picture: item.imageUrl,
                    title: item.title,
                    createdAt: item.createdAt,
                    price: item.price,
                    currency: item.currency,
                    market: MARKETS.grailed,
                    country
                };
            })
            availableItems.push(..._.compact(oldItems));
            if (availableItems.length >= maxCountIn7Days || !nextPage) {
                availableItems = _.take(availableItems, maxCountIn7Days);
                break;
            }
            page = nextPage;
        }
        sql = 'SELECT relistedCount FROM relisting_settings WHERE userId=? AND market=?'
        const [relistingSettings] = await promisePool.query(sql, [userId, MARKETS.grailed]);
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
        await utils.writeJsonToFile(futureRelistsFile, futureRelistings, "GD_" + gdUsername, 'getFutureRelistings')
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
        await utils.writeJsonToFile(futureRelistsFile, futureRelistings, "GD_" + gdUsername, 'getFutureRelistings')
        return futureRelistings;
    }
}

const validateGrailedAccount = async (gdUserId, userId, country) => {
  //check if the grailed account exists
  let sql = 'SELECT id FROM grailed_accounts WHERE gdUserId=?';
  const [results] = await promisePool.query(sql, [gdUserId]);
  if (results.length > 0) {
    if (results[0].userId !== userId) {
      throw new Error("This Grailed account is linked to another Crosslisting account.");
    } else {
      throw new Error("This Grailed account is already linked.");
    }
  }

  //check if the user has another grailed account in the same country
  sql = 'SELECT id FROM grailed_accounts WHERE userId=? AND country=?';
  const [countryResults] = await promisePool.query(sql, [userId, country]);
  if (countryResults.length > 0) {
    throw new Error("You have already linked a Grailed account in this country.");
  }

  return true;
}

exports.importGrailedFromPauseAccount = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'gdUserId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  let { userId, gdUserId } = req.body;

  userId = Number(userId);

  try {
    const allPauseAccounts = await utils.getAllPausedAccounts(userId, MARKETS.grailed);
    let targetPauseAccount = allPauseAccounts.find(acc => acc.gdUserId === gdUserId);
    if (!targetPauseAccount) {
      return res.status(400).json({ success: false, message: Strings.mcrAccountNotFound });
    }
    let { id, gdUsername, email, img, country, isExpired } = targetPauseAccount;

    await validateGrailedAccount(gdUserId, userId, country);
    //remove id of targetPauseAccount to avoid duplicate key error
    delete targetPauseAccount.id;
    //insert into grailed_accounts
    let sql = 'INSERT INTO grailed_accounts (userId, email, password, country, gdUserId, gdUsername, img, token, cookie, proxy, proxyPort, expiredReason, isExpired)'
            + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
    const params = [ userId, targetPauseAccount.email, targetPauseAccount.password, targetPauseAccount.country, 
                     targetPauseAccount.gdUserId, targetPauseAccount.gdUsername, targetPauseAccount.img, targetPauseAccount.token, 
                     targetPauseAccount.cookie, targetPauseAccount.proxy, targetPauseAccount.proxyPort,
                     targetPauseAccount.expiredReason, targetPauseAccount.isExpired ];
    await promisePool.query(sql, params);

    sql = 'SELECT id, gdUserId FROM observers WHERE userId=?'
    const [observerResults] = await promisePool.query(sql, [userId]);
    
    sql = utils.getObserverQueryFromMarketId(observerResults?.[0]?.id, userId, observerResults?.[0]?.gdUserId, userId, country, "gdUserId", "gdObservedAt");
    
    pool.query(sql, [], (err, result) => {
        if (err) throw err;
    });
    await utils.deletePausedAccount(targetPauseAccount, MARKETS.grailed);

    return res.status(200).json({ success: true, data: { id, gdUserId, gdUsername, email, img, country, isExpired }});
  } catch (e) {
    console.error("===== error in importMercariFromPauseAccount:", e);
    let message = e.message;  
    if (e?.response?.data?.message) {
      message = e.response.data.message;
    }
    return res.status(400).json({ success: false, message: e.message });
  }
}