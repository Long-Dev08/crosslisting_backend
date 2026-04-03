"use strict"
const axios = require("axios");
const _ = require("lodash")
const utils = require("../utils");
const FormData = require('form-data');
const Cryptr = require('cryptr');
const fs = require("fs-extra")
const { v4: uuidv4 } = require('uuid');
const { LISTING_STATUS, MARKETS_NOT_SUPPORT, URLs, UPLOAD_ASSETS_LIMIT, IMAGE_EXTENSIONS, PUBLISHING_TYPE } = require('../consts');
const { pool, promisePool } = require('../db_connection');
const https = require('https');
const { Strings } = require('../strings');
const setCookie = require('set-cookie-parser');
const Fingerprint2 = require('fingerprintjs2');
const Bluebird = require("bluebird");
const moment = require('moment-timezone');
axios.defaults.httpsAgent = new https.Agent({ rejectUnauthorized: false });
axios.defaults.maxContentLength = Infinity;

const VINTED_UID_COOKIE = "v_uid"
const USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

const getBaseUrl = (country) => {
    if (country === 'gb') {
        return "https://www.vinted.co.uk/"
    }
    return "https://www.vinted.com/"
} 

const getBaseApiUrl = (country) => getBaseUrl(country) + "api/v2/"
const relayEventUrl = (country) => getBaseUrl(country) + "relay/events"

exports.loginVinted_api = async (req, res) => {
    const validateRes = await utils.validateRequestBody(req.body, ['userId', 'email', 'password', 'area']);
    if (!validateRes.success) {
        return res.status(400).json(validateRes);
    }

    const { userId, email, password, area } = req.body
    let sql = 'SELECT * FROM vinted_accounts WHERE email=?; SELECT id, vdUserId FROM observers WHERE userId=?';
    const [results] = await promisePool.query(sql, [email, userId, userId]);
    if (results[0].length > 0) {
        return res.status(400).json({ success: false, message: Strings.vdAccountAlreadyLinked });
    }
    let proxy = await utils.getPremiumResidentialProxy(userId, area, MARKETS_NOT_SUPPORT.vinted);
    let dataDomeUrl, cookie, accessToken, refreshToken;
    let retryCount = 0;
    while(true) {
        try {
            if (retryCount >= 5) {
                return res.status(400).json({ success: false, message: Strings.errRetry })
            }
            let headers = {
                "Accept": "application/json, text/plain, */*",
                "x-csrf-token": "75f6c9fa-dc8e-4e52-a000-e09dd4084b3e",
                "Accept-Encoding": "gzip, deflate, br, zstd",
                "Accept-Language": "en-US",
                "Content-Type": "application/json",
                "Origin": getBaseUrl().slice(0, -1),
                "Referer": getBaseUrl(),
                "User-Agent": USER_AGENT,
                "priority": "u=1, i"
            }

            const fArr = await Fingerprint2.getPromise({
                excludes: {
                    hasLiedOs: true,
                    hasLiedBrowser: true,
                    sessionStorage: true,
                    hasLiedLanguages: true,
                    fontsFlash: true,
                    enumerateDevices: true
                }
            });
            const fingerprint = Fingerprint2.x64hash128(fArr.map(a => a.value).join(""), 0);
            let params = {
                client_id: "web",
                grant_type: "password",
                password,
                scope: "user",
                username: email,
                fingerprint
            }
            
            let resp;
            try {
                resp = await axios.post(getBaseUrl() + 'oauth/token', params, { headers, proxy });
                cookie = utils.generateCookieString(setCookie.parse(resp.headers['set-cookie']));
                accessToken = resp.data.access_token;
                refreshToken = resp.data.refresh_token;
            } catch (e) {
                cookie = utils.generateCookieString(setCookie.parse(e.response.headers['set-cookie']))
                if (e.response?.status === 403 && e.response?.data?.url) {
                    dataDomeUrl = e.response?.data?.url;
                } else {
                    return res.status(400).json({ success: false, message: e.response?.data?.message ?? e.message });
                }
            }
            if (dataDomeUrl) {
                if (dataDomeUrl.includes("&t=bv&")) {
                    return res.status(400).json({ success: false, message: Strings.errRetry });
                }
                const captchaParams = {
                    "clientKey": process.env.TWO_CAPTCHA_API_KEY,
                    "task": {
                        "type": "DataDomeSliderTask",
                        "websiteURL": "https://www.vinted.com",
                        "captchaUrl": dataDomeUrl,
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
                    return res.status(400).json({ success: false, message: Strings.errRetry });
                }
                await utils.waitInMilliSec(10000);
                const solution = await utils.getCaptchaToken(URLs.CAPTCHA.TWO.getTaskResult, { clientKey: process.env.TWO_CAPTCHA_API_KEY, taskId }, true);
                if (!solution) {
                    return res.status(400).json({ success: false, message: Strings.errRetry });
                }
                cookie = utils.generateCookieString(utils.mergeCookies(setCookie.parse(cookie.split("; ")), setCookie.parse(solution.cookie)));
                headers = {
                    ...headers,
                    cookie,
                }
                resp = await axios.post(getBaseUrl() + 'oauth/token', params, { headers, proxy });
                
                accessToken = resp.data.access_token;
                refreshToken = resp.data.refresh_token;
            }
            if (!accessToken || !refreshToken) {
                return res.status(400).json({ success: false, message: Strings.errRetry });
            }
            headers = {
                ...headers,
                authorization: "Bearer " + accessToken
            }
            resp = await axios.get(getBaseUrl() + "member/general/session_from_token", { headers, proxy });
            const parsedCookie = setCookie.parse(resp.headers['set-cookie']);
            cookie = utils.generateCookieString(utils.mergeCookies(setCookie.parse(_.split(cookie, '; ')), parsedCookie));
            const vdUserId = parsedCookie.find(p => p.name === VINTED_UID_COOKIE)?.value;
            if (!vdUserId) {
                return res.status(400).json({ success: false, message: Strings.errRetry });
            }
            const csrfToken = this.getCSRFToken();
            const vintedInfo = await this.getVintedInfo(vdUserId, cookie, csrfToken, area, proxy)
            let vdUsername = vdUserId;
            let img;
            if (vintedInfo) {
                vdUsername = vintedInfo.login
                img = vintedInfo.photo?.url
            }
            const cryptr = new Cryptr(process.env.VINTED_PWD_SECRET_KEY);
            const encryptedPwd = cryptr.encrypt(password);
            
            sql = 'INSERT INTO vinted_accounts (userId, vdUserId, vdUsername, img, email, password, country, cookie, refreshToken, expiresAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)  \
                    ON DUPLICATE KEY UPDATE userId=?, vdUsername=?, img=?, email=?, password=?, country=?, cookie=?, refreshToken=?, expiresAt=?, isExpired=0; ' ;  
            sql += utils.getObserverQueryFromMarketId(results[1]?.[0]?.id, userId, results[1]?.[0]?.vdUserId, vdUserId, area, "vdUserId", "vdObservedAt");
            await promisePool.query(sql, [userId, vdUserId, vdUsername, img, email, encryptedPwd, area, cookie, refreshToken, utils.addDaysToDate(new Date(), 7),
                userId, vdUsername, img, email, encryptedPwd, area, cookie, refreshToken, utils.addDaysToDate(new Date(), 7)])
            return res.json({ success: true, data: { vdUsername, email, vdUserId, img } });
        } catch (e) {
            console.log(e.response, { method: "loginVinted_api", proxy });
            if (e.response?.headers['x-dd-b'] == 1 || e.response?.data?.errorCode === "ERROR_PROXY_CONNECT_REFUSED" || e.message === "ERROR_PROXY_BANNED") {
                // Proxy banned from the vinted.com
                await utils.releaseProxyRack(proxy);
                console.log("Release proxy port");
                retryCount ++;
                continue;
            } else if (e.response?.status === 401) {
                const { error, error_description, code, payload } = e.response?.data;
                if (error === 'invalid_grant') {
                    if (code === 99) {
                        return res.status(400).json({ success: false, message: error_description });
                    } else if (code === 122) {
                        return res.status(400).json({ success: false, message: Strings.vdVerifyActivity, data: { ...payload, cookie } })
                    } else {
                        return res.status(400).json({ success: false, message: error_description });
                    }
                } else {
                    return res.status(400).json({ success: false, message: error_description });    
                }
            } else if (e.response?.status === 561) {
                // 561 Proxy Unreachable
                await utils.releaseProxyRack(proxy);
                console.log("Released proxy port");
                retryCount ++;
                continue;
            } else {
                return res.status(400).json({ success: false, message: Strings.errRetry });
            }
        }
    }
}

exports.getCSRFToken = () => { // url, cookie, httpsAgent, area
    return '75f6c9fa-dc8e-4e52-a000-e09dd4084b3e';
}

exports.revalidateCookie = async (vdUserId, referer = 'https://www.vinted.com/items/new') => {
    let sql = "SELECT userId, country, vdUserId, cookie FROM vinted_accounts WHERE vdUserId=?;"
    const [results] = await promisePool.query(sql, [vdUserId]);
    let { userId, country, cookie } = results[0]
    let retryCount = 0;
    const proxy = await utils.getPremiumResidentialProxy(userId, country, MARKETS_NOT_SUPPORT.vinted)
    while(retryCount < 3) {
        try {
            const anonId = this.getCookieValue(cookie, 'anon_id');
            const headers = {
                'accept': 'application/json, text/plain, */*',
                'x-csrf-token': '75f6c9fa-dc8e-4e52-a000-e09dd4084b3e',
                'origin': getBaseUrl(country).slice(0, -1),
                'referer': referer,
                'accept-language': "en-US",
                'accept-encoding': 'gzip, deflate, br, zstd',
                'priority':'u=1, i',
                cookie,
                'User-Agent': USER_AGENT,
                // 'x-anon-id': anonId,
            }
            const resp = await axios.post(getBaseUrl(country) + "web/api/auth/refresh", null, { headers, proxy });
            if (resp.headers['set-cookie']?.length > 0) {
                cookie = utils.generateCookieString(utils.mergeCookies(setCookie.parse(_.split(cookie, "; ")), setCookie.parse(resp.headers['set-cookie'])))
            }
            sql = "UPDATE vinted_accounts SET cookie=? WHERE vdUserId=?";
            await promisePool.query(sql, [cookie, vdUserId]);
            return cookie;
        } catch (e) {
            if (e.response?.status === 403 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 ||
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
                await utils.releaseProxyRack(proxy);
            }
            if (e.response?.status === 401) {
                const title = Strings.vdRelinkAccountRequired;
                const body = Strings.vdAccountExpired;
                utils.sendFCM(userId, title, body, 'vinted_expired', true)
                sql = 'UPDATE vinted_accounts SET isExpired=1 WHERE vdUserId=?'
                await promisePool.query(sql, [vdUserId]);
                return null;
            }
            if (retryCount >= 2) {
                console.error(e.response?.data ?? e, { method: 'revalidateCookie', vdUserId })
            }
            await utils.waitInMilliSec(1000);
            retryCount ++;
        }
    }
    return null;
}

exports.getVintedInfo = async (vdUserId, cookie, csrfToken, area, proxy) => {
    try {
        const headers = {
            "User-Agent": USER_AGENT,
            "Accept": "application/json, text/plain, */*",
            "Accept-Encoding": "gzip, deflate, br",
            "Accept-Language": "en-US",
            "Referer": getBaseUrl(area) + "member/" + vdUserId,
            cookie,
            "X-Csrf-Token": csrfToken,
            "X-Anon-Id": this.getCookieValue(cookie, 'anon-id')
        }
    
        const resp = await axios.get(getBaseApiUrl(area) + 'users/current', { headers, proxy })
        return resp.data?.user;
    } catch (e) {
        return null
    }
}

exports.verifyVintedSMSCode = async (req, res) => {
    const validateRes = await utils.validateRequestBody(req.body, ['email', 'password', 'userId', 'area', 'code', 'verifyData']);
    if (!validateRes.success) {
        return res.status(400).json(validateRes);
    }
    const {email, password, userId, area, code, verifyData} = req.body
    let sql = 'SELECT * FROM vinted_accounts WHERE email=?; SELECT id, vdUserId FROM observers WHERE userId=?';
    pool.query(sql, [email, userId, userId], async (err, results) => {
        if (err) throw err;
        if (results[0].length > 0) {
            return res.status(400).json({ success: false, message: `Your vinted account(${results[0][0].vdUsername}) is already linked.` });
        }
        
        let proxy = await utils.getPremiumResidentialProxy(userId, area, MARKETS_NOT_SUPPORT.vinted);
        let retryCount = 0;
        while(true) {
            try { 
                if (retryCount > 5) {
                    return res.status(400).json({ success: false, message: Strings.errRetry });
                }
                let headers = {
                    "Accept": "application/json, text/plain, */*",
                    "Accept-Encoding": "gzip, deflate, br",
                    "Accept-Language": "en-US",
                    "Content-Type": "application/json",
                    "Origin": getBaseUrl(area).slice(0, -1),
                    "User-Agent": USER_AGENT,
                    "Cookie": verifyData.cookie
                }
                const params = {
                    client_id: "web",
                    control_code: verifyData.control_code,
                    grant_type: "password",
                    is_trusted_device: false,
                    password_type: "two_factor_challenge_code",
                    scope: "user",
                    verification_code: code
                }
                let resp = await axios.post(getBaseUrl(area) + "oauth/token", params, { headers, proxy })
                const { access_token, refresh_token } = resp.data;
                let cookie = utils.generateCookieString(utils.mergeCookies(setCookie.parse(_.split(verifyData.cookie, "; ")), setCookie.parse(resp.headers['set-cookie'])));
                headers = {
                    ...headers,
                    cookie,
                    authorization: "Bearer " + access_token
                }
                resp = await axios.get(getBaseUrl(area) + "member/general/session_from_token", { headers, proxy });
                const parsedCookie = setCookie.parse(resp.headers['set-cookie']);
                cookie = utils.mergeCookies(setCookie.parse(_.split(cookie, '; ')), parsedCookie);
                cookie = utils.generateCookieString(cookie);
                const vdUserId = parsedCookie.find(p => p.name === VINTED_UID_COOKIE)?.value;
                if (!vdUserId) {
                    return res.status(400).json({ success: false, message: Strings.errRetry });
                }
                const vintedInfo = await this.getVintedInfo(vdUserId, cookie, verifyData.csrfToken, area, proxy)
                let vdUsername = vdUserId;
                let img;
                if (vintedInfo) {
                    vdUsername = vintedInfo.login
                    img = vintedInfo.photo?.url
                }
                const cryptr = new Cryptr(process.env.VINTED_PWD_SECRET_KEY);
                const encryptedPwd = cryptr.encrypt(password);
                
                sql = 'INSERT INTO vinted_accounts (userId, vdUserId, vdUsername, img, email, password, country, cookie, refreshToken, expiresAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)  \
                        ON DUPLICATE KEY UPDATE userId=?, vdUsername=?, img=?, email=?, password=?, country=?, cookie=?, refreshToken=?, expiresAt=?, isExpired=0; ' ;  
                sql += utils.getObserverQueryFromMarketId(results[1]?.[0]?.id, userId, results[1]?.[0]?.vdUserId, vdUserId, area, "vdUserId", "vdObservedAt");
                await new Promise(res => {
                    pool.query(sql, [userId, vdUserId, vdUsername, img, email, encryptedPwd, area, cookie, refresh_token, utils.addDaysToDate(new Date(), 7),
                                    userId, vdUsername, img, email, encryptedPwd, area, cookie, refresh_token, utils.addDaysToDate(new Date(), 7)], async (err) => {
                        if (err) throw err;
                        res()
                    })
                })
                return res.json({ success: true, data: { vdUsername, email, vdUserId, img } });
            } catch(e) {
                console.log(e.response?.data ?? e, { method: "verifyVintedSMSCode", email, password, area, code, verifyData });
                if (e.response?.status === 403) {
                    if (retryCount >= 5) {
                        return res.status(400).json({ success: false, message: Strings.errRetry });
                    }
                    await utils.releaseProxyRack(proxy);
                    retryCount ++;
                } else {
                    let message = Strings.errRequest;
                    if (e.response?.data) {
                        const { error_description } = e.response?.data;
                        message = error_description;
                    }
                    return res.status(400).json({ success: false, message });
                }
            }
        }
    })
}

exports.getVintedClosets_api = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ['vdUserId']);
    if (!validateResp.success) {
        return res.status(400).json(validateResp);
    }
    const { vdUserId, page, hideExisting } = req.query;
    try {
        if (hideExisting == 'true') {
            // get already imported items
            let sql = 'SELECT userId, country as area FROM vinted_accounts WHERE vdUserId=?';
            const [results] = await promisePool.query(sql, [vdUserId]);
            if (results.length === 0) {throw new Error(Strings.vdAccountNotFound);}
            let { userId, area } = results[0];
            sql = `SELECT listedId FROM vinted_inventory WHERE area=? AND userId=? AND listedId IS NOT NULL AND listedId != ''`;
            let [existingIds] = await promisePool.query(sql, [area, userId]);
            existingIds =  _.compact(_.map(existingIds, result => result.listedId));
    
            const items = await this.getAllVintedClosets(vdUserId)
            const filtered = items.filter((item) => {
                return !existingIds.includes(item.id.toString());
            })
            return res.json({ success: true, data: {items: filtered, nextPage: null} });
        } else {
            const {items, nextPage} = await this.getVintedClosets(vdUserId, page ?? 1);
            res.json({ success: true, data: { items, nextPage } });
        }
    } catch(e) {
        console.log(e.response?.data ?? e, { method: 'getVintedClosets_api', vdUserId });
        let message = e.message;
        if (e.response?.data) {
            message = '[Vinted] ' + (e.response?.data?.message ?? e.response?.data);
        }
        res.status(400).json({ success: false, message });
    }
}

exports.getVintedClosets = async (vdUserId, page) => {
    let sql = 'SELECT userId, vdUsername, country, cookie, isExpired FROM vinted_accounts WHERE vdUserId=?';
    const [results] = await promisePool.query(sql, [vdUserId]);
    if (results.length === 0) {
        console.log('Cannot find the linked Vinted account', { method: 'getVintedClosets', vdUserId });
        throw new Error(Strings.vdAccountNotFound);
    }

    let { userId, country, cookie, isExpired } = results[0];
    if (isExpired) {
        throw new Error(Strings.vdAccountExpired)
    }
    let retryCount = 0;
    const proxy = await utils.getPremiumResidentialProxy(userId, country, MARKETS_NOT_SUPPORT.vinted);
    while (true) {
        try {
            
            const anonId = this.getCookieValue(cookie, 'anon_id')

            const cookies = setCookie.parse(cookie.split("; "));
            const per_page = 96; //96 is the max value
            const url = `${getBaseApiUrl(country)}wardrobe/${vdUserId}/items?cond=active&page=${page}&per_page=${per_page}&order=relevance`;
            const headers = {
                'x-money-object': 'true',
                'accept': 'application/json, text/plain, */*',
                'referer': getBaseUrl(country) + 'member/' + vdUserId,
                'accept-language': "en-US",
                'accept-encoding': 'gzip, deflate, br, zstd',
                'priority':'u=1, i',
                cookie,
                'User-Agent': USER_AGENT,
                'x-anon-id': anonId,
            }
            let eventParams = [
                {
                    anon_id: anonId,
                    event: "user.click",
                    extra: {
                        path: '/member/' + vdUserId,
                        screen: "current_user_profile",
                        target: "filter_active"
                    },
                    lang_code: "en-US",
                    time: Date.now(),
                    user_id: vdUserId
                }
            ]
            const eventHeaders = {
                'accept': 'application/json, text/plain, */*',
                'x-csrf-token': '75f6c9fa-dc8e-4e52-a000-e09dd4084b3e',
                'origin': getBaseUrl(country).slice(0, -1),
                'referer': getBaseUrl(country) + 'member/' + vdUserId,
                'accept-language': "en-US",
                'accept-encoding': 'gzip, deflate, br, zstd',
                'priority':'u=1, i',
                cookie,
                'User-Agent': USER_AGENT,
                'x-anon-id': anonId,
                'x-platform': 'web',
                'x-screen-height': 1080,
                'x-screen-width': 1920,
                'x-debug-info': 'v4',
                'x-local-time': Date.now()
            }
            axios.post(relayEventUrl(country), eventParams, { headers: eventHeaders, proxy }).catch(() => {})
            const resp = await axios.get(url, { headers, proxy });
            let { items, pagination } = resp.data;
            if (resp.headers['set-cookie']?.length > 0) {
                cookie = utils.generateCookieString(utils.mergeCookies(cookies, setCookie.parse(resp.headers['set-cookie'])))
                this.updateVintedCookie(vdUserId, cookie);
            }
            
            items = items.filter(item => !item.is_hidden && !item.is_closed);
            items = items.map((item => ({
                id: item.id, 
                title: item.title, 
                price: item.price.amount, 
                description: item.description, 
                size: item.size, 
                imageUrl: item.photos[0]?.url, 
                currency: item.price.currency_code,
                is_visible: !item.is_hidden,
                is_closed: item.is_closed
            })))
            const nextPage = pagination.current_page >= pagination.total_pages ? null : pagination.current_page + 1
            return { items, nextPage };
        } catch(e) {
            if (retryCount < 3 && e.response?.status === 401) {
                cookie = await this.revalidateCookie(vdUserId, getBaseUrl(country) + 'member/' + vdUserId);
                if (cookie) {
                    retryCount ++;
                    continue;
                }
            } else if ((e.response?.status === 403 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 ||
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                await utils.releaseProxyRack(proxy);
                retryCount ++;
                continue;
            } else if (e.response?.status === 404 && e.code === 'ERR_BAD_REQUEST' ) {
                const title = Strings.vdRelinkAccountRequired;
                const body = Strings.vdAccountExpired;
                utils.sendFCM(userId, title, body, 'vinted_expired', true)
                sql = 'UPDATE vinted_accounts SET isExpired=1 WHERE vdUserId=?'
                await promisePool.query(sql, [vdUserId]);
                throw new Error(e.response?.data?.message ?? e.message);
            }
            console.error(e.response?.data ?? e, { method: "getVintedClosets", vdUserId })
            throw new Error(e.response?.data?.message ?? e.message);
        }
    }
}

exports.getAllVintedClosets = async (vdUserId) => {
    let page = null;
    let results = [];
    
    while(true){
      try {
        const {items, nextPage} = await this.getVintedClosets(vdUserId, page);
        results = [...results, ...items];
        page = nextPage;

        if (!nextPage){
          return results;
        }
      } catch(e) {
        throw new Error(e.message);
      }
    }
}

exports.getVintedItemDetails = async (vdUserId, itemId) => {
    let sql = 'SELECT userId, country, cookie, isExpired FROM vinted_accounts WHERE vdUserId=?';
    const [results] = await promisePool.query(sql, [vdUserId])
    if (results.length === 0) throw new Error(Strings.vdAccountNotFound); 
    let { userId, country, cookie, isExpired } = results[0];
    if (isExpired) {
        throw new Error(Strings.vdAccountExpired);
    }
    let retryCount = 0;
    const proxy = await utils.getPremiumResidentialProxy(userId, country, MARKETS_NOT_SUPPORT.vinted);
    while(true) {
        try {
            const anonId = this.getCookieValue(cookie, 'anon_id')
            let item;
            const headers = {
                'accept': 'application/json, text/plain, */*',
                'x-csrf-token': '75f6c9fa-dc8e-4e52-a000-e09dd4084b3e',
                'referer': getBaseUrl(country) + 'items/' + itemId + '/edit',
                'accept-language': "en-US",
                'accept-encoding': 'gzip, deflate, br, zstd',
                'priority':'u=1, i',
                cookie,
                'User-Agent': USER_AGENT,
                'x-anon-id': anonId,
            }
            let eventParams = [
                {
                  "event": "user.click",
                  "anon_id": anonId,
                  "user_id": vdUserId,
                  "lang_code": "en-US",
                  "extra": {
                    "path": "/items/" + itemId,
                    "screen": "item",
                    "target": "edit_item",
                    "target_details": JSON.stringify({ "item_id": itemId, "user_id": vdUserId })
                  },
                  "time": Date.now()
                }
            ]
            const eventHeaders = {
                'accept': 'application/json, text/plain, */*',
                'x-csrf-token': '75f6c9fa-dc8e-4e52-a000-e09dd4084b3e',
                'origin': getBaseUrl(country).slice(0, -1),
                'referer': getBaseUrl(country) + 'items/' + itemId + '/edit',
                'accept-language': "en-US",
                'accept-encoding': 'gzip, deflate, br, zstd',
                'priority':'u=1, i',
                cookie,
                'User-Agent': USER_AGENT,
                'x-anon-id': anonId,
                'x-platform': 'web',
                'x-screen-height': 1080,
                'x-screen-width': 1920,
                'x-debug-info': 'v4',
                'x-local-time': Date.now()
            }
            axios.post(relayEventUrl(country), eventParams, { headers: eventHeaders, proxy }).catch(() => {});
            const resp = await axios.get(getBaseApiUrl(country) + `item_upload/items/${itemId}`, { headers, proxy });
            if (resp.headers['set-cookie']?.length > 0) {
                cookie = utils.generateCookieString(utils.mergeCookies(setCookie.parse(cookie.split("; ")), setCookie.parse(resp.headers['set-cookie'])))
                this.updateVintedCookie(vdUserId, cookie);    
            }
            item = resp.data.item;
            const [categoryLabel, sizeLabel] = await Promise.all([
                getVintedCatalogLabel(country, item.catalog_id), 
                getVintedSizeLabel(country, item.size_id)
            ]);
            return {
                id: item.id,
                title: item.title,
                description: item.description,
                category: item.catalog_id,
                categoryLabel,
                size: item.size_id,
                sizeLabel,
                brand: item.brand_id,
                brandLabel: item.brand_dto?.title,
                isbn: item.isbn,
                length: item.measurement_length,
                width: item.measurement_width,
                colors: [item.color1_id, item.color2_id],
                colorLabels: [item.color1, item.color2],
                gameRating: item.video_game_rating_id,
                packageSize: item.package_size_id,
                condition: item.status_id,
                conditionLabel: item.status,
                materials: item.item_attributes?.[0]?.ids,
                price: item.price.amount,
                currency: item.price.currency_code ?? 'USD',
                isUnisex: item.is_unisex,
                domesticShipping: item.domestic_shipment_price,
                internationalShipping: item.international_shipment_price,
                photos: item.photos.map(photo => photo.url)
            }
        } catch(e) {
            if (retryCount < 3 && e.response?.status === 401) {
                cookie = await this.revalidateCookie(vdUserId, getBaseUrl(country) + 'items/' + itemId + '/edit');
                if (cookie) {
                    retryCount ++;
                    continue;
                }
            } else if ((e.response?.status === 403 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 ||
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                await utils.releaseProxyRack(proxy);
                retryCount ++;
                continue;
            } else if (e.response?.status === 404 && e.code === 'ERR_BAD_REQUEST' ) {
                const title = Strings.vdRelinkAccountRequired;
                const body = Strings.vdAccountExpired;
                utils.sendFCM(userId, title, body, 'vinted_expired', true)
                sql = 'UPDATE vinted_accounts SET isExpired=1 WHERE vdUserId=?'
                await promisePool.query(sql, [vdUserId]);
                throw e;
            }
            console.error(e.response?.data ?? e, { method: "getVintedItemDetails", vdUserId })
            throw e;
        }
    }
}

exports.getVintedItemDetails_api = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ['vdUserId', 'itemId']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { vdUserId, itemId } = req.query;
    try {
        const itemDetails = await this.getVintedItemDetails(vdUserId, itemId);
        return res.json({ success: true, data: itemDetails });
    } catch (e) {
        return res.status(400).json({ success: false, message: e.response?.data?.message ?? e.message });
    }
}

const getVintedCatalogLabel = async (country, catalogId) => {
    const catalogsData = await fs.readJSON(`vinted_apis/vinted-categories-${country}.json`);
    const getCatalogLabel = (catalog, parentCatalogLabels) => {
        if( catalog.title ) parentCatalogLabels.push(catalog.title);

        if(catalogId === catalog.id) {
            return catalog;
        }

        if(catalog.catalogs?.length > 0) {
            for (const idx in catalog.catalogs){
                let f = getCatalogLabel(catalog.catalogs[idx], parentCatalogLabels);
                if (f != null)
                    return f;
            }
        }

		parentCatalogLabels.splice(parentCatalogLabels.length - 1, 1);
        return null;
    }

    let parentCatalogLabels = [];
    getCatalogLabel({catalogs: catalogsData}, parentCatalogLabels);
    let categoryPath = parentCatalogLabels.join(">");
    return categoryPath;
}

const getVintedSizeLabel = async (country, sizeId) => {
    const sizesData = await fs.readJSON(`vinted_apis/vinted-sizes-${_.lowerCase(country)}.json`);
    const getSizeLabel = (size) => {
        if(sizeId === size.id) {
            return size;
        }

        if(size.sizes?.length > 0) {
            for( const idx in size.sizes){
                let f = getSizeLabel(size.sizes[idx]);
                if (f != null)
                    return f;
            }
        }
        return null;
    }

    let found = getSizeLabel({sizes: sizesData});
    return found?.title;
}

exports.getVintedCategories = async (vdUserId) => {
    const sql = "SELECT userId, country, cookie, isExpired FROM vinted_accounts WHERE vdUserId=?"
    const [vdAccounts] = await promisePool.query(sql, [vdUserId]);
    let { userId, country, cookie, isExpired } = vdAccounts[0];
    if (isExpired) {
        return null;
    }
    const anonId = this.getCookieValue(cookie, 'anon_id')
    const proxy = await utils.getPremiumResidentialProxy(userId, country, MARKETS_NOT_SUPPORT.vinted)
    try {
        const headers = {
            'accept': 'application/json, text/plain, */*',
            'x-csrf-token': '75f6c9fa-dc8e-4e52-a000-e09dd4084b3e',
            'referer': getBaseUrl(country) + 'member/' + vdUserId,
            'accept-language': "en-US",
            'accept-encoding': 'gzip, deflate, br, zstd',
            'priority':'u=1, i',
            cookie,
            'User-Agent': USER_AGENT,
            'x-anon-id': anonId,
        }
        const resp = await axios.get(getBaseApiUrl(country) + "item_upload/catalogs", { headers, proxy });
        return resp.data.catalogs;
    } catch (e) {
        return null;
    }
}

exports.getVintedCategorySuggestion = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ['vdUserId', 'keyword']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { vdUserId, keyword } = req.query;

    const sql = "SELECT userId, country, cookie, isExpired FROM vinted_accounts WHERE vdUserId=?"
    const [vdAccounts] = await promisePool.query(sql, [vdUserId]);
    let { userId, country, cookie, isExpired } = vdAccounts[0];
    if (isExpired) {
        return res.status(400).json({ success: false, message: Strings.vdAccountExpired });
    }
    const anonId = this.getCookieValue(cookie, 'anon_id')
    const proxy = await utils.getPremiumResidentialProxy(userId, country, MARKETS_NOT_SUPPORT.vinted)
    try {
        const headers = {
            'accept': 'application/json, text/plain, */*',
            'x-csrf-token': '75f6c9fa-dc8e-4e52-a000-e09dd4084b3e',
            'referer': getBaseUrl(country) + 'member/' + vdUserId,
            'accept-language': "en-US",
            'accept-encoding': 'gzip, deflate, br, zstd',
            'priority':'u=1, i',
            cookie,
            'User-Agent': USER_AGENT,
            'x-anon-id': anonId,
        }
        const params = {
           keyword
        }
        const resp = await axios.get(getBaseApiUrl(country) + "item_upload/catalogs/search", { headers, params, proxy });
        return res.json({ success: true, data: resp.data });
    } catch (e) {
        return res.status(400).json({ success: false, message: e.response?.data?.message ?? e.message });
    }
}

exports.getVintedCategories_api = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ['vdUserId']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { vdUserId } = req.query;
    const sql = 'SELECT country FROM vinted_accounts WHERE vdUserId=?';
    pool.query(sql, [vdUserId], async (err, results) => {
        if (err) throw err;
        if (results.length === 0) return res.status(400).json({ success: false, message: Strings.vdAccountNotFound }); 
        let { country } = results[0];
        const catalogs = await fs.readJSON(`vinted_apis/vinted-categories-${country}.json`);
        return res.json({ success: true, data: catalogs });
    })
}

exports.getVintedBrands = async (vdUserId, keyword="") => {
    const sql = "SELECT userId, country, cookie, isExpired FROM vinted_accounts WHERE vdUserId=?"
    const [vdAccounts] = await promisePool.query(sql, [vdUserId]);
    let { userId, country, cookie, isExpired } = vdAccounts[0];
    if (isExpired) {
        return null;
    }
    
    const anonId = this.getCookieValue(cookie, 'anon_id')
    const proxy = await utils.getPremiumResidentialProxy(userId, country, MARKETS_NOT_SUPPORT.vinted)
    try {
        const headers = {
            'accept': 'application/json, text/plain, */*',
            'x-csrf-token': '75f6c9fa-dc8e-4e52-a000-e09dd4084b3e',
            'referer': getBaseUrl(country) + 'member/' + vdUserId,
            'accept-language': "en-US",
            'accept-encoding': 'gzip, deflate, br, zstd',
            'priority':'u=1, i',
            cookie,
            'User-Agent': USER_AGENT,
            'x-anon-id': anonId,
        }
        const resp = await axios.get(getBaseApiUrl(country) + "brands?all_brands=true&keyword=" + keyword, { headers, proxy });
        return resp.data.brands;
    } catch (e) {
        return null;
    }
}

exports.getVintedBrands_api = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ['vdUserId']);
    if (!validateResp.success) {
        return res.status(400).json(validateResp);
    }
    const { vdUserId, keyword } = req.query;
    const sql = 'SELECT country FROM vinted_accounts WHERE vdUserId=?'
    pool.query(sql, [vdUserId], async (err, results) => {
        if (err) throw err;
        if (results.length === 0) return res.status(400).json({ success: false, message: Strings.vdAccountNotFound })
        const { country } = results[0];
        let brands
        if (!keyword) {
            brands = await fs.readJSON(`vinted_apis/vinted-brands-${_.lowerCase(country)}.json`);
        } else {
            brands = await this.getVintedBrands(vdUserId, keyword)
        }
        brands = brands.map(brand => ({label: brand.title, value: brand.id}))
        brands =  [...brands, {label: "List without brand", value: 1 }]
        return res.json({
            success: true,
            data: brands
        })
    });
    
}

exports.getVintedColors = async (vdUserId) => {
    const sql = "SELECT userId, country, cookie, isExpired FROM vinted_accounts WHERE vdUserId=?"
    const [vdAccounts] = await promisePool.query(sql, [vdUserId]);
    if (vdAccounts.length === 0) {
        return null;
    }
    let { userId, country, cookie, isExpired } = vdAccounts[0];
    if (isExpired) {
        return null;
    }
    const anonId = this.getCookieValue(cookie, 'anon_id')
    const proxy = await utils.getPremiumResidentialProxy(userId, country, MARKETS_NOT_SUPPORT.vinted)
    try {
        const headers = {
            'accept': 'application/json, text/plain, */*',
            'x-csrf-token': '75f6c9fa-dc8e-4e52-a000-e09dd4084b3e',
            'referer': getBaseUrl(country) + 'items/new',
            'accept-language': "en-US",
            'accept-encoding': 'gzip, deflate, br, zstd',
            'priority':'u=1, i',
            cookie,
            'User-Agent': USER_AGENT,
            'x-anon-id': anonId,
        }
        const resp = await axios.get(getBaseApiUrl(country) + "item_upload/colors", { headers, proxy });
        return resp.data.colors;
    } catch (e) {
        return null;
    }
}

exports.getVintedColors_api = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ['vdUserId']);
    if (!validateResp.success) {
        return res.status(400).json(validateResp);
    }
    const { vdUserId } = req.query;
    const sql = 'SELECT country FROM vinted_accounts WHERE vdUserId=?'
    pool.query(sql, [vdUserId], async (err, results) => {
        if (err) throw err;
        if (results.length === 0) return res.status(400).json({ success: false, message: Strings.vdAccountNotFound });
        const { country } = results[0];
        
        const colors = await fs.readJSON(`vinted_apis/vinted-colors-${_.lowerCase(country)}.json`);
        return res.json({
            success: true,
            data: colors.map((color) => ({ label: color.title, value: color.id }))
        })
    });
}

exports.getVintedSizes = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ['catalogId', 'vdUserId']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { vdUserId, catalogId } = req.query;
    let sql = 'SELECT userId, country, cookie, isExpired FROM vinted_accounts WHERE vdUserId=?';
    const [vdAccounts] = await promisePool.query(sql, [vdUserId]);
    if (vdAccounts.length === 0) return res.status(400).json({ success: false, message: Strings.vdAccountNotFound })
    let { userId, country, cookie, isExpired } = vdAccounts[0];
    if (isExpired) {
        return res.status(400).json({ success: false, message: Strings.vdAccountExpired });
    }
    const proxy = await utils.getPremiumResidentialProxy(userId, country, MARKETS_NOT_SUPPORT.vinted)
    let retryCount = 0;
    while (true) {
        const anonId = this.getCookieValue(cookie, 'anon_id')
        try {
            const headers = {
                'accept': 'application/json, text/plain, */*',
                'x-csrf-token': '75f6c9fa-dc8e-4e52-a000-e09dd4084b3e',
                'referer': getBaseUrl(country) + 'items/new',
                'accept-language': "en-US",
                'accept-encoding': 'gzip, deflate, br, zstd',
                'priority':'u=1, i',
                cookie,
                'User-Agent': USER_AGENT,
                'x-anon-id': anonId,
            }
            const resp = await axios.get(getBaseApiUrl(country) + "size_groups?catalog_ids=" + catalogId, { headers, proxy });
            if (resp.headers['set-cookie']?.length > 0) {
                cookie = utils.generateCookieString(utils.mergeCookies(setCookie.parse(cookie.split("; ")), setCookie.parse(resp.headers['set-cookie'])))
                this.updateVintedCookie(vdUserId, cookie);    
            }
            const data = [];
            resp.data.size_groups?.forEach(sizeGroup => {
                data.push({ label: sizeGroup.description, value: sizeGroup.id, selectable: false, disabled: true })
                sizeGroup.sizes.forEach(size => {
                    data.push({ label: size.title, value: size.id, parent: sizeGroup.id })
                })
            })
            // console.log("Vinted sizes: ", resp.data.size_groups);
            return res.json({ success: true, data })
        } catch (e) {
            if (retryCount < 3 && e.response?.status === 401) {
                cookie = await this.revalidateCookie(vdUserId, getBaseUrl(country) + 'items/new');
                if (cookie) {
                    retryCount ++;
                    continue;
                }
            } else if ((e.response?.status === 403 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 ||
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                await utils.releaseProxyRack(proxy);
                retryCount ++;
                continue;
            } else if (e.response?.status === 404 && e.code === 'ERR_BAD_REQUEST' ) {
                const title = Strings.vdRelinkAccountRequired;
                const body = Strings.vdAccountExpired;
                utils.sendFCM(userId, title, body, 'vinted_expired', true)
                sql = 'UPDATE vinted_accounts SET isExpired=1 WHERE vdUserId=?'
                await promisePool.query(sql, [vdUserId]);
                return res.status(400).json({ success: false, message: e.response?.data?.message ?? e.message })
            }
            console.error(e.response?.data ?? e, { method: "getVintedSizes", vdUserId })
            return res.status(400).json({ success: false, message: e.response?.data?.message ?? e.message })
        }
    }
}

exports.getVintedConditions = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ['vdUserId', 'catalogId']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { vdUserId, catalogId } = req.query;
    let sql = 'SELECT userId, country, cookie, isExpired FROM vinted_accounts WHERE vdUserId=?';
    const [vdAccounts] = await promisePool.query(sql, [vdUserId]);
    if (vdAccounts.length === 0) return res.status(400).json({ success: false, message: Strings.vdAccountNotFound })
    let { userId, country, cookie, isExpired } = vdAccounts[0];
    if (isExpired) {
        return res.status(400).json({ success: false, message: Strings.vdAccountExpired })
    }
    const proxy = await utils.getPremiumResidentialProxy(userId, country, MARKETS_NOT_SUPPORT.vinted)
    let retryCount = 0;
    while (true) {
        const anonId = this.getCookieValue(cookie, 'anon_id')
        try {
            const headers = {
                'accept': 'application/json, text/plain, */*',
                'x-csrf-token': '75f6c9fa-dc8e-4e52-a000-e09dd4084b3e',
                'referer': getBaseUrl(country) + 'items/new',
                'accept-language': "en-US",
                'accept-encoding': 'gzip, deflate, br, zstd',
                'priority':'u=1, i',
                cookie,
                'User-Agent': USER_AGENT,
                'x-anon-id': anonId,
            }
            const resp = await axios.get(getBaseApiUrl(country) + "item_upload/conditions?catalog_id=" + catalogId, { headers, proxy });
            if (resp.headers['set-cookie']?.length > 0) {
                cookie = utils.generateCookieString(utils.mergeCookies(setCookie.parse(cookie.split("; ")), setCookie.parse(resp.headers['set-cookie'])))
                this.updateVintedCookie(vdUserId, cookie);
            }
            return res.json({ success: true, data: resp.data.conditions?.map(c => ({ label: c.title, value: c.id })) })
        } catch (e) {
            if (retryCount < 3 && e.response?.status === 401) {
                cookie = await this.revalidateCookie(vdUserId, getBaseUrl(country) + 'items/new');
                if (cookie) {
                    retryCount ++;
                    continue;
                }
            } else if ((e.response?.status === 403 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 ||
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                await utils.releaseProxyRack(proxy);
                retryCount ++;
                continue;
            } else if (e.response?.status === 404 && e.code === 'ERR_BAD_REQUEST' ) {
                const title = Strings.vdRelinkAccountRequired;
                const body = Strings.vdAccountExpired;
                utils.sendFCM(userId, title, body, 'vinted_expired', true)
                sql = 'UPDATE vinted_accounts SET isExpired=1 WHERE vdUserId=?'
                await promisePool.query(sql, [vdUserId]);
                return res.status(400).json({ success: false, message: e.response?.data?.message ?? e.message })
            }
            console.error(e.response?.data ?? e, { method: "getVintedConditions", vdUserId })
            return res.status(400).json({ success: false, message: e.response?.data?.message ?? e.message })
        }
    }
}

exports.getVintedVideoGameRatings = async (vdUserId) => {
    const sql = "SELECT userId, country, cookie, isExpired FROM vinted_accounts WHERE vdUserId=?"
    const [vdAccounts] = await promisePool.query(sql, [vdUserId]);
    if (vdAccounts.length === 0) return null;
    let { userId, country, cookie, isExpired } = vdAccounts[0];
    if (isExpired) {
        return null;
    }
    const anonId = this.getCookieValue(cookie, 'anon_id')
    const proxy = await utils.getPremiumResidentialProxy(userId, country, MARKETS_NOT_SUPPORT.vinted)
    try {
        const headers = {
            'accept': 'application/json, text/plain, */*',
            'x-csrf-token': '75f6c9fa-dc8e-4e52-a000-e09dd4084b3e',
            'referer': getBaseUrl(country) + 'items/new',
            'accept-language': "en-US",
            'accept-encoding': 'gzip, deflate, br, zstd',
            'priority':'u=1, i',
            cookie,
            'User-Agent': USER_AGENT,
            'x-anon-id': anonId,
        }
        const resp = await axios.get(getBaseApiUrl(country) + "video_game_ratings", { headers, proxy });
        return resp.data.video_game_ratings;
    } catch (e) {
        return null;
    }
}

exports.getVintedVideoGameRatings_api = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ['vdUserId']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { vdUserId } = req.query;
    const sql = 'SELECT country FROM vinted_accounts WHERE vdUserId=?';
    pool.query(sql, [vdUserId], async (err, results) => {
        if (err) throw err;
        if (results.length === 0) return res.status(400).json({ success: false, message: Strings.vdAccountNotFound }); 
        const { country } = results[0];
        const video_game_ratings = await fs.readJSON(`vinted_apis/vinted-video-game-ratings-${_.lowerCase(country)}.json`)
        return res.json({
            success: true,
            data: video_game_ratings.map(gameRating => ({label: gameRating.title, value: gameRating.id}))
        });
    })
}

exports.getVintedPackageSizes = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.body, ['vdUserId', 'catalogId']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    let { vdUserId, catalogId } = req.body;
    let sql = 'SELECT userId, country, cookie, isExpired FROM vinted_accounts WHERE vdUserId=?';
    const [vdAccounts] = await promisePool.query(sql, [vdUserId]);
    if (vdAccounts.length === 0) return res.status(400).json({ success: false, message: Strings.vdAccountNotFound })
    let { userId, country, cookie, isExpired } = vdAccounts[0];
    if (isExpired) {
        return res.status(400).json({ success: false, message: Strings.vdAccountExpired });
    }
    const proxy = await utils.getPremiumResidentialProxy(userId, country, MARKETS_NOT_SUPPORT.vinted)
    let retryCount = 0;
    while (true) {
        const anonId = this.getCookieValue(cookie, 'anon_id')
        try {
            const headers = {
                'accept': 'application/json, text/plain, */*',
                'x-csrf-token': '75f6c9fa-dc8e-4e52-a000-e09dd4084b3e',
                'referer': getBaseUrl(country) + 'items/new',
                'accept-language': "en-US",
                'accept-encoding': 'gzip, deflate, br, zstd',
                'priority':'u=1, i',
                cookie,
                'User-Agent': USER_AGENT,
                'x-anon-id': anonId,
            }
            const resp = await axios.get(getBaseApiUrl(country) + "catalogs/" + catalogId + "/package_sizes", { headers, proxy });
            if (resp.headers['set-cookie']?.length > 0) {
                cookie = utils.generateCookieString(utils.mergeCookies(setCookie.parse(cookie.split("; ")), setCookie.parse(resp.headers['set-cookie'])))
                this.updateVintedCookie(vdUserId, cookie);
            }
            
            return res.json({ success: true, data: resp.data.package_sizes?.map(c => ({ label: c.title, value: c.id, custom: c.custom })) })
        } catch (e) {
            console.log(e.response?.data ?? e, { method: "getVintedPackageSizes" })
            if (retryCount < 3 && e.response?.status === 401) {
                cookie = await this.revalidateCookie(vdUserId, getBaseUrl(country) + 'items/new');
                console.log("New Cookie: ", cookie)
                if (cookie) {
                    retryCount ++;
                    continue;
                }
            } else if ((e.response?.status === 403 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 ||
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                await utils.releaseProxyRack(proxy);
                retryCount ++;
                continue;
            } else if (e.response?.status === 404 && e.code === 'ERR_BAD_REQUEST' ) {
                const title = Strings.vdRelinkAccountRequired;
                const body = Strings.vdAccountExpired;
                utils.sendFCM(userId, title, body, 'vinted_expired', true)
                sql = 'UPDATE vinted_accounts SET isExpired=1 WHERE vdUserId=?'
                await promisePool.query(sql, [vdUserId]);
                return res.status(400).json({ success: false, message: e.response?.data?.message ?? e.message })
            }
            return res.status(400).json({ success: false, message: e.response?.data?.message ?? e.message })
        }
    }
}

exports.getVintedMaterials = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ['catalogId', 'vdUserId']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { vdUserId, catalogId } = req.query;
    let sql = 'SELECT userId, country, cookie, isExpired FROM vinted_accounts WHERE vdUserId=?';
    const [vdAccounts] = await promisePool.query(sql, [vdUserId]);
    if (vdAccounts.length === 0) return res.status(400).json({ success: false, message: Strings.vdAccountNotFound })
    let { userId, country, cookie, isExpired } = vdAccounts[0];
    if (isExpired) {
        return res.status(400).json({ success: false, message: Strings.vdAccountExpired });
    }
    const proxy = await utils.getPremiumResidentialProxy(userId, country, MARKETS_NOT_SUPPORT.vinted)
    let retryCount = 0;
    while (true) {
        const anonId = this.getCookieValue(cookie, 'anon_id')
        try {
            const headers = {
                'accept': 'application/json, text/plain, */*',
                'x-csrf-token': '75f6c9fa-dc8e-4e52-a000-e09dd4084b3e',
                'referer': getBaseUrl(country) + 'items/new',
                'accept-language': "en-US",
                'accept-encoding': 'gzip, deflate, br, zstd',
                'priority':'u=1, i',
                cookie,
                'User-Agent': USER_AGENT,
                'x-anon-id': anonId,
            }
            const resp = await axios.get(getBaseApiUrl(country) + "item_upload/catalog_attributes?catalog_id=" + catalogId, { headers, proxy });
            if (resp.headers['set-cookie']?.length > 0) {
                cookie = utils.generateCookieString(utils.mergeCookies(setCookie.parse(cookie.split("; ")), setCookie.parse(resp.headers['set-cookie'])))
                this.updateVintedCookie(vdUserId, cookie);
            }
            return res.json({ success: true, data: resp.data.attributes[0]?.options[0]?.options?.map(c => ({ label: c.title, value: c.id })) ?? [] })
        } catch (e) {
            if (retryCount < 3 && e.response?.status === 401) {
                cookie = await this.revalidateCookie(vdUserId, getBaseUrl(country) + 'items/new');
                if (cookie) {
                    retryCount ++;
                    continue;
                }
            } else if ((e.response?.status === 403 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 ||
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                await utils.releaseProxyRack(proxy);
                retryCount ++;
                continue;
            } else if (e.response?.status === 404 && e.code === 'ERR_BAD_REQUEST' ) {
                const title = Strings.vdRelinkAccountRequired;
                const body = Strings.vdAccountExpired;
                utils.sendFCM(userId, title, body, 'vinted_expired', true)
                sql = 'UPDATE vinted_accounts SET isExpired=1 WHERE vdUserId=?'
                await promisePool.query(sql, [vdUserId]);
                return res.status(400).json({ success: false, message: e.response?.data?.message ?? e.message })
            }
            console.error(e.response?.data ?? e, { method: "getVintedMaterials", vdUserId })
            return res.status(400).json({ success: false, message: e.response?.data?.message ?? e.message })
        }
    }
}

const publishVintedPhotos = async (vdUserId, inventoryId, assets, tempUuid) => {
    try {
        let sql = 'SELECT userId, country, cookie, isExpired FROM vinted_accounts WHERE vdUserId=?'
        const [vdAccounts] = await promisePool.query(sql, [vdUserId]);
        if (vdAccounts.length === 0) throw new Error(Strings.vdAccountNotFound);
        let { userId, country, cookie, isExpired } = vdAccounts[0];
        if (isExpired) {
            throw new Error(Strings.vdAccountExpired);
        }
        const anonId = this.getCookieValue(cookie, 'anon_id')
        const proxy = await utils.getPremiumResidentialProxy(userId, country, MARKETS_NOT_SUPPORT.vinted);
        const eventParams = [
            {
              "event": "user.input",
              "anon_id": anonId,
              "user_id": vdUserId,
              "lang_code": "en-US",
              "extra": {
                "path": "/items/new",
                "screen": "upload_item",
                "target": "photo",
                "state": "focus",
                "upload_session_id": tempUuid,
                "is_dynamic": false
              },
              "time": Date.now()
            }
        ]
        const eventHeaders = {
            'accept': 'application/json, text/plain, */*',
            'x-csrf-token': '75f6c9fa-dc8e-4e52-a000-e09dd4084b3e',
            'origin': getBaseUrl(country).slice(0, -1),
            'referer': getBaseUrl(country) + 'items/new',
            'accept-language': "en-US",
            'accept-encoding': 'gzip, deflate, br, zstd',
            'priority': 'u=1, i',
            cookie,
            'User-Agent': USER_AGENT,
            'content-type': 'application/json',
            'x-anon-id': anonId,
            'x-platform': 'web',
            'x-screen-height': 1080,
            'x-screen-width': 1920,
            'x-debug-info': 'v4',
            'x-local-time': Date.now()
        }
        axios.post(relayEventUrl(country), eventParams, { headers: eventHeaders, proxy }).catch(() => {});
        const photoIds = await Bluebird.map(assets, async asset => {
            let retryCount = 0;
            while (true) {
                try {
                    const formData = new FormData()
                    formData.append("photo[type]", "item")
        
                    const fileName = _.last(_.split(asset, '/'));
                    const invenDirPath = 'public/assets/inventory/' + inventoryId;
                    const filePath = invenDirPath + '/' + fileName;
                    formData.append('photo[file]', fs.createReadStream(filePath))
                    formData.append('photo[temp_uuid]', tempUuid)
        
                    const headers = {
                        'accept': 'application/json, text/plain, */*',
                        'x-csrf-token': '75f6c9fa-dc8e-4e52-a000-e09dd4084b3e',
                        'origin': getBaseUrl(country).slice(0, -1),
                        'referer': getBaseUrl(country) + 'items/new',
                        'accept-language': "en-US",
                        'accept-encoding': 'gzip, deflate, br, zstd',
                        'priority':'u=1, i',
                        cookie,
                        'User-Agent': USER_AGENT,
                        'x-anon-id': anonId,
                        ...formData.getHeaders()
                    }
                    
                    await utils.waitInMilliSec(500);
                    const resp = await axios.post(getBaseApiUrl(country) + `photos`, formData, { headers, proxy, withCredentials: false })
                    if (resp.headers['set-cookie']) {
                        cookie = utils.generateCookieString(utils.mergeCookies(setCookie.parse(cookie.split("; ")), setCookie.parse(resp.headers['set-cookie'])))
                        await this.updateVintedCookie(vdUserId, cookie);
                    }
                    const { data } = resp
                    return data.id
                } catch (e) {
                    if (retryCount < 3 && e.response?.status === 401) {
                        cookie = await this.revalidateCookie(vdUserId, getBaseUrl(country) + 'items/new');
                        if (cookie) {
                            retryCount ++;
                            continue;
                        }
                    } else if (retryCount < 3 && e.response?.status === 429) {
                        await utils.waitInMilliSec(2000);
                    } else if ((e.response?.status === 403 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 ||
                        e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                        await utils.releaseProxyRack(proxy);
                        retryCount ++;
                        continue;
                    } else if (e.response?.status === 404 && e.code === 'ERR_BAD_REQUEST' ) {
                        const title = Strings.vdRelinkAccountRequired;
                        const body = Strings.vdAccountExpired;
                        utils.sendFCM(userId, title, body, 'vinted_expired', true)
                        sql = 'UPDATE vinted_accounts SET isExpired=1 WHERE vdUserId=?'
                        await promisePool.query(sql, [vdUserId]);
                        throw e;
                    }
                    console.error(e.response?.data ?? e, { method: 'publishVintedPhotos', vdUserId, inventoryId })
                    throw e;
                }
            }
        });
        return { photos: photoIds };
    } catch (e) {
        throw e;
    }
}

exports.publishOnVinted = async (paramsVinted) => {
    let { userId, vdUserId, postPayload, assets, inventoryId, area, publishType } = paramsVinted;
    assets = _.filter(assets, asset => {
        const fileExt = _.last(_.split(asset, '.'));
        return IMAGE_EXTENSIONS.includes(_.toLower(fileExt));
    });
    assets = _.take(assets, UPLOAD_ASSETS_LIMIT.VINTED_US_GB.IMAGE);
    const listingMarket = `${MARKETS_NOT_SUPPORT.vinted}_${area}`
    const isAvailableToPublish = await utils.isAvailableToCrosslist(userId, inventoryId);
    if (!isAvailableToPublish) {
        throw new Error(Strings.outOfCredits);
    }

    let { 
        brand, 
        brandLabel,
        category, 
        colors, 
        description, 
        isUnisex,
        unisex, 
        isbn, 
        materials, 
        length, 
        width, 
        packageSize, 
        domesticShipping, 
        internationalShipping, 
        size, 
        condition, 
        title, 
        gameRating, 
        listingPrice 
    } = postPayload;

    title = utils.removeInvisibleSpace(title).trim();
    description = utils.removeInvisibleSpace(description).trim();
    
    let sql = 'SELECT vdUsername, country, cookie, listedCount, isExpired FROM vinted_accounts WHERE vdUserId=?;' +
              'SELECT listedMarkets, incompleteMarkets FROM inventory WHERE id=?; SELECT listedId FROM vinted_inventory WHERE inventoryId=? AND area=?'
    const [results] = await promisePool.query(sql, [vdUserId, inventoryId, inventoryId, area]);
    if (results[0]?.length === 0) {
        throw new Error(Strings.vdAccountNotFound);
    }
    if (results[1]?.length === 0 ){
        throw new Error(Strings.inventoryDataNotFound);
    }
    const { listedMarkets: strListed } = results[1][0];
    const listedId = results[2]?.[0]?.listedId;
    let arrListed = strListed ? JSON.parse(strListed) : [];
    if (publishType !== PUBLISHING_TYPE.edit) {
        if (arrListed.includes(listingMarket) && !!listedId) {
            let arrIncompleteMarkets = results[1][0].incompleteMarkets ? JSON.parse(results[1][0].incompleteMarkets) : [];
            arrIncompleteMarkets = arrIncompleteMarkets.filter( value => value !== listingMarket);
            sql = 'UPDATE inventory SET status=?, incompleteMarkets=? WHERE id=?'
            pool.query(sql, [LISTING_STATUS.active, JSON.stringify(arrIncompleteMarkets), inventoryId]);
            return;
        }
    }

    let { vdUsername, cookie, country, listedCount, isExpired } = results[0][0];
    if (isExpired) {
        throw new Error(Strings.vdAccountExpired);
    }
    // limit 40 for jenbennett2013@gmail.com and 15 for others
    const VINTED_PUBLISHING_LIMIT = (userId != 4040) ? 15 : 40;
    if(listedCount >= VINTED_PUBLISHING_LIMIT){
        throw new Error(Strings.vdPublishLimitReached);
    }

    const downloadDir = 'public/assets/inventory/' + inventoryId;
    if (!(await fs.exists(downloadDir))) {
        throw new Error(Strings.errMediaNotFound);
    }
    let retryCount = 0;
    const proxy = await utils.getPremiumResidentialProxy(userId, country, MARKETS_NOT_SUPPORT.vinted);
    
    let headers, params, resp;
    while (true) {
        try {
            const anonId = this.getCookieValue(cookie, 'anon_id')
            const tempUuid = uuidv4();
            let { photos } = await publishVintedPhotos(vdUserId, inventoryId, assets, tempUuid);

            if(!photos || photos.length === 0) {
                throw new Error(Strings.errImageUpload);
            }
            let postId;
            
            let brand_id = null
            let brandVal
            if(RegExp(/^[0-9]+$/).test(brand)) brand_id = brand //if brand is number then vinted provided brand and id exist
            else brandVal = brand   //else self written brand and no id
            headers = {
                'accept': 'application/json, text/plain, */*',
                'content-type': 'application/json',
                'x-money-object': 'true',
                'x-csrf-token': '75f6c9fa-dc8e-4e52-a000-e09dd4084b3e',
                'x-recommend-package-size': 'false',
                'origin': getBaseUrl(country).slice(0, -1),
                'accept-language': "en-US",
                'accept-encoding': 'gzip, deflate, br, zstd',
                'priority':'',
                cookie,
                'User-Agent': USER_AGENT,
                'x-anon-id': anonId,
            }
            params = {
                feedback_id: null,
                item: {
                    assigned_photos: photos.map(photo => ({id: photo, orientation: 0})),
                    currency: country === 'gb' ? 'GBP' : 'USD',
                    brand: brandVal,
                    catalog_id: category,
                    color_ids: colors,
                    description,
                    id: null,
                    is_for_sell: true,
                    is_unisex: isUnisex,
                    unisex: unisex,
                    isbn,
                    item_attributes: [{
                        code: "material",
                        ids: materials,
                    }],
                    measurement_length: length ? Math.round(length) : null,
                    measurement_width: width ? Math.round(width) : null,
                    package_size_id: packageSize,
                    shipment_prices: { domestic: domesticShipping ?? null, international: internationalShipping ?? null },
                    size_id: size,
                    status_id: condition,
                    temp_uuid: tempUuid,
                    title,
                    price: parseFloat(listingPrice),
                    video_game_rating_id: gameRating,
                    model: {},
                }
            }
            if (brand_id) {
                params.item.brand_id = brand_id;
                if (brand_id === 1) {
                    params.item.brand = "List without brand";
                } else {
                    params.item.brand = brandLabel;
                }
            } else {
                params.item.brand = brandLabel;
            }
            if (publishType === PUBLISHING_TYPE.edit) {
                params.item.id = listedId;
                params.item.is_unisex = isUnisex;
                
                headers['referer'] = getBaseUrl(country) + 'items/' + listedId + '/edit'
            } else {
                headers['x-upload-form'] = true;
                headers['referer'] = getBaseUrl(country) + 'items/new'
            }
    
            if (publishType === PUBLISHING_TYPE.edit) {
                resp = await axios.put(getBaseApiUrl(country) + 'item_upload/items/' + listedId, params, { headers, proxy, withCredentials: false } )
            } else {
                resp = await axios.post(getBaseApiUrl(country) + `item_upload/items`, params, { headers, proxy, withCredentials: false })
            }
            
            if (resp.headers['set-cookie']?.length > 0) {
                cookie = utils.generateCookieString(utils.mergeCookies(setCookie.parse(cookie.split("; ")), setCookie.parse(resp.headers['set-cookie'])))
                this.updateVintedCookie(vdUserId, cookie);
            }
            postId = resp.data?.item?.id;
            const eventParams = [
                {
                  "event": "user.upload_item.submit_success",
                  "anon_id": anonId,
                  "user_id": vdUserId,
                  "lang_code": "en-US",
                  "extra": {
                    "path": publishType === PUBLISHING_TYPE.edit ? "/items/" + listedId + "/edit" : "/items/new",
                    "screen": publishType === PUBLISHING_TYPE.edit ? "edit_item" : "upload_item",
                    "item_id": publishType === PUBLISHING_TYPE.edit ? listedId : postId,
                    "upload_session_id": tempUuid
                  },
                  "time": Date.now()
                }
            ]

            const eventHeaders = {
                'accept': 'application/json, text/plain, */*',
                'x-csrf-token': '75f6c9fa-dc8e-4e52-a000-e09dd4084b3e',
                'origin': getBaseUrl(country).slice(0, -1),
                'referer': getBaseUrl(country) + 'items/new',
                'accept-language': "en-US",
                'accept-encoding': 'gzip, deflate, br, zstd',
                'priority': 'u=1, i',
                cookie,
                'User-Agent': USER_AGENT,
                'content-type': 'application/json',
                'x-anon-id': anonId,
                'x-platform': 'web',
                'x-screen-height': 1080,
                'x-screen-width': 1920,
                'x-debug-info': 'v4',
                'x-local-time': Date.now()
            }

            axios.post(relayEventUrl(country), eventParams, { headers: eventHeaders, proxy }).catch(() => {})
            if (publishType === PUBLISHING_TYPE.edit) {
                utils.writeLog('VD_' + vdUsername, "Updated On Vinted: " + JSON.stringify({ inventoryId, postId }))
                return;
            }

            let queryArr = [];
            let queryParams = [];

            const [results] = await promisePool.query('SELECT listedMarkets, incompleteMarkets FROM inventory WHERE id=?', [inventoryId]);
            const { listedMarkets, incompleteMarkets } = results[0];
    
            let arrListedMarkets = listedMarkets ? JSON.parse(listedMarkets) : [];
            let arrIncompleteMarkets = incompleteMarkets ? JSON.parse(incompleteMarkets) : [];
            arrListedMarkets.push(listingMarket);
            arrIncompleteMarkets = arrIncompleteMarkets.filter( value => value !== listingMarket);
    
            let strStatus = LISTING_STATUS.active;
            queryArr.push('UPDATE inventory SET status=?, listedMarkets=?, incompleteMarkets=? WHERE id=?');
            queryParams = [strStatus, JSON.stringify(arrListedMarkets), JSON.stringify(arrIncompleteMarkets), inventoryId];
    
            queryArr.push('UPDATE vinted_inventory SET listedId=?, existing=1, delistStatus=NULL WHERE inventoryId=?');
            queryParams = [...queryParams, postId, inventoryId]
            
            queryArr.push('UPDATE vinted_accounts SET vintedLastPublishedAt=NOW(), listedCount=listedCount+1 WHERE vdUserId=?');
            queryParams = [...queryParams, vdUserId]
            
            await promisePool.query(_.join(queryArr, ';'), queryParams);
            utils.writeLog('VD_' + vdUsername, 'Published On Vinted: ' + JSON.stringify({inventoryId, postId}));
            return;
        } catch (e) {
            console.log(e.response?.data ?? e, { method: "publishOnVinted", vdUserId, inventoryId, statusCode: e.response?.status })
            if (e.response?.data?.code === 131) {
                throw new Error(Strings.vdIncompleteTaxAddress);
            } else if (e.response?.data?.code === 146 
                || e.response?.data?.message === "Required two factor authentication"
                || e.response?.data?.message_code === "entity_2fa_required") {
                // Required two factor authentication
                // response ================
                // {
                //     "code": 146,
                //     "message": "Required two factor authentication",
                //     "message_code": "entity_2fa_required",
                //     "payload": {
                //         "entity_type": "EntityHash",
                //         "entity_id": 22931141
                //     }
                // }
                // =========================
                const { payload } = e.response?.data;
                const fArr = await Fingerprint2.getPromise({
                    excludes: {
                        hasLiedOs: true,
                        hasLiedBrowser: true,
                        sessionStorage: true,
                        hasLiedLanguages: true,
                        fontsFlash: true,
                        enumerateDevices: true
                    }
                });
                const fingerprint = Fingerprint2.x64hash128(fArr.map(a => a.value).join(""), 0);
                params = {
                    entity_id: payload?.entity_id,
                    type: payload?.entity_type,
                    fingerprint
                }
                
                try {
                    resp = await axios.post(getBaseApiUrl() + `users/${vdUserId}/user_2fa`, params, { headers, proxy });
                    // response ====================
                    // {
                    //     "id": 288944477,
                    //     "type": "phone",
                    //     "next_resend_available_in": 30,
                    //     "user_masked_info": "+178 (***) ***88",
                    //     "show_resend_option": true,
                    //     "code": 0
                    // }
                    // ===============================
                    const data = resp.data;
                    return { errorMsg: e.response?.data?.message, messageCode: e.response?.data?.message_code, payload: {...data, vdUserId, fingerprint, proxy} };    
                } catch (err) {
                    throw err;
                }
            } else if (retryCount < 1 && e.response?.status === 401) {
                cookie = await this.revalidateCookie(vdUserId, publishType === PUBLISHING_TYPE.edit ? getBaseUrl(country) + 'items/' + listedId + '/edit' : getBaseUrl(country) + 'items/new');
                if (cookie) {
                    retryCount ++;
                    continue;
                }
            } else if (e.response?.data?.errors?.length > 0) {
                utils.writeLog('VD_' + vdUsername, JSON.stringify(e.response.data.errors));
                throw new Error(_.last(e.response.data.errors).value + ":" + _.last(e.response.data.errors).field);
            } else if (e.response?.data?.message) {
                utils.writeLog('VD_' + vdUsername, JSON.stringify(e.response.data));
                throw new Error(e.response?.data?.message);
            } else if ((e.response?.status === 403 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 ||
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                await utils.releaseProxyRack(proxy);
                retryCount ++;
                continue;
            } else if (e.response?.status === 404 && e.code === 'ERR_BAD_REQUEST' ) {
                const title = Strings.vdRelinkAccountRequired;
                const body = Strings.vdAccountExpired;
                utils.sendFCM(userId, title, body, 'vinted_expired', true)
                sql = 'UPDATE vinted_accounts SET isExpired=1 WHERE vdUserId=?'
                await promisePool.query(sql, [vdUserId]);
                throw e;
            }
            console.error(e.response?.data ?? e, { method: "publishOnVinted", vdUserId, inventoryId })
            utils.writeLog('VD_' + vdUsername, JSON.stringify(e.response?.data ?? { message: e.message } ));
            throw e;
        }
    }
    
}

exports.publishOnVinted_api = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.body, ['userId', 'vdUserId', 'postPayload', 'assets', 'inventoryId', 'area']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { inventoryId, area } = req.body;
    const listingMarket = `${MARKETS_NOT_SUPPORT.vinted}_${area}`;
    try {
        const publishResult = await this.publishOnVinted(req.body);
        if (!!publishResult) {
            const { errorMsg, messageCode, payload } = publishResult;
            utils.updatePublishLog(inventoryId, null, { reason: errorMsg, market: listingMarket });
            return res.status(400).json({ success: false, message: errorMsg, messageCode, payload });    
        }
        utils.updatePublishLog(inventoryId, listingMarket, null);
        return res.json({ success: true, data: Strings.publishSuccess });
    } catch (e) {
        utils.updatePublishLog(inventoryId, null, { reason: e.message, market: listingMarket })
        return res.status(400).json({ success: false, message: e.message });
    }
}

exports.verifyVintedUser2FA = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.body, ['vdUserId', 'id', 'code', 'fingerprint', 'proxy']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { vdUserId, id, code, fingerprint, proxy: assignedProxy }  = req.body;
    let proxy = assignedProxy;

    let sql = 'SELECT userId, vdUsername, country, cookie, isExpired FROM vinted_accounts WHERE vdUserId=?;'
    const [results] = await promisePool.query(sql, [vdUserId]);
    if (results?.length === 0) {
        return res.status(400).json({ success: false, message: Strings.vdAccountNotFound })
    }
    let { userId, vdUsername, cookie, country, isExpired } = results[0];
    if (isExpired) {
        return res.status(400).json({ success: false, message: Strings.vdAccountExpired })
    }

    const params = {
        code,
        fingerprint
    }
    let retryCount = 0;

    while (true) {
        try {
            const anonId = this.getCookieValue(cookie, 'anon_id')
            const headers = {
                'accept': 'application/json, text/plain, */*',
                'content-type': 'application/json',
                'x-money-object': 'true',
                'x-csrf-token': '75f6c9fa-dc8e-4e52-a000-e09dd4084b3e',
                'x-recommend-package-size': 'false',
                'origin': getBaseUrl(country).slice(0, -1),
                'accept-language': "en-US",
                'accept-encoding': 'gzip, deflate, br, zstd',
                'priority':'',
                cookie,
                'User-Agent': USER_AGENT,
                'x-anon-id': anonId,
            };
            const resp = await axios.put(getBaseApiUrl() + `users/${vdUserId}/user_2fa/` + id, params, { headers, proxy });
            if (resp.headers['set-cookie']?.length > 0) {
                cookie = utils.generateCookieString(utils.mergeCookies(setCookie.parse(_.split(cookie, "; ")), setCookie.parse(resp.headers['set-cookie'])));
                console.log("===== update Vinted cookies in 2FA:", cookie)
                sql = "UPDATE vinted_accounts SET cookie=? WHERE vdUserId=?";
                await promisePool.query(sql, [cookie, vdUserId]);
            }
            // response ====================
            // {
            //     "id": 303649471,
            //     "code": 0
            // }
            // ===============================
            return res.json({ success: true });
        } catch (e) {
            if (retryCount < 3 && e.response?.status === 401) {
                cookie = await this.revalidateCookie(vdUserId, getBaseUrl(country) + 'items/new');
                if (cookie) {
                    retryCount ++;
                    continue;
                }
            } else if ((e.response?.status === 403 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 ||
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                await utils.releaseProxyRack(proxy);
                retryCount ++;
                continue;
            } else if (e.response?.status === 404 && e.code === 'ERR_BAD_REQUEST' ) {
                const title = Strings.vdRelinkAccountRequired;
                const body = Strings.vdAccountExpired;
                utils.sendFCM(userId, title, body, 'vinted_expired', true)
                sql = 'UPDATE vinted_accounts SET isExpired=1 WHERE vdUserId=?'
                await promisePool.query(sql, [vdUserId]);
                return res.status(400).json({ success: false, message: e.response?.data?.message ?? e.message })
            }
            const message = e.response?.data?.errors ? _.last(e.response.data.errors).value + " field:" + _.last(e.response.data.errors).value : e.message;
            console.error(e.response?.data ?? e, { method: "vintedUser2FA", vdUserId })
            return res.status(400).json({ success: false, message })
        }
    }
}

exports.delistOnVinted = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.body, ['inventoryId', 'area']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { inventoryId, area } = req.body;
    try {
        const status = await this.delistItemOnVinted(inventoryId, area);
        return res.json({ success: true, data: { inventoryId, status } });
    } catch(e) {
        let message = e.message;
        if (e.response) {
            message = e.response.data.message ?? message;
        }
        return res.status(400).json({ success: false, message });
    }
}

exports.delistItemOnVinted = async (inventoryId, area, mode="delist") => {
    let sql = 'SELECT inventory.userId, inventory.listedMarkets, inventory.incompleteMarkets, inventory.delistFailedMarkets, va.vdUsername, va.vdUserId, va.cookie, va.isExpired ' + 
              'FROM inventory LEFT JOIN vinted_accounts va ON (inventory.userId=va.userId) WHERE inventory.id=? AND country=?;';
    sql += 'SELECT listedId, data FROM vinted_inventory WHERE inventoryId=? AND area=?;'

    const [results] = await promisePool.query(sql, [inventoryId, area, inventoryId, area]);
    if (results[0].length === 0 || results[1].length === 0) throw new Error(Strings.inventoryDataNotFound);
    let { vdUsername, userId, vdUserId, cookie, isExpired, listedMarkets, incompleteMarkets, delistFailedMarkets } = results[0][0];
    if (isExpired) {
        throw new Error(Strings.vdAccountExpired);
    }
    const { listedId, data } = results[1][0];
    const jsonData = JSON.parse(data)
    const title = jsonData.itemDetails.title;
    let arrListedMarkets = listedMarkets ? JSON.parse(listedMarkets) : [];
    let arrIncompleteMarkets = incompleteMarkets ? JSON.parse(incompleteMarkets) : [];
    let arrDelistFailedMarkets = delistFailedMarkets ? JSON.parse(delistFailedMarkets) : [];
    const delistMarket = `${MARKETS_NOT_SUPPORT.vinted}_${area}`
    arrListedMarkets = arrListedMarkets.filter(item => item !== delistMarket);
    arrIncompleteMarkets.push(delistMarket);

    const strStatus = arrListedMarkets.length > 0 ? LISTING_STATUS.active : LISTING_STATUS.draft;
    if (!listedId) {
        sql = 'UPDATE inventory SET status=?, listedMarkets=?, incompleteMarkets=? WHERE id=?;';
        pool.query(sql, [strStatus, JSON.stringify(arrListedMarkets), JSON.stringify(arrIncompleteMarkets), inventoryId]);
        return strStatus;
    }
    let retryCount = 0;
    const proxy = await utils.getPremiumResidentialProxy(userId, area, MARKETS_NOT_SUPPORT.vinted);
    while(true) {
        try {
            const anonId = this.getCookieValue(cookie, 'anon_id')
            
            const headers = {
                'accept': 'application/json, text/plain, */*',
                'x-csrf-token': '75f6c9fa-dc8e-4e52-a000-e09dd4084b3e',
                'origin': getBaseUrl(area).slice(0, -1),
                'accept-language': "en-US",
                'accept-encoding': 'gzip, deflate, br, zstd',
                'priority':'',
                cookie,
                'User-Agent': USER_AGENT,
                'x-anon-id': anonId,
            }
            const resp = await axios.post(getBaseApiUrl(area) + `items/${listedId}/delete`, {}, { headers, proxy })
            if (resp.headers['set-cookie']?.length > 0) {
                cookie = utils.generateCookieString(utils.mergeCookies(setCookie.parse(cookie.split("; ")), setCookie.parse(resp.headers['set-cookie'])))
                this.updateVintedCookie(vdUserId, cookie);
            }
            
            sql = 'UPDATE vinted_inventory SET listedId=NULL, existing=0, delistStatus=? WHERE inventoryId=? AND area=?;';
            let params = [`delisted: ${listedId}`, inventoryId, area] 
            if(mode === 'delist') {
                sql += 'UPDATE inventory SET status=?, listedMarkets=?, incompleteMarkets=? WHERE id=?;';
                params = params.concat([strStatus, JSON.stringify(arrListedMarkets), JSON.stringify(arrIncompleteMarkets), inventoryId])
            }
            if (arrDelistFailedMarkets.includes(delistMarket)) {
                arrDelistFailedMarkets = arrDelistFailedMarkets.filter(item=> item !== delistMarket);
                sql += 'UPDATE inventory SET delistFailedMarkets=? WHERE id=?;';
                params = [...params, JSON.stringify(arrDelistFailedMarkets), inventoryId];
            }
            pool.query(sql, params);
            utils.writeLog('VD_' + vdUsername, 'Delist Item on Vinted: ' + JSON.stringify({ listedId }));
            return strStatus;
        } catch (e) {
            if (retryCount < 3 && e.response?.status === 401) {
                cookie = await this.revalidateCookie(vdUserId, getBaseUrl(area) + 'items/' + listedId);
                if (cookie) {
                    retryCount ++;
                    continue;
                }
            } else if ((e.response?.status === 403 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 ||
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                await utils.releaseProxyRack(proxy);
                retryCount ++;
                continue;
            } else if (e.response?.status === 404 && e.code === 'ERR_BAD_REQUEST' ) {
                const title = Strings.vdRelinkAccountRequired;
                const body = Strings.vdAccountExpired;
                utils.sendFCM(userId, title, body, 'vinted_expired', true)
                sql = 'UPDATE vinted_accounts SET isExpired=1 WHERE vdUserId=?'
                await promisePool.query(sql, [vdUserId]);
            }
            console.error(e.response?.data ?? e, { method: "delistItemOnVinted", inventoryId, message:e.message })
            if ((mode === 'sold') && (e.message !== '')) {
                const delistFailedFile = utils.getVintedDelistFailedFile();
                let data = [{ date: moment().tz('America/New_York').format('YYYY-MM-DD HH:mm:ss'), vdUserId, inventoryId, area, itemId:listedId, failedReason: e.message }];
                if (await fs.exists(delistFailedFile)) {
                  const oldData = await utils.readJsonFromFile(delistFailedFile, 'VD_' + vdUsername, 'delistItemOnVinted');
                  data = [...data, ...oldData];
                }
                await utils.writeJsonToFile(delistFailedFile, data, 'VD_' + vdUsername, 'delistItemOnVinted');
            }
            utils.writeLog('VD_' + vdUsername, 'Delist on Vinted failed: ' + utils.safeJsonStringify(e.response?.data ?? { message: e.message }));
            throw e;
        }
    }
}

exports.getVintedSaledItems = async (vdUserId) => {
    let sql = 'SELECT userId, vdUsername, country, cookie, isExpired FROM vinted_accounts WHERE vdUserId=?';
    const [results] = await promisePool.query(sql, [vdUserId]);
    if (results.length === 0) {
        console.log('Cannot find the linked Vinted account', { method: 'getVintedSaledItems', vdUserId });
        throw new Error(Strings.vdAccountNotFound);
    }

    let { userId, vdUsername, country, cookie, isExpired } = results[0];
    if (isExpired) {
        throw new Error(Strings.vdAccountExpired)
    }
    let saledItems = [];
    let retryCount = 0;
    const proxy = await utils.getPremiumResidentialProxy(userId, country, MARKETS_NOT_SUPPORT.vinted);
    while (true) {
        try {
            
            const anonId = this.getCookieValue(cookie, 'anon_id')

            const cookies = setCookie.parse(cookie.split("; "));
            const url = `${getBaseApiUrl(country)}wardrobe/${vdUserId}/items?cond=sold&page=1&per_page=20&order=newest_first`;
            const headers = {
                'x-money-object': 'true',
                'accept': 'application/json, text/plain, */*',
                'referer': getBaseUrl(country) + 'member/' + vdUserId,
                'accept-language': "en-US",
                'accept-encoding': 'gzip, deflate, br, zstd',
                'priority':'u=1, i',
                cookie,
                'User-Agent': USER_AGENT,
                'x-anon-id': anonId,
            }
            const eventParams = [
                {
                  "event": "user.click",
                  "anon_id": anonId,
                  "user_id": vdUserId,
                  "lang_code": "en-US",
                  "extra": {
                    "path": "/member/" + vdUserId,
                    "screen": "current_user_profile",
                    "target": "filter_sold"
                  },
                  "time": Date.now()
                }
            ]

            const eventHeaders = {
                'accept': 'application/json, text/plain, */*',
                'x-csrf-token': '75f6c9fa-dc8e-4e52-a000-e09dd4084b3e',
                'origin': getBaseUrl(country).slice(0, -1),
                'referer': getBaseUrl(country) + 'member/' + vdUserId,
                'accept-language': "en-US",
                'accept-encoding': 'gzip, deflate, br, zstd',
                'priority':'u=1, i',
                cookie,
                'User-Agent': USER_AGENT,
                'x-anon-id': anonId,
                'x-platform': 'web',
                'x-screen-height': 1080,
                'x-screen-width': 1920,
                'x-debug-info': 'v4',
                'x-local-time': Date.now()
            }
            axios.post(relayEventUrl(country), eventParams, { headers: eventHeaders, proxy }).catch(() => {});
            const resp = await axios.get(url, { headers, proxy });
            let { items } = resp.data;
            if (resp.headers['set-cookie']?.length > 0) {
                cookie = utils.generateCookieString(utils.mergeCookies(cookies, setCookie.parse(resp.headers['set-cookie'])))
                this.updateVintedCookie(vdUserId, cookie);
            }
            if (items?.length > 0) {
                items.forEach((item) => saledItems.push(item.id))
            }
            return saledItems;
        } catch(e) {
            if (retryCount < 3 && e.response?.status === 401) {
                cookie = await this.revalidateCookie(vdUserId, getBaseUrl(country) + 'member/' + vdUserId);
                if (cookie) {
                    retryCount ++;
                    continue;
                } else {
                    const title = Strings.vdRelinkAccountRequired;
                    const body = Strings.vdAccountExpired;
                    utils.sendFCM(userId, title, body, 'vinted_expired', true)
                    sql = 'UPDATE vinted_accounts SET isExpired=1 WHERE vdUserId=?'
                    await promisePool.query(sql, [vdUserId]);
                    return [];
                }
            } else if ((e.response?.status === 403 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 ||
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                await utils.releaseProxyRack(proxy);
                retryCount ++;
                continue;
            } else if (e.response?.status === 404 && e.code === 'ERR_BAD_REQUEST' ) {
                const title = Strings.vdRelinkAccountRequired;
                const body = Strings.vdAccountExpired;
                utils.sendFCM(userId, title, body, 'vinted_expired', true)
                sql = 'UPDATE vinted_accounts SET isExpired=1 WHERE vdUserId=?'
                await promisePool.query(sql, [vdUserId]);
                return [];
            }
            console.log(e.response?.data ?? e, { method: "getVintedSaledItems", vdUserId })
            // throw new Error(e.response?.data?.message ?? e.message);
            return []
        }
    }
}

exports.getVintedReviewedItems = async (vdUserId) => {
    let sql = 'SELECT userId, vdUsername, country, cookie, isExpired FROM vinted_accounts WHERE vdUserId=?';
    const [results] = await promisePool.query(sql, [vdUserId]);
    if (results.length === 0) {
        utils.writeLog('VD_' + vdUserId, Strings.vdAccountNotFound + JSON.stringify({ method: 'getVintedSaledItems' }));
        return []
    }
    let { userId, vdUsername, country, cookie, isExpired } = results[0];
    if (isExpired) {
        return [];
    }
    let saledItems = []
    let retryCount = 0;
    const proxy = await utils.getPremiumResidentialProxy(userId, country, MARKETS_NOT_SUPPORT.vinted);
    while(true) {
        try {
            const anonId = this.getCookieValue(cookie, 'anon_id')
            const headers = {
                'accept': 'application/json, text/plain, */*',
                'x-csrf-token': '75f6c9fa-dc8e-4e52-a000-e09dd4084b3e',
                'referer': getBaseUrl(country) + 'member/' + vdUserId + '?tab=feedback',
                'accept-language': "en-US",
                'accept-encoding': 'gzip, deflate, br, zstd',
                'priority':'u=1, i',
                cookie,
                'User-Agent': USER_AGENT,
                'x-anon-id': anonId,
            }
            const url = `${getBaseApiUrl(country)}user_feedbacks?user_id=${vdUserId}&page=1&per_page=20&by=all`
            const resp = await axios.get(url, { headers, proxy });
            if (resp.headers['set-cookie']?.length > 0) {
                cookie = utils.generateCookieString(utils.mergeCookies(setCookie.parse(cookie.split("; ")), setCookie.parse(resp.headers['set-cookie'])))
                this.updateVintedCookie(vdUserId, cookie);
            }
            const { user_feedbacks } = resp.data;
            if (user_feedbacks?.length > 0) {
                user_feedbacks.forEach((feedback) => saledItems.push(feedback.item_id))
            }
            return saledItems;
        } catch (e) {
            if (retryCount < 3 && e.response?.status === 401) {
                cookie = await this.revalidateCookie(vdUserId, getBaseUrl(country) + 'member/' + vdUserId + '?tab=feedback');
                if (cookie) {
                    retryCount ++;
                    continue;
                } else {
                    const title = Strings.vdRelinkAccountRequired;
                    const body = Strings.vdAccountExpired;
                    utils.sendFCM(userId, title, body, 'vinted_expired', true)
                    sql = 'UPDATE vinted_accounts SET isExpired=1 WHERE vdUserId=?'
                    await promisePool.query(sql, [vdUserId]);
                    return [];
                }
            } else if ((e.response?.status === 403 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 ||
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                await utils.releaseProxyRack(proxy);
                retryCount ++;
                continue;
            } else if (e.response?.status === 404 && e.code === 'ERR_BAD_REQUEST' ) {
                const title = Strings.vdRelinkAccountRequired;
                const body = Strings.vdAccountExpired;
                utils.sendFCM(userId, title, body, 'vinted_expired', true)
                sql = 'UPDATE vinted_accounts SET isExpired=1 WHERE vdUserId=?'
                await promisePool.query(sql, [vdUserId]);
                return [];
            }
            console.error(e.response?.data ?? e, { method: "getVintedSaledItems", vdUserId });
            utils.writeLog("VD_" + vdUsername, utils.safeJsonStringify(e.response?.data ?? { message: e.message }) + JSON.stringify({ method: 'getVintedSaledItems' }));
            return []
        }
    }
}  
  
exports.getSoldItem = async (inventoryId, area) => {
    let sql = 'SELECT vi.data, vi.listedId, va.vdUserId FROM vinted_inventory vi LEFT JOIN vinted_accounts va ON (vi.userId=va.userId) ' + 
              'WHERE vi.inventoryId = ? AND vi.area = ? AND va.country = ?';
    const [results] = await promisePool.query(sql, [inventoryId, area, area]);
    if (results.length === 0) return null;
    let { data, listedId, vdUserId } = results[0];
    try {
        if (!listedId) return null;
        const itemDetails = await this.getVintedItemDetails(vdUserId, listedId);
        return itemDetails;
    } catch(e) {
        console.log(e, { method: 'getSoldItem in Vinted', inventoryId});
        const objData = data ? JSON.parse(data) : null;
        if(objData === null ) 
            return null;
        else
            return objData;
    }
}

exports.getCookieValue = (cookie, key) => {
    const cookies = setCookie.parse(cookie.split("; "));
    return cookies?.find(c => c.name === key)?.value;
}

exports.updateVintedCookie = async (vdUserId, cookie) => {
    const sql = 'UPDATE vinted_accounts SET cookie=? WHERE vdUserId=?'
    await promisePool.query(sql, [cookie, vdUserId]);
}

exports.isInvalidListingId = async (itemId, area, retryCount = 0) => {
    let httpsAgent = await utils.getRandomProxyAgent(area);
    while(true) {
        try {
            const headers = {
                'Accept-Encoding': 'gzip, deflate, br',
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7'
            }
            const url = getBaseUrl(area) + "items/" + itemId
            await axios.get(url, { httpsAgent, maxRedirects: 0, headers })
            return { isInvalid: false, itemId, market: MARKETS_NOT_SUPPORT.vinted }
        } catch (e) {
            if (e.response?.status === 301) {
                if (_.endsWith(e.response?.headers.location, '/catalog')) {
                    return { isInvalid: true, itemId, market: MARKETS_NOT_SUPPORT.vinted }
                } else {
                    return { isInvalid: false, itemId, market: MARKETS_NOT_SUPPORT.vinted }
                }
            } else if (e.response?.status === 403 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 ||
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

exports.updateVintedCategories = async (area) => {
    const lv1Categories = await fs.readJSON(`vinted_apis/vinted-categories-${area}.json`);
    const queryArr = [];
    const queryParams = [];
    lv1Categories.forEach(lv1Cate => {
        if (lv1Cate.catalogs?.length > 0) {
            const lv2Categories = lv1Cate.catalogs;
            lv2Categories.forEach(lv2Cate => {
                if (lv2Cate.catalogs?.length > 0) {
                    const lv3Categories = lv2Cate.catalogs;
                    lv3Categories.forEach(lv3Cate => {
                        if (lv3Cate.catalogs?.length > 0) {
                            const lv4Categories = lv3Cate.catalogs;
                            lv4Categories.forEach(lv4Cate => {
                                if (lv4Cate.catalogs?.length > 0) {
                                    const lv5Categories = lv4Cate.catalogs;
                                    lv5Categories.forEach(lv5Cate => {
                                        if (lv5Cate.catalogs?.length > 0) {
                                            lv5Cate.catalogs.forEach(lv6Cate => {
                                                if (lv6Cate.catalogs?.length > 0) {
                                                    lv6Cate.catalogs.forEach(lv7Category => {
                                                        queryArr.push(`INSERT INTO vinted_categories_${area} (category) VALUES (?)`)
                                                        queryParams.push([`${lv1Cate.title} > ${lv2Cate.title} > ${lv3Cate.title} > ${lv4Cate.title} > ${lv5Cate.title} > ${lv6Cate.title} > ${lv7Category}`]);    
                                                    })
                                                } else {
                                                    queryArr.push(`INSERT INTO vinted_categories_${area} (category) VALUES (?)`)
                                                    queryParams.push([`${lv1Cate.title} > ${lv2Cate.title} > ${lv3Cate.title} > ${lv4Cate.title} > ${lv5Cate.title} > ${lv6Cate.title}`]);    
                                                }
                                            })
                                        } else {
                                            queryArr.push(`INSERT INTO vinted_categories_${area} (category) VALUES (?)`)
                                            queryParams.push([`${lv1Cate.title} > ${lv2Cate.title} > ${lv3Cate.title} > ${lv4Cate.title} > ${lv5Cate.title}`]);
                                        }
                                    })
                                } else {
                                    queryArr.push(`INSERT INTO vinted_categories_${area} (category) VALUES (?)`)
                                    queryParams.push([`${lv1Cate.title} > ${lv2Cate.title} > ${lv3Cate.title} > ${lv4Cate.title}`]);        
                                }
                            })
                        } else {
                            queryArr.push(`INSERT INTO vinted_categories_${area} (category) VALUES (?)`)
                            queryParams.push([`${lv1Cate.title} > ${lv2Cate.title} > ${lv3Cate.title}`]);
                        }
                    })
                } else {
                    queryArr.push(`INSERT INTO vinted_categories_${area} (category) VALUES (?)`)
                    queryParams.push([`${lv1Cate.title} > ${lv2Cate.title}`]);
                }
            })
        } else {
            queryArr.push(`INSERT INTO vinted_categories_${area} (category) VALUES (?)`)
            queryParams.push([`${lv1Cate.title}`]);
        }
    })
    pool.query(_.join(queryArr, '; '), _.flatten(queryParams), (err) => {
        if (err) throw err;
        console.log("Vinted update categories done");
    })
}

exports.getVintedItemConfig = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ['vdUserId']);
    if (!validateResp.success) return res.status(400).json(validateResp);
    const { vdUserId } = req.query;
    let sql = 'SELECT userId, country, cookie, isExpired FROM vinted_accounts WHERE vdUserId=?'
    const [vdAccounts] = await promisePool.query(sql, [vdUserId])
    if (vdAccounts.length === 0) return res.status(400).json({ success: false, message: Strings.vdAccountNotFound });
    let { userId, country, cookie, isExpired } = vdAccounts[0];
    if (isExpired) {
        return res.status(400).json({ success: false, message: Strings.vdAccountExpired });
    }
    let retryCount = 0;
    const proxy = await utils.getPremiumResidentialProxy(userId, country, MARKETS_NOT_SUPPORT.vinted);
    while(true) {
        try {
            const anonId = this.getCookieValue(cookie, 'anon_id')
            const headers = {
                'accept': 'application/json, text/plain, */*',
                'x-csrf-token': '75f6c9fa-dc8e-4e52-a000-e09dd4084b3e',
                'referer': getBaseUrl(country) + 'items/new',
                'accept-language': "en-US",
                'accept-encoding': 'gzip, deflate, br, zstd',
                'priority':'u=1, i',
                cookie,
                'User-Agent': USER_AGENT,
                'x-anon-id': anonId,
            }
            const eventParams = [
                {
                  "event": "user.view_screen",
                  "anon_id": anonId,
                  "user_id": vdUserId,
                  "lang_code": "en-US",
                  "extra": {
                    "path": "/items/new",
                    "screen": "upload_item"
                  },
                  "time": Date.now()
                }
            ];
            const eventHeaders = {
                'accept': 'application/json, text/plain, */*',
                'x-csrf-token': '75f6c9fa-dc8e-4e52-a000-e09dd4084b3e',
                'origin': getBaseUrl(country).slice(0, -1),
                'referer': getBaseUrl(country) + 'items/new',
                'accept-language': "en-US",
                'accept-encoding': 'gzip, deflate, br, zstd',
                'priority':'u=1, i',
                cookie,
                'User-Agent': USER_AGENT,
                'x-anon-id': anonId,
                'x-platform': 'web',
                'x-screen-height': 1080,
                'x-screen-width': 1920,
                'x-debug-info': 'v4',
                'x-local-time': Date.now()
            }
            axios.post(relayEventUrl(country), eventParams, { headers: eventHeaders, proxy }).catch(() => {});
            const url = getBaseApiUrl(country) + "items/configuration";
            const resp = await axios.get(url, { headers, proxy })
            if (resp.headers['set-cookie']?.length > 0) {
                cookie = utils.generateCookieString(utils.mergeCookies(setCookie.parse(cookie.split("; ")), setCookie.parse(resp.headers['set-cookie'])))
                this.updateVintedCookie(vdUserId, cookie);
            }
            return res.json({ success: true })
        } catch (e) {
            if (retryCount < 3 && e.response?.status === 401) {
                cookie = await this.revalidateCookie(vdUserId, getBaseUrl(country) + 'items/new');
                if (cookie) {
                    retryCount ++;
                    continue;
                }
            } else if ((e.response?.status === 403 || e.response?.status === 503 || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 ||
                e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                await utils.releaseProxyRack(proxy);
                retryCount ++;
                continue;
            } else if (e.response?.status === 404 && e.code === 'ERR_BAD_REQUEST' ) {
                const title = Strings.vdRelinkAccountRequired;
                const body = Strings.vdAccountExpired;
                utils.sendFCM(userId, title, body, 'vinted_expired', true)
                sql = 'UPDATE vinted_accounts SET isExpired=1 WHERE vdUserId=?'
                await promisePool.query(sql, [vdUserId]);
                return res.status(400).json({ success: false, message: e.response?.data?.message ?? e.message });
            }
            console.error(e.response?.data ?? e, { method: "getVintedItemConfig", vdUserId })
            return res.status(400).json({ success: false, message: e.response?.data?.message ?? e.message });
        }
    }
}