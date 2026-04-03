"use strict"
const utils = require('../utils');
const { v4: uuidv4 } = require('uuid');
const axios = require('axios');
const https = require('https');
const { MARKETS, IMAGE_EXTENSIONS, UPLOAD_ASSETS_LIMIT, VIDEO_EXTENSIONS, PUBLISHING_TYPE, LISTING_STATUS, FUTURE_RELISTING_IN_DAYS, LIMIT_FOLLOW_CYCLE, LIMIT_UNFOLLOW_CYCLE, WHATNOT_ACTIVITY_TYPE: WHATNOT_ACTIVITY_TYPE, LIMIT_WHATNOT_FOLLOW_DAILY, LIMIT_WHATNOT_UNFOLLOW_DAILY } = require('../consts');
const setCookie = require('set-cookie-parser');
const _ = require('lodash');
const { Strings } = require('../strings');
const { promisePool, pool } = require('../db_connection');
const Cryptr = require('cryptr');
const fs = require('fs-extra');
const Bluebird = require('bluebird');
const ffmpeg = require('fluent-ffmpeg');
const moment = require('moment-timezone');
const { HttpsProxyAgent } = require('https-proxy-agent');

axios.defaults.httpsAgent = new https.Agent({ rejectUnauthorized: false });
axios.defaults.maxContentLength = Infinity;

exports.loginWhatnot = async (req, res) => {
    const validateRes = await utils.validateRequestBody(req.body, ['userId', 'username', 'password', 'area']);
    if (!validateRes.success) {
        return res.status(400).json(validateRes)
    }
    const { userId, username, password, area, timezone } = req.body;
    const sql = 'SELECT * FROM whatnot_accounts WHERE (userId=? AND country=?) OR (wnUsername=? AND country=?) OR (email=? AND country=?)'
    const [whatnotAccs] = await promisePool.query(sql, [userId, area, username, area, username, area]);
    if (whatnotAccs.length > 0) {
        return res.status(400).json({ success: false, message: `Your Whatnot account(${whatnotAccs[0].wnUsername}) is already linked to another user.` })
    }
    const url = 'https://api.whatnot.com/api/v2/login'
    const sessionId = uuidv4();
    const deviceId = uuidv4();
    const headers = {
        'host': 'api.whatnot.com',
        'x-system-version': process.env.WHATNOT_SYSTEM_VERSION,
        'x-client-timezone': timezone ?? 'America/New_York',
        'user-agent': process.env.WHATNOT_USER_AGENT,
        'x-whatnot-app-build': process.env.WHATNOT_APP_BUILD,
        'x-whatnot-app': 'whatnot-ios',
        'x-system-name': 'iOS',
        'x-whatnot-app-version': process.env.WHATNOT_APP_VERSION,
        'accept-language': 'en-US',
        'accept': '*/*',
        'content-type': 'application/json',
        'x-whatnot-app-session-id': sessionId,
        'accept-encoding': 'gzip, deflate, br'
    }
    const params = {
        'app_type': 'whatnot-ios',
        password,
        device_id: deviceId,
        email: username
    }
    const proxy = await utils.getPremiumResidentialProxy(userId, area, MARKETS.whatnot)
    let retryCount = 0;
    while(true) {
        try {
            const resp = await axios.post(url, params, { headers, proxy });
            const { verification_token, verification_method, user_id, access_token, refresh_token } = resp.data;
            let cookie;
            if (resp.headers['set-cookie']?.length > 0) {
                cookie = utils.generateCookieString(setCookie.parse(resp.headers['set-cookie']))
            }
            if (verification_token) {
                return res.status(400).json({ success: false, data: { verificationToken: verification_token, verificationMethod: verification_method, deviceId, sessionId, timezone, cookie } })
            }
            const userInfo = await this.addWhanotAccountDetails(userId, password, area, access_token.token, refresh_token.token, cookie, timezone, deviceId, sessionId);
            return res.json({ success: true, data: { wnUsername: userInfo.username, email: userInfo.email, wnUserId: userInfo.wnUserId } })
        } catch (e) {
            console.log("Whatnot login err: ", e.response?.data ?? e);
            if ((e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT' || e.code === 'ERR_BAD_RESPONSE') && retryCount < 3) {
                await utils.releaseProxyRack(proxy);
                retryCount ++;
                continue;
            }
            return res.status(400).json({ success: false, message: e.response?.data?.msg ?? e.message });
        }
    }
}

exports.sendWhatnotVerifyCode = async (req, res) => {
    const validateRes = await utils.validateRequestBody(req.body, ['userId', 'deviceId', 'sessionId', 'verificationToken', 'code', 'cookie', 'area']);
    if (!validateRes.success) {
        return res.status(400).json(validateRes);
    }
    let { userId, deviceId, sessionId, timezone, verificationToken, code, cookie, area, password } = req.body;
    let url = 'https://api.whatnot.com/api/v2/verify'
    let headers = {
        'host': 'api.whatnot.com',
        'x-system-version': process.env.WHATNOT_SYSTEM_VERSION,
        'x-client-timezone': timezone ?? 'America/New_York',
        'user-agent': process.env.WHATNOT_USER_AGENT,
        'x-whatnot-app-build': process.env.WHATNOT_APP_BUILD,
        'x-whatnot-app': 'whatnot-ios',
        'x-system-name': 'iOS',
        'x-whatnot-app-version': process.env.WHATNOT_APP_VERSION,
        'accept-language': 'en-US',
        'accept': '*/*',
        'content-type': 'application/json',
        'x-whatnot-app-session-id': sessionId,
        'accept-encoding': 'gzip, deflate, br',
        cookie
    }
    let params = {
        "device_id": deviceId,
        "code": code,
        "verification_token": verificationToken
    }
    let retryCount = 0;
    const proxy = await utils.getPremiumResidentialProxy(userId, area, MARKETS.whatnot)

    while(true) {
        try {
            let resp = await axios.post(url, params, { headers, proxy });
            let { user_id, access_token, refresh_token } = resp.data;
            if (!user_id || !access_token.token || !refresh_token.token) {
                return res.status(400).json({ success: false, message: Strings.unknownError });
            }
            const accessToken = access_token.token;
            if (resp.headers['set-cookie']?.length > 0) {
                cookie = utils.generateCookieString(utils.mergeCookies(setCookie.parse(_.split(cookie, "; ")), setCookie.parse(resp.headers['set-cookie'])))
            }
            const userInfo = await this.addWhanotAccountDetails(userId, password, area, accessToken, refresh_token.token, cookie, timezone, deviceId, sessionId);
            return res.json({ success: true, data: { wnUsername: userInfo.username, email: userInfo.email, wnUserId: userInfo.wnUserId } })
        } catch (e) {
            console.log("sendWhatnotVerifyCode err: ", e.response?.data ?? e);
            if ((e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT' || e.code === 'ERR_BAD_RESPONSE' 
                || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 502 || e.response?.status === 503 || e.response?.status === 504 || e.response?.status === 500 
                || e.response?.status === 429 || e.response?.status === 407) && retryCount < 3) {
                await utils.releaseProxyRack(proxy);
                retryCount ++;
                continue;
            }
            return res.status(400).json({ success: false, message: e.response?.data?.msg ?? e.message });
        }
    }
}

exports.addWhanotAccountDetails = async (userId, password, area, accessToken, refreshToken, cookie, timezone, deviceId, sessionId) => {
    const proxy = await utils.getPremiumResidentialProxy(userId, area, MARKETS.whatnot)
    try {
        let url = 'https://api.whatnot.com/api/v2/refresh';
        let headers = {
            'host': 'api.whatnot.com',
            'x-system-version': process.env.WHATNOT_SYSTEM_VERSION,
            'x-client-timezone': timezone ?? 'America/New_York',
            'user-agent': process.env.WHATNOT_USER_AGENT,
            'x-whatnot-app-build': process.env.WHATNOT_APP_BUILD,
            'x-whatnot-app': 'whatnot-ios',
            'x-system-name': 'iOS',
            'x-whatnot-app-version': process.env.WHATNOT_APP_VERSION,
            'accept-language': 'en-US',
            'accept': '*/*',
            'content-type': 'application/json',
            'x-whatnot-app-session-id': sessionId,
            'accept-encoding': 'gzip, deflate, br',
            'authorization': 'Bearer ' + refreshToken,
            cookie
        }
        let resp = await axios.post(url, {}, { headers, proxy });
        const wnUserId = resp.data.user_id;
        refreshToken = resp.data.refresh_token.token;
        if (resp.headers['set-cookie']?.length > 0) {
            cookie = utils.generateCookieString(utils.mergeCookies(setCookie.parse(_.split(cookie, "; ")), setCookie.parse(resp.headers['set-cookie'])))
        }
        url = 'https://api.whatnot.com/graphql/?operationName=InitialMe'
        headers = {
            ...headers,
            'x-apollo-operation-name': 'InitialMe',
            'apollographql-client-name': 'com.whatnot-apollo-ios',
            'apollographql-client-version': process.env.WHATNOT_APOLLO_CLIENT_VERSION,
            'x-apollo-operation-type': 'query',
            'authorization': 'Bearer ' + accessToken,
            cookie
        }
        let params = {
            "operationName": "InitialMe",
            "query": "query InitialMe @attribution(owner: \"app-platform\") {\n  me {\n    __typename\n    ...UserDataFragment\n    ...SellerLiveReadinessStateFragment\n    id\n    createdAt\n    lastName\n    homeAddressIdV2\n    isEmployee\n    crashReportingSegments\n    canGoLiveGrantedAt\n    daysSinceCreate\n    vacationMode\n    identityVerified\n    needsToAcceptDirectMessagingAgreement\n    liveApplicationStatus\n    sellerApplicationBypassStatus\n    sellerApplicationBypassLaterSurveyAnswer\n    needsToVerifyPhoneNumber\n    needsToSetUsername\n    needsToSetGender\n    needsToSyncContacts\n    sellerVerificationCompletedSteps(native: true)\n    unreadNotificationsCount(lookbackCount: 100)\n    passesReactivationCriteria(referralOnly: null)\n    buyerTermsLegalEntity\n    enabledForRandomizedReferral\n    latestPurchaseSellerUsername\n    directMessagingDisabled\n    qualifiedBuyer\n    sellerComissionFeeRate\n    sellerProcessingFeeRate\n    followerCount\n    followingCount\n    offersCount\n    listingCounts {\n      __typename\n      status\n      totalCount\n    }\n    sellerShippingFee {\n      __typename\n      ...MoneyFragment\n    }\n    sellerProcessingFee {\n      __typename\n      ...MoneyFragment\n    }\n    paidPromotion {\n      __typename\n      title\n      description\n    }\n    pendingPayments(first: 1) {\n      __typename\n      totalCount\n    }\n    referrerUpcomingShowIfNotLive {\n      __typename\n      id\n    }\n    referredByUser {\n      __typename\n      id\n      enabledForRandomizedReferral\n    }\n    notificationSettings {\n      __typename\n      notifAllowLiveChatTagging\n      notifAllowBookmarkedLivestream\n      notifAllowFollowedSellerLivestream\n      notifAllowNewFollower\n      notifAllowEditorial\n      notifAllowBookmarkedYourShow\n    }\n    verificationSession {\n      __typename\n      id\n      lastError {\n        __typename\n        reason\n      }\n      status\n    }\n    sellerOnboardingInfo {\n      __typename\n      signupLink\n      defaultSignupLink\n      sessionTimestamp\n    }\n    inbox {\n      __typename\n      conversations(first: 20, after: null) {\n        __typename\n        pageInfo {\n          __typename\n          hasNextPage\n          endCursor\n        }\n        edges {\n          __typename\n          node {\n            __typename\n            id\n            unreadDirectMessagesCount\n          }\n        }\n      }\n    }\n    buyerTermsUpdate {\n      __typename\n      requiredAction\n      legalEntity\n      acceptancePrompt {\n        __typename\n        header\n        message\n      }\n      terms {\n        __typename\n        name\n        url\n        version\n        date\n      }\n    }\n    userIPGeo {\n      __typename\n      countryCode\n    }\n    sellerOnboardingState {\n      __typename\n      lastCompletedStep\n      milestoneOneCompletedAt\n      needsToStart\n      needsToComplete\n      milestoneOneConfig {\n        __typename\n        index\n        steps {\n          __typename\n          stepName\n          assetUrl\n          assetFormat\n          assetConstraint\n        }\n      }\n    }\n  }\n}\nfragment UserDataFragment on UserNode @attribution(owner: \"app-platform\") {\n  __typename\n  firstName\n  username\n  email\n  phoneNumber\n  phoneVerifiedAt\n  canGoLive\n  daysSinceCanGoLiveGranted\n  hasMarketplaceAccess\n  hasAccountHealthDashboard\n  onboardingCountryCode\n  needsToAcceptFirstLiveBuyerAgreement\n  soldCount\n  sellerCurrency\n  defaultShippingAddress {\n    __typename\n    ...Address\n  }\n  homeAddress {\n    __typename\n    ...Address\n  }\n  rewardBalance {\n    __typename\n    ...MoneyFragment\n  }\n  profileImage {\n    __typename\n    bucket\n    key\n    url\n  }\n  premierShopStatus {\n    __typename\n    ...PremierShopStatusFragment\n  }\n  purchases {\n    __typename\n    totalCount\n  }\n  hasFreeFTBShippingCredit\n}\nfragment Address on AddressNode @attribution(owner: \"app-platform\") {\n  __typename\n  id\n  fullName\n  line1\n  line2\n  city\n  state\n  postalCode\n  countryCode\n}\nfragment MoneyFragment on Money @attribution(owner: \"app-platform\") {\n  __typename\n  amount\n  currency\n}\nfragment PremierShopStatusFragment on PremierShopStatus @attribution(owner: \"app-platform\") {\n  __typename\n  isPremierShop\n}\nfragment SellerLiveReadinessStateFragment on UserNode @attribution(owner: \"seller-growth\") {\n  __typename\n  sellerLiveReadinessState {\n    __typename\n    overviewStatus\n    scheduleShowStatus\n    addProductsStatus\n    rehearsalModeStatus\n    bringInBuyersStatus\n    goLiveStatus\n    mostRecentlyScheduledShow {\n      __typename\n      uuid\n      scheduledAt\n    }\n    completedChecklistAt\n  }\n  applyToSellPreferences {\n    __typename\n    id\n    primaryLivestreamTag {\n      __typename\n      id\n    }\n    secondaryLivestreamTag {\n      __typename\n      id\n    }\n  }\n}",
            "variables": null
        }
        resp = await axios.post(url, params, { headers, proxy });
        if (resp.headers['set-cookie']?.length > 0) {
            cookie = utils.generateCookieString(utils.mergeCookies(setCookie.parse(_.split(cookie, "; ")), setCookie.parse(resp.headers['set-cookie'])))
        }
        const userInfo = resp.data.data?.me;
        if (!userInfo) {
            throw new Error(Strings.unknownError);
        }
        let sql = 'SELECT id, wnUserId FROM observers WHERE userId=?';
        const [observers] = await promisePool.query(sql, [userId]);
        let dailyLimit = 0;
        if (area === 'ca') {
            dailyLimit = 50;
            // Temporary code until the app is released
            const [users] = await promisePool.query('SELECT usedCount, totalCount FROM users WHERE id=?', [userId]);
            const { usedCount, totalCount } = users[0];
            if (usedCount >= totalCount) {
                pool.query('UPDATE users SET usedCount=0 WHERE id=?', [userId]);
            }
        }

        const cryptr = new Cryptr(process.env.WHATNOT_PWD_SECRET_KEY);
        const encryptedPwd = cryptr.encrypt(password);
        const observerSql = utils.getObserverQueryFromMarketId(observers[0]?.id, userId, observers[0]?.wnUserId, wnUserId, area, "wnUserId", "wnObservedAt");
        sql = 'INSERT INTO whatnot_accounts (userId, wnUserId, email, wnUsername, password, country, timezone, accessToken, tokenCreatedAt, refreshToken, deviceId, cookie, dailyLimit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?); ' + observerSql;
        await promisePool.query(sql, [userId, wnUserId, userInfo.email, userInfo.username, encryptedPwd, area, timezone ?? 'America/New_York', accessToken, Math.floor(Date.now() / 1000), refreshToken, deviceId, cookie, dailyLimit]);
        return { ...userInfo, wnUserId };
    } catch (e) {
        throw e;
    }
}

exports.saveWhatnotDetails = async (req, res) => {
    const validateRes = await utils.validateRequestBody(req.body, ['data', 'userId', 'timezone', 'area', 'username', 'password']);
    if (!validateRes.success) {
        return res.status(400).json(validateRes);
    }
    let { data, userId, timezone, area, username, password, cookies } = req.body;
    console.log("saveWhatnotDetails cookie: ", cookies);
    let sql = 'SELECT * FROM whatnot_accounts WHERE (userId=? AND country=?) OR (wnUsername=? AND country=?) OR (email=? AND country=?)'
    const [whatnotAccs] = await promisePool.query(sql, [userId, area, username, area, username, area]);
    if (whatnotAccs.length > 0) {
        return res.status(400).json({ success: false, message: `Your Whatnot account(${whatnotAccs[0].wnUsername}) is already linked to another user.` })
    }
    try {
        let { url, response, headers, requestBody } = data
        const { device_id: deviceId } = JSON.parse(requestBody);
        const sessionId = headers['x-whatnot-app-session-id']
        const { verification_token, user_id, access_token, refresh_token, msg } = JSON.parse(response);
        if (msg) {
            return res.status(400).json({ success: false, message: msg });
        }
        if (url === '/services/api/v2/login') {
            if (verification_token) {
                return res.status(400).json({ success: false, message: 'Verification token sent' })
            }
            cookies = utils.generateCookieString(setCookie.parse(Object.values(cookies).map(c => `${c.name}=${c.value}`)));
            console.log("saveWhatnotDetails generated cookie: ", cookies);
            const userInfo = await this.addWhanotAccountDetails(userId, password, area, access_token.token, refresh_token.token, cookies, timezone, deviceId, sessionId);
            return res.json({ success: true, data: { wnUsername: userInfo.username, email: userInfo.email, wnUserId: userInfo.wnUserId } })
        }
        if (url === '/services/api/v2/verify') {
            cookies = utils.generateCookieString(setCookie.parse(Object.values(cookies).map(c => `${c.name}=${c.value}`)));
            console.log("Verified cookies: ", cookies);
            const userInfo = await this.addWhanotAccountDetails(userId, password, area, access_token.token, refresh_token.token, cookies, timezone, deviceId, sessionId);
            return res.json({ success: true, data: { wnUsername: userInfo.username, email: userInfo.email, wnUserId: userInfo.wnUserId } })
        }
        return res.status(400).json({ success: false, message: Strings.unknownError });
    } catch (error) {
        console.error("saveWhatnotDetails err: ", error);
        return res.status(400).json({ success: false, message: error.message });
    }
}

exports.whatnotGetMyUserData_api = async (req, res) => {
    const validateRes = await utils.validateRequestBody(req.body, ['wnUserId', 'sessionId', 'viewId']);
    if (!validateRes.success) {
        return res.status(400).json(validateRes);
    }
    const { wnUserId, sessionId, viewId } = req.body;
    try {
        const me = await this.getMyUserData(wnUserId, sessionId, viewId);
        return res.json({ success: true, data: me });
    } catch (e) {
        return res.status(400).json({ success: false, message: e.message });
    }
}

exports.getMyUserData = async (wnUserId, sessionId = null, viewId = null) => {
    if (!sessionId) {
        sessionId = uuidv4();
    }
    if (!viewId) {
        viewId = `${uuidv4()}_forYou`;
    }
    const sql = 'SELECT * FROM whatnot_accounts WHERE wnUserId=?'
    const [accounts] = await promisePool.query(sql, [wnUserId]);
    if (accounts.length === 0) {
        throw new Error(Strings.wnAccountNotFound);
    }
    let { accessToken, tokenCreatedAt, cookie, timezone, isExpired } = accounts[0];
    if (isExpired) {
        throw new Error(Strings.wnAccountExpired);
    }
    if (((tokenCreatedAt + 300) * 1000) <= Date.now()) {
        // Refresh token
        try {
            const newToken = await this.refreshToken(wnUserId, sessionId)
            accessToken = newToken.accessToken;
            cookie = newToken.cookie;
        } catch (e) {
            throw e;
        }
    }
    const url = 'https://api.whatnot.com/graphql/?operationName=MyUserData';
    const headers = {
        'x-system-version': process.env.WHATNOT_SYSTEM_VERSION,
        'x-client-timezone': timezone ?? 'America/New_York',
        'user-agent': process.env.WHATNOT_USER_AGENT,
        'x-whatnot-app-build': process.env.WHATNOT_APP_BUILD,
        'x-apollo-operation-name': 'MyUserData',
        'x-whatnot-app': 'whatnot-ios',
        'apollographql-client-name': 'com.whatnot-apollo-ios',
        'x-whatnot-usgmt': process.env.WHATNOT_USGMT,
        'apollographql-client-version': process.env.WHATNOT_APOLLO_CLIENT_VERSION,
        'x-system-name': 'iOS',
        'x-whatnot-app-version': process.env.WHATNOT_APP_VERSION,
        'authorization': 'Bearer ' + accessToken,
        'accept-language': 'en-US',
        'x-whatnot-view-id': viewId,
        'content-type': 'application/json',
        'x-whatnot-app-session-id': sessionId,
        'accept': '*/*',
        'x-apollo-operation-type': 'query',
        'accept-encoding': 'gzip, deflate, br',
        'cookie': cookie
    }
    const params = {
        "operationName": "MyUserData",
        "query": "query MyUserData @attribution(owner: \"app-platform\") {\n  me {\n    __typename\n    ...UserDataFragment\n  }\n}\nfragment UserDataFragment on UserNode @attribution(owner: \"app-platform\") {\n  __typename\n  firstName\n  username\n  email\n  phoneNumber\n  phoneVerifiedAt\n  canGoLive\n  daysSinceCanGoLiveGranted\n  hasMarketplaceAccess\n  hasAccountHealthDashboard\n  onboardingCountryCode\n  needsToAcceptFirstLiveBuyerAgreement\n  soldCount\n  sellerCurrency\n  defaultShippingAddress {\n    __typename\n    ...Address\n  }\n  homeAddress {\n    __typename\n    ...Address\n  }\n  rewardBalance {\n    __typename\n    ...MoneyFragment\n  }\n  profileImage {\n    __typename\n    bucket\n    key\n    url\n  }\n  premierShopStatus {\n    __typename\n    ...PremierShopStatusFragment\n  }\n  purchases {\n    __typename\n    totalCount\n  }\n  hasFreeFTBShippingCredit\n}\nfragment Address on AddressNode @attribution(owner: \"app-platform\") {\n  __typename\n  id\n  fullName\n  line1\n  line2\n  city\n  state\n  postalCode\n  countryCode\n}\nfragment MoneyFragment on Money @attribution(owner: \"app-platform\") {\n  __typename\n  amount\n  currency\n}\nfragment PremierShopStatusFragment on PremierShopStatus @attribution(owner: \"app-platform\") {\n  __typename\n  isPremierShop\n}",
        "variables": null
    }
    let retryCount = 0;
    let httpsAgent = await utils.getHttpsProxyAgent(wnUserId, MARKETS.whatnot);
    while(true) {
        try {
            const resp = await axios.post(url, params, { headers, httpsAgent });
            const { data, errors } = resp.data;
            if (errors?.length > 0) {
                throw new Error(errors[0].message);
            }
            return data?.me;
        } catch (e) {
            if ((e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT' || e.code === 'ERR_BAD_RESPONSE' 
                || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 502 || e.response?.status === 503 || e.response?.status === 504 || e.response?.status === 500 
                || e.response?.status === 429 || e.response?.status === 407) && retryCount < 3) {
                if (retryCount % 2 === 1) {
                    // Need to try again with another proxy
                    httpsAgent = await utils.updateProxy(wnUserId, MARKETS.whatnot);
                } else {
                    await utils.waitInMilliSec(2000);
                }
                retryCount ++;
                continue;
            } else if ((e.response?.status === 401 || e.response?.data?.msg=='Invalid token' ) && retryCount < 3) {
                try {
                    const newToken = await this.refreshToken(wnUserId, sessionId)
                    accessToken = newToken.accessToken;
                    cookie = newToken.cookie;
                    headers['authorization'] = 'Bearer ' + accessToken;
                    headers['cookie'] = cookie;
                } catch (e) {
                    throw e;
                }
                retryCount ++;
                continue;
            }
            console.log("listingComposer err: ", e.response?.data ?? e);
            throw new Error(e.response?.data?.msg ?? e.message);
        }
    }
}

exports.getWhatnotProductAttributes = async (wnUserId, categoryId, sessionId, viewId) => {
    let sql = 'SELECT * FROM whatnot_accounts WHERE wnUserId=?'
    const [accounts] = await promisePool.query(sql, [wnUserId]);
    if (accounts.length === 0) {
        throw new Error(Strings.wnAccountNotFound);
    }
    let { accessToken, tokenCreatedAt, cookie, timezone, isExpired } = accounts[0];
    if (isExpired) {
        throw new Error(Strings.wnAccountExpired);
    }

    if ((tokenCreatedAt * 1000 + 300 * 1000) <= Date.now()) {
        // Refresh token
        try {
            const newToken = await this.refreshToken(wnUserId, sessionId)
            accessToken = newToken.accessToken;
            cookie = newToken.cookie;
        } catch (e) {
            throw e;
        }
    }
    
    const url = 'https://api.whatnot.com/graphql/?operationName=getProductAttributes'
    const headers = {
        'x-system-version': process.env.WHATNOT_SYSTEM_VERSION,
        'x-client-timezone': timezone ?? 'America/New_York',
        'user-agent': process.env.WHATNOT_USER_AGENT,
        'x-whatnot-app-build': process.env.WHATNOT_APP_BUILD,
        'x-apollo-operation-name': 'getProductAttributes',
        'x-whatnot-app': 'whatnot-ios',
        'apollographql-client-name': 'com.whatnot-apollo-ios',
        'x-whatnot-usgmt': process.env.WHATNOT_USGMT,
        'apollographql-client-version': process.env.WHATNOT_APOLLO_CLIENT_VERSION,
        'x-system-name': 'iOS',
        'x-whatnot-app-version': process.env.WHATNOT_APP_VERSION,
        'authorization': 'Bearer ' + accessToken,
        'accept-language': 'en-US',
        'x-whatnot-view-id': viewId,
        'content-type': 'application/json',
        'x-whatnot-app-session-id': sessionId,
        'accept': '*/*',
        'x-apollo-operation-type': 'query',
        'accept-encoding': 'gzip, deflate, br',
        'cookie': cookie
    }
    const params = {
        "operationName": "getProductAttributes",
        "query": "query getProductAttributes($categoryId: ID!) @attribution(owner: \"selling\") {\n  getProductAttributes(categoryId: $categoryId) {\n    __typename\n    ...AttributeFragment\n  }\n}\nfragment AttributeFragment on ProductAttributeNode @attribution(owner: \"app-platform\") {\n  __typename\n  id\n  key\n  label\n  valueType\n  isRequired\n  displayRules\n  validationRules\n}",
        "variables": {
            "categoryId": categoryId
        }
    }
    let retryCount = 0;
    let httpsAgent = await utils.getHttpsProxyAgent(wnUserId, MARKETS.whatnot);
    while(true) {
        try {
            const resp = await axios.post(url, params, { headers, httpsAgent })
            const { data, errors } = resp.data;
            if (errors?.length > 0) {
                throw new Error(errors[0].message);
            }
            return data.getProductAttributes;
        } catch (e) {
            if ((e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT' || e.code === 'ERR_BAD_RESPONSE' 
                || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 502 || e.response?.status === 503 || e.response?.status === 504 || e.response?.status === 500 
                || e.response?.status === 429 || e.response?.status === 407) && retryCount < 3) {
                if (retryCount % 2 === 1) {
                    // Need to try again with another proxy
                    httpsAgent = await utils.updateProxy(wnUserId, MARKETS.whatnot);
                } else {
                    await utils.waitInMilliSec(2000);
                }
                retryCount ++;
                continue;
            } else if ((e.response?.status === 401 || e.response?.data?.msg=='Invalid token' ) && retryCount < 3) {
                try {
                    const newToken = await this.refreshToken(wnUserId, sessionId)
                    accessToken = newToken.accessToken;
                    cookie = newToken.cookie;
                    headers['authorization'] = 'Bearer ' + accessToken;
                    headers['cookie'] = cookie;
                } catch (e) {
                    throw e;
                }
                retryCount ++;
                continue;
            }
            throw new Error(e.response?.data?.msg ?? e.message);
        }
    }
}

exports.getWhatnotProductAttributes_api = async (req, res) => {
    const validateRes = await utils.validateRequestBody(req.query, ['wnUserId', 'sessionId', 'viewId', 'categoryId'])
    if (!validateRes.success) {
        return res.status(400).json(validateRes);
    }
    const { wnUserId, sessionId, viewId, categoryId } = req.query;
    try {
        const attributes = await this.getWhatnotProductAttributes(wnUserId, categoryId, sessionId, viewId);
        return res.json({ success: true, data: attributes });
    } catch (e) {
        return res.status(400).json({ success: false, message: e.message });
    }
}

exports.getWhatnotShippingProfile = async (wnUserId, sessionId, viewId, categoryId) => {
    let sql = 'SELECT * FROM whatnot_accounts WHERE wnUserId=?'
    const [accounts] = await promisePool.query(sql, [wnUserId]);
    if (accounts.length === 0) {
        throw new Error(Strings.wnAccountNotFound);
    }
    let { accessToken, tokenCreatedAt, cookie, timezone, isExpired } = accounts[0];
    if (isExpired) {
        throw new Error(Strings.wnAccountExpired);
    }
    if ((tokenCreatedAt * 1000 + 300 * 1000) <= Date.now()) {
        // Refresh token
        try {
            const newToken = await this.refreshToken(wnUserId, sessionId)
            accessToken = newToken.accessToken;
            cookie = newToken.cookie;
        } catch (e) {
            throw e;
        }
    }
    const url = 'https://api.whatnot.com/graphql/?operationName=ShippingProfiles'
    const headers = {
        'x-system-version': process.env.WHATNOT_SYSTEM_VERSION,
        'x-client-timezone': timezone ?? 'America/New_York',
        'user-agent': process.env.WHATNOT_USER_AGENT,
        'x-whatnot-app-build': process.env.WHATNOT_APP_BUILD,
        'x-apollo-operation-name': 'ShippingProfiles',
        'x-whatnot-app': 'whatnot-ios',
        'apollographql-client-name': 'com.whatnot-apollo-ios',
        'x-whatnot-usgmt': process.env.WHATNOT_USGMT,
        'apollographql-client-version': process.env.WHATNOT_APOLLO_CLIENT_VERSION,
        'x-system-name': 'iOS',
        'x-whatnot-app-version': process.env.WHATNOT_APP_VERSION,
        'authorization': 'Bearer ' + accessToken,
        'accept-language': 'en-US',
        'x-whatnot-view-id': viewId,
        'content-type': 'application/json',
        'x-whatnot-app-session-id': sessionId,
        'accept': '*/*',
        'x-apollo-operation-type': 'query',
        'accept-encoding': 'gzip, deflate, br',
        'cookie': cookie
    }
    const params = {
        "operationName": "ShippingProfiles",
        "query": "query ShippingProfiles($categoryId: ID) @attribution(owner: \"selling\") {\n  shippingProfiles(categoryId: $categoryId) {\n    __typename\n    ...DetailedShippingProfileFragment\n  }\n}\nfragment DetailedShippingProfileFragment on ShippingProfileNode @attribution(owner: \"selling\") {\n  __typename\n  id\n  name\n  weightAmount\n  weightScale\n  weightName\n  length\n  width\n  height\n  dimensionScale\n  bundleConfiguration {\n    __typename\n    maxBundleSize\n    boxDimensions {\n      __typename\n      length\n      width\n      height\n      scale\n    }\n    flatRateBoxId\n  }\n  incrementalWeight {\n    __typename\n    amount\n    scale\n  }\n}",
        "variables": {
            "categoryId": categoryId
        }
    }
    let retryCount = 0;
    let httpsAgent = await utils.getHttpsProxyAgent(wnUserId, MARKETS.whatnot);
    while(true) {
        try {
            const resp = await axios.post(url, params, { headers, httpsAgent });
            const { data, errors } = resp.data;
            if (errors?.length > 0) {
                throw new Error(errors[0].message);
                
            }
            return data?.shippingProfiles;
        } catch (e) {
            if ((e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT' || e.code === 'ERR_BAD_RESPONSE' 
                || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 502 || e.response?.status === 503 || e.response?.status === 504 || e.response?.status === 500 
                || e.response?.status === 429 || e.response?.status === 407) && retryCount < 3) {
                if (retryCount % 2 === 1) {
                    // Need to try again with another proxy
                    httpsAgent = await utils.updateProxy(wnUserId, MARKETS.whatnot);
                } else {
                    await utils.waitInMilliSec(2000);
                }
                retryCount ++;
                continue;
            } else if ((e.response?.status === 401 || e.response?.data?.msg=='Invalid token' ) && retryCount < 3) {
                try {
                    const newToken = await this.refreshToken(wnUserId, sessionId)
                    accessToken = newToken.accessToken;
                    cookie = newToken.cookie;
                    headers['authorization'] = 'Bearer ' + accessToken;
                    headers['cookie'] = cookie;
                } catch (e) {
                    throw e;
                }
                retryCount ++;
                continue;
            }
            throw new Error(e.response?.data?.msg ?? e.message);
        }
        
    }
}

exports.getWhatnotShippingProfiles_api = async (req, res) => {
    const validateRes = await utils.validateRequestBody(req.query, ['wnUserId', 'sessionId', 'viewId'])
    if (!validateRes.success) {
        return res.status(400).json(validateRes);
    }
    const { wnUserId, sessionId, viewId, categoryId } = req.query;
    try {
        const profiles = await this.getWhatnotShippingProfile(wnUserId, sessionId, viewId, categoryId);
        return res.json({ success: true, data: profiles });
    } catch (e) {
        return res.status(400).json({ success: false, message: e.message });
    }
}

exports.getRegionalShippingMetadata = async (req, res) => {
    const validateRes = await utils.validateRequestBody(req.query, ['wnUserId', 'sessionId', 'viewId']);
    if (!validateRes.success) {
        return res.status(400).json(validateRes)
    }
    const { wnUserId, sessionId, viewId } = req.query;
    let sql = 'SELECT * FROM whatnot_accounts WHERE wnUserId=?'
    const [accounts] = await promisePool.query(sql, [wnUserId]);
    if (accounts.length === 0) {
        return res.status(400).json({ success: false, message: Strings.wnAccountNotFound })
    }
    let { accessToken, tokenCreatedAt, cookie, timezone, isExpired } = accounts[0];
    if (isExpired) {
        return res.status(400).json({ success: false, message: Strings.wnAccountExpired })
    }
    if ((tokenCreatedAt * 1000 + 300 * 1000) <= Date.now()) {
        // Refresh token
        try {
            const newToken = await this.refreshToken(wnUserId, sessionId)
            accessToken = newToken.accessToken;
            cookie = newToken.cookie;
        } catch (e) {
            return res.status(400).json({ success: false, message: e.message });
        }
    }
    const url = 'https://api.whatnot.com/graphql/?operationName=GetRegionalShippingMetadata';
    const headers = {
        'x-system-version': process.env.WHATNOT_SYSTEM_VERSION,
        'x-client-timezone': timezone ?? 'America/New_York',
        'user-agent': process.env.WHATNOT_USER_AGENT,
        'x-whatnot-app-build': process.env.WHATNOT_APP_BUILD,
        'x-apollo-operation-name': 'GetRegionalShippingMetadata',
        'x-whatnot-app': 'whatnot-ios',
        'apollographql-client-name': 'com.whatnot-apollo-ios',
        'x-whatnot-usgmt': process.env.WHATNOT_USGMT,
        'apollographql-client-version': process.env.WHATNOT_APOLLO_CLIENT_VERSION,
        'x-system-name': 'iOS',
        'x-whatnot-app-version': process.env.WHATNOT_APP_VERSION,
        'authorization': 'Bearer ' + accessToken,
        'accept-language': 'en-US',
        'x-whatnot-view-id': viewId,
        'content-type': 'application/json',
        'x-whatnot-app-session-id': sessionId,
        'accept': '*/*',
        'x-apollo-operation-type': 'query',
        'accept-encoding': 'gzip, deflate, br',
        'cookie': cookie
    }
    const params = {
        "operationName": "GetRegionalShippingMetadata",
        "query": "query GetRegionalShippingMetadata @attribution(owner: \"selling\") {\n  getRegionalShippingMetadata {\n    __typename\n    flatRateBoxes {\n      __typename\n      id\n      displayName\n      dimensions {\n        __typename\n        length\n        width\n        height\n        scale\n      }\n    }\n    maxBundleSizeWeight {\n      __typename\n      amount\n      scale\n    }\n    defaultBoxDimensions {\n      __typename\n      length\n      width\n      height\n      scale\n    }\n  }\n}",
        "variables": null
    }

    let retryCount = 0;
    let httpsAgent = await utils.getHttpsProxyAgent(wnUserId, MARKETS.whatnot);
    while(true) {
        try {
            const resp = await axios.post(url, params, { headers, httpsAgent });
            const { data, errors } = resp.data;
            if (errors?.length > 0) {
                return res.status(400).json({ success: false, message: errors[0].message });
            }
            return res.json({ success: true, data: data?.getRegionalShippingMetadata });
        } catch (e) {
            if ((e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT' || e.code === 'ERR_BAD_RESPONSE' 
                || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 502 || e.response?.status === 503 || e.response?.status === 504 || e.response?.status === 500 
                || e.response?.status === 429 || e.response?.status === 407) && retryCount < 3) {
                if (retryCount % 2 === 1) {
                    // Need to try again with another proxy
                    httpsAgent = await utils.updateProxy(wnUserId, MARKETS.whatnot);
                } else {
                    await utils.waitInMilliSec(2000);
                }
                retryCount ++;
                continue;
            } else if ((e.response?.status === 401 || e.response?.data?.msg=='Invalid token' ) && retryCount < 3) {
                try {
                    const newToken = await this.refreshToken(wnUserId, sessionId)
                    accessToken = newToken.accessToken;
                    cookie = newToken.cookie;
                    headers['authorization'] = 'Bearer ' + accessToken;
                    headers['cookie'] = cookie;
                } catch (e) {
                    return res.status(400).json({ success: false, message: e.message });
                }
                retryCount ++;
                continue;
            }
            return res.status(400).json({ success: false, message: e.response?.data?.msg ?? e.message });
        }
    }
}

exports.getWhatnotLiveStreamsForSelection = async (req, res) => {
    const validateRes = await utils.validateRequestBody(req.query, ['wnUserId', 'sessionId', 'viewId']);
    if (!validateRes.success) {
        return res.status(400).json(validateRes);
    }
    const { wnUserId, sessionId, viewId } = req.query;
    let sql = 'SELECT * FROM whatnot_accounts WHERE wnUserId=?'
    const [accounts] = await promisePool.query(sql, [wnUserId]);
    if (accounts.length === 0) {
        return res.status(400).json({ success: false, message: Strings.wnAccountNotFound })
    }
    let { accessToken, tokenCreatedAt, cookie, timezone, isExpired } = accounts[0];
    if (isExpired) {
        return res.status(400).json({ success: false, message: Strings.wnAccountExpired })
    }
    if ((tokenCreatedAt * 1000 + 300 * 1000) <= Date.now()) {
        // Refresh token
        try {
            const newToken = await this.refreshToken(wnUserId, sessionId)
            accessToken = newToken.accessToken;
            cookie = newToken.cookie;
        } catch (e) {
            return res.status(400).json({ success: false, message: e.message });
        }
    }
    const url = 'https://api.whatnot.com/graphql/?operationName=MyLivestreamsForSelection';
    const headers = {
        'x-system-version': process.env.WHATNOT_SYSTEM_VERSION,
        'x-client-timezone': timezone ?? 'America/New_York',
        'user-agent': process.env.WHATNOT_USER_AGENT,
        'x-whatnot-app-build': process.env.WHATNOT_APP_BUILD,
        'x-apollo-operation-name': 'MyLivestreamsForSelection',
        'x-whatnot-app': 'whatnot-ios',
        'apollographql-client-name': 'com.whatnot-apollo-ios',
        'x-whatnot-usgmt': process.env.WHATNOT_USGMT,
        'apollographql-client-version': process.env.WHATNOT_APOLLO_CLIENT_VERSION,
        'x-system-name': 'iOS',
        'x-whatnot-app-version': process.env.WHATNOT_APP_VERSION,
        'authorization': 'Bearer ' + accessToken,
        'accept-language': 'en-US',
        'x-whatnot-view-id': viewId,
        'content-type': 'application/json',
        'x-whatnot-app-session-id': sessionId,
        'accept': '*/*',
        'x-apollo-operation-type': 'query',
        'accept-encoding': 'gzip, deflate, br',
        'cookie': cookie
    }
    const params = {
        "operationName": "MyLivestreamsForSelection",
        "query": "query MyLivestreamsForSelection @attribution(owner: \"selling\") {\n  myLiveStreams(status: [CREATED, PLAYING]) {\n    __typename\n    id\n    title\n    startTime\n    showCategories {\n      __typename\n      name\n    }\n    primaryShowFormatTag {\n      __typename\n      name\n    }\n  }\n}",
        "variables": null
    }
    let retryCount = 0;
    let httpsAgent = await utils.getHttpsProxyAgent(wnUserId, MARKETS.whatnot);
    while(true) {
        try {
            const resp = await axios.post(url, params, { headers, httpsAgent });
            const { data, errors } = resp.data;
            if (errors?.length > 0) {
                return res.status(400).json({ success: false, message: errors[0].message });
            }
            return res.json({ success: true, data: data?.myLiveStreams });
        } catch (e) {
            if ((e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT' || e.code === 'ERR_BAD_RESPONSE' 
                || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 502 || e.response?.status === 503 || e.response?.status === 504 || e.response?.status === 500 
                || e.response?.status === 429 || e.response?.status === 407) && retryCount < 3) {
                if (retryCount % 2 === 1) {
                    // Need to try again with another proxy
                    httpsAgent = await utils.updateProxy(wnUserId, MARKETS.whatnot);
                } else {
                    await utils.waitInMilliSec(2000);
                }
                retryCount ++;
                continue;
            } else if ((e.response?.status === 401 || e.response?.data?.msg=='Invalid token' ) && retryCount < 3) {
                try {
                    const newToken = await this.refreshToken(wnUserId, sessionId)
                    accessToken = newToken.accessToken;
                    cookie = newToken.cookie;
                    headers['authorization'] = 'Bearer ' + accessToken;
                    headers['cookie'] = cookie;
                } catch (e) {
                    return res.status(400).json({ success: false, message: e.message });
                }
                retryCount ++;
                continue;
            }
            return res.status(400).json({ success: false, message: e.response?.data?.msg ?? e.message });
        }
    }
}

exports.createWhatnotShippingProfile = async (req, res) => {
    const validateRes = await utils.validateRequestBody(req.body, ['wnUserId', 'sessionId', 'viewId', 'variables']);
    if (!validateRes.success) {
        return res.status(400).json(validateRes);
    }
    const { wnUserId, sessionId, viewId, variables } = req.body;
    let sql = 'SELECT * FROM whatnot_accounts WHERE wnUserId=?'
    const [accounts] = await promisePool.query(sql, [wnUserId]);
    if (accounts.length === 0) {
        return res.status(400).json({ success: false, message: Strings.wnAccountNotFound })
    }
    let { accessToken, tokenCreatedAt, cookie, timezone, isExpired } = accounts[0];
    if (isExpired) {
        return res.status(400).json({ success: false, message: Strings.wnAccountExpired })
    }
    if ((tokenCreatedAt * 1000 + 300 * 1000) <= Date.now()) {
        // Refresh token
        try {
            const newToken = await this.refreshToken(wnUserId, sessionId)
            accessToken = newToken.accessToken;
            cookie = newToken.cookie;
        } catch (e) {
            return res.status(400).json({ success: false, message: e.message });
        }
    }

    const url = "https://api.whatnot.com/graphql/?operationName=CreateShippingProfileV2";
    const headers = {
        'x-system-version': process.env.WHATNOT_SYSTEM_VERSION,
        'x-client-timezone': timezone ?? 'America/New_York',
        'user-agent': process.env.WHATNOT_USER_AGENT,
        'x-whatnot-app-build': process.env.WHATNOT_APP_BUILD,
        'x-apollo-operation-name': 'CreateShippingProfileV2',
        'x-whatnot-app': 'whatnot-ios',
        'apollographql-client-name': 'com.whatnot-apollo-ios',
        'x-whatnot-usgmt': process.env.WHATNOT_USGMT,
        'apollographql-client-version': process.env.WHATNOT_APOLLO_CLIENT_VERSION,
        'x-system-name': 'iOS',
        'x-whatnot-app-version': process.env.WHATNOT_APP_VERSION,
        'authorization': 'Bearer ' + accessToken,
        'accept-language': 'en-US',
        'x-whatnot-view-id': viewId,
        'content-type': 'application/json',
        'x-whatnot-app-session-id': sessionId,
        'accept': '*/*',
        'x-apollo-operation-type': 'mutation',
        'accept-encoding': 'gzip, deflate, br',
        'cookie': cookie
    }
    const params = {
        "operationName": "CreateShippingProfileV2",
        "query": "mutation CreateShippingProfileV2($name: String!, $weight: WeightInput!, $dimensions: DimensionInput, $incrementalWeight: WeightInput, $bundleConfiguration: BundleConfigurationInput, $activeOnProfile: Boolean) @attribution(owner: \"selling\") {\n  createShippingProfileV2(name: $name, weight: $weight, dimensions: $dimensions, incrementalWeight: $incrementalWeight, bundleConfiguration: $bundleConfiguration, activeOnProfile: $activeOnProfile) {\n    __typename\n    ...ShippingProfileResultFragment\n  }\n}\nfragment ShippingProfileResultFragment on ShippingProfileResult @attribution(owner: \"selling\") {\n  __typename\n  shippingProfile {\n    __typename\n    ...DetailedShippingProfileFragment\n  }\n  error\n}\nfragment DetailedShippingProfileFragment on ShippingProfileNode @attribution(owner: \"selling\") {\n  __typename\n  id\n  name\n  weightAmount\n  weightScale\n  weightName\n  length\n  width\n  height\n  dimensionScale\n  bundleConfiguration {\n    __typename\n    maxBundleSize\n    boxDimensions {\n      __typename\n      length\n      width\n      height\n      scale\n    }\n    flatRateBoxId\n  }\n  incrementalWeight {\n    __typename\n    amount\n    scale\n  }\n}",
        "variables": variables
    }
    let retryCount = 0;
    let httpsAgent = await utils.getHttpsProxyAgent(wnUserId, MARKETS.whatnot);
    while(true) {
        try {
            const resp = await axios.post(url, params, { headers, httpsAgent });
            const { data, errors } = resp.data;
            if (errors?.length > 0) {
                return res.status(400).json({ success: false, message: errors[0].message });
            }
            return res.json({ success: true, data: data?.createShippingProfileV2 });
        } catch (e) {
            if ((e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT' || e.code === 'ERR_BAD_RESPONSE' 
                || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 502 || e.response?.status === 503 || e.response?.status === 504 || e.response?.status === 500 
                || e.response?.status === 429 || e.response?.status === 407) && retryCount < 3) {
                if (retryCount % 2 === 1) {
                    // Need to try again with another proxy
                    httpsAgent = await utils.updateProxy(wnUserId, MARKETS.whatnot);
                } else {
                    await utils.waitInMilliSec(2000);
                }
                retryCount ++;
                continue;
            } else if ((e.response?.status === 401 || e.response?.data?.msg=='Invalid token' ) && retryCount < 3) {
                try {
                    const newToken = await this.refreshToken(wnUserId, sessionId)
                    accessToken = newToken.accessToken;
                    cookie = newToken.cookie;
                    headers['authorization'] = 'Bearer ' + accessToken;
                    headers['cookie'] = cookie;
                } catch (e) {
                    return res.status(400).json({ success: false, message: e.message });
                }
                retryCount ++;
                continue;
            }
            return res.status(400).json({ success: false, message: e.response?.data?.msg ?? e.message });
        }
    }
}

exports.publishOnWhatnot_api = async (req, res) => {
    const validateRes = await utils.validateRequestBody(req.body, ['wnUserId', 'userId', 'assets', 'inventoryId', 'area', 'variables', 'sessionId', 'viewId']);
    if (!validateRes.success) {
        return res.status(400).json(validateRes);
    }
    const { inventoryId, area, publishType } = req.body;
    if (!publishType){
        publishType = PUBLISHING_TYPE.add;
    } 
    const listingMarket = `${MARKETS.whatnot}_${area}`;
    try {
        await this.publishOnWhatnot(req.body);
        if (publishType === PUBLISHING_TYPE.add){
            utils.updatePublishLog(inventoryId, listingMarket, null);
        }
        return res.json({ success: true, data: Strings.publishSuccess });
    } catch (e) {
        if (publishType === PUBLISHING_TYPE.add){
            utils.updatePublishLog(inventoryId, null, { reason: e.message, market: listingMarket })
        }
        return res.status(400).json({ success: false, message: e.message });
    }
}

exports.publishOnWhatnot = async (params) => {
    const { userId, wnUserId, variables, assets, inventoryId, area, publishType, sessionId, viewId } = params;
    let imgAssets = _.filter(assets, asset => {
        const fileExt = _.last(_.split(asset, '.'));
        return IMAGE_EXTENSIONS.includes(_.toLower(fileExt));
    })
    imgAssets = _.take(imgAssets, UPLOAD_ASSETS_LIMIT.WHATNOT.IMAGE);
    let videoAssets = _.filter(assets, asset => {
        const fileExt = _.last(_.split(asset, '.'));
        return VIDEO_EXTENSIONS.includes(_.toLower(fileExt));
    })
    videoAssets = _.take(videoAssets, UPLOAD_ASSETS_LIMIT.WHATNOT.VIDEO);

    const listingMarket = `${MARKETS.whatnot}_${area}`
    const isAvailableToPublish = await utils.isAvailableToCrosslist(userId, inventoryId);
    if (!isAvailableToPublish) {
        throw new Error(Strings.outOfCredits);
    }
    variables.description = utils.removeInvisibleSpace(variables.description).trim();
    let retryCount = 0;
    let imageIds = [], videoIds = [];
    let httpsAgent = await utils.getHttpsProxyAgent(wnUserId, MARKETS.whatnot);
    let sql = 'SELECT wnUsername, accessToken, tokenCreatedAt, cookie, timezone, isExpired FROM whatnot_accounts WHERE wnUserId=?; ' + 
              'SELECT listedMarkets, incompleteMarkets FROM inventory WHERE id=?; SELECT listedId FROM whatnot_inventory WHERE inventoryId=? AND area=?';
    const [results] = await promisePool.query(sql, [wnUserId, inventoryId, inventoryId, area]);
    if (results[0]?.length === 0) {
        throw new Error(Strings.wnAccountNotFound);
    }
    if (results[1].length === 0) {
        throw new Error(Strings.inventoryDataNotFound);
    }
    const { listedMarkets: strListed } = results[1][0];
    let listedId = results[2]?.[0]?.listedId;
    if (publishType !== PUBLISHING_TYPE.edit) {
        let arrListed = strListed ? JSON.parse(strListed) : [];
        if (arrListed.includes(listingMarket) && !!listedId) {
            let arrIncompleteMarkets = results[1][0].incompleteMarkets ? JSON.parse(results[1][0].incompleteMarkets) : [];
            arrIncompleteMarkets = arrIncompleteMarkets.filter(value => value !== listingMarket);
            sql = 'UPDATE inventory SET status=?, incompleteMarkets=? WHERE id=?'
            pool.query(sql, [LISTING_STATUS.active, JSON.stringify(arrIncompleteMarkets), inventoryId]);
            return { id: listedId };
        }
    }
    let { wnUsername, accessToken, tokenCreatedAt, cookie, timezone, isExpired } = results[0][0];
    if (isExpired) {
        throw new Error(Strings.wnAccountExpired);
    }
    if ((tokenCreatedAt * 1000 + 300 * 1000) <= Date.now()) {
        // Refresh token
        try {
            const newToken = await this.refreshToken(wnUserId, sessionId)
            accessToken = newToken.accessToken;
            cookie = newToken.cookie;
        } catch (e) {
            throw e;
        }
    }
    const inventoryAssetDir = 'public/assets/inventory/' + inventoryId;
    if (!(await fs.exists(inventoryAssetDir))) {
        throw new Error(Strings.errMediaNotFound)
    }
    const marketplaceSessionId = uuidv4()
    while(true) {
        try {
            if (imageIds.length === 0 && imgAssets.length > 0) {
                imageIds = await this.uploadImagesOnWhatnot(wnUserId, inventoryAssetDir, imgAssets, sessionId, viewId);
            }
            if (videoIds.length === 0 && videoAssets.length > 0) {
                videoIds = await this.uploadVideoOnWhatnot(wnUserId, inventoryAssetDir, videoAssets[0], sessionId, viewId);
            }
            let url = "https://api.whatnot.com/graphql/?operationName=CreateListing";
            if (publishType === PUBLISHING_TYPE.edit) {
                url = "https://api.whatnot.com/graphql/?operationName=UpdateListing";
            }
            const headers = {
                'x-whatnot-marketplace-session-id': marketplaceSessionId,
                'x-system-version': process.env.WHATNOT_SYSTEM_VERSION,
                'x-client-timezone': timezone ?? 'America/New_York',
                'user-agent': process.env.WHATNOT_USER_AGENT,
                'x-whatnot-app-build': process.env.WHATNOT_APP_BUILD,
                'x-apollo-operation-name': publishType !== PUBLISHING_TYPE.edit ? 'CreateListing' : 'UpdateListing',
                'x-whatnot-app': 'whatnot-ios',
                'apollographql-client-name': 'com.whatnot-apollo-ios',
                'x-whatnot-usgmt': process.env.WHATNOT_USGMT,
                'apollographql-client-version': process.env.WHATNOT_APOLLO_CLIENT_VERSION,
                'x-system-name': 'iOS',
                'x-whatnot-app-version': process.env.WHATNOT_APP_VERSION,
                'authorization': 'Bearer ' + accessToken,
                'accept-language': 'en-US',
                'x-whatnot-view-id': viewId,
                'content-type': 'application/json',
                'x-whatnot-app-session-id': sessionId,
                'accept': '*/*',
                'x-apollo-operation-type': 'mutation',
                'accept-encoding': 'gzip, deflate, br',
                'cookie': cookie
            }

            // Convert all values in product attributes to strings
            const stringfiedProductAttribute = variables.productAttributeValues?.map(obj => {
                return Object.fromEntries(
                    Object.entries(obj).map(([key, value]) => [key, String(value)])
                );
            });
            variables.productAttributeValues = stringfiedProductAttribute;
            
            let params;
            if (publishType === PUBLISHING_TYPE.edit) {
                let updatedVariable = {...variables};
                delete updatedVariable.isQuickAdd;
                delete updatedVariable.listIndividually;
                delete updatedVariable.uuid;
                params = {
                    "operationName": 'UpdateListing',
                    "query": "mutation UpdateListing($input: ListingInput) @attribution(owner: \"selling\") {\n  updateListing2(input: $input) {\n    __typename\n    listingNode {\n      __typename\n      ...InventoryListingTileFragment\n    }\n    error\n  }\n}\nfragment InventoryListingTileFragment on ListingNode @attribution(owner: \"selling\") {\n  __typename\n  ...ListingTileFragment\n  ...ListingInventoryActions\n  ineligibleSalesChannels {\n    __typename\n    type\n    reasons\n  }\n}\nfragment ListingTileFragment on ListingNode @attribution(owner: \"selling\") {\n  __typename\n  id\n  title\n  subtitle\n  description\n  price {\n    __typename\n    ...MoneyFragment\n  }\n  currentBid {\n    __typename\n    ...MoneyFragment\n  }\n  currentBidCount\n  transactionType\n  isLive\n  listingLabels: labels\n  isSaved: userBookmark\n  bookmarkCount: totalBookmarks\n  quantity\n  livestreamStartTime\n  shippingDetails\n  images {\n    __typename\n    key\n    bucket\n  }\n  videos {\n    __typename\n    id\n    duration\n    thumbnailUrl\n    url\n    hasAudioTrack\n  }\n  auctionInfo {\n    __typename\n    bidCount\n    currentPrice {\n      __typename\n      ...MoneyFragment\n    }\n    endTime\n  }\n  user {\n    __typename\n    ...ListingSellerInfoFragment\n  }\n  listingStatus: publicStatus\n  updatedAtMs\n  transactionProps {\n    __typename\n    isOfferable\n    auction {\n      __typename\n      isSuddenDeath\n    }\n  }\n  product {\n    __typename\n    id\n    key\n    updatedAtMs\n    subtitle\n  }\n  breakInfo: break {\n    __typename\n    id\n  }\n  activeTimedListingEvent {\n    __typename\n    ...TimedListingEventFragment\n  }\n  upcomingTimedListingEvent {\n    __typename\n    ...TimedListingEventFragment\n  }\n  variantEnabled\n}\nfragment MoneyFragment on Money @attribution(owner: \"app-platform\") {\n  __typename\n  amount\n  currency\n}\nfragment ListingSellerInfoFragment on PublicUserNode @attribution(owner: \"selling\") {\n  __typename\n  id\n  username\n  sellerRating {\n    __typename\n    overall\n  }\n  profileImage {\n    __typename\n    key\n    bucket\n  }\n  isLive\n  premierShopStatus {\n    __typename\n    ...PremierShopStatusFragment\n  }\n}\nfragment PremierShopStatusFragment on PremierShopStatus @attribution(owner: \"app-platform\") {\n  __typename\n  isPremierShop\n}\nfragment TimedListingEventFragment on TimedListingEvent @attribution(owner: \"selling\") {\n  __typename\n  id\n  type\n  startsAtMs\n  endsAtMs\n  isRunning\n  isStartable\n  ... on FlashSaleListingEvent {\n    __typename\n    discountType\n    durationSeconds\n    originalPrice {\n      __typename\n      ...MoneyFragment\n    }\n    discountPrice {\n      __typename\n      ...MoneyFragment\n    }\n    discountPercent\n    isAvailableForFullPrice\n  }\n}\nfragment ListingInventoryActions on ListingNode @attribution(owner: \"selling\") {\n  __typename\n  inventoryActions {\n    __typename\n    actionType\n    enabled\n  }\n}",
                    "variables": {
                        "input": { 
                            ...updatedVariable,
                            images: imageIds,
                            videoIds,
                            id: listedId
                        },
                        "withLivestreams": false
                    }
                }
            } else {
                params = {
                    "operationName": "CreateListing",
                    "query": "mutation CreateListing($uuid: ID!, $title: String!, $description: String, $transactionType: ListingTransactionType!, $price: MoneyInput, $salesChannels: [SalesChannelInfoInput], $productAttributeValues: [ProductAttributeValueInput], $transactionProps: TransactionPropsInput, $quantity: Int!, $images: [ListingImageInput], $videoIds: [ID!], $listIndividually: Boolean, $categoryId: ID, $shippingProfileId: ID, $weight: WeightInput, $isQuickAdd: Boolean, $hazmatType: HazmatLabelType, $reservedForSalesChannel: ReservedForSalesChannelType, $isPartialSave: Boolean, $costPerItem: MoneyInput, $timedListingEvent: TimedListingEventInput, $sku: String, $variants: [ListingVariantInput!], $productLookupId: ID) @attribution(owner: \"selling\") {\n  createListing(uuid: $uuid, title: $title, description: $description, transactionType: $transactionType, transactionProps: $transactionProps, price: $price, salesChannels: $salesChannels, productAttributeValues: $productAttributeValues, quantity: $quantity, images: $images, videoIds: $videoIds, listIndividually: $listIndividually, categoryId: $categoryId, shippingProfileId: $shippingProfileId, weight: $weight, isQuickAdd: $isQuickAdd, hazmatType: $hazmatType, reservedForSalesChannel: $reservedForSalesChannel, isPartialSave: $isPartialSave, costPerItem: $costPerItem, timedListingEvent: $timedListingEvent, sku: $sku, variants: $variants, metadata: {productLookupId: $productLookupId}) {\n    __typename\n    listingNode {\n      __typename\n      ...ListingFragment\n    }\n    error\n  }\n}\nfragment ListingFragment on ListingNode @attribution(owner: \"app-platform\") {\n  __typename\n  ...ListingBaseFragment\n  breakInfo: break {\n    __typename\n    ...BreakFragment\n  }\n  breakSpot {\n    __typename\n    id\n    title\n  }\n}\nfragment ListingBaseFragment on ListingNode @attribution(owner: \"app-platform\") {\n  __typename\n  id\n  uuid\n  title\n  subtitle\n  listingStatus: publicStatus\n  price {\n    __typename\n    ...MoneyFragment\n  }\n  conditionName\n  productId: productIdV2\n  description\n  quantity\n  images {\n    __typename\n    ...ListingImageFragment\n  }\n  videos {\n    __typename\n    id\n    duration\n    thumbnailUrl\n    url\n    hasAudioTrack\n  }\n  isLive\n  listingLabels: labels\n  isSaved: userBookmark\n  bookmarkCount: totalBookmarks\n  livestreamStartTime\n  shippingDetails\n  category {\n    __typename\n    id\n    label\n  }\n  transactionType\n  user {\n    __typename\n    ...ListingUserFragment\n  }\n  listingAttributeValues {\n    __typename\n    value\n    unit\n    attribute {\n      __typename\n      id\n      key\n      label\n      valueType\n    }\n  }\n  transactionProps {\n    __typename\n    isOfferable\n    giveaway {\n      __typename\n      onlyFollowers\n      onlyDomestic\n      buyerAppreciation\n      buyerAppreciationSellerRules\n    }\n    auction {\n      __typename\n      durationSeconds\n      isSuddenDeath\n    }\n  }\n  asyncAuctionInfo: auctionInfo {\n    __typename\n    channelId\n    bidCount\n    endTime\n    currentPrice {\n      __typename\n      ...MoneyFragment\n    }\n  }\n  variantEnabled\n}\nfragment MoneyFragment on Money @attribution(owner: \"app-platform\") {\n  __typename\n  amount\n  currency\n}\nfragment ListingImageFragment on ListingImage @attribution(owner: \"app-platform\") {\n  __typename\n  id\n  url\n  key\n  bucket\n  label\n}\nfragment ListingUserFragment on PublicUserNode @attribution(owner: \"app-platform\") {\n  __typename\n  id\n  username\n  isBlockingMe\n  isBlockedByMe\n  canBeMessagedByMe\n  sellerRating {\n    __typename\n    overall\n    numReviews\n  }\n  profileImage {\n    __typename\n    url\n    key\n    bucket\n  }\n  isLive\n  premierShopStatus {\n    __typename\n    ...PremierShopStatusFragment\n  }\n}\nfragment PremierShopStatusFragment on PremierShopStatus @attribution(owner: \"app-platform\") {\n  __typename\n  isPremierShop\n}\nfragment BreakFragment on Break @attribution(owner: \"app-platform\") {\n  __typename\n  id\n  title\n  description\n  format\n  status\n  listingId\n  createdAt\n  totalBreakSpots\n  filledBreakSpots\n  spotType\n  defaultTransactionType\n}",
                    "variables": {
                        ...variables,
                        images: imageIds,
                        videoIds
                    }
                }
            }
            const resp = await axios.post(url, params, { headers, httpsAgent });
            const { data, errors } = resp.data;
            if (errors?.length > 0) {
                throw new Error(errors[0].message);
            }

            if (publishType === PUBLISHING_TYPE.edit){
                utils.writeLog('WN_' + wnUsername, 'Updated On Whatnot: ' + JSON.stringify({ editedId: listedId }));
                return {id: listedId};
            } else {
                listedId = data?.createListing?.listingNode?.id;
                if (!listedId) {
                    const err = data?.createListing?.error;
                    throw new Error(err ?? Strings.errRetry);
                }

                const [invenData] = await promisePool.query('SELECT listedMarkets, incompleteMarkets FROM inventory WHERE id=?', [inventoryId])
                const { listedMarkets, incompleteMarkets } = invenData[0];

                let arrListedMarkets = listedMarkets ? JSON.parse(listedMarkets) : [];
                let arrIncompleteMarkets = incompleteMarkets ? JSON.parse(incompleteMarkets) : [];
                arrListedMarkets.push(listingMarket);
                arrIncompleteMarkets = arrIncompleteMarkets.filter( value => value !== listingMarket);

                let queryParams = [];
                let sql = 'UPDATE inventory SET status=?, listedMarkets=?, incompleteMarkets=? WHERE id=?;'
                queryParams = [LISTING_STATUS.active, JSON.stringify(arrListedMarkets), JSON.stringify(arrIncompleteMarkets), inventoryId]; 

                sql += 'UPDATE whatnot_inventory SET listedId=?, existing=1, delistStatus=NULL, updatedAt=NOW(), updatedBy="user" WHERE inventoryId=? AND area=?;'
                queryParams = [...queryParams, listedId, inventoryId, area];

                pool.query(sql, queryParams, (err) => {
                    if (err) throw err;
                })
                utils.writeLog('WN_' + wnUsername, 'Published On Whatnot: ' + JSON.stringify({ id: listedId }));
                return { id: listedId };
            }
        } catch (e) {
            if ((e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT' || e.code === 'ERR_BAD_RESPONSE' 
                || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 502 || e.response?.status === 503 || e.response?.status === 504 || e.response?.status === 500 
                || e.response?.status === 429 || e.response?.status === 407) && retryCount < 3) {
                if (retryCount % 2 === 1) {
                    // Need to try again with another proxy
                    httpsAgent = await utils.updateProxy(wnUserId, MARKETS.whatnot);
                } else {
                    await utils.waitInMilliSec(2000);
                }
                retryCount ++;
                continue;
            } else if ((e.response?.status === 401 || e.response?.data?.msg=='Invalid token' ) && retryCount < 3) {
                try {
                    const newToken = await this.refreshToken(wnUserId, sessionId)
                    accessToken = newToken.accessToken;
                    cookie = newToken.cookie;
                } catch (e) {
                    console.error(e.response?.data ?? e, { method: "publishOnWhatnot", wnUserId, inventoryId })
                    utils.writeLog('WN_' + wnUsername, JSON.stringify(e.response?.data ?? { message: e.message } + "inventoryId:" + inventoryId));
                    throw e;
                }
                retryCount ++;
                continue;
            }
            console.error(e.response?.data ?? e, { method: "publishOnWhatnot", wnUserId, inventoryId })
            utils.writeLog('WN_' + wnUsername, JSON.stringify(e.response?.data ?? { message: e.message } ) + JSON.stringify({publishType}));
            throw new Error(e.response?.data?.msg ?? e.message)
        }
    }
}

exports.uploadImagesOnWhatnot = async (wnUserId, inventoryAssetDir, assets, sessionId, viewId) => {
    try {
        const sql = 'SELECT * FROM whatnot_accounts WHERE wnUserId=?'
        const [accounts] = await promisePool.query(sql, [wnUserId]);
        if (accounts.length === 0) {
            throw new Error(Strings.wnAccountNotFound)
        }
        let { accessToken, tokenCreatedAt, cookie, timezone, isExpired } = accounts[0];
        if (isExpired) {
            throw new Error(Strings.wnAccountExpired);
        }
        if ((tokenCreatedAt * 1000 + 300 * 1000) <= Date.now()) {
            // Refresh token
            try {
                const newToken = await this.refreshToken(wnUserId, sessionId)
                accessToken = newToken.accessToken;
                cookie = newToken.cookie;
            } catch (e) {
                throw e;
            }
        }
        const url = 'https://api.whatnot.com/graphql/?operationName=generateMediaUploadURLs';
        let httpsAgent = await utils.getHttpsProxyAgent(wnUserId, MARKETS.whatnot);
        const headers = {
            'x-system-version': process.env.WHATNOT_SYSTEM_VERSION,
            'x-client-timezone': timezone ?? 'America/New_York',
            'user-agent': process.env.WHATNOT_USER_AGENT,
            'x-whatnot-app-build': process.env.WHATNOT_APP_BUILD,
            'x-apollo-operation-name': 'generateMediaUploadURLs',
            'x-whatnot-app': 'whatnot-ios',
            'apollographql-client-name': 'com.whatnot-apollo-ios',
            'x-whatnot-usgmt': process.env.WHATNOT_USGMT,
            'apollographql-client-version': process.env.WHATNOT_APOLLO_CLIENT_VERSION,
            'x-system-name': 'iOS',
            'x-whatnot-app-version': process.env.WHATNOT_APP_VERSION,
            'authorization': 'Bearer ' + accessToken,
            'accept-language': 'en-US',
            'x-whatnot-view-id': viewId,
            'content-type': 'application/json',
            'x-whatnot-app-session-id': sessionId,
            'accept': '*/*',
            'x-apollo-operation-type': 'mutation',
            'accept-encoding': 'gzip, deflate, br',
            'cookie': cookie
        }
        const imageIds = await Bluebird.map(assets, async (asset) => {
            let retryCount = 0;
            const params = {
                "operationName": "generateMediaUploadURLs",
                "query": "mutation generateMediaUploadURLs($media: [GenerateMediaUploadInput!]!) @attribution(owner: \"app-platform\") {\n  generateMediaUploadURLs(media: $media) {\n    __typename\n    uploads {\n      __typename\n      id\n      url\n      method\n      headers {\n        __typename\n        name\n        value\n      }\n      targetKey\n      error\n    }\n    error\n  }\n}",
                "variables": {
                    "media": [
                        {
                            "contentType": "image\/jpeg",
                            "extension": "jpeg",
                            "id": uuidv4()
                        }
                    ]
                }
            }
            while (true) {
                try {
                    let resp = await axios.post(url, params, { headers, httpsAgent })
                    if (resp.data.errors?.length > 0) {
                        throw new Error(resp.data.errors[0].message);
                    }
                    const uploads = resp.data.data?.generateMediaUploadURLs?.uploads?.[0];
                    const uploadUrl = uploads?.url;
                    const targetKey = uploads?.targetKey;
                    if (!uploadUrl) {
                        throw new Error(Strings.wnErrImageGet)
                    }
                    const imagePath = inventoryAssetDir + "/" + asset;
                    const awsHeader = {
                        'accept': '*/*',
                        'content-type': 'image/jpeg',
                        'upload-draft-interop-version': '6',
                        'user-agent': process.env.WHATNOT_UPLOAD_USER_AGENT,
                        'upload-complete': '?1',
                        'accept-language': 'en-US,en;q=0.9',
                        'accept-encoding': 'gzip, deflate, br'
                    }
                    await axios.put(uploadUrl, await fs.readFile(imagePath), { headers: awsHeader, httpsAgent });
                    const addListingUrl = 'https://api.whatnot.com/graphql/?operationName=ListingMediaAddListingPhotoURL'
                    const addListingHeaders = {
                        'x-system-version': process.env.WHATNOT_SYSTEM_VERSION,
                        'x-client-timezone': timezone ?? 'America/New_York',
                        'user-agent': process.env.WHATNOT_USER_AGENT,
                        'x-whatnot-app-build': process.env.WHATNOT_APP_BUILD,
                        'x-apollo-operation-name': 'ListingMediaAddListingPhotoURL',
                        'x-whatnot-app': 'whatnot-ios',
                        'apollographql-client-name': 'com.whatnot-apollo-ios',
                        'x-whatnot-usgmt': process.env.WHATNOT_USGMT,
                        'apollographql-client-version': process.env.WHATNOT_APOLLO_CLIENT_VERSION,
                        'x-system-name': 'iOS',
                        'x-whatnot-app-version': process.env.WHATNOT_APP_VERSION,
                        'authorization': 'Bearer ' + accessToken,
                        'accept-language': 'en-US',
                        'x-whatnot-view-id': viewId,
                        'content-type': 'application/json',
                        'x-whatnot-app-session-id': sessionId,
                        'accept': '*/*',
                        'x-apollo-operation-type': 'mutation',
                        'accept-encoding': 'gzip, deflate, br',
                        'cookie': cookie
                    }
                    const addListingParams = {
                        "operationName": "ListingMediaAddListingPhotoURL",
                        "query": "mutation ListingMediaAddListingPhotoURL($uuid: String, $label: String, $uploadKey: String) @attribution(owner: \"selling\") {\n  addListingPhoto(uuid: $uuid, label: $label, uploadKey: $uploadKey) {\n    __typename\n    image {\n      __typename\n      ...ListingImageFragment\n    }\n    success\n    message\n  }\n}\nfragment ListingImageFragment on ListingImage @attribution(owner: \"app-platform\") {\n  __typename\n  id\n  url\n  key\n  bucket\n  label\n}",
                        "variables": {
                            "label": uuidv4(),
                            "uploadKey": targetKey.replace("/", "\/"),
                            "uuid": null
                        }
                    }
                    resp = await axios.post(addListingUrl, addListingParams, { headers: addListingHeaders, httpsAgent })
                    if (resp.data.errors?.length > 0) {
                        throw new Error(resp.data.errors[0].message);
                    }
                    return { id: resp.data.data?.addListingPhoto?.image?.id };
                } catch (e) {
                    if ((e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT' || e.code === 'ERR_BAD_RESPONSE' 
                || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 502 || e.response?.status === 503 || e.response?.status === 504 || e.response?.status === 500 
                || e.response?.status === 429 || e.response?.status === 407) && retryCount < 3) {
                        if (retryCount % 2 === 1) {
                            // Need to try again with another proxy
                            httpsAgent = await utils.updateProxy(wnUserId, MARKETS.whatnot);
                        } else {
                            await utils.waitInMilliSec(2000);
                        }
                        retryCount ++;
                        continue;
                    } else if ((e.response?.status === 401 || e.response?.data?.msg=='Invalid token' ) && retryCount < 3) {
                        try {
                            const newToken = await this.refreshToken(wnUserId, sessionId)
                            accessToken = newToken.accessToken;
                            cookie = newToken.cookie;
                            headers['authorization'] = 'Bearer ' + accessToken;
                            headers['cookie'] = cookie;
                        } catch (e) {
                            throw e;
                        }
                        retryCount ++;
                        continue;
                    }
                    throw new Error(e.response?.data?.msg ?? e.message);
                }
            }
        })
        return imageIds;
    } catch (e) {
        console.log(e.response?.data ?? e.message, { method: "uploadImagesOnWhatnot", wnUserId, inventoryAssetDir });
        throw e;
    }
}

exports.uploadVideoOnWhatnot = async (wnUserId, inventoryAssetDir, asset, sessionId, viewId) => {
    const sql = 'SELECT * FROM whatnot_accounts WHERE wnUserId=?'
    const [accounts] = await promisePool.query(sql, [wnUserId]);
    if (accounts.length === 0) {
        throw new Error(Strings.wnAccountNotFound)
    }
    let { accessToken, tokenCreatedAt, cookie, timezone, isExpired } = accounts[0];
    if (isExpired) {
        throw new Error(Strings.wnAccountExpired);
    }
    if ((tokenCreatedAt * 1000 + 300 * 1000) <= Date.now()) {
        // Refresh token
        try {
            const newToken = await this.refreshToken(wnUserId, sessionId)
            accessToken = newToken.accessToken;
            cookie = newToken.cookie;
        } catch (e) {
            throw e;
        }
    }
    const url = 'https://api.whatnot.com/graphql/?operationName=GenerateListingVideoUploadURLs';
    let httpsAgent = await utils.getHttpsProxyAgent(wnUserId, MARKETS.whatnot);
    const headers = {
        'x-system-version': process.env.WHATNOT_SYSTEM_VERSION,
        'x-client-timezone': timezone ?? 'America/New_York',
        'user-agent': process.env.WHATNOT_USER_AGENT,
        'x-whatnot-app-build': process.env.WHATNOT_APP_BUILD,
        'x-apollo-operation-name': 'GenerateListingVideoUploadURLs',
        'x-whatnot-app': 'whatnot-ios',
        'apollographql-client-name': 'com.whatnot-apollo-ios',
        'x-whatnot-usgmt': process.env.WHATNOT_USGMT,
        'apollographql-client-version': process.env.WHATNOT_APOLLO_CLIENT_VERSION,
        'x-system-name': 'iOS',
        'x-whatnot-app-version': process.env.WHATNOT_APP_VERSION,
        'authorization': 'Bearer ' + accessToken,
        'accept-language': 'en-US',
        'x-whatnot-view-id': viewId,
        'content-type': 'application/json',
        'x-whatnot-app-session-id': sessionId,
        'accept': '*/*',
        'x-apollo-operation-type': 'mutation',
        'accept-encoding': 'gzip, deflate, br',
        'cookie': cookie
    }
    const params = {
        "operationName": "GenerateListingVideoUploadURLs",
        "query": "mutation GenerateListingVideoUploadURLs($count: Int!) @attribution(owner: \"selling\") {\n  generateListingVideoUploadUrls(videoCount: $count) {\n    __typename\n    uploads {\n      __typename\n      videoId\n      uploadId\n      url\n    }\n    error\n  }\n}",
        "variables": {
            "count": 1
        }
    }
    let retryCount = 0;
    while(true) {
        try {
            const resp = await axios.post(url, params, { headers, httpsAgent });
            const { data, errors } = resp.data;
            if (errors?.length > 0) {
                throw new Error(errors[0].message);
            }
            const uploads = data?.generateListingVideoUploadUrls?.uploads;
            const uploadUrl = uploads[0]?.url;
            const videoId = uploads[0]?.videoId;
            if (!uploadUrl) {
                throw new Error(Strings.wnErrImageGet)
            }
            const gsHeaders = {
                'accept': 'application/json',
                'content-type': 'video/mp4',
                'upload-draft-interop-version': '6',
                'user-agent': process.env.WHATNOT_UPLOAD_USER_AGENT,
                'upload-complete': '?1',
                'accept-language': 'en-US,en;q=0.9',
                'accept-encoding': 'gzip, deflate, br'
            }
            const videoPath = inventoryAssetDir + "/" + asset;
            await axios.put(uploadUrl, await fs.readFile(videoPath), { headers: gsHeaders, httpsAgent });
            return [videoId];
        } catch (e) {
            if ((e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT' || e.code === 'ERR_BAD_RESPONSE' 
                || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 502 || e.response?.status === 503 || e.response?.status === 504 || e.response?.status === 500 
                || e.response?.status === 429 || e.response?.status === 407) && retryCount < 3) {
                if (retryCount % 2 === 1) {
                    // Need to try again with another proxy
                    httpsAgent = await utils.updateProxy(wnUserId, MARKETS.whatnot);
                } else {
                    await utils.waitInMilliSec(2000);
                }
                retryCount ++;
                continue;
            } else if ((e.response?.status === 401 || e.response?.data?.msg=='Invalid token' ) && retryCount < 3) {
                try {
                    const newToken = await this.refreshToken(wnUserId, sessionId)
                    accessToken = newToken.accessToken;
                    cookie = newToken.cookie;
                    headers['authorization'] = 'Bearer ' + accessToken;
                    headers['cookie'] = cookie;
                } catch (e) {
                    throw e;
                }
                retryCount ++;
                continue;
            }
            throw new Error(e.response?.data?.msg ?? e.message);
        }
    }
}

exports.getWhatnotCategories = async (wnUserId, parentId, sessionId, viewId) => {
    let sql = 'SELECT * FROM whatnot_accounts WHERE wnUserId=?'
    const [accounts] = await promisePool.query(sql, [wnUserId]);
    if (accounts.length === 0) {
        throw new Error(Strings.wnAccountNotFound);
    }
    let { accessToken, tokenCreatedAt, cookie, timezone, isExpired } = accounts[0];
    if (isExpired) {
        throw new Error(Strings.wnAccountExpired);
    }
    if ((tokenCreatedAt * 1000 + 300 * 1000) <= Date.now()) {
        // Refresh token
        try {
            const newToken = await this.refreshToken(wnUserId, sessionId)
            accessToken = newToken.accessToken;
            cookie = newToken.cookie;
        } catch (e) {
            throw e;
        }
    }
    const url = 'https://api.whatnot.com/graphql/?operationName=categoryBrowseForCreatingListing';
    const headers = {
        'x-system-version': process.env.WHATNOT_SYSTEM_VERSION,
        'x-client-timezone': timezone ?? 'America/New_York',
        'user-agent': process.env.WHATNOT_USER_AGENT,
        'x-whatnot-app-build': process.env.WHATNOT_APP_BUILD,
        'x-apollo-operation-name': 'categoryBrowseForCreatingListing',
        'x-whatnot-app': 'whatnot-ios',
        'apollographql-client-name': 'com.whatnot-apollo-ios',
        'x-whatnot-usgmt': process.env.WHATNOT_USGMT,
        'apollographql-client-version': process.env.WHATNOT_APOLLO_CLIENT_VERSION,
        'x-system-name': 'iOS',
        'x-whatnot-app-version': process.env.WHATNOT_APP_VERSION,
        'authorization': 'Bearer ' + accessToken,
        'accept-language': 'en-US',
        'x-whatnot-view-id': viewId,
        'content-type': 'application/json',
        'x-whatnot-app-session-id': sessionId,
        'accept': '*/*',
        'x-apollo-operation-type': 'query',
        'accept-encoding': 'gzip, deflate, br',
        'cookie': cookie
    }
    const params = {
        "operationName": "categoryBrowseForCreatingListing",
        "query": "query categoryBrowseForCreatingListing($parent_id: ID) @attribution(owner: \"disco\") {\n  categoryBrowse(parent_id: $parent_id) {\n    __typename\n    ...SingleCategoryFragment\n    applicationLink\n    quizLink\n    canCreateListing\n    subcategories {\n      __typename\n      ...SingleCategoryFragment\n      applicationLink\n      quizLink\n      canCreateListing\n    }\n  }\n}\nfragment SingleCategoryFragment on CategoryNode @attribution(owner: \"app-platform\") {\n  __typename\n  id\n  type\n  label\n  isFollowing\n  livestreamCategories {\n    __typename\n    feed {\n      __typename\n      id\n      sessionId\n    }\n  }\n  parent {\n    __typename\n    id\n  }\n  image {\n    __typename\n    smallImage: url(width: 316, height: 244, format: WEBP, fit: COVER)\n    biggerImage: url(width: 632, height: 488, format: WEBP, fit: COVER)\n  }\n  hazmatType\n}",
        "variables": {
            "parent_id": parentId
        }
    }

    let retryCount = 0;
    let httpsAgent = await utils.getHttpsProxyAgent(wnUserId, MARKETS.whatnot);
    while(true) {
        try {
            const resp = await axios.post(url, params, { headers, httpsAgent });
            const { data, errors } = resp.data;
            if (errors?.length > 0) {
                throw new Error(errors[0].message);
            }
            return data?.categoryBrowse;
        } catch (e) {
            if ((e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT' || e.code === 'ERR_BAD_RESPONSE' 
                || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 502 || e.response?.status === 503 || e.response?.status === 504 || e.response?.status === 500 
                || e.response?.status === 429 || e.response?.status === 407) && retryCount < 3) {
                if (retryCount % 2 === 1) {
                    // Need to try again with another proxy
                    httpsAgent = await utils.updateProxy(wnUserId, MARKETS.whatnot);
                } else {
                    await utils.waitInMilliSec(2000);
                }
                retryCount ++;
                continue;
            } else if ((e.response?.status === 401 || e.response?.data?.msg=='Invalid token' ) && retryCount < 3) {
                try {
                    const newToken = await this.refreshToken(wnUserId, sessionId)
                    accessToken = newToken.accessToken;
                    cookie = newToken.cookie;
                    headers['authorization'] = 'Bearer ' + accessToken;
                    headers['cookie'] = cookie;
                } catch (e) {
                    throw e;
                }
                retryCount ++;
                continue;
            }
            throw new Error(e.response?.data?.msg ?? e.message);
        }
    }
}

exports.getWhatnotCategories_api = async (req, res) => {
    const validateRes = await utils.validateRequestBody(req.query, ['area']);
    if (!validateRes.success) {
        return res.status(400).json(validateRes);
    }
    let { parentId, area } = req.query;
    if (!area) {
        area = 'us'
    }
    try {
        let sql = '', queryParams = [];
        if (parentId) {
            sql = `SELECT * FROM whatnot_categories WHERE parentId=?`
            queryParams = [parentId];
        } else {
            sql = `SELECT * FROM whatnot_categories WHERE parentId IS NULL`
            queryParams = [];
        }
        
        const [categories] = await promisePool.query(sql, queryParams);
        return res.json({ success: true, data: categories });
    } catch (e) {
        return res.status(400).json({ success: false, message: e.message });
    }
}

exports.refreshToken = async (wnUserId, sessionId = null) => {
    let sql = 'SELECT userId, country, timezone, refreshToken, deviceId, cookie FROM whatnot_accounts WHERE wnUserId=?'
    const [accounts] = await promisePool.query(sql, [wnUserId]);
    if (accounts.length === 0) throw new Error(Strings.wnAccountNotFound);
    let { userId, timezone, refreshToken, cookie } = accounts[0];
    if (!sessionId) {
        sessionId = uuidv4()
    }
    let httpsAgent = await utils.getHttpsProxyAgent(wnUserId, MARKETS.whatnot);
    const url = 'https://api.whatnot.com/api/v2/refresh';
    const headers = {
        'x-system-version': process.env.WHATNOT_SYSTEM_VERSION,
        'x-client-timezone': timezone ?? 'America/New_York',
        'user-agent': process.env.WHATNOT_USER_AGENT,
        'x-whatnot-app-build': process.env.WHATNOT_APP_BUILD,
        'x-whatnot-app': 'whatnot-ios',
        'x-system-name': 'iOS',
        'x-whatnot-app-version': process.env.WHATNOT_APP_VERSION,
        'authorization': 'Bearer ' + refreshToken,
        'accept-language': 'en-US',
        'content-type': 'application/json',
        'x-whatnot-app-session-id': sessionId,
        'accept': '*/*',
        'accept-encoding': 'gzip, deflate, br',
        'cookie': cookie
    }
    let retryCount = 0;
    while(true) {
        try {
            const resp = await axios.post(url, {}, { headers, httpsAgent })
            const { access_token, refresh_token } = resp.data;
            if (resp.headers['set-cookie']?.length > 0) {
                cookie = utils.generateCookieString(utils.mergeCookies(setCookie.parse(_.split(cookie, "; ")), setCookie.parse(resp.headers['set-cookie'])))
            }
            sql = 'UPDATE whatnot_accounts SET accessToken=?, tokenCreatedAt=?, refreshToken=?, cookie=? WHERE wnUserId=?'
            pool.query(sql, [access_token.token, Math.floor(Date.now() / 1000), refresh_token.token, cookie, wnUserId]);
            return { accessToken: access_token.token, cookie, sessionId }
        } catch (e) {
            if (e?.response?.data?.msg === Strings.wnSessionExpired) {
                const title = Strings.wnRelinkAccountRequired;
                const body = Strings.wnAccountExpired;
                utils.sendFCM(userId, title, body, "whatnot_expired", true);
                sql = 'UPDATE whatnot_accounts SET isExpired=1 WHERE wnUserId=?'
                pool.query(sql, [wnUserId]);
                throw new Error(Strings.wnSessionExpired);
            }
            if ((e.code === 'ERR_BAD_REQUEST' || e.code === 'ERR_BAD_RESPONSE' || e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
                // Need to try again with another proxy
                httpsAgent = await utils.updateProxy(wnUserId, MARKETS.whatnot);
                retryCount ++;
                continue;
            }
            if ((e.response?.status === 561 || e.response?.status === 503 || e.response?.status === 429 || e.response?.status === 407 || e.response?.status === 403) && retryCount < 3) {
                if (retryCount % 2 === 1) {
                    // Need to try again with another proxy
                    httpsAgent = await utils.updateProxy(wnUserId, MARKETS.whatnot);
                } else {
                    await utils.waitInMilliSec(2000);
                }
                retryCount ++;
                continue;
            }
            console.log("refreshToken err: ", e.response?.data ?? e, { statusCode: e.response?.status, code: e.code, wnUserId });
            throw e;
        }
    }
}

exports.getAllWhatnotClosets = async (wnUserId, withMeta = false, query = null, filter = []) => {
    const limit = 400;
    let after = null;
    const sessionId = uuidv4();
    const viewId = uuidv4();
    let finalResults = [];
    while(true) {
        try {
            const { pageInfo, edges, totalCount } = await this.getWhatnotItems(wnUserId, after, query, sessionId, viewId, limit);
            const results = await Promise.allSettled(
                edges.map(({ node }) => new Promise(async (res) => {
                    try {
                        if (filter.includes(node.id)) {
                            res (null)
                        }
                        const itemDetails = await this.getWhatnotItemDetails(wnUserId, node.id, uuidv4(), uuidv4());
                        itemDetails.imageUrl = itemDetails.images[0].url;
                        return res(itemDetails);
                    } catch (e) {
                        return res(null);
                    }
                }))
            )
            finalResults = _.flatten([finalResults, _.compact(results.map(r => r.value))]);
            if (!pageInfo.hasNextPage) {
                if (withMeta) {
                    return {items: finalResults, pageInfo};
                } else {
                    return finalResults;
                }
            }
            after = pageInfo.endCursor;
        } catch (e) {
            return finalResults;
        }    
    }
}

exports.getWhatnotItems_api = async (req, res) => {
    const validateRes = await utils.validateRequestBody(req.query, ['wnUserId']);
    if (!validateRes.success) {
        return res.status(400).json(validateRes);
    }
    const { wnUserId, query, after, hideExisting } = req.query;
    try {
        if (hideExisting == 'true') {
            // get already imported items
            let sql = 'SELECT userId, country as area FROM whatnot_accounts WHERE wnUserId=?';
            const [results] = await promisePool.query(sql, [wnUserId]);
            if (results.length === 0) {throw new Error(Strings.wnAccountNotFound);}
            let { userId, area } = results[0];
            sql = `SELECT listedId FROM whatnot_inventory WHERE area=? AND userId=? AND listedId IS NOT NULL AND listedId != ''`;
            let [existingIds] = await promisePool.query(sql, [area, userId]);
            existingIds =  _.compact(_.map(existingIds, result => result.listedId));
            const {items, pageInfo} = await this.getAllWhatnotClosets(wnUserId, true, query, existingIds)
            return res.json({ success: true, data: {edges: items, pageInfo} });
        } else {
            const data = await this.getWhatnotItems(wnUserId, after, query, uuidv4(), `${uuidv4()}_shop`);
            if (data?.edges?.length > 0) {
                const results = await Promise.allSettled(
                    data.edges.map(({ node }) => new Promise(async (res) => {
                        try {
                            const itemDetails = await this.getWhatnotItemDetails(wnUserId, node.id, uuidv4(), uuidv4());
                            itemDetails.imageUrl = itemDetails.images[0].url;
                            return res(itemDetails);
                        } catch (e) {
                            return res(null);
                        }
                    }))
                )
                data.edges = _.compact(results.map(result => result.value));
            }
            return res.json({ success: true, data });
        }
    } catch (e) {
        return res.status(400).json({ success: false, message: e.response?.data?.msg ?? e.message })
    }
}

exports.getWhatnotItems = async (wnUserId, after, query = null, sessionId, viewId, limit = 20) => {
    let sql = 'SELECT * FROM whatnot_accounts WHERE wnUserId=?'
    const [accounts] = await promisePool.query(sql, [wnUserId]);
    if (accounts.length === 0) {
        throw new Error(Strings.wnAccountNotFound);
    }
    let { accessToken, tokenCreatedAt, cookie, timezone, isExpired } = accounts[0];
    if (isExpired) {
        throw new Error(Strings.wnAccountExpired);
    }
    if ((tokenCreatedAt * 1000 + 300 * 1000) <= Date.now()) {
        // Refresh token
        try {
            const newToken = await this.refreshToken(wnUserId, sessionId)
            accessToken = newToken.accessToken;
            cookie = newToken.cookie;
        } catch (e) {
            throw e;
        }
    }
    const url = 'https://api.whatnot.com/graphql/?operationName=SellerInventory';
    const headers = {
        'x-system-version': process.env.WHATNOT_SYSTEM_VERSION,
        'x-client-timezone': timezone ?? 'America/New_York',
        'user-agent': process.env.WHATNOT_USER_AGENT,
        'x-whatnot-app-build': process.env.WHATNOT_APP_BUILD,
        'x-apollo-operation-name': 'SellerInventory',
        'x-whatnot-app': 'whatnot-ios',
        'apollographql-client-name': 'com.whatnot-apollo-ios',
        'x-whatnot-usgmt': process.env.WHATNOT_USGMT,
        'apollographql-client-version': process.env.WHATNOT_APOLLO_CLIENT_VERSION,
        'x-system-name': 'iOS',
        'x-whatnot-app-version': process.env.WHATNOT_APP_VERSION,
        'authorization': 'Bearer ' + accessToken,
        'accept-language': 'en-US',
        'x-whatnot-view-id': viewId,
        'content-type': 'application/json',
        'x-whatnot-app-session-id': sessionId,
        'accept': '*/*',
        'x-apollo-operation-type': 'query',
        'accept-encoding': 'gzip, deflate, br',
        'cookie': cookie
    }
    const params = {
        "operationName": "SellerInventory",
        "query": "query SellerInventory($first: Int, $after: String, $query: String, $statuses: [ListingStatus], $filters: [FilterInput], $sort: SortInput, $excludedLivestreamID: ID) @attribution(owner: \"selling\") {\n  me {\n    __typename\n    inventory(first: $first, after: $after, query: $query, statuses: $statuses, filters: $filters, sort: $sort, excludedLivestreamUuid: $excludedLivestreamID) {\n      __typename\n      totalCount\n      pageInfo {\n        __typename\n        endCursor\n        hasNextPage\n      }\n      edges {\n        __typename\n        node {\n          __typename\n          ...InventoryListingTileFragment\n        }\n      }\n      filterAndSortOptions {\n        __typename\n        ...DefaultFilterAndSortOptions\n      }\n    }\n  }\n}\nfragment InventoryListingTileFragment on ListingNode @attribution(owner: \"selling\") {\n  __typename\n  ...ListingTileFragment\n  ...ListingInventoryActions\n  ineligibleSalesChannels {\n    __typename\n    type\n    reasons\n  }\n}\nfragment ListingTileFragment on ListingNode @attribution(owner: \"selling\") {\n  __typename\n  id\n  title\n  subtitle\n  description\n  price {\n    __typename\n    ...MoneyFragment\n  }\n  currentBid {\n    __typename\n    ...MoneyFragment\n  }\n  currentBidCount\n  transactionType\n  isLive\n  listingLabels: labels\n  isSaved: userBookmark\n  bookmarkCount: totalBookmarks\n  quantity\n  livestreamStartTime\n  shippingDetails\n  images {\n    __typename\n    key\n    bucket\n  }\n  videos {\n    __typename\n    id\n    duration\n    thumbnailUrl\n    url\n    hasAudioTrack\n  }\n  auctionInfo {\n    __typename\n    bidCount\n    currentPrice {\n      __typename\n      ...MoneyFragment\n    }\n    endTime\n  }\n  user {\n    __typename\n    ...ListingSellerInfoFragment\n  }\n  listingStatus: publicStatus\n  updatedAtMs\n  transactionProps {\n    __typename\n    isOfferable\n    auction {\n      __typename\n      isSuddenDeath\n    }\n  }\n  product {\n    __typename\n    id\n    key\n    updatedAtMs\n    subtitle\n  }\n  breakInfo: break {\n    __typename\n    id\n  }\n  activeTimedListingEvent {\n    __typename\n    ...TimedListingEventFragment\n  }\n  upcomingTimedListingEvent {\n    __typename\n    ...TimedListingEventFragment\n  }\n  variantEnabled\n}\nfragment MoneyFragment on Money @attribution(owner: \"app-platform\") {\n  __typename\n  amount\n  currency\n}\nfragment ListingSellerInfoFragment on PublicUserNode @attribution(owner: \"selling\") {\n  __typename\n  id\n  username\n  sellerRating {\n    __typename\n    overall\n  }\n  profileImage {\n    __typename\n    key\n    bucket\n  }\n  isLive\n  premierShopStatus {\n    __typename\n    ...PremierShopStatusFragment\n  }\n}\nfragment PremierShopStatusFragment on PremierShopStatus @attribution(owner: \"app-platform\") {\n  __typename\n  isPremierShop\n}\nfragment TimedListingEventFragment on TimedListingEvent @attribution(owner: \"selling\") {\n  __typename\n  id\n  type\n  startsAtMs\n  endsAtMs\n  isRunning\n  isStartable\n  ... on FlashSaleListingEvent {\n    __typename\n    discountType\n    durationSeconds\n    originalPrice {\n      __typename\n      ...MoneyFragment\n    }\n    discountPrice {\n      __typename\n      ...MoneyFragment\n    }\n    discountPercent\n    isAvailableForFullPrice\n  }\n}\nfragment ListingInventoryActions on ListingNode @attribution(owner: \"selling\") {\n  __typename\n  inventoryActions {\n    __typename\n    actionType\n    enabled\n  }\n}\nfragment DefaultFilterAndSortOptions on FilterAndSortOptions @attribution(owner: \"app-platform\") {\n  __typename\n  filters {\n    __typename\n    field\n    displayField\n    displayStyle\n    selectionType\n    options {\n      __typename\n      maxAllowedMultiselect\n      allowedValues {\n        __typename\n        ...FilterValueFragment\n      }\n      allowedRange {\n        __typename\n        minimum\n        maximum\n      }\n    }\n  }\n  sorts {\n    __typename\n    displayField\n    field\n    direction\n    isSelected\n  }\n  quickAddRefinements {\n    __typename\n    flatFilterDisplay {\n      __typename\n      field\n      option {\n        __typename\n        ...FilterValueFragment\n      }\n    }\n    dropdownFilterDisplay {\n      __typename\n      displayField\n      field\n      displayStyle\n      selectionType\n      options {\n        __typename\n        maxAllowedMultiselect\n        allowedValues {\n          __typename\n          ...FilterValueFragment\n        }\n        allowedRange {\n          __typename\n          minimum\n          maximum\n        }\n      }\n    }\n    dropdownSortDisplay {\n      __typename\n      displayField\n      field\n      direction\n    }\n  }\n}\nfragment FilterValueFragment on FilterValue @attribution(owner: \"app-platform\") {\n  __typename\n  displayValue\n  displaySublabelValue\n  value\n  section\n  numResults\n  isSelected\n  directDescendantValues\n}",
        "variables": {
            "after": after,
            "filters": [],
            "first": limit,
            "query": query,
            "sort": {},
            "statuses": [
                "ACTIVE"
            ],
            "excludedLivestreamID": null
        }
    }
    let retryCount = 0;
    let httpsAgent = await utils.getHttpsProxyAgent(wnUserId, MARKETS.whatnot);
    while(true) {
        try {
            const resp = await axios.post(url, params, { headers, httpsAgent });
            const { data, errors } = resp.data;
            if (errors?.length > 0) {
                throw new Error(errors[0].message);
            }
            return data?.me?.inventory;
        } catch (e) {
            if ((e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT' || e.code === 'ERR_BAD_RESPONSE' 
                || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 502 || e.response?.status === 503 || e.response?.status === 504 || e.response?.status === 500 
                || e.response?.status === 429 || e.response?.status === 407) && retryCount < 3) {
                if (retryCount % 2 === 1) {
                    // Need to try again with another proxy
                    httpsAgent = await utils.updateProxy(wnUserId, MARKETS.whatnot);
                } else {
                    await utils.waitInMilliSec(2000);
                }
                retryCount ++;
                continue;
            } else if ((e.response?.status === 401 || e.response?.data?.msg=='Invalid token' ) && retryCount < 3) {
                try {
                    const newToken = await this.refreshToken(wnUserId, sessionId)
                    accessToken = newToken.accessToken;
                    cookie = newToken.cookie;
                    headers['authorization'] = 'Bearer ' + accessToken;
                    headers['cookie'] = cookie;
                } catch (e) {
                    throw e;
                }
                retryCount ++;
                continue;
            }
            throw e;
        }
    }
}

exports.getWhatnotLinkedAccounts = async (req, res) => {
    try {
        const validateResp = await utils.validateRequestBody(req.query, ['userId']);
        if (!validateResp.success) {
            return res.status(400).json(validateResp);
        }
        const { userId } = req.query;
        const sql = 'SELECT id, wnUserId, wnUsername, country, refreshToken, isExpired FROM whatnot_accounts WHERE userId=?'
        const [accounts] = await promisePool.query(sql, [userId]);
        return res.json({ success: true, data: accounts })
    } catch (e) {
        return res.status(400).json({ success: false, message: e.message });
    }
}

exports.updateSelectedWhatnot = async (req, res) => {
    try {
        const validateResp = await utils.validateRequestBody(req.body, ['userId', 'wnUserId']);
        if (!validateResp.success) {
            return res.status(400).json(validateResp);
        }
        const { userId, wnUserId } = req.body;
        let sql = 'UPDATE whatnot_accounts SET selected=0 WHERE userId=? AND selected=1'
        await promisePool.query(sql, [userId]);

        sql = 'UPDATE whatnot_accounts SET selected=1 WHERE userId=? AND wnUserId=?'
        await promisePool.query(sql, [userId, wnUserId]);
        return res.json({ success: true })
    } catch (e) {
        return res.status(400).json({ success: false, message: e.message });
    }
}

exports.getWhatnotAutomationSettings = async (req, res) => {
    try {
        const validateResp = await utils.validateRequestBody(req.query, ['wnUserId']);
        if (!validateResp.success) {
            return res.status(400).json(validateResp);
        }
        const { wnUserId } = req.query;
        let sql = `SELECT wnUsername, userId FROM whatnot_accounts WHERE wnUserId=?`;

        const [accounts] = await promisePool.query(sql, [wnUserId]);
        if (accounts.length === 0) {
            return res.status(400).json({ success: false, message: "Cannot find the Whatnot account." });
        }
        
        const { wnUsername, userId } = accounts[0];
        
        const isEnabled = await utils.getStatusAutomation(userId, MARKETS.whatnot, wnUsername);

        if (!isEnabled) {
            return res.status(400).json({ success: false, message: "Automation is currently not enabled for this Whatnot account. Kindly enable it." });
        }

        sql = 'SELECT * FROM whatnot_automation_settings WHERE wnUserId=?';
        const [results] = await promisePool.query(sql, [wnUserId]);
        
        return res.json({ success: true, data: results[0] ?? {} })
    } catch (e) {
        return res.status(400).json({ success: false, message: e.message });
    }
}

exports.updateWhatnotAutomationSettings = async (req, res) => {
  try {
    const validateResp = await utils.validateRequestBody(req.body, [
      'userId', 
      'wnUserId', 
      'follow', 
      'followBack',
      'unfollow',
    ]);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { 
      userId, 
      wnUserId, 
      follow, 
      followBack,
      followViewers,
      followForYou,
      unfollow,
      unfollowWithBlacklist,
      unfollowByCategories,
      followBlacklist,
      followCategories
    } = req.body;

    let sql = `SELECT wnUsername FROM whatnot_accounts WHERE wnUserId=?`;

    const [accounts] = await promisePool.query(sql, [wnUserId]);
    if (accounts.length === 0) {
      return res.status(400).json({ success: false, message: "Cannot find the Whatnot account." });
    }
    const { wnUsername } = accounts[0];

    const isEnabled = await utils.getStatusAutomation(userId, MARKETS.whatnot, wnUsername);

    if (!isEnabled) {
      return res.status(400).json({ success: false, message: "Please enable Whatnot automation to use Follow feature." });
    }

    sql = 'INSERT INTO whatnot_automation_settings (userId, wnUserId, follow, followBack, followViewers, followForYou, unfollow, unfollowWithBlacklist, unfollowByCategories, followBlacklist, followCategories) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' + 
              'ON DUPLICATE KEY UPDATE follow=?, followBack=?, unfollow=?, unfollowWithBlacklist=?, unfollowByCategories=?, followBlacklist=?, followCategories=?';
    let queryParams = [
      userId, 
      wnUserId, 
      follow ?? 0, 
      followBack ?? 0,
      followViewers ?? 1,
      followForYou ?? 1,
      unfollow ?? 0,
      unfollowWithBlacklist ?? 0,
      unfollowByCategories ?? 0,
      followBlacklist,
      followCategories,
      follow ?? 0,
      followBack ?? 0,
      unfollow ?? 0,
      unfollowWithBlacklist ?? 0,
      unfollowByCategories ?? 0,
      followBlacklist,
      followCategories
    ];
    await promisePool.query(sql, queryParams);
    return res.json({ success: true });
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getValidWhatnotItemLink = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ['itemURL']);
    if (!validateResp.success) {
        return res.status(400).json(validateResp);
    }
    const { itemURL } = req.query;
    const headers = {
        'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
        'accept-encoding': 'gzip, deflate, br, zstd',
        'accept-language': 'en-US,en;q=0.9',
        'priority': 'u=0, i',
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
    }

    try {
        await axios.get(itemURL, { maxRedirects: 1, headers });    
    } catch (e) {

    }
}

exports.getOldEnoughWhatnotItem = async (wnUserId, wnUsername, maxAge, sessionId, viewId) => {
    try {
        const relistFile = utils.getWhatnotRelistFile(wnUserId);
        const blockedFile = utils.getWhatnotBlockedFile(wnUserId);
        const [relistData, blockedData] = await Promise.all([
            utils.readJsonFromFile(relistFile, 'WN_' + wnUsername, 'getOldEnoughWhatnotItems'),
            utils.readJsonFromFile(blockedFile, 'WN_' + wnUsername, 'getOldEnoughWhatnotItems'),
        ])
        if (blockedData && utils.dateDiffInDays(new Date(blockedData.updatedAt), new Date()) >= 2) {
            await utils.writeJsonToFile(blockedFile, { items: [], updatedAt: new Date() }, 'WN_' + wnUsername, 'getOldEnoughWhatnotItem');
        }
        if (relistData && (relistData.items?.length > 0 || utils.dateDiffInHours(new Date(relistData.updatedAt), new Date()) < 1)) {
            return relistData.items[0];
        }
        let after = null;
        let availableItems = [];
        while(true) {
            let resp = await this.getWhatnotItems(wnUserId, after, null, sessionId, viewId + "_shop");
            if (!resp) break;
            const { pageInfo, edges } = resp;
            let oldItems = edges.map(item => {
                if (!item.node.updatedAtMs ||
                    item.node.listingStatus !== 'ACTIVE' ||
                    blockedData?.items.includes(item.node.id) ||
                    utils.dateDiffInDays(new Date(item.node.updatedAtMs), new Date()) < maxAge) {
                    return null;
                }
                return {
                    id: item.node.id,
                    title: item.node.title,
                    price: item.node.price.amount,
                    currency: item.node.price.currency,
                    createdAt: item.node.updatedAtMs
                }
            })
            oldItems = _.compact(oldItems);
            if (oldItems.length === 0 && pageInfo.hasNextPage) {
                after = pageInfo.endCursor;
                continue;
            }
            availableItems = _.clone(oldItems);
            break;
        }

        //remove relists blacklist items
        let sql = `SELECT itemId as id  FROM relisting_blacklist WHERE marketUserId=? AND market=?`;
        const [results] = await promisePool.query(sql, [`${wnUserId}`, MARKETS.whatnot]);
        availableItems = _.differenceBy(availableItems, results, 'id');
        if (availableItems.length === 0) {
            utils.writeLog('WN_' + wnUsername, 'No old item to relist: ' + JSON.stringify({ maxAge }));
        }
        await utils.writeJsonToFile(relistFile, { items: availableItems, updatedAt: new Date() }, 'WN_' + wnUsername, 'getOldEnoughWhatnotItem');
        return availableItems[0];
    } catch (e) {
        throw e;
    }
}

exports.delistOnWhatnot_api = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.body, ['inventoryId', 'area']);
    if (!validateResp.success) {
        return res.status(400).json(validateResp);
    }
    try {
        const { inventoryId, area } = req.body;
        const resp = await this.delistItemOnWhatnotWithInvenId(inventoryId, area);
        return res.json({ success: true, data: { inventoryId, status: resp.strStatus } });
    } catch (e) {
        let message = e.message;
        if (e.response?.data) {
            message = '[Whatnot] ' + e.response?.data?.msg;
        }
        return res.status(400).json({ success: false, message });
    }
}

exports.getWhatnotItemDetails_api = async (req, res) => {
    const validateRes = await utils.validateRequestBody(req.query, ['itemId', 'wnUserId']);
    if (!validateRes.success) {
        return res.status(400).json(validateRes);
    }
    const { itemId, wnUserId } = req.query;
    try {
        const itemDetails = await this.getWhatnotItemDetails(wnUserId, itemId, uuidv4(), uuidv4());
        return res.json({ success: true, data: itemDetails });
    } catch (e) {
        return res.status(400).json({ success: false, message: e.message });
    }
    
}

exports.getWhatnotCategoryDetails = async (categoryId) => {
    const fullPath = [];
    let sql = 'SELECT * FROM whatnot_categories WHERE categoryId=?'
    const [results] = await promisePool.query(sql, [categoryId]);
    if (results.length === 0) {
        throw new Error(Strings.wnCategoryNotFound);
    }
    let { canCreateListing, leafCategory, hazmatType, categoryLabel, parentId } = results[0];
    fullPath.push(categoryLabel);
    while (true) {
        if (!parentId) {
            break;
        } else {
            sql = 'SELECT categoryLabel, parentId FROM whatnot_categories WHERE categoryId=?'
            const [parentCates] = await promisePool.query(sql, [parentId]);
            fullPath.push(parentCates[0]?.categoryLabel);
            parentId = parentCates[0].parentId;
        }
    }
    return { canCreateListing, leafCategory, hazmatType, fullPath: _.reverse(fullPath), categoryId, categoryLabel };
}

exports.getWhatnotCategoryDetails_api = async (req, res) => {
    const validateRes = await utils.validateRequestBody(req.query, ['categoryId']);
    if (!validateRes.success) {
        return res.status(400).json(validateRes);
    }
    const { categoryId } = req.query;
    try {
        const data = await this.getWhatnotCategoryDetails(categoryId);
        return res.json({ success: true, data });
    } catch (e) {
        return res.status(400).json({ success: false, message: e.message });
    }
}

exports.fillWhatnotCategories = async (req, res) => {
    const { wnUserId, area } = req.body;
    const sessionId = uuidv4();
    const viewId = uuidv4() + "_forYou";
    
    let lv1Categories = await this.getWhatnotCategories(wnUserId, null, sessionId, viewId);
    let lv1CateId = 0;
    while(lv1CateId < lv1Categories.length) {
        const lv1Category = lv1Categories[lv1CateId];
        const sql = `INSERT INTO whatnot_categories (categoryId, categoryLabel, categoryLevel, parentId, hazmatType, leafCategory, canCreateListing) VALUES (?, ?, ?, ?, ?, ?, ?)`
        await promisePool.query(sql, [lv1Category.id, lv1Category.label, 1, null, lv1Category.hazmatType, !lv1Category.subcategories, lv1Category.canCreateListing]);
        if (!lv1Category.subcategories) {
            lv1CateId ++;
            continue;
        }
        const lv2Categories = await this.getWhatnotCategories(wnUserId, lv1Category.id, sessionId, viewId);
        let lv2CateId = 0;
        while(lv2CateId < lv2Categories.length) {
            const lv2Category = lv2Categories[lv2CateId];
            const sql = `INSERT INTO whatnot_categories (categoryId, categoryLabel, categoryLevel, parentId, hazmatType, leafCategory, canCreateListing) VALUES (?, ?, ?, ?, ?, ?, ?)`
            await promisePool.query(sql, [lv2Category.id, lv2Category.label, 2, lv1Category.id, lv2Category.hazmatType, !lv2Category.subcategories, lv2Category.canCreateListing]);
            if (!lv2Category.subcategories) {
                lv2CateId ++;
                continue;
            }
            const lv3Categories = await this.getWhatnotCategories(wnUserId, lv2Category.id, sessionId, viewId);
            let lv3CateId = 0;
            while (lv3CateId < lv3Categories.length) {
                const lv3Category = lv3Categories[lv3CateId];
                const sql = `INSERT INTO whatnot_categories (categoryId, categoryLabel, categoryLevel, parentId, hazmatType, leafCategory, canCreateListing) VALUES (?, ?, ?, ?, ?, ?, ?)`
                await promisePool.query(sql, [lv3Category.id, lv3Category.label, 3, lv2Category.id, lv3Category.hazmatType, !lv3Category.subcategories, lv3Category.canCreateListing]);
                if (!lv3Category.subcategories) {
                    lv3CateId ++;
                    continue;
                }
                const lv4Categories = await this.getWhatnotCategories(wnUserId, lv3Category.id, sessionId, viewId);
                let lv4CateId = 0;
                while (lv4CateId < lv4Categories.length) {
                    const lv4Category = lv4Categories[lv4CateId];
                    const sql = `INSERT INTO whatnot_categories (categoryId, categoryLabel, categoryLevel, parentId, hazmatType, leafCategory, canCreateListing) VALUES (?, ?, ?, ?, ?, ?, ?)`
                    await promisePool.query(sql, [lv4Category.id, lv4Category.label, 4, lv3Category.id, lv4Category.hazmatType, !lv4Category.subcategories, lv4Category.canCreateListing]);
                    if (!lv4Category.subcategories) {
                        lv4CateId ++;
                        continue;
                    }
                    const lv5Categories = await this.getWhatnotCategories(wnUserId, lv4Category.id, sessionId, viewId);
                    let lv5CateId = 0;
                    while (lv5CateId < lv5Categories.length) {
                        const lv5Category = lv5Categories[lv5CateId];
                        const sql = `INSERT INTO whatnot_categories (categoryId, categoryLabel, categoryLevel, parentId, hazmatType, leafCategory, canCreateListing) VALUES (?, ?, ?, ?, ?, ?, ?)`
                        await promisePool.query(sql, [lv5Category.id, lv5Category.label, 5, lv4Category.id, lv5Category.hazmatType, !lv5Category.subcategories, lv5Category.canCreateListing]);
                        if (!lv5Category.subcategories) {
                            lv5CateId ++;
                            continue;
                        }
                        lv5CateId ++;
                    }
                    lv4CateId ++;
                }
                lv3CateId ++;
            }
            lv2CateId ++;
        }
        lv1CateId ++;

    }
    return res.json({ success: true });
}

exports.getWhatnotItemDetails = async (wnUserId, itemId, sessionId, viewId) => {
    let sql = 'SELECT * FROM whatnot_accounts WHERE wnUserId=?'
    const [accounts] = await promisePool.query(sql, [wnUserId]);
    if (accounts.length === 0) {
        throw new Error(Strings.wnAccountNotFound);
    }
    let { accessToken, tokenCreatedAt, cookie, timezone, isExpired } = accounts[0];
    if (isExpired) {
        throw new Error(Strings.wnAccountExpired);
    }
    if ((tokenCreatedAt * 1000 + 300 * 1000) <= Date.now()) {
        // Refresh token
        try {
            const newToken = await this.refreshToken(wnUserId, sessionId)
            accessToken = newToken.accessToken;
            cookie = newToken.cookie;
        } catch (e) {
            throw e;
        }
    }
    const url = "https://api.whatnot.com/graphql/?operationName=EditableListing";
    const headers = {
        'x-system-version': process.env.WHATNOT_SYSTEM_VERSION,
        'x-client-timezone': timezone ?? 'America/New_York',
        'user-agent': process.env.WHATNOT_USER_AGENT,
        'x-whatnot-app-build': process.env.WHATNOT_APP_BUILD,
        'x-apollo-operation-name': 'EditableListing',
        'x-whatnot-app': 'whatnot-ios',
        'apollographql-client-name': 'com.whatnot-apollo-ios',
        'x-whatnot-usgmt': process.env.WHATNOT_USGMT,
        'apollographql-client-version': process.env.WHATNOT_APOLLO_CLIENT_VERSION,
        'x-system-name': 'iOS',
        'x-whatnot-app-version': process.env.WHATNOT_APP_VERSION,
        'authorization': 'Bearer ' + accessToken,
        'accept-language': 'en-US',
        'x-whatnot-view-id': viewId,
        'content-type': 'application/json',
        'x-whatnot-app-session-id': sessionId,
        'accept': '*/*',
        'x-apollo-operation-type': 'query',
        'accept-encoding': 'gzip, deflate, br',
        'cookie': cookie
    }
    const params = {
        "operationName": "EditableListing",
        "query": "query EditableListing($listingId: ID!) @attribution(owner: \"selling\") {\n  listing: getListing(id: $listingId) {\n    __typename\n    ...EditableListingTileFragment\n  }\n}\nfragment EditableListingTileFragment on ListingNode @attribution(owner: \"selling\") {\n  __typename\n  ...ListingFragment\n  ...ManageableListingFragment\n  product {\n    __typename\n    id\n    shippingProfile {\n      __typename\n      id\n    }\n    hazmatType\n  }\n  salesChannels {\n    __typename\n    ...SalesChannelFragment\n  }\n  reservedForSalesChannel\n  updatedAtMs\n  isEditable\n  isQuickAdd\n  sku\n  costPerItem {\n    __typename\n    ...MoneyFragment\n  }\n  transactionProps {\n    __typename\n    purchaseLimits {\n      __typename\n      limit\n      type\n    }\n  }\n  ...ManageableListingFragment\n  activeTimedListingEvent {\n    __typename\n    ...TimedListingEventFragment\n  }\n  upcomingTimedListingEvent {\n    __typename\n    ...TimedListingEventFragment\n  }\n  variants {\n    __typename\n    id\n    title\n    quantity\n  }\n}\nfragment ListingFragment on ListingNode @attribution(owner: \"app-platform\") {\n  __typename\n  ...ListingBaseFragment\n  breakInfo: break {\n    __typename\n    ...BreakFragment\n  }\n  breakSpot {\n    __typename\n    id\n    title\n  }\n}\nfragment ListingBaseFragment on ListingNode @attribution(owner: \"app-platform\") {\n  __typename\n  id\n  uuid\n  title\n  subtitle\n  listingStatus: publicStatus\n  price {\n    __typename\n    ...MoneyFragment\n  }\n  conditionName\n  productId: productIdV2\n  description\n  quantity\n  images {\n    __typename\n    ...ListingImageFragment\n  }\n  videos {\n    __typename\n    id\n    duration\n    thumbnailUrl\n    url\n    hasAudioTrack\n  }\n  isLive\n  listingLabels: labels\n  isSaved: userBookmark\n  bookmarkCount: totalBookmarks\n  livestreamStartTime\n  shippingDetails\n  category {\n    __typename\n    id\n    label\n  }\n  transactionType\n  user {\n    __typename\n    ...ListingUserFragment\n  }\n  listingAttributeValues {\n    __typename\n    value\n    unit\n    attribute {\n      __typename\n      id\n      key\n      label\n      valueType\n    }\n  }\n  transactionProps {\n    __typename\n    isOfferable\n    giveaway {\n      __typename\n      onlyFollowers\n      onlyDomestic\n      buyerAppreciation\n      buyerAppreciationSellerRules\n    }\n    auction {\n      __typename\n      durationSeconds\n      isSuddenDeath\n    }\n  }\n  asyncAuctionInfo: auctionInfo {\n    __typename\n    channelId\n    bidCount\n    endTime\n    currentPrice {\n      __typename\n      ...MoneyFragment\n    }\n  }\n  variantEnabled\n}\nfragment MoneyFragment on Money @attribution(owner: \"app-platform\") {\n  __typename\n  amount\n  currency\n}\nfragment ListingImageFragment on ListingImage @attribution(owner: \"app-platform\") {\n  __typename\n  id\n  url\n  key\n  bucket\n  label\n}\nfragment ListingUserFragment on PublicUserNode @attribution(owner: \"app-platform\") {\n  __typename\n  id\n  username\n  isBlockingMe\n  isBlockedByMe\n  canBeMessagedByMe\n  sellerRating {\n    __typename\n    overall\n    numReviews\n  }\n  profileImage {\n    __typename\n    url\n    key\n    bucket\n  }\n  isLive\n  premierShopStatus {\n    __typename\n    ...PremierShopStatusFragment\n  }\n}\nfragment PremierShopStatusFragment on PremierShopStatus @attribution(owner: \"app-platform\") {\n  __typename\n  isPremierShop\n}\nfragment BreakFragment on Break @attribution(owner: \"app-platform\") {\n  __typename\n  id\n  title\n  description\n  format\n  status\n  listingId\n  createdAt\n  totalBreakSpots\n  filledBreakSpots\n  spotType\n  defaultTransactionType\n}\nfragment ManageableListingFragment on ListingNode @attribution(owner: \"selling\") {\n  __typename\n  ...ListingInventoryActions\n  order {\n    __typename\n    id\n    uuid\n  }\n  commentsEnabled\n}\nfragment ListingInventoryActions on ListingNode @attribution(owner: \"selling\") {\n  __typename\n  inventoryActions {\n    __typename\n    actionType\n    enabled\n  }\n}\nfragment SalesChannelFragment on SalesChannelInfo @attribution(owner: \"app-platform\") {\n  __typename\n  type\n  channelId\n  meta {\n    __typename\n    type\n    id\n  }\n}\nfragment TimedListingEventFragment on TimedListingEvent @attribution(owner: \"selling\") {\n  __typename\n  id\n  type\n  startsAtMs\n  endsAtMs\n  isRunning\n  isStartable\n  ... on FlashSaleListingEvent {\n    __typename\n    discountType\n    durationSeconds\n    originalPrice {\n      __typename\n      ...MoneyFragment\n    }\n    discountPrice {\n      __typename\n      ...MoneyFragment\n    }\n    discountPercent\n    isAvailableForFullPrice\n  }\n}",
        "variables": {
            "listingId": itemId
        }
    }
    let retryCount = 0;
    let httpsAgent = await utils.getHttpsProxyAgent(wnUserId, MARKETS.whatnot);
    while(true) {
        try {
            const resp = await axios.post(url, params, { headers, httpsAgent })
            const { data, errors } = resp.data;
            if (errors?.length > 0) {
                throw new Error(errors[0].message);
            }
            if (!data?.listing) {
                throw new Error(Strings.wnItemNotFound)
            }
            return data?.listing;
        } catch (e) {
            if ((e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT' || e.code === 'ERR_BAD_RESPONSE' 
                || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 502 || e.response?.status === 503 || e.response?.status === 504 || e.response?.status === 500 
                || e.response?.status === 429 || e.response?.status === 407) && retryCount < 3) {
                if (retryCount % 2 === 1) {
                    // Need to try again with another proxy
                    httpsAgent = await utils.updateProxy(wnUserId, MARKETS.whatnot);
                } else {
                    await utils.waitInMilliSec(2000);
                }
                retryCount ++;
                continue;
            } else if ((e.response?.status === 401 || e.response?.data?.msg=='Invalid token' ) && retryCount < 3) {
                try {
                    const newToken = await this.refreshToken(wnUserId, sessionId)
                    accessToken = newToken.accessToken;
                    cookie = newToken.cookie;
                    headers['authorization'] = 'Bearer ' + accessToken;
                    headers['cookie'] = cookie;
                } catch (e) {
                    throw e;
                }
                retryCount ++;
                continue;
            }
            throw new Error(e.response?.data?.msg ?? e.message);
        }
    }
    
}

exports.relistWhatnotItem = async (wnUserId, itemDetails, sessionId, viewId, skipItemsWithLikes) => {
    let sql = 'SELECT * FROM whatnot_accounts WHERE wnUserId=?'
    const [accounts] = await promisePool.query(sql, [wnUserId]);
    if (accounts.length === 0) {
        throw new Error(Strings.wnAccountNotFound);
    }
    let { wnUsername, accessToken, tokenCreatedAt, cookie, timezone, isExpired } = accounts[0];
    if (isExpired) {
        throw new Error(Strings.wnAccountExpired);
    }
    if ((tokenCreatedAt * 1000 + 300 * 1000) <= Date.now()) {
        // Refresh token
        try {
            const newToken = await this.refreshToken(wnUserId, sessionId)
            accessToken = newToken.accessToken;
            cookie = newToken.cookie;
        } catch (e) {
            throw e;
        }
    }
    const downloadDir = 'public/relists/whatnot/' + wnUserId + '/' + itemDetails.id;
    await fs.ensureDir(downloadDir);
    try {
        if (itemDetails && itemDetails.listingStatus !== "ACTIVE") {
            utils.writeLog("WN_" + wnUsername, "Item is not active " + JSON.stringify({ itemId: itemDetails.id }));
            throw new Error("The item is not for sale.")
        }
        // check the item likes
        if (skipItemsWithLikes && itemDetails.bookmarkCount) {
            throw new Error(Strings.skipRelistingForLikes);
        }
        const me = await this.getMyUserData(wnUserId, sessionId, viewId);
        if (!me.canGoLive) {
            throw new Error("Your relisting cannot go live for some reason. Please check it on the official whatnot app.");
        }
        
        const fileNames = await Bluebird.map(_.flatten([itemDetails.images, itemDetails.videos]), async asset => {
            let retryCount = 0;
            while (true) {
                try {
                    if (asset['__typename'] === "ListingImage") {
                        const fileName = _.last(_.split(asset.key, '/'));
                        await utils.downloadFile(asset.url, downloadDir, fileName)
                        return fileName;
                    } else if (asset['__typename'] === "Video") {
                        const fileName = asset.id + ".mp4";
                        await new Promise((res, rej) => {
                            ffmpeg(asset.url).toFormat("mp4").keepDAR().saveToFile(downloadDir + "/" + fileName).on("end", () => {
                                res()
                            }).on("error", (e) => {
                                rej(e);
                            })
                        })
                        return fileName;
                    }
                } catch (e) {
                    if (retryCount > 2) {
                        throw e;
                    }
                    retryCount ++;
                }
            }
        });
        
        if (fileNames.indexOf(undefined) !== -1) {
            throw new Error(Strings.retryRelisting);
        }
        viewId = uuidv4();
        const imgFileNames = fileNames.filter(fN => {
            const fileExt = _.last(fN.split("."));
            return IMAGE_EXTENSIONS.includes(_.toLower(fileExt));
        });
        const videoFileNames = fileNames.filter(fN => {
            const fileExt = _.last(fN.split("."));
            return VIDEO_EXTENSIONS.includes(_.toLower(fileExt));
        })
        let imageIds = [], videoIds = [];
        if (imgFileNames.length > 0) {
            imageIds = await this.uploadImagesOnWhatnot(wnUserId, downloadDir, imgFileNames, sessionId, viewId)
        }
        if (videoFileNames.length > 0) {
            videoIds = await this.uploadVideoOnWhatnot(wnUserId, downloadDir, videoFileNames[0], sessionId, viewId);
        }
        let url = "https://api.whatnot.com/graphql/?operationName=CreateListing"
        const headers = {
            'x-whatnot-marketplace-session-id': uuidv4(),
            'x-system-version': process.env.WHATNOT_SYSTEM_VERSION,
            'x-client-timezone': timezone ?? 'America/New_York',
            'user-agent': process.env.WHATNOT_USER_AGENT,
            'x-whatnot-app-build': process.env.WHATNOT_APP_BUILD,
            'x-apollo-operation-name': 'CreateListing',
            'x-whatnot-app': 'whatnot-ios',
            'apollographql-client-name': 'com.whatnot-apollo-ios',
            'x-whatnot-usgmt': process.env.WHATNOT_USGMT,
            'apollographql-client-version': process.env.WHATNOT_APOLLO_CLIENT_VERSION,
            'x-system-name': 'iOS',
            'x-whatnot-app-version': process.env.WHATNOT_APP_VERSION,
            'authorization': 'Bearer ' + accessToken,
            'accept-language': 'en-US',
            'x-whatnot-view-id': viewId,
            'content-type': 'application/json',
            'x-whatnot-app-session-id': sessionId,
            'accept': '*/*',
            'x-apollo-operation-type': 'mutation',
            'accept-encoding': 'gzip, deflate, br',
            'cookie': cookie
        }
        if (itemDetails.costPerItem) {
            delete itemDetails.costPerItem['__typename'];
        }
        if (itemDetails.price) {
            delete itemDetails.price['__typename'];
        }
        if (itemDetails.transactionProps) {
            delete itemDetails.transactionProps['__typename'];
            if (itemDetails.transactionProps.auction) {
                delete itemDetails.transactionProps.auction['__typename'];
            }
        }
        
        const variables = {
            "categoryId": itemDetails.category?.id,
            "costPerItem": itemDetails.costPerItem,
            "description": itemDetails.description,
            "hazmatType": itemDetails.product?.hazmatType,
            "images": imageIds,
            "isPartialSave": false,
            "isQuickAdd": false,
            "listIndividually": false,
            "price": itemDetails.price ? { amount: itemDetails.price.amount, currency: itemDetails.price.currency } : null,
            "productAttributeValues": itemDetails.listingAttributeValues?.map(attr => ({ id: attr.attribute.id, value: attr.value })),
            "quantity": itemDetails.quantity,
            "reservedForSalesChannel": itemDetails.reservedForSalesChannel,
            "salesChannels": itemDetails.salesChannels?.map(c => ({ id: c.channelId, type: c.type })),
            "shippingProfileId": itemDetails.product?.shippingProfile.id,
            "sku": itemDetails.sku,
            "title": itemDetails.title,
            "transactionProps": itemDetails.transactionProps,
            "transactionType": itemDetails.transactionType,
            "uuid": uuidv4(),
            "videoIds": videoIds,
            "weight": null
        };
        const params = {
            "operationName": "CreateListing",
            "query": "mutation CreateListing($uuid: ID!, $title: String!, $description: String, $transactionType: ListingTransactionType!, $price: MoneyInput, $salesChannels: [SalesChannelInfoInput], $productAttributeValues: [ProductAttributeValueInput], $transactionProps: TransactionPropsInput, $quantity: Int!, $images: [ListingImageInput], $videoIds: [ID!], $listIndividually: Boolean, $categoryId: ID, $shippingProfileId: ID, $weight: WeightInput, $isQuickAdd: Boolean, $hazmatType: HazmatLabelType, $reservedForSalesChannel: ReservedForSalesChannelType, $isPartialSave: Boolean, $costPerItem: MoneyInput, $timedListingEvent: TimedListingEventInput, $sku: String, $variants: [ListingVariantInput!], $productLookupId: ID) @attribution(owner: \"selling\") {\n  createListing(uuid: $uuid, title: $title, description: $description, transactionType: $transactionType, transactionProps: $transactionProps, price: $price, salesChannels: $salesChannels, productAttributeValues: $productAttributeValues, quantity: $quantity, images: $images, videoIds: $videoIds, listIndividually: $listIndividually, categoryId: $categoryId, shippingProfileId: $shippingProfileId, weight: $weight, isQuickAdd: $isQuickAdd, hazmatType: $hazmatType, reservedForSalesChannel: $reservedForSalesChannel, isPartialSave: $isPartialSave, costPerItem: $costPerItem, timedListingEvent: $timedListingEvent, sku: $sku, variants: $variants, metadata: {productLookupId: $productLookupId}) {\n    __typename\n    listingNode {\n      __typename\n      ...ListingFragment\n    }\n    error\n  }\n}\nfragment ListingFragment on ListingNode @attribution(owner: \"app-platform\") {\n  __typename\n  ...ListingBaseFragment\n  breakInfo: break {\n    __typename\n    ...BreakFragment\n  }\n  breakSpot {\n    __typename\n    id\n    title\n  }\n}\nfragment ListingBaseFragment on ListingNode @attribution(owner: \"app-platform\") {\n  __typename\n  id\n  uuid\n  title\n  subtitle\n  listingStatus: publicStatus\n  price {\n    __typename\n    ...MoneyFragment\n  }\n  conditionName\n  productId: productIdV2\n  description\n  quantity\n  images {\n    __typename\n    ...ListingImageFragment\n  }\n  videos {\n    __typename\n    id\n    duration\n    thumbnailUrl\n    url\n    hasAudioTrack\n  }\n  isLive\n  listingLabels: labels\n  isSaved: userBookmark\n  bookmarkCount: totalBookmarks\n  livestreamStartTime\n  shippingDetails\n  category {\n    __typename\n    id\n    label\n  }\n  transactionType\n  user {\n    __typename\n    ...ListingUserFragment\n  }\n  listingAttributeValues {\n    __typename\n    value\n    unit\n    attribute {\n      __typename\n      id\n      key\n      label\n      valueType\n    }\n  }\n  transactionProps {\n    __typename\n    isOfferable\n    giveaway {\n      __typename\n      onlyFollowers\n      onlyDomestic\n      buyerAppreciation\n      buyerAppreciationSellerRules\n    }\n    auction {\n      __typename\n      durationSeconds\n      isSuddenDeath\n    }\n  }\n  asyncAuctionInfo: auctionInfo {\n    __typename\n    channelId\n    bidCount\n    endTime\n    currentPrice {\n      __typename\n      ...MoneyFragment\n    }\n  }\n  variantEnabled\n}\nfragment MoneyFragment on Money @attribution(owner: \"app-platform\") {\n  __typename\n  amount\n  currency\n}\nfragment ListingImageFragment on ListingImage @attribution(owner: \"app-platform\") {\n  __typename\n  id\n  url\n  key\n  bucket\n  label\n}\nfragment ListingUserFragment on PublicUserNode @attribution(owner: \"app-platform\") {\n  __typename\n  id\n  username\n  isBlockingMe\n  isBlockedByMe\n  canBeMessagedByMe\n  sellerRating {\n    __typename\n    overall\n    numReviews\n  }\n  profileImage {\n    __typename\n    url\n    key\n    bucket\n  }\n  isLive\n  premierShopStatus {\n    __typename\n    ...PremierShopStatusFragment\n  }\n}\nfragment PremierShopStatusFragment on PremierShopStatus @attribution(owner: \"app-platform\") {\n  __typename\n  isPremierShop\n}\nfragment BreakFragment on Break @attribution(owner: \"app-platform\") {\n  __typename\n  id\n  title\n  description\n  format\n  status\n  listingId\n  createdAt\n  totalBreakSpots\n  filledBreakSpots\n  spotType\n  defaultTransactionType\n}",
            "variables": variables
        }
        let retryCount = 0;
        let httpsAgent = await utils.getHttpsProxyAgent(wnUserId, MARKETS.whatnot);
        while(true) {
            try {
                const resp = await axios.post(url, params, { headers, httpsAgent });
                const { data, errors } = resp.data;
                if (errors?.length > 0) {
                    throw new Error(errors[0]?.message)
                }
                const listing = data?.createListing?.listingNode;
                if (!listing?.id) {
                    throw new Error(Strings.errRetry);
                }
                return { id: listing.id, title: listing.title, picture: listing.images[0]?.url }
            } catch (e) {
                if ((e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT' || e.code === 'ERR_BAD_RESPONSE' 
                || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 502 || e.response?.status === 503 || e.response?.status === 504 || e.response?.status === 500 
                || e.response?.status === 429 || e.response?.status === 407) && retryCount < 3) {
                    if (retryCount % 2 === 1) {
                        // Need to try again with another proxy
                        httpsAgent = await utils.updateProxy(wnUserId, MARKETS.whatnot);
                    } else {
                        await utils.waitInMilliSec(2000);
                    }
                    retryCount ++;
                    continue;
                }
                throw new Error(e.response?.data?.msg ?? e.message);
            }
        }
    } catch (e) {
        throw e;
    } finally {
        fs.rm(downloadDir, { recursive: true, force: true })
    }
}

exports.delistItemOnWhatnotWithInvenId = async (inventoryId, area, mode='delist') => {
    let sql = 'SELECT inventory.listedMarkets, inventory.incompleteMarkets, inventory.delistFailedMarkets, wa.wnUserId, wa.wnUsername ' + 
              'FROM inventory LEFT JOIN whatnot_accounts wa ON (inventory.userId=wa.userId) WHERE inventory.id=? AND wa.country=?;';
    sql += 'SELECT listedId FROM whatnot_inventory WHERE inventoryId=? AND area=?;'
    
    const [results] = await promisePool.query(sql, [inventoryId, area, inventoryId, area])
    if (results[0].length === 0 || results[1].length === 0){
      throw new Error(Strings.invItemNotFound);
    }
    let { wnUserId, wnUsername, listedMarkets, incompleteMarkets, delistFailedMarkets } = results[0][0];
    const {listedId} = results[1][0];
    let arrListedMarkets = listedMarkets ? JSON.parse(listedMarkets) : [];
    let arrIncompleteMarkets = incompleteMarkets ? JSON.parse(incompleteMarkets) : [];
    let arrDelistFailedMarkets = delistFailedMarkets ? JSON.parse(delistFailedMarkets) : [];
    const delistMarket = `${MARKETS.whatnot}_${area}`
    arrListedMarkets = arrListedMarkets.filter(item=> item !== delistMarket);
    arrIncompleteMarkets.push(delistMarket);
    const strStatus = arrListedMarkets.length > 0 ? LISTING_STATUS.active : LISTING_STATUS.draft;
    if (!listedId) {
      sql = 'UPDATE inventory SET status=?, listedMarkets=?, incompleteMarkets=? WHERE id=?;';
      pool.query(sql, [strStatus, JSON.stringify(arrListedMarkets), JSON.stringify(arrIncompleteMarkets), inventoryId])
      return { strStatus };
    }
    try {
      await this.delistItemOnWhatnot(wnUserId, listedId, uuidv4(), uuidv4());
    
      sql = 'UPDATE whatnot_inventory SET listedId=NULL, existing=0, delistStatus=? WHERE inventoryId=? AND area=?'
      pool.query(sql, [`delisted: ${listedId}`, inventoryId, area]);
  
      if (mode === 'delist'){
        sql = 'UPDATE inventory SET status=?, listedMarkets=?, incompleteMarkets=? WHERE id=?;';
        pool.query(sql, [strStatus, JSON.stringify(arrListedMarkets), JSON.stringify(arrIncompleteMarkets), inventoryId]);
      }
      if (arrDelistFailedMarkets.includes(delistMarket)) {
        arrDelistFailedMarkets = arrDelistFailedMarkets.filter(item=> item !== delistMarket);
        sql = 'UPDATE inventory SET delistFailedMarkets=? WHERE id=?;';
        pool.query(sql, [JSON.stringify(arrDelistFailedMarkets), inventoryId]);
      }
      return { strStatus };
    } catch(e) {
      console.log(e, { method: 'delistItemOnWhatnotWithInvenId' });
      if ((mode === 'sold') && (e.message !== '')) {
        const delistFailedFile = utils.getWhatnotDelistFailedFile();
        let data = [{ date: moment().tz('America/New_York').format('YYYY-MM-DD HH:mm:ss'), wnUserId, inventoryId, area, itemId: listedId, failedReason: e.message }];
        if (await fs.exists(delistFailedFile)) {
          const oldData = await utils.readJsonFromFile(delistFailedFile, 'WN_' + wnUsername, 'delistItemOnWhatnotWithInvenId');
          data = [...data, ...oldData];
        }
        await utils.writeJsonToFile(delistFailedFile, data, 'WN_' + wnUsername, 'delistItemOnWhatnotWithInvenId');
      }
      throw e;
    }
}

exports.delistItemOnWhatnot = async (wnUserId, itemId, sessionId, viewId) => {
    let sql = 'SELECT * FROM whatnot_accounts WHERE wnUserId=?'
    const [accounts] = await promisePool.query(sql, [wnUserId]);
    if (accounts.length === 0) {
        throw new Error(Strings.wnAccountNotFound);
    }
    let { accessToken, tokenCreatedAt, cookie, timezone, isExpired } = accounts[0];
    if (isExpired) {
        throw new Error(Strings.wnAccountExpired);
    }
    if ((tokenCreatedAt * 1000 + 300 * 1000) <= Date.now()) {
        // Refresh token
        try {
            const newToken = await this.refreshToken(wnUserId, sessionId)
            accessToken = newToken.accessToken;
            cookie = newToken.cookie;
        } catch (e) {
            throw e;
        }
    }
    const url = "https://api.whatnot.com/graphql/?operationName=SellerBulkListingAction";
    const headers = {
        'x-system-version': process.env.WHATNOT_SYSTEM_VERSION,
        'x-client-timezone': timezone ?? 'America/New_York',
        'user-agent': process.env.WHATNOT_USER_AGENT,
        'x-whatnot-app-build': process.env.WHATNOT_APP_BUILD,
        'x-apollo-operation-name': 'SellerBulkListingAction',
        'x-whatnot-app': 'whatnot-ios',
        'apollographql-client-name': 'com.whatnot-apollo-ios',
        'x-whatnot-usgmt': process.env.WHATNOT_USGMT,
        'apollographql-client-version': process.env.WHATNOT_APOLLO_CLIENT_VERSION,
        'x-system-name': 'iOS',
        'x-whatnot-app-version': process.env.WHATNOT_APP_VERSION,
        'authorization': 'Bearer ' + accessToken,
        'accept-language': 'en-US',
        'x-whatnot-view-id': viewId,
        'content-type': 'application/json',
        'x-whatnot-app-session-id': sessionId,
        'accept': '*/*',
        'x-apollo-operation-type': 'mutation',
        'accept-encoding': 'gzip, deflate, br',
        'cookie': cookie
    }
    const params = {
        "operationName": "SellerBulkListingAction",
        "query": "mutation SellerBulkListingAction($ids: [ID!]!, $action: String!) @attribution(owner: \"selling\") {\n  sellerBulkListingAction(action: $action, ids: $ids) {\n    __typename\n    listingNode {\n      __typename\n      id\n      listingStatus: publicStatus\n      ...ListingInventoryActions\n    }\n    error\n  }\n}\nfragment ListingInventoryActions on ListingNode @attribution(owner: \"selling\") {\n  __typename\n  inventoryActions {\n    __typename\n    actionType\n    enabled\n  }\n}",
        "variables": {
            "action": "delete",
            "ids": [
                itemId
            ]
        }
    }
    let retryCount = 0;
    let httpsAgent = await utils.getHttpsProxyAgent(wnUserId, MARKETS.whatnot);
    while(true) {
        try {
            const resp = await axios.post(url, params, { headers, httpsAgent });
            const { errors } = resp.data;
            if (errors?.length > 0) {
                throw new Error(errors[0].message);
            }
            return;
        } catch (e) {
            if ((e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT' || e.code === 'ERR_BAD_RESPONSE' 
                || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 502 || e.response?.status === 503 || e.response?.status === 504 || e.response?.status === 500 
                || e.response?.status === 429 || e.response?.status === 407) && retryCount < 3) {
                if (retryCount % 2 === 1) {
                    // Need to try again with another proxy
                    httpsAgent = await utils.updateProxy(wnUserId, MARKETS.whatnot);
                } else {
                    await utils.waitInMilliSec(2000);
                }
                retryCount ++;
                continue;
            } else if ((e.response?.status === 401 || e.response?.data?.msg=='Invalid token' ) && retryCount < 3) {
                try {
                    const newToken = await this.refreshToken(wnUserId, sessionId)
                    accessToken = newToken.accessToken;
                    cookie = newToken.cookie;
                    headers['authorization'] = 'Bearer ' + accessToken;
                    headers['cookie'] = cookie;
                } catch (e) {
                    throw e;
                }
                retryCount ++;
                continue;
            }
            throw new Error(e.response?.data?.msg ?? e.message);
        }
    }
}

exports.runWhatnotRelist = async (wnUserId, wnUsername, maxAge, skipItemsWithLikes) => {
    const relistFile = utils.getWhatnotRelistFile(wnUserId);
    let oldItem;
    try {
        const sessionId = uuidv4();
        const viewId = uuidv4();
        oldItem = await this.getOldEnoughWhatnotItem(wnUserId, wnUsername, maxAge, sessionId, viewId);
        if (oldItem?.id) {
            if (await fs.exists(relistFile)) {
                const data = await utils.readJsonFromFile(relistFile, 'WN_' + wnUsername, 'scheduleWhatnotRelists');
                if (data && data.items.length > 0) {
                    await utils.writeJsonToFile(relistFile, { updatedAt: data.updatedAt, items: data.items.filter(item => item.id !== oldItem.id) })
                }
            }
            oldItem = await this.getWhatnotItemDetails(wnUserId, oldItem.id, sessionId, viewId);
            const { id: newItemId, title, picture } = await this.relistWhatnotItem(wnUserId, oldItem, sessionId, viewId, skipItemsWithLikes);
            try {
                await this.delistItemOnWhatnot(wnUserId, oldItem.id, sessionId, viewId);
                return { success: true, data: { oldItemId: oldItem.id, newItemId, title, picture } };
            } catch (e) {}
            try {
                await this.delistItemOnWhatnot(wnUserId, newItemId, sessionId, viewId);
                return { success: true }
            } catch (e) {}
            utils.writeLog('WN_' + wnUsername, "Duplicated relisting: " + JSON.stringify({ oldItemId: oldItem.id, newItemId }));
            const duplicatedIdFile = utils.getWhatnotDuplicatedIdFile();
            let data = [{ oldId: oldItem.id, newId: newItemId, wnUserId, duplicatedDate_EST: moment().tz('America/New_York').format('YYYY-MM-DD HH:mm:ss') }];
            if (await fs.exists(duplicatedIdFile)) {
                const oldData = await utils.readJsonFromFile(duplicatedIdFile, 'WN_' + wnUsername, 'delistItemOnWhatnot');
                data = [...data, ...oldData];
            }
            await utils.writeJsonToFile(duplicatedIdFile, data, 'WN_' + wnUsername, 'delistItemOnWhatnot');
            return { success: true };
        } else {
            return { success: true };
        }
    } catch (e) {
        utils.writeLog('WN_' + wnUsername, JSON.stringify(e.response?.data ?? { message: e.message }) + JSON.stringify(oldItem))
        return { success: false, message: e.response?.data?.msg ?? e.message, data: oldItem };
    }
}

exports.getWhatnotSaledItems = async (wnUserId) => {
    let sql = 'SELECT * FROM whatnot_accounts WHERE wnUserId=?'
    const [accounts] = await promisePool.query(sql, [wnUserId]);
    if (accounts.length === 0) {
        return []
    }
    let { wnUsername, accessToken, tokenCreatedAt, cookie, timezone, isExpired } = accounts[0];
    if (isExpired) {
        return []
    }
    const sessionId = uuidv4();
    const viewId = uuidv4();

    if ((tokenCreatedAt * 1000 + 300 * 1000) <= Date.now()) {
        // Refresh token
        try {
            const newToken = await this.refreshToken(wnUserId, sessionId)
            accessToken = newToken.accessToken;
            cookie = newToken.cookie;
        } catch (e) {
            return [];
        }
    }
    
    const url = 'https://api.whatnot.com/graphql/?operationName=GetMyOrders';
    const headers = {
        'x-system-version': process.env.WHATNOT_SYSTEM_VERSION,
        'x-client-timezone': timezone ?? 'America/New_York',
        'user-agent': process.env.WHATNOT_USER_AGENT,
        'x-whatnot-app-build': process.env.WHATNOT_APP_BUILD,
        'x-apollo-operation-name': 'GetMyOrders',
        'x-whatnot-app': 'whatnot-ios',
        'apollographql-client-name': 'com.whatnot-apollo-ios',
        'x-whatnot-usgmt': process.env.WHATNOT_USGMT,
        'apollographql-client-version': process.env.WHATNOT_APOLLO_CLIENT_VERSION,
        'x-system-name': 'iOS',
        'x-whatnot-app-version': process.env.WHATNOT_APP_VERSION,
        'authorization': 'Bearer ' + accessToken,
        'accept-language': 'en-US',
        'x-whatnot-view-id': viewId,
        'content-type': 'application/json',
        'x-whatnot-app-session-id': sessionId,
        'accept': '*/*',
        'x-apollo-operation-type': 'query',
        'accept-encoding': 'gzip, deflate, br',
        'cookie': cookie
    }
    const params = {
        "operationName": "GetMyOrders",
        "query": "query GetMyOrders($first: Int, $after: String, $query: String, $orderStyles: [OrderStyle], $status: [OrderStatus], $sortField: SearchResultSortField, $sortDirection: SearchResultSortDirection, $filter: [OrderFilter], $channel: [OrderChannel], $salesChannels: [SalesChannelInfoInput], $includeSellerReceipt: Boolean!) @attribution(owner: \"selling\", feature: \"orders\") {\n  me {\n    __typename\n    id\n    email\n    orders(first: $first, after: $after, query: $query, orderStyles: $orderStyles, status: $status, sortField: $sortField, sortDirection: $sortDirection, filter: $filter, channel: $channel, salesChannels: $salesChannels) {\n      __typename\n      edges {\n        __typename\n        node {\n          __typename\n          ...SellerOrdersTableParts\n        }\n      }\n      totalCount\n      pageInfo {\n        __typename\n        hasPreviousPage\n        hasNextPage\n        startCursor\n        endCursor\n      }\n    }\n  }\n}\nfragment SellerOrdersTableParts on OrderNode @attribution(owner: \"community\") {\n  __typename\n  id\n  displayId\n  prettyStatus\n  uuid\n  buyer {\n    __typename\n    username\n    id\n  }\n  subtotal {\n    __typename\n    ...MoneyFragment\n  }\n  giftRecipient {\n    __typename\n    id\n  }\n  createdAt\n  refundRequest {\n    __typename\n    prettyStatus\n    status\n  }\n  conversation {\n    __typename\n    id\n    hasUnreadDirectMessages\n  }\n  items(first: 1) {\n    __typename\n    edges {\n      __typename\n      node {\n        __typename\n        listing {\n          __typename\n          id\n          title\n          status\n          prettyStatus\n          transactionType\n          user {\n            __typename\n            id\n            sellerCustomerServiceOptions {\n              __typename\n              enabled\n              orderDmsEnabled\n            }\n          }\n          images {\n            __typename\n            id\n            url\n          }\n          createdAt\n          updatedAt\n        }\n        shipment {\n          __typename\n          pickupRequest {\n            __typename\n            status\n          }\n        }\n        sellerReceipt @include(if: $includeSellerReceipt) {\n          __typename\n          earningsStatus {\n            __typename\n            badgeLabel\n            badgeStyle\n            sheetTitle\n            sheetBody\n          }\n          netEarnings {\n            __typename\n            amount\n          }\n          adjustedEarningsDetails {\n            __typename\n            netAdjustedEarnings {\n              __typename\n              amount\n            }\n          }\n        }\n      }\n    }\n  }\n}\nfragment MoneyFragment on Money @attribution(owner: \"app-platform\") {\n  __typename\n  amount\n  currency\n}",
        "variables": {
            "after": null,
            "filter": [],
            "channel": [],
            "first": 20,
            "includeSellerReceipt": true,
            "orderStyles": [
                "DIRECT_OFFER",
                "DIRECT_ORDER",
                "GIVEAWAY"
            ],
            "query": "",
            "salesChannels": [],
            "sortDirection": "desc",
            "sortField": "DATE",
            "status": []
        }
    }
    let retryCount = 0;
    let httpsAgent = await utils.getHttpsProxyAgent(wnUserId, MARKETS.whatnot);
    while(true) {
        try {
            const resp = await axios.post(url, params, { headers, httpsAgent });
            const { data, errors } = resp.data;
            if (errors?.length > 0) {
                return [];
            }
            let saledItemIds = [];
            const edges = data?.me?.orders?.edges;
            //// pretty status values ===============
            // "Label Created", "Preparing Package", "In Transit", "Pending Review", "Completed", "Sold", "LabelCreated"
            // "Cancelled", "Rejected", "Expired", 
            ////======================================

            // const soldEdges = edges?.filter(e => e.node.prettyStatus != "Rejected" && e.node.prettyStatus != "Expired");
            const soldEdges = edges?.filter(e => e.node.prettyStatus == "Completed" 
                || e.node.prettyStatus == "Sold"
                || e.node.prettyStatus == "Label Created"
                || e.node.prettyStatus == "Preparing Package" 
                || e.node.prettyStatus == "In Transit"
                || e.node.prettyStatus == "Pending Review");
            if (soldEdges?.length > 0) {
                const orderListings = _.flatten(soldEdges.map(e => {
                    const soldPrice = e.node.subtotal?.amount ? e.node.subtotal?.amount / 100 : null;
                    const itemEdges = e.node.items?.edges;
                    return itemEdges.map(i => ({listedId: i.node.listing.id, soldPrice}))
                }));
                if (orderListings.length > 0) {
                    saledItemIds = await Bluebird.map(orderListings, async orderListing => {
                        const itemDetails = await this.getWhatnotSoldItemDetails(wnUserId, orderListing.listedId, sessionId, viewId)
                        if (itemDetails?.createdFromListing) {
                            return {listedId: itemDetails.createdFromListing.id, soldPrice: orderListing.soldPrice}
                        } else {
                            return orderListing;
                        }
                    }, { concurrency: 5 });
                }
            }
            utils.writeLog('WN_' + wnUsername, 'Whatnot Saled Items: ' + JSON.stringify(saledItemIds));
            return saledItemIds;
        } catch (e) {
            if ((e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT' || e.code === 'ERR_BAD_RESPONSE' 
                || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 502 || e.response?.status === 503 || e.response?.status === 504 || e.response?.status === 500 
                || e.response?.status === 429 || e.response?.status === 407) && retryCount < 3) {
                if (retryCount % 2 === 1) {
                    // Need to try again with another proxy
                    httpsAgent = await utils.updateProxy(wnUserId, MARKETS.whatnot);
                } else {
                    await utils.waitInMilliSec(2000);
                }
                retryCount ++;
                continue;
            } else if ((e.response?.status === 401 || e.response?.data?.msg=='Invalid token' ) && retryCount < 3) {
                try {
                    const newToken = await this.refreshToken(wnUserId, sessionId)
                    accessToken = newToken.accessToken;
                    cookie = newToken.cookie;
                    headers['authorization'] = 'Bearer ' + accessToken;
                    headers['cookie'] = cookie;
                } catch (e) {
                    console.error(e.response?.data ?? e, { method: "getWhatnotSaledItems", wnUserId })
                    return [];
                }
                retryCount ++;
                continue;
            }
            return [];
        }
    }
}

exports.getWhatnotSoldItemDetails = async (wnUserId, itemId, sessionId, viewId) => {
    let sql = 'SELECT * FROM whatnot_accounts WHERE wnUserId=?'
    const [accounts] = await promisePool.query(sql, [wnUserId]);
    if (accounts.length === 0) {
        throw new Error(Strings.wnAccountNotFound);
    }
    let { accessToken, tokenCreatedAt, cookie, timezone, isExpired } = accounts[0];
    if (isExpired) {
        throw new Error(Strings.wnAccountExpired);
    }
    if ((tokenCreatedAt * 1000 + 300 * 1000) <= Date.now()) {
        // Refresh token
        try {
            const newToken = await this.refreshToken(wnUserId, sessionId)
            accessToken = newToken.accessToken;
            cookie = newToken.cookie;
        } catch (e) {
            throw e;
        }
    }
    const url = "https://api.whatnot.com/graphql/?operationName=GetSellerListing";
    const headers = {
        'x-system-version': process.env.WHATNOT_SYSTEM_VERSION,
        'x-client-timezone': timezone ?? 'America/New_York',
        'user-agent': process.env.WHATNOT_USER_AGENT,
        'x-whatnot-app-build': process.env.WHATNOT_APP_BUILD,
        'x-apollo-operation-name': 'GetSellerListing',
        'x-whatnot-app': 'whatnot-ios',
        'apollographql-client-name': 'com.whatnot-apollo-ios',
        'x-whatnot-usgmt': process.env.WHATNOT_USGMT,
        'apollographql-client-version': process.env.WHATNOT_APOLLO_CLIENT_VERSION,
        'x-system-name': 'iOS',
        'x-whatnot-app-version': process.env.WHATNOT_APP_VERSION,
        'authorization': 'Bearer ' + accessToken,
        'accept-language': 'en-US',
        'x-whatnot-view-id': viewId,
        'content-type': 'application/json',
        'x-whatnot-app-session-id': sessionId,
        'accept': '*/*',
        'x-apollo-operation-type': 'query',
        'accept-encoding': 'gzip, deflate, br',
        'cookie': cookie
    }
    const params = {
        "operationName": "GetSellerListing",
        "query": "query GetSellerListing($listingId: ID!) @attribution(owner: \"community\") {\n  getListing(id: $listingId) {\n    __typename\n    ...OrderListing\n    actions {\n      __typename\n      action\n    }\n    orders {\n      __typename\n      edges {\n        __typename\n        node {\n          __typename\n          order {\n            __typename\n            ...OrderSharedFields\n            items {\n              __typename\n              edges {\n                __typename\n                node {\n                  __typename\n                  ...OrderItem\n                }\n              }\n            }\n          }\n        }\n      }\n    }\n  }\n}\nfragment OrderListing on ListingNode @attribution(owner: \"community\") {\n  __typename\n  id\n  createdAt\n  title\n  description\n  listingAttributeValues {\n    __typename\n    value\n    attribute {\n      __typename\n      id\n      label\n    }\n  }\n  status\n  createdFromListing {\n    __typename\n    id\n  }\n  price {\n    __typename\n    ...MoneyFragment\n  }\n  images {\n    __typename\n    url\n  }\n  user {\n    __typename\n    id\n    username\n    isVerifiedSeller\n    premierShopStatus {\n      __typename\n      ...PremierShopStatusFragment\n    }\n    bio\n    sellerRating {\n      __typename\n      overall\n      numReviews\n    }\n    profileImage {\n      __typename\n      key\n      bucket\n    }\n    storeImage {\n      __typename\n      key\n      bucket\n    }\n    followerCount\n    followingCount\n    soldCount\n    averageShipDays\n    mutualFriends(first: 3) {\n      __typename\n      totalCount\n      edges {\n        __typename\n        node {\n          __typename\n          username\n          profileImage {\n            __typename\n            key\n            bucket\n          }\n        }\n      }\n    }\n    isBlockingMe\n    isBlockedByMe\n    canBeMessagedByMe\n    directMessagingDisabled\n    sellerCustomerServiceOptions {\n      __typename\n      enabled\n      orderDmsEnabled\n    }\n  }\n}\nfragment MoneyFragment on Money @attribution(owner: \"app-platform\") {\n  __typename\n  amount\n  currency\n}\nfragment PremierShopStatusFragment on PremierShopStatus @attribution(owner: \"app-platform\") {\n  __typename\n  isPremierShop\n}\nfragment OrderSharedFields on OrderNode @attribution(owner: \"community\") {\n  __typename\n  id\n  displayId\n  uuid\n  timeToShipHours\n  breakGlassRefundDate\n  buyer {\n    __typename\n    id\n    username\n    directMessagingDisabled\n    profileImage {\n      __typename\n      key\n      bucket\n    }\n  }\n  shippingPrice {\n    __typename\n    ...MoneyFragment\n  }\n  taxes {\n    __typename\n    ...MoneyFragment\n  }\n  credit {\n    __typename\n    ...MoneyFragment\n  }\n  subtotal {\n    __typename\n    ...MoneyFragment\n  }\n  giftRecipient {\n    __typename\n    id\n    username\n  }\n  salesChannel\n  channelReference\n  authenticationFee {\n    __typename\n    ...MoneyFragment\n  }\n  total {\n    __typename\n    ...MoneyFragment\n  }\n  createdAt\n  processedAt\n  status\n  isReviewPending\n  prettyStatus\n  expiresAt\n  conversation {\n    __typename\n    id\n    lastDirectMessage {\n      __typename\n      body\n    }\n  }\n  shippingAddress {\n    __typename\n    id\n    fullName\n    line1\n    line2\n    city\n    state\n    postalCode\n  }\n  returnWindowMinutes\n  refundRequest {\n    __typename\n    id\n    status\n    prettyStatus\n    prettyStatusDescription\n    prettyStatusDescriptionDate\n    createdAt\n    statusUpdatedAt\n    refundedAt\n    escalationAt\n    isDisputable\n    reasonMessage\n    rejectionDetails {\n      __typename\n      reason\n      message\n    }\n    replacementDetails {\n      __typename\n      message\n      courier\n      trackingCode\n    }\n    reportReason {\n      __typename\n      name\n    }\n    returnShipment {\n      __typename\n      id\n      status\n      method\n      courier\n      trackingCode\n      trackingUrl\n      shippingServiceName\n      courierLogoSmallUrl\n      originalShipmentId\n      overrideReason\n      buyerFacingStatus\n      trackingMetadata {\n        __typename\n        title\n        eta\n        currentApproximateLocation {\n          __typename\n          postalCode\n          countryCode\n        }\n        checkpoints {\n          __typename\n          title\n          subtitle\n          timestamp\n        }\n        isDelayed\n        isArrivingToday\n      }\n      fileUrl\n      bundledFileUrl\n    }\n    returnShipmentParty\n    buyerDeadlineMs\n    group {\n      __typename\n      id\n    }\n  }\n  conversation {\n    __typename\n    id\n  }\n  videoReceipt {\n    __typename\n    videoUrl\n    expirationMessage\n    status\n  }\n}\nfragment OrderItem on OrderItemNode @attribution(owner: \"community\") {\n  __typename\n  id\n  quantity\n  counterOfferPrice {\n    __typename\n    ...MoneyFragment\n  }\n  status\n  prettyStatus\n  shipment {\n    __typename\n    id\n    status\n    method\n    courier\n    trackingCode\n    trackingUrl\n    shippingServiceName\n    courierLogoSmallUrl\n    originalShipmentId\n    canGenerateLabel\n    overrideReason\n    buyerFacingStatus\n    insuranceInfo {\n      __typename\n      insuranceContents\n    }\n    pickupRequest {\n      __typename\n      id\n      pickupDetails {\n        __typename\n        address {\n          __typename\n          id\n          fullName\n          line1\n          line2\n          city\n          state\n          postalCode\n          countryCode\n          defaultShipping\n          returnAddress\n          isGiftingAddress\n          isPickupAddress\n        }\n        instructions\n      }\n      pickupCode\n      qrCodeUrl\n      pickedUpDate\n      status\n    }\n    trackingMetadata {\n      __typename\n      title\n      eta\n      currentApproximateLocation {\n        __typename\n        postalCode\n        countryCode\n      }\n      checkpoints {\n        __typename\n        title\n        subtitle\n        timestamp\n      }\n      isDelayed\n      isArrivingToday\n    }\n    fileUrl\n    bundledFileUrl\n    orderItems {\n      __typename\n      order {\n        __typename\n        uuid\n      }\n      listing {\n        __typename\n        id\n        title\n        images {\n          __typename\n          url\n        }\n      }\n    }\n    bundlingWindow {\n      __typename\n      shipDate\n      shouldConfirmPriorToLabelGen\n    }\n  }\n  shipmentTrackingUrl\n  sellerCancellationReason {\n    __typename\n    reasonContent\n    buyerFacingMessage\n  }\n  expiresAt\n  livestreamProduct {\n    __typename\n    orderId\n    gradingRequest {\n      __typename\n      serviceLevel\n      totalPrice {\n        __typename\n        ...MoneyFragment\n      }\n      trackingPath: trackingUrl\n      lineItems {\n        __typename\n        quantity\n        description\n      }\n      isCancellable\n      status\n    }\n    livestream {\n      __typename\n      id\n      status\n    }\n  }\n  product {\n    __typename\n    category {\n      __typename\n      ...CategoryFragment\n    }\n  }\n}\nfragment CategoryFragment on CategoryNode @attribution(owner: \"app-platform\") {\n  __typename\n  ...SingleCategoryFragment\n  subcategories {\n    __typename\n    ...SingleCategoryFragment\n  }\n}\nfragment SingleCategoryFragment on CategoryNode @attribution(owner: \"app-platform\") {\n  __typename\n  id\n  type\n  label\n  isFollowing\n  livestreamCategories {\n    __typename\n    feed {\n      __typename\n      id\n      sessionId\n    }\n  }\n  parent {\n    __typename\n    id\n  }\n  image {\n    __typename\n    smallImage: url(width: 316, height: 244, format: WEBP, fit: COVER)\n    biggerImage: url(width: 632, height: 488, format: WEBP, fit: COVER)\n  }\n  hazmatType\n}",
        "variables": {
            "listingId": itemId
        }
    }
    let retryCount = 0;
    let httpsAgent = await utils.getHttpsProxyAgent(wnUserId, MARKETS.whatnot);
    while(true) {
        try {
            const resp = await axios.post(url, params, { headers, httpsAgent })
            const { data, errors } = resp.data;
            if (errors?.length > 0) {
                throw new Error(errors[0].message);
            }
            return data?.getListing;
        } catch (e) {
            if ((e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT' || e.code === 'ERR_BAD_RESPONSE' 
                || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 502 || e.response?.status === 503 || e.response?.status === 504 || e.response?.status === 500 
                || e.response?.status === 429 || e.response?.status === 407) && retryCount < 3) {
                if (retryCount % 2 === 1) {
                    // Need to try again with another proxy
                    httpsAgent = await utils.updateProxy(wnUserId, MARKETS.whatnot);
                } else {
                    await utils.waitInMilliSec(2000);
                }
                retryCount ++;
                continue;
            } else if ((e.response?.status === 401 || e.response?.data?.msg=='Invalid token' ) && retryCount < 3) {
                try {
                    const newToken = await this.refreshToken(wnUserId, sessionId)
                    accessToken = newToken.accessToken;
                    cookie = newToken.cookie;
                    headers['authorization'] = 'Bearer ' + accessToken;
                    headers['cookie'] = cookie;
                } catch (e) {
                    throw e;
                }
                retryCount ++;
                continue;
            }
            throw new Error(e.response?.data?.msg ?? e.message);
        }
    }
}

exports.getSoldItem = async (inventoryId, area) => {
    let sql = 'SELECT wi.data, wi.listedId, wa.wnUserId FROM whatnot_inventory wi LEFT JOIN whatnot_accounts wa ON (wi.userId=wa.userId) ' + 
              'WHERE wi.inventoryId = ? AND wi.area = ? AND wa.country = ?';
    const [results] = await promisePool.query(sql, [inventoryId, area, area]);
    if (results.length === 0) return null;
    let { data, listedId, wnUserId } = results[0];
    try {
        if (!listedId) return null;
        const itemDetails = await this.getWhatnotSoldItemDetails(wnUserId, listedId, uuidv4(), uuidv4());
        return itemDetails;
    } catch(e) {
        console.log(e, { method: 'getSoldItem in Whatnot', inventoryId});
        const objData = data ? JSON.parse(data) : null;
        if(objData === null ) 
            return null;
        else
            return objData;
    }
}

exports.getFutureRelistings = async (userId) => {
    let sql = 'SELECT enabled, maxAge, relistedCount FROM relisting_settings WHERE userId=? AND market=?; ' +
              'SELECT wnUserId, wnUsername, country, isExpired FROM whatnot_accounts WHERE userId=?;' + 
              'SELECT oldItemId FROM relisting_logs WHERE userId=? AND market=? LIMIT 20; ' +
              'SELECT itemId FROM relisting_blacklist WHERE userId=? AND market=?; ' +
              'SELECT relistingCount FROM users WHERE id=?'
    const [[settings, wnAccounts, relistingLogs, blackLists, users]] = await promisePool.query(sql, [userId, MARKETS.whatnot, userId, userId, MARKETS.whatnot, userId, MARKETS.whatnot, userId]);
    const futureRelistingKeys = Object.keys(FUTURE_RELISTING_IN_DAYS);
    const emptyRelistings = _.zipObject(futureRelistingKeys, [[], [], []]);
    if (settings.length === 0 || wnAccounts.length === 0 || users.length === 0) {
        return emptyRelistings;
    }
    const { enabled, maxAge, relistedCount } = settings[0];
    if (!enabled) {
        return emptyRelistings;
    }
    const { wnUserId, wnUsername, country, isExpired } = wnAccounts[0];
    if (isExpired) {
        return emptyRelistings;
    }
    const { relistingCount: maxRelistingCount } = users[0];
    const blackItemIds = blackLists.map(b => b.itemId);
    const futureRelistsFile = utils.getWhatnotFutureRelistFile(wnUserId);
    const futureRelistData = await utils.readJsonFromFile(futureRelistsFile, 'WN_' + wnUsername, 'getFutureRelistings');
    if (!futureRelistData || !moment().isSame(moment(futureRelistData.updatedAt), 'day')) {
        // Get future relistings
        const blockedData = await utils.readJsonFromFile(utils.getWhatnotBlockedFile(wnUserId), 'WN_' + wnUsername, 'getFutureRelistings');
        const maxCountIn7Days = relistedCount >= maxRelistingCount ? 6 * maxRelistingCount : 7 * maxRelistingCount;
        let after = null;
        let availableItems = [];
        const sessionId = uuidv4();
        const viewId = uuidv4();
        while(true) {
            let resp = await this.getWhatnotItems(wnUserId, after, null, sessionId, viewId + "_shop");
            if (!resp) break;
            const { pageInfo, edges } = resp;
            const oldItems = await Bluebird.map(edges, async item => {
                if (!item.node.updatedAtMs ||
                    item.node.listingStatus !== 'ACTIVE' ||
                    blockedData?.items.includes(item.node.id) ||
                    blackItemIds.includes(item.node.id) ||
                    utils.dateDiffInDays(new Date(item.node.updatedAtMs), new Date()) < maxAge) {
                    return null;
                }
                const itemDetails = await this.getWhatnotItemDetails(wnUserId, item.node.id, sessionId, viewId);
                return {
                    id: item.node.id,
                    title: item.node.title,
                    price: Math.floor(item.node.price.amount / 100),
                    currency: item.node.price.currency,
                    picture: itemDetails.images[0].url,
                    createdAt: item.node.updatedAtMs,
                    market: MARKETS.whatnot,
                    country
                }
            })
            availableItems.push(..._.compact(oldItems));
            if (availableItems.length >= maxCountIn7Days || !pageInfo.hasNextPage) {
                availableItems = _.take(availableItems, maxCountIn7Days);
                break;
            }
            after = pageInfo.endCursor;
        }
        sql = 'SELECT relistedCount FROM relisting_settings WHERE userId=? AND market=?'
        const [relistingSettings] = await promisePool.query(sql, [userId, MARKETS.whatnot]);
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
        await utils.writeJsonToFile(futureRelistsFile, futureRelistings, "WN_" + wnUsername, 'getFutureRelistings')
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
        await utils.writeJsonToFile(futureRelistsFile, futureRelistings, "WN_" + wnUsername, 'getFutureRelistings')
        return futureRelistings;
    }
}

exports.updateWhatnotCategories = async (area) => {
    const sql = `SELECT * FROM whatnot_categories`;
    const [results] = await promisePool.query(sql);
    const queryArr = [];
    const queryParams = [];
    const lvl1Categories = results.filter(result => result.categoryLevel === 1);
    lvl1Categories.forEach(lv1Category => {
      if (lv1Category.leafCategory) {
        queryArr.push(`INSERT INTO whatnot_category_embedding_${area} (category) VALUES (?)`);
        queryParams.push([`${lv1Category.categoryLabel}`]);
      } else {
        const lv2Categories = results.filter(r => r.parentId === lv1Category.categoryId && r.categoryLevel === 2);
        lv2Categories.forEach(lv2Category => {
          if (lv2Category.leafCategory) {
            queryArr.push(`INSERT INTO whatnot_category_embedding_${area} (category) VALUES (?)`);
            queryParams.push([`${lv1Category.categoryLabel} > ${lv2Category.categoryLabel}`]);
          } else {
            const lv3Categories = results.filter(r => r.parentId === lv2Category.categoryId && r.categoryLevel === 3);
            lv3Categories.forEach(lv3Category => {
              if (lv3Category.leafCategory) {
                queryArr.push(`INSERT INTO whatnot_category_embedding_${area} (category) VALUES (?)`);
                queryParams.push([`${lv1Category.categoryLabel} > ${lv2Category.categoryLabel} > ${lv3Category.categoryLabel}`]);
              } else {
                const lv4Categories = results.filter(r => r.parentId === lv3Category.categoryId && r.categoryLevel === 4);
                lv4Categories.forEach(lv4Category => {
                  if (lv4Category.leafCategory) {
                    queryArr.push(`INSERT INTO whatnot_category_embedding_${area} (category) VALUES (?)`);
                    queryParams.push([`${lv1Category.categoryLabel} > ${lv2Category.categoryLabel} > ${lv3Category.categoryLabel} > ${lv4Category.categoryLabel}`]);
                  } else {
                    const lv5Categories = results.filter(r => r.parentId === lv4Category.categoryId && r.categoryLevel === 5);
                    lv5Categories.forEach(lv5Category => {
                      if (lv5Category.leafCategory) {
                        queryArr.push(`INSERT INTO whatnot_category_embedding_${area} (category) VALUES (?)`);
                        queryParams.push([`${lv1Category.categoryLabel} > ${lv2Category.categoryLabel} > ${lv3Category.categoryLabel} > ${lv4Category.categoryLabel} > ${lv5Category.categoryLabel}`]);
                      } else {
                        const lv6Categories = results.filter(r => r.parentId === lv5Category.categoryId && r.categoryLevel === 6);
                        lv6Categories.forEach(lv6Category => {
                          if (lv6Category.leafCategory) {
                            queryArr.push(`INSERT INTO whatnot_category_embedding_${area} (category) VALUES (?)`);
                            queryParams.push([`${lv1Category.categoryLabel} > ${lv2Category.categoryLabel} > ${lv3Category.categoryLabel} > ${lv4Category.categoryLabel} > ${lv5Category.categoryLabel} > ${lv6Category.categoryLabel}`]);
                          }
                        })
                      }
                    })
                  }
                })
              }
            });
          }
        })
      }
    })
    await Bluebird.map(queryArr, (query, id) => {
      return promisePool.query(query, queryParams[id])
    }, {  concurrency: 100 });
    console.log("Updating Whatnot categories done");
}

exports.isInvalidListingId = async (wnUserId, listedId, retryCount = 0) => {
    try {
        const itemDetails = await this.getWhatnotItemDetails(wnUserId, listedId, uuidv4(), uuidv4())
        if (itemDetails && itemDetails.bookmarkCount !== null && itemDetails.bookmarkCount !== undefined) {
            const numLikes = parseInt(itemDetails.bookmarkCount);
            const sql = 'UPDATE whatnot_inventory SET likeCount=? WHERE listedId=?'
            pool.query(sql, [numLikes, itemId], (err) => {
                if (err) throw err;
            })
        }
        if (itemDetails.listingStatus !== "ACTIVE") {
            return { isInvalid: true, listedId, market: MARKETS.whatnot, status: itemDetails.listingStatus || 'Invalid' };
        } else {
            return { isInvalid: false, listedId, market: MARKETS.whatnot };
        }
    } catch (e) {
        if (e.message === Strings.wnItemNotFound) {
            return { isInvalid: true, listedId, market: MARKETS.whatnot, status: 'Not Found' };
        }
        return { isInvalid: false }
    }
}

const validateWhanotAccount = async (wnUserId, userId, country) => {

    //check if the whatnot account exists
    let sql = 'SELECT id FROM whatnot_accounts WHERE wnUserId=?';
    const [results] = await promisePool.query(sql, [wnUserId]);
    if (results.length > 0) {
      if (results[0].userId !== userId) {
        throw new Error("This Whatnot account is linked to another Crosslisting account.");
      } else {
        throw new Error("This Whatnot account is already linked.");
      }
    }

    //check if the user has another whatnot account in the same country
    sql = 'SELECT id FROM whatnot_accounts WHERE userId=? AND country=?';
    const [countryResults] = await promisePool.query(sql, [userId, country]);
    if (countryResults.length > 0) {
      throw new Error("You have already linked a Whatnot account in this country.");
    }

    return true;
}


exports.importWhatnotFromPauseAccount = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'wnUserId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  let { userId, wnUserId } = req.body;

  userId = Number(userId);

  try {
    const allPauseAccounts = await utils.getAllPausedAccounts(userId, MARKETS.whatnot);
    let targetPauseAccount = allPauseAccounts.find(acc => acc.wnUserId === wnUserId);
    if (!targetPauseAccount) {
      return res.status(400).json({ success: false, message: Strings.mcrAccountNotFound });
    }
    let { id, wnUsername, email, country, isExpired } = targetPauseAccount;

    //remove id of targetPauseAccount to avoid duplicate key error
    delete targetPauseAccount.id;

    await validateWhanotAccount(wnUserId, userId, country);

    //insert into whatnot_accounts
    let sql = 'INSERT INTO whatnot_accounts (userId, wnUserId, email, wnUsername, password, country, timezone, accessToken, tokenCreatedAt, refreshToken, deviceId, cookie, proxy, dailyLimit, isExpired)'
            + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
    const params = [ userId, targetPauseAccount.wnUserId, targetPauseAccount.email, targetPauseAccount.wnUsername, targetPauseAccount.password, targetPauseAccount.country, 
                     targetPauseAccount.timezone, targetPauseAccount.accessToken, targetPauseAccount.tokenCreatedAt,
                     targetPauseAccount.refreshToken, targetPauseAccount.deviceId, targetPauseAccount.cookie,
                     targetPauseAccount.proxy, targetPauseAccount.dailyLimit, targetPauseAccount.isExpired ];
    await promisePool.query(sql, params);

    sql = 'SELECT id, wnUserId FROM observers WHERE userId=?'
    const [observerResults] = await promisePool.query(sql, [userId]);
    
    sql = utils.getObserverQueryFromMarketId(observerResults?.[0]?.id, userId, observerResults?.[0]?.wnUserId, userId, country, "wnUserId", "wnObservedAt");

    await utils.deletePausedAccount(targetPauseAccount, MARKETS.whatnot);

    return res.status(200).json({ success: true, data: { id, wnUserId, wnUsername, email, country, isExpired }});
  } catch (e) {
    console.error("===== error in importMercariFromPauseAccount:", e);
    let message = e.message;  
    if (e?.response?.data?.message) {
      message = e.response.data.message;
    }
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.runWhatnotFollow = async (userId, wnUserId, wnUsername, follow, followBack, unfollow, unfollowWithBlacklist, unfollowByCategories, followBlacklist, followCategories) => {
    try {
        if (!userId || !wnUserId) return;

        // console.log("===== runWhatnotFollow 1: ", {userId, wnUserId, follow, followBack, unfollow});
        let sql = 'SELECT * FROM whatnot_accounts WHERE wnUserId=?'
        const [accounts] = await promisePool.query(sql, [wnUserId]);
        if (accounts.length === 0) {
            throw new Error(Strings.wnAccountNotFound);
        }
        const payload = accounts[0];
        let followedCount = 0;
        const sellersInBlacklist = JSON.parse(followBlacklist || '[]');
        const selectedCategories = JSON.parse(followCategories || '[]')

        if (followBack) {
            console.log("--- Start Follow Back", {userId, wnUserId});
            // get users to follow back
            const myFollowers = await this.getFollowers(payload, wnUserId);
            let usersToFollow = myFollowers.filter(follower => !follower.isFollowing);

            // check follow blacklist
            if (unfollow && unfollowWithBlacklist) {
                usersToFollow = usersToFollow.filter(follower => !sellersInBlacklist.includes(follower.userName));
            }

            // check follow categories
            if (unfollow && unfollowByCategories) {
                const sellersToUnfollowByCategories = await this.getSellersToUnfollowByCategories(payload, usersToFollow, selectedCategories)
                usersToFollow = usersToFollow.filter(follower => !sellersToUnfollowByCategories.find(s => s.userName == follower.userName));
            }

            // follow back sellers
            utils.writeLog('WN_' + wnUsername, `Started Follow Back. Trying Follow back count: ${usersToFollow.length}`);
            followedCount = await this.followBackUsers(payload, usersToFollow);
            utils.writeLog('WN_' + wnUsername, `Finished Follow Back. Follow backed count: ${followedCount}`);
        }
        
        if (follow) {
            console.log("--- Start Follow:", {userId, wnUserId, LIMIT_FOLLOW_CYCLE});
            const bFollowStatus = await isActivityAvailable(payload, WHATNOT_ACTIVITY_TYPE.follow);
            if (!bFollowStatus) {return;}
    
            // get users to follow
            let usersToFollow = [];
            const followFile = utils.getWhatnotFollowFile(wnUsername);
            if (await fs.exists(followFile)) {
                const data = await utils.readJsonFromFile(followFile, 'WN_' + wnUsername, "runWhatnotFollow");
                if ( data && data.usersToFollow && data.usersToFollow.length > 0) {
                    usersToFollow = data.usersToFollow;
                }
            }

            if (usersToFollow.length == 0) {
                const maxCount = LIMIT_FOLLOW_CYCLE * 5;
                usersToFollow = await this.getUsersToFollow(payload, maxCount, sellersInBlacklist);
                await utils.writeJsonToFile(followFile, { usersToFollow }, 'WN_' + wnUsername, "runWhatnotFollow");
            }
            
            // check follow blacklist
            if (unfollow && unfollowWithBlacklist) {
                usersToFollow = usersToFollow.filter(user => !sellersInBlacklist.includes(user.userName));
            }
            
            if (usersToFollow.length === 0) {
                utils.writeLog('WN_' + wnUsername, `No sellers to follow, empty`);
                return;
            }

            const usersToFollowNow = usersToFollow.slice(0, LIMIT_FOLLOW_CYCLE);
            const usersToFollowLater = usersToFollow.slice(LIMIT_FOLLOW_CYCLE, usersToFollow.length);
            if (await fs.exists(followFile)) {
                const data = await utils.readJsonFromFile(followFile, 'WN_' + wnUsername, "runWhatnotFollow");
                data.usersToFollow = usersToFollowLater;
                await utils.writeJsonToFile(followFile, { ...data }, 'WN_' + wnUsername, "runWhatnotFollow");
            }
            
            utils.writeLog('WN_' + wnUsername, `Started Follow Trying Follow count: ${usersToFollowNow.length}`);
            //   await utils.updateCurrentActivity(pmUserId, ACTIVITY_TYPE.Follow)
            followedCount = await this.followUsers(payload, usersToFollowNow, unfollowByCategories, selectedCategories);
            utils.writeLog('WN_' + wnUsername, `Finished Follow. Followed count: ${followedCount}`);
        }
    } catch (e) {
        console.error(e, { method: 'runWhatnotFollow' });
        utils.writeLog('WN_' + wnUsername, `Error in runWhatnotFollow: ${e.message}, `);
    }
};

exports.runWhatnotUnFollow = async (userId, wnUserId, wnUsername, unfollowWithBlacklist, unfollowByCategories, followBlacklist, followCategories) => {
    try {
        if (!userId || !wnUserId) return;

        let sql = 'SELECT * FROM whatnot_accounts WHERE wnUserId=?'
        const [accounts] = await promisePool.query(sql, [wnUserId]);
        if (accounts.length === 0) {
            throw new Error(Strings.wnAccountNotFound);
        }
        const payload = accounts[0];
        const sellersInBlacklist = JSON.parse(followBlacklist || '[]');
        const selectedCategories = JSON.parse(followCategories || '[]')

        const bAvailable = await isActivityAvailable(payload, WHATNOT_ACTIVITY_TYPE.unfollow);
        if (!bAvailable) { return }

        let followingsToCheck = [];
        const unfollowFile = utils.getWhatnotUnfollowFile(wnUsername);
        if (await fs.exists(unfollowFile)) {
            const data = await utils.readJsonFromFile(unfollowFile, 'WN_' + wnUsername, "runWhatnotUnFollow");
            if ( data && data.followingsToCheck && data.followingsToCheck.length > 0) {
                followingsToCheck = data.followingsToCheck;
            }
        }

        if (followingsToCheck.length == 0) {
            const myFollowing = await this.getFollowing(payload, wnUserId);
            // console.log("===== Total Following Count:", {count: myFollowing.length, LIMIT_UNFOLLOW_CYCLE})
            followingsToCheck = myFollowing;
            await utils.writeJsonToFile(unfollowFile, { followingsToCheck }, 'WN_' + wnUsername, "runWhatnotUnFollow");
        }

        console.log("--- Start UnFollow", {userId, wnUserId, wnUsername});
        const usersToCheckNow = followingsToCheck.slice(0, LIMIT_UNFOLLOW_CYCLE);
        const usersToCheckLater = followingsToCheck.slice(LIMIT_UNFOLLOW_CYCLE, followingsToCheck.length);
        if (await fs.exists(unfollowFile)) {
            const data = await utils.readJsonFromFile(unfollowFile, 'WN_' + wnUsername, "runWhatnotUnFollow");
            data.followingsToCheck = usersToCheckLater;
            await utils.writeJsonToFile(unfollowFile, { ...data }, 'WN_' + wnUsername, "runWhatnotUnFollow");
        }

        followingsToCheck = usersToCheckNow;
        let usersToUnFollow = [];

        if (unfollowWithBlacklist && sellersInBlacklist.length > 0) {
            // console.log("===== Start UnFollow with blacklist", {userId, wnUserId});
            usersToUnFollow = followingsToCheck.filter(following => sellersInBlacklist.includes(following.userName));
            followingsToCheck = followingsToCheck.filter(following => !sellersInBlacklist.includes(following.userName));

            utils.writeLog('WN_' + wnUsername, `Started UnFollow with blacklist. Trying UnFollow count: ${usersToUnFollow.length}`);
            const unfollowedCount = await this.unfollowUsers(payload, usersToUnFollow);
            utils.writeLog('WN_' + wnUsername, `Finished UnFollow with blacklist. UnFollowed count: ${unfollowedCount}`);
        }

        if (unfollowByCategories && selectedCategories.length > 0) {
            // console.log("===== Start UnFollow by categories", {userId, wnUserId});
            usersToUnFollow = await this.getSellersToUnfollowByCategories(payload, followingsToCheck, selectedCategories);

            utils.writeLog('WN_' + wnUsername, `Started UnFollow by categories. Trying UnFollow count: ${usersToUnFollow.length}`);
            const unfollowedCount = await this.unfollowUsers(payload, usersToUnFollow);
            utils.writeLog('WN_' + wnUsername, `Finished UnFollow by categories. UnFollowed count: ${unfollowedCount}`);
        }
    } catch (e) {
        console.error(e, { method: 'runWhatnotUnFollow' });
        utils.writeLog('WN_' + wnUsername, `Error in runWhatnotUnFollow: ${e.message}, `);
    }
};

const isActivityAvailable = async (payload, activity) => {
    const { userId, wnUserId, wnUsername } = payload;

    try {
        const userLocalDate = await utils.getUserLocalDate(userId);
        let queries = [];
        let queryParams = [];

        queries.push("SELECT follow, followBack, unfollow FROM whatnot_automation_settings WHERE wnUserId=?");
        queryParams.push([wnUserId]);
        queries.push("SELECT follow, followBack, unfollow FROM whatnot_daily_stats WHERE wnUserId=? AND userLocalDate=?");
        queryParams.push([wnUserId, userLocalDate]);
        const [[setting, stats]] = await promisePool.query(_.join(queries, ';'), _.flatten(queryParams))
        
        const { follow = 0, followBack = 0, unfollow = 0 } = setting?.[0] ?? {};
        const { follow: followedCount = 0, followBack: followedBackCount = 0, unfollow: unfollowedCount = 0 } = stats?.[0] ?? {};
        
        if (activity === WHATNOT_ACTIVITY_TYPE.follow) {
            if (follow && followedCount < LIMIT_WHATNOT_FOLLOW_DAILY) {
                return true;
            } else {
                return false;
            }
        } else if (activity === WHATNOT_ACTIVITY_TYPE.followBack) {
            if (followBack) {
                return true;
            } else {
                return false;
            }
        } else if (activity === WHATNOT_ACTIVITY_TYPE.unfollow) {
            if (unfollow && unfollowedCount < LIMIT_WHATNOT_UNFOLLOW_DAILY) {
                return true;
            } else {
                return false;
            }
        }
        return false;
    } catch (err) {
        console.error("Error in Whatnot isActivityAvailable", {userId, wnUsername}, err);
        return false;
    }
};

const getTodayFollowCount = async (userId, wnUserId) => {
    try {
        const userLocalDate = await utils.getUserLocalDate(userId);
        const sql = "SELECT follow, followBack, unfollow FROM whatnot_daily_stats WHERE wnUserId=? AND userLocalDate=?";
        const [results] = await promisePool.query(sql, [wnUserId, userLocalDate]);
        if (results.length > 0) {
            const { follow = 0, followBack = 0, unfollow = 0 } = results[0];
            // return follow + followBack + unfollow;
            return follow;
        }

        return 0;
    } catch (err) {
        console.error(err);
        await utils.writeLog(
        "sql_error",
        `Error in getTodayFollowCount.\n SQL: SELECT follows, followBackCount, unfollows FROM daily_stats WHERE pmUserId=? ORDER BY logTime DESC\n Error: ${err}`
        );
        throw err;
    }
};

exports.followBackUsers = async (payload, usersToFollow) => {
    const { userId, wnUserId, wnUsername } = payload;
    let followedCount = 0;
    const userLocalDate = await utils.getUserLocalDate(userId);
    let queries, queryParams;
    // console.log("===== followBackUsers: ", {userId, wnUsername, usersToFollowCount: usersToFollow.length});
    for (let i = 0; i < usersToFollow.length; i++) {
        queries = [];
        queryParams = [];
        const user = usersToFollow[i];
        try {
            let followResp = await this.toggleFollow(payload, user, true);
            
            if (followResp.success) {
                followedCount ++;

                queries.push('INSERT INTO whatnot_follow_logs (userId, wnUserId, wnUsername, followingUserId, followingUserName, profileImage, type) VALUES (?, ?, ?, ?, ?, ?, ?)')
                queryParams.push([userId, wnUserId, wnUsername, user.id, user.userName, user.profileImageKey, WHATNOT_ACTIVITY_TYPE.followBack]);
                
                queries.push('INSERT INTO whatnot_daily_stats (userId, wnUserId, followBack, userLocalDate) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE followBack=followBack+?')
                queryParams.push([userId, wnUserId, 1, userLocalDate, 1]);
                
                // console.log('===== WN_' + wnUsername, `Followed user: ${user.userName} (${WHATNOT_ACTIVITY_TYPE.followBack})`);
                utils.writeLog('WN_' + wnUsername, `Followed user: ${JSON.stringify(user)}`);
            } else {
                queries.push('INSERT INTO whatnot_follow_logs (userId, wnUserId, wnUsername, followingUserId, followingUserName, profileImage, type, error) ' + 
                    'SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM whatnot_follow_logs WHERE followingUserId=? AND error IS NOT NULL AND createdAt >= UTC_DATE() AND createdAt < UTC_DATE() + INTERVAL 1 DAY)');
                queryParams.push([userId, wnUserId, wnUsername, user.id, user.userName, user.profileImageKey, WHATNOT_ACTIVITY_TYPE.followBack, followResp.message, user.id]);

                console.error('===== WN_' + wnUsername, `Failed to follow user: ${user.userName} (${WHATNOT_ACTIVITY_TYPE.followBack}), message: ${followResp.message}`);
                utils.writeLog('WN_' + wnUsername, `Failed to follow user: ${JSON.stringify(user)}, message: ${followResp.message}`);
            }  
        } catch (e) {
            console.error('===== WN_' + wnUsername, `Failed to follow back user: ${user.userName} (${WHATNOT_ACTIVITY_TYPE.followBack}), message: ${e.message}`);
            utils.writeLog('WN_' + wnUsername, `Error follow back user: ${JSON.stringify(user)}, message: ${e.message}`);
        }
        await promisePool.query(_.join(queries, ';'), _.flatten(queryParams))
        await utils.waitInMilliSec(utils.generateRandomNumber(500, 1000));
    }
    return followedCount;
}

exports.followUsers = async (payload, usersToFollow, unfollowByCategories, sellerCategories) => {
    const { userId, wnUserId, wnUsername } = payload;
    let followedCount = 0;
    const userLocalDate = await utils.getUserLocalDate(userId);
    let queries, queryParams;
    // console.log("===== followUsers: ", {userId, wnUsername, usersToFollowCount: usersToFollow.length});
    for (let i = 0; i < usersToFollow.length; i++) {
        queries = [];
        queryParams = [];
        const user = usersToFollow[i];
        try {
            let bAvailable = await isActivityAvailable(payload, WHATNOT_ACTIVITY_TYPE.follow);
            if (!bAvailable) { return followedCount }

            // check unfollow condition
            if (unfollowByCategories) {
                if (!user.id && !user.userId) { continue; }
                const queryId = await this.getBuyerProfileShop(payload, user);
                if (!queryId) { 
                    continue; 
                }
                const sellingCategories = await this.getSellingCategories(payload, queryId, user);
                const hasFollowingCategories = await hasAnyCommon(sellerCategories, sellingCategories);
                if (!hasFollowingCategories) {
                    continue;
                }
            }

            // follow user
            const followResp = await this.followUser(payload, user);
            if (followResp.success) {
                followedCount ++;
                queries.push('INSERT INTO whatnot_follow_logs (userId, wnUserId, wnUsername, followingUserId, followingUserName, profileImage, type) VALUES (?, ?, ?, ?, ?, ?, ?)')
                queryParams.push([userId, wnUserId, wnUsername, user.userId, user.userName, user.profileImageKey, WHATNOT_ACTIVITY_TYPE.follow]);
                
                queries.push('INSERT INTO whatnot_daily_stats (userId, wnUserId, follow, userLocalDate) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE follow=follow+?')
                queryParams.push([userId, wnUserId, 1, userLocalDate, 1]);
                
                // console.log('===== WN_' + wnUsername, `Followed user: ${user.userName} (${WHATNOT_ACTIVITY_TYPE.follow})`);
                utils.writeLog('WN_' + wnUsername, `Followed user: ${JSON.stringify(user)}`);
            } else {
                queries.push('INSERT INTO whatnot_follow_logs (userId, wnUserId, wnUsername, followingUserId, followingUserName, profileImage, type, error) ' + 
                    'SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM whatnot_follow_logs WHERE followingUserId=? AND error IS NOT NULL AND createdAt >= UTC_DATE() AND createdAt < UTC_DATE() + INTERVAL 1 DAY)');
                queryParams.push([userId, wnUserId, wnUsername, user.userId, user.userName, user.profileImageKey, WHATNOT_ACTIVITY_TYPE.follow, followResp.message, user.userId]);

                console.error('===== WN_' + wnUsername, `Failed to follow user: ${user.userName} (${WHATNOT_ACTIVITY_TYPE.follow}), message: ${followResp.message}`);
                utils.writeLog('WN_' + wnUsername, `Failed to follow user: ${JSON.stringify(user)}, message: ${followResp.message}`);
            }
            await promisePool.query(_.join(queries, ';'), _.flatten(queryParams))
            await utils.waitInMilliSec(utils.generateRandomNumber(500, 1000));
        } catch (e) {
            console.error('===== WN_' + wnUsername, `Failed to follow user: ${user.userName} (${WHATNOT_ACTIVITY_TYPE.follow}), message: ${e.message}`);
            utils.writeLog('WN_' + wnUsername, `Error following user: ${JSON.stringify(user)}, message: ${e.message}`);
            continue;
        }
    }
    return followedCount;
}

exports.unfollowUsers = async (payload, usersToUnFollow) => {
    const { userId, wnUserId, wnUsername } = payload;
    let unfollowedCount = 0;
    const userLocalDate = await utils.getUserLocalDate(userId);
    let queries, queryParams;
    // console.log("===== unfollowUsers: ", {userId, wnUsername, usersToUnFollowCount: usersToUnFollow.length});
    for (let i = 0; i < usersToUnFollow.length; i++) {
        queries = [];
        queryParams = [];
        const user = usersToUnFollow[i];
        try {
            const bAvailable = await isActivityAvailable(payload, WHATNOT_ACTIVITY_TYPE.unfollow);
            if (!bAvailable) { return unfollowedCount }

            const resp = await this.toggleFollow(payload, user, false);
            if (resp.success) {
                unfollowedCount ++;
                queries.push('INSERT INTO whatnot_follow_logs (userId, wnUserId, wnUsername, followingUserId, followingUserName, profileImage, type) VALUES (?, ?, ?, ?, ?, ?, ?)')
                queryParams.push([userId, wnUserId, wnUsername, user.id, user.userName, user.profileImageKey, WHATNOT_ACTIVITY_TYPE.unfollow]);
                
                queries.push('INSERT INTO whatnot_daily_stats (userId, wnUserId, unfollow, userLocalDate) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE unfollow=unfollow +?')
                queryParams.push([userId, wnUserId, 1, userLocalDate, 1]);
                
                // console.log('===== WN_' + wnUsername, `UnFollowed user: ${user.userName} (${WHATNOT_ACTIVITY_TYPE.unfollow})`);
                utils.writeLog('WN_' + wnUsername, `UnFollowed user: ${JSON.stringify(user)}`);
            } else {
                queries.push('INSERT INTO whatnot_follow_logs (userId, wnUserId, wnUsername, followingUserId, followingUserName, profileImage, type, error) ' + 
                    'SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM whatnot_follow_logs WHERE followingUserId=? AND error IS NOT NULL AND createdAt >= UTC_DATE() AND createdAt < UTC_DATE() + INTERVAL 1 DAY)');
                queryParams.push([userId, wnUserId, wnUsername, user.id, user.userName, user.profileImageKey, WHATNOT_ACTIVITY_TYPE.unfollow, resp.message, user.id]);

                console.error('===== WN_' + wnUsername, `Failed to unfollow user: ${user.userName} (${WHATNOT_ACTIVITY_TYPE.unfollow}), message: ${resp.message}`);
                utils.writeLog('WN_' + wnUsername, `Failed to unfollow user: ${JSON.stringify(user)}, message: ${resp.message}`);
            }
            await promisePool.query(_.join(queries, ';'), _.flatten(queryParams))
            await utils.waitInMilliSec(utils.generateRandomNumber(500, 1000));
        } catch (e) {
            console.error('===== WN_' + wnUsername, `Failed to unfollow user: ${user.userName} (${WHATNOT_ACTIVITY_TYPE.unfollow}), message: ${e.message}`);
            utils.writeLog('WN_' + wnUsername, `Error unfollowing user: ${JSON.stringify(user)}, message: ${e.message}`);
            continue;
        }
    }
    return unfollowedCount;
}

exports.followUser = async (payload, user) => {
    let { wnUserId, wnUsername, proxy, accessToken, tokenCreatedAt, cookie, timezone, isExpired } = payload;
    if (isExpired) {
        throw new Error(Strings.wnAccountExpired);
    }
    const sessionId = uuidv4();
    if ((tokenCreatedAt * 1000 + 300 * 1000) <= Date.now()) {
        // Refresh token
        try {
            const newToken = await this.refreshToken(wnUserId, sessionId)
            accessToken = newToken.accessToken;
            cookie = newToken.cookie;
        } catch (e) {
            throw e;
        }
    }
    const url = "https://api.whatnot.com/graphql/?operationName=FollowUser";
    const headers = {
        'accept': 'multipart/mixed;deferSpec=20220824, application/graphql-response+json, application/json',
        'accept-encoding': 'gzip',
        'accept-language': 'en-US',
        'content-type': 'application/json',
        'cookie': cookie,
        'authorization': 'Bearer ' + accessToken,
        'user-agent': process.env.WHATNOT_USER_AGENT_ANDROID,
        'x-apollo-operation-name': 'FollowUser',
        'x-client-timezone': timezone ?? 'America/New_York',
        'x-system-name': 'android',
        'x-system-version': process.env.WHATNOT_SYSTEM_VERSION_ANDROID,
        'x-whatnot-app': 'whatnot-android',
        'x-whatnot-app-build': process.env.WHATNOT_APP_BUILD_ANDROID,
        'x-whatnot-usgmt': process.env.WHATNOT_USGMT_ANDROID,
        'x-whatnot-app-version': process.env.WHATNOT_APP_VERSION_ANDROID,
        'x-whatnot-app-session-id': sessionId
    };
    const params = {
        "operationName": "FollowUser",
        "variables": {
            "userId": user.userId,
            "follow": true
        },
        "query": "mutation FollowUser($userId: ID!, $follow: Boolean!) @attribution(owner: \"app-platform\") { followUser(id: $userId, active: $follow) { __typename success user { __typename id isFollowing } } }",
        "extensions": {
            "clientLibrary": {
                "name": "apollo-kotlin",
                "version": "4.3.3"
            }
        }
    };
    let httpsAgent;
    if (!proxy) {
        httpsAgent = await utils.getHttpsProxyAgent(wnUserId, MARKETS.whatnot);
    } else {
        httpsAgent = new HttpsProxyAgent(proxy, { timeout: 60000 });
    }

    let retryCount = 0;
    while(true) {
        try {
            const resp = await axios.post(url, params, { headers, httpsAgent })
            const { data, errors } = resp.data;
            if (errors?.length > 0) {
                return { success: false,  message: errors[0].message};
            }
            // console.log("===== followUser Result: ", {user, data});
            return { success: data?.followUser?.success, message: JSON.stringify(data) };
        } catch (e) {
            if ((e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT' || e.code === 'ERR_BAD_RESPONSE' 
                || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 502 || e.response?.status === 503 || e.response?.status === 504 || e.response?.status === 500 
                || e.response?.status === 429 || e.response?.status === 407) && retryCount < 3) {
                if (retryCount % 2 === 1) {
                    // Need to try again with another proxy
                    httpsAgent = await utils.updateProxy(wnUserId, MARKETS.whatnot);
                } else {
                    await utils.waitInMilliSec(2000);
                }
                retryCount ++;
                continue;
            } else if ((e.response?.status === 401 || e.response?.data?.msg=='Invalid token' ) && retryCount < 3) {
                try {
                    const newToken = await this.refreshToken(wnUserId, sessionId)
                    accessToken = newToken.accessToken;
                    cookie = newToken.cookie;
                    headers['authorization'] = 'Bearer ' + accessToken;
                    headers['cookie'] = cookie;
                } catch (e) {
                    console.error(e.response?.data ?? e, { method: "followUser", wnUserId, user })
                    utils.writeLog('WN_' + wnUsername, JSON.stringify(e.response?.data ?? { message: e.message } + JSON.stringify({method: "followUser", user})));
                    throw e;
                }
                retryCount ++;
                continue;
            }
            console.error(e.response?.data ?? e, { method: "followUser", wnUserId, user })
            utils.writeLog('WN_' + wnUsername, JSON.stringify(e.response?.data ?? { message: e.message } + JSON.stringify({method: "followUser", user})));
            throw new Error(e.response?.data?.msg ?? e.message);
        }
    }
}

exports.getUsersToFollow = async (payload, maxCount, sellersInBlacklist) => {
    try {
        let usersToFollow = [];
        let after = null;
        const alreadyFollowing = await this.getFollowing(payload, payload.wnUserId);
        // console.log("===== already following:", {userId: payload.userId, count: alreadyFollowing.length});
        while (usersToFollow.length < maxCount) {
            const {sellersForYou, lastEndCursor} = await this.getSellersForYou(payload, maxCount, after);
            const unfollowingSellers = sellersForYou.filter(seller => !alreadyFollowing.find(u => u.userName === seller.userName) && !sellersInBlacklist.includes(seller.userName));
            usersToFollow = [...usersToFollow, ...unfollowingSellers];
            if (!lastEndCursor) break;
            after = lastEndCursor;
        }
        // console.log("===== usersToFollow:", {userId: payload.userId, maxCount, count: usersToFollow.length});
        return usersToFollow;
    } catch (e) {
        console.error("===== getUsersToFollow exception:", e, {userId: payload.userId});
        throw e;
    }
}

exports.getSellersForYou = async (payload, limit, lastEndCursor = null) => {
    let { wnUserId, wnUsername, proxy, accessToken, tokenCreatedAt, cookie, timezone, isExpired } = payload;
    if (isExpired) {
        throw new Error(Strings.wnAccountExpired);
    }
    const sessionId = uuidv4();
    if ((tokenCreatedAt * 1000 + 300 * 1000) <= Date.now()) {
        // Refresh token
        try {
            const newToken = await this.refreshToken(wnUserId, sessionId)
            accessToken = newToken.accessToken;
            cookie = newToken.cookie;
        } catch (e) {
            throw e;
        }
    }

    const url = "https://api.whatnot.com/graphql/?operationName=FeedByObjectsPage";
    const headers = {
        'accept': 'multipart/mixed;deferSpec=20220824, application/graphql-response+json, application/json',
        'accept-encoding': 'gzip',
        'accept-language': 'en-US',
        'content-type': 'application/json',
        'cookie': cookie,
        'authorization': 'Bearer ' + accessToken,
        'user-agent': process.env.WHATNOT_USER_AGENT_ANDROID,
        'x-apollo-operation-name': 'FeedByObjectsPage',
        'x-client-timezone': timezone ?? 'America/New_York',
        'x-system-name': 'android',
        'x-system-version': process.env.WHATNOT_SYSTEM_VERSION_ANDROID,
        'x-whatnot-app': 'whatnot-android',
        'x-whatnot-app-build': process.env.WHATNOT_APP_BUILD_ANDROID,
        'x-whatnot-usgmt': process.env.WHATNOT_USGMT_ANDROID,
        'x-whatnot-app-version': process.env.WHATNOT_APP_VERSION_ANDROID,
        'x-whatnot-app-session-id': sessionId
    }
    const params = {
        "operationName": "FeedByObjectsPage",
        "variables": {
            "id": "FOR_YOU_FEED",
            "first": 20,
            "cardWidthInPx": 474,
            "showCardHeightInPx": 735,
            "tagCardWidthInPx": 368,
            "tagCardHeightInPx": 368,
            "singleCardWidthInPx": 984,
            "editorialEventHeightInPx": 554,
            "includeListingItemsUser": true,
            "fetchCategoryViewerCount": true,
            "fetchCategoryLivestreamCount": false,
            "fetchSectionContentsTotalCount": false,
            "includeListingItemsSalesChannels": false,
            "fetchBrowseLivestreamTagRefinements": false
        },
        "query": "query FeedByObjectsPage($id: ID!, $first: Int!, $after: String, $firstContent: Int, $afterContent: String, $sessionId: ID, $referrer: String, $cardWidthInPx: Int!, $showCardHeightInPx: Int!, $tagCardWidthInPx: Int!, $tagCardHeightInPx: Int!, $singleCardWidthInPx: Int!, $editorialEventHeightInPx: Int!, $includeListingItemsUser: Boolean!, $fetchCategoryViewerCount: Boolean = false , $fetchCategoryLivestreamCount: Boolean = false , $fetchSectionContentsTotalCount: Boolean = false , $includeListingItemsSalesChannels: Boolean = false , $interestId: ID = null , $fetchBrowseLivestreamTagRefinements: Boolean = false , $attributingFeedInput: AttributingFeedInput) @attribution(owner: \"disco\") { feed(id: $id, sessionId: $sessionId, referrer: $referrer, attributingFeedInput: $attributingFeedInput) { __typename ...FeedByObjects } }  fragment PageInfoFragment on PageInfo @attribution(owner: \"app-platform\") { __typename startCursor endCursor hasNextPage hasPreviousPage }  fragment ShowThumbnail on Image @attribution(owner: \"app-platform\") { __typename id showCardImageUrl: url(width: $cardWidthInPx, height: $showCardHeightInPx, format: WEBP, fit: COVER) }  fragment Money on Money @attribution(owner: \"app-platform\") { __typename amountSafe currency }  fragment SectionContentShow on LiveStream @attribution(owner: \"disco\") { __typename id userId livestreamCategories { __typename id label name } tags { __typename id label } title startTime activeViewers status isUserOnWatchlist explicitContent user { __typename id username profileImage { __typename id key bucket } sellerRating { __typename overall } isVerifiedSeller premierShopStatus { __typename isPremierShop } } thumbnail { __typename ...ShowThumbnail } totalWatchlistUsers buyerPaysMaxAmountForShipping { __typename ...Money } labels trailerUrl minEligibleLoyaltyTier isAutoplayEnabled }  fragment ShowAdMetadata on LiveStream @attribution(owner: \"app-platform\") { __typename adCampaign { __typename id status adToolType } sponsoredLabelWhenPromoted }  fragment SalesChannelDetails on SalesChannelInfo @attribution(owner: \"selling\") { __typename id channelId type meta { __typename id type } }  fragment ListingItemUserDetails on PublicUserNode @attribution(owner: \"selling\") { __typename id username }  fragment TimedListingEventFragment on TimedListingEvent @attribution(owner: \"selling\") { __typename id type startsAtMs endsAtMs isRunning isStartable ... on FlashSaleListingEvent { originalPrice { __typename ...Money } discountType discountPrice { __typename ...Money } discountPercent durationSeconds isAvailableForFullPrice } }  fragment ListingItem on ListingNode @attribution(owner: \"selling\") { __typename id price { __typename ...Money } localizedPrice { __typename ...Money } title description subtitle listingStatus: status publicStatus videos { __typename id } images { __typename id key bucket } salesChannels @include(if: $includeListingItemsSalesChannels) { __typename ...SalesChannelDetails } user @include(if: $includeListingItemsUser) { __typename id username profileImage { __typename id key bucket } sellerRating { __typename overall } isLive premierShopStatus { __typename isPremierShop } } shippingDetails transactionType isLive activeLivestreamId livestreamStartTime transactionProps { __typename isOfferable isBreakSpot } quantity listingLabels: labels userBookmark isBookmarkable isQuickAdd totalBookmarks auctionInfo { __typename currentPrice { __typename ...Money } localizedCurrentPrice { __typename ...Money } bidCount endTime auctionWinner { __typename ...ListingItemUserDetails } channelId } break { __typename id title breakStatus format spotType filledBreakSpots totalBreakSpots } currentBid { __typename ...Money } localizedCurrentBid { __typename ...Money } currentBidUser { __typename ...ListingItemUserDetails } currentBidCount product { __typename id subtitle updatedAt } updatedAt viewOnly activeTimedListingEvent { __typename ...TimedListingEventFragment } upcomingTimedListingEvent { __typename ...TimedListingEventFragment } variantEnabled version }  fragment SectionContentListing on ListingNode @attribution(owner: \"disco\") { __typename ...ListingItem }  fragment SectionContentUser on PublicUserNode @attribution(owner: \"disco\") { __typename id username isFollowing isFollower followerCount soldCount profileImage { __typename id key bucket } isLive canGoLive premierShopStatus { __typename isPremierShop } }  fragment TagThumbnail on Image @attribution(owner: \"app-platform\") { __typename id tagCardImageUrl: url(width: $tagCardWidthInPx, height: $tagCardHeightInPx, format: WEBP, fit: COVER) }  fragment SectionContentLivestreamTag on LivestreamTagNode @attribution(owner: \"disco\") { __typename id label isFollowing image { __typename ...TagThumbnail } viewerCount @include(if: $fetchCategoryViewerCount) livestreamCount(interestId: $interestId) @include(if: $fetchCategoryLivestreamCount) refinements(use_case: BROWSE_CONTAINER) @include(if: $fetchBrowseLivestreamTagRefinements) { __typename id label image { __typename id thumbnail: url(width: 128, height: 128, format: WEBP, fit: COVER) } viewerCount(interestId: null) editorialEvent { __typename id startTimeMs endTimeMs livestreamCountByStatus { __typename created playing } } } }  fragment SectionContentTagTileWithPreviews on TagTileWithPreviews @attribution(owner: \"disco\") { __typename id tag { __typename ...SectionContentLivestreamTag } previews: images { __typename ...ShowThumbnail } }  fragment SectionContentSavedSearch on SavedSearchNode @attribution(owner: \"disco\") { __typename savedSearch { __typename id query filters { __typename field values rangeValueMin rangeValueMax } sortBy { __typename field direction } referringSource searchVertical } sortAndFiltersDisplay numNewResults notificationSettings }  fragment SectionContentSearchQueryRecommendation on SearchQueryRecommendationNode @attribution(owner: \"disco\") { __typename query referringSource queryRecommendationId }  fragment SectionContentHighConfidenceUser on HighConfidenceUserNode @attribution(owner: \"disco\") { __typename id user { __typename id username isFollowing isFollower soldCount followerCount followingCount profileImage { __typename id key bucket } storeImage { __typename url } canBeMessagedByMe sellerRating { __typename overall numReviews } canGoLive } livestream { __typename id activeViewers status } }  fragment Banner on Banner @attribution(owner: \"disco\") { __typename id title subtitle backgroundImage { __typename id url: url(width: 750, height: 224, format: WEBP, fit: COVER) } entity { __typename ... on LiveStream { id totalWatchlistUsers userId isUserOnWatchlist status activeViewers startTime livestreamCategories { __typename id label name } user { __typename id username profileImage { __typename id key bucket } } } ... on LivestreamTagNode { id name label viewerCount livestreamCount } ... on Deeplink { id deeplink } } }  fragment SectionContentBanner on Banner @attribution(owner: \"disco\") { __typename ...Banner }  fragment SectionContentSoldItem on SoldItemNode @attribution(owner: \"selling\") { __typename id listing { __typename ...ListingItem pendingPayment order { __typename id buyer { __typename ...ListingItemUserDetails } } } }  fragment SectionContentEditorialEvent on EditorialEventNode @attribution(owner: \"disco\") { __typename id title description startTimeMs endTimeMs image { __typename id thumbnailUrl: url(width: $singleCardWidthInPx, height: $editorialEventHeightInPx, format: WEBP, fit: COVER) } livestreamCountByStatus { __typename created playing } livestreamTag { __typename id viewerCount } }  fragment SectionContent on SectionContent @attribution(owner: \"disco\") { __typename ... on LiveStream { ...SectionContentShow ...ShowAdMetadata } ... on ListingNode { ...SectionContentListing } ... on PublicUserNode { ...SectionContentUser } ... on LivestreamTagNode { ...SectionContentLivestreamTag } ... on TagTileWithPreviews { ...SectionContentTagTileWithPreviews } ... on SavedSearchNode { ...SectionContentSavedSearch } ... on SearchQueryRecommendationNode { ...SectionContentSearchQueryRecommendation } ... on HighConfidenceUserNode { ...SectionContentHighConfidenceUser } ... on Banner { ...SectionContentBanner } ... on SoldItemNode { ...SectionContentSoldItem } ... on EditorialEventNode { ...SectionContentEditorialEvent } }  fragment FeedEntity on FeedEntity @attribution(owner: \"disco\") { __typename object { __typename ...SectionContent } debugInfo feedEntityRankingRequestId: returnBatchId relevanceExplanation }  fragment SectionFeed on Feed @attribution(owner: \"disco\") { __typename id title tag { __typename id } livestreamCategory { __typename id } searchParams { __typename vertical } }  fragment Section on Section @attribution(owner: \"disco\") { __typename id title subtitle sectionStyle sectionContentStyle sectionType sectionCTAs { __typename type displayText actionUrl } feed { __typename ...SectionFeed } contents(first: $firstContent, after: $afterContent) { __typename totalCount @include(if: $fetchSectionContentsTotalCount) edges { __typename cursor node { __typename ...SectionContent } } } context { __typename referrerUser { __typename id username profileImage { __typename url } } } feedEntityRankingRequestId: returnBatchId }  fragment FeedObject on FeedObject @attribution(owner: \"disco\") { __typename ... on FeedEntity { ...FeedEntity } ... on Section { ...Section } }  fragment Objects on Feed @attribution(owner: \"disco\") { __typename objects(first: $first, after: $after) { __typename batchRankingRequestId: rankingRequestId pageInfo { __typename ...PageInfoFragment } edges { __typename cursor node { __typename ...FeedObject } } } }  fragment FeedByObjects on Feed @attribution(owner: \"disco\") { __typename id title ...Objects sessionId }",
        "extensions": {
            "clientLibrary": {
                "name": "apollo-kotlin",
                "version": "4.3.3"
            }
        }
    };
    if (lastEndCursor) {
        params.variables.after = lastEndCursor;
    }

    let httpsAgent;
    if (!proxy) {
        httpsAgent = await utils.getHttpsProxyAgent(wnUserId, MARKETS.whatnot);
    } else {
        httpsAgent = new HttpsProxyAgent(proxy, { timeout: 60000 });
    }

    let retryCount = 0;
    let sellers = [];
    while(true) {
        try {
            const resp = await axios.post(url, params, { headers, httpsAgent })
            const { data, errors } = resp.data;
            if (errors?.length > 0) {
                throw new Error(errors[0].message);
            }
            const {objects, sessionId: localSessionId} = data.feed;
            const edges = _.filter(objects.edges, edge => edge.node.__typename === 'FeedEntity');
            const sellersForYou = _.map(edges, edge => {
                return {
                    userId: edge.node.object.user?.id,
                    userName: edge.node.object.user?.username,
                    profileImageKey: edge.node.object.user?.profileImage?.key,
                    profileImageId: edge.node.object.user?.profileImage?.id,
                    profileImageBucket: edge.node.object.user?.profileImage?.bucket,
                };
            });

            sellers = [...sellers, ...sellersForYou];
            sellers = _.uniqBy(sellers, 'userId');
            const { hasNextPage, endCursor } = objects.pageInfo;
            lastEndCursor = endCursor;

            if (sellers.length < limit && hasNextPage && endCursor) {
                if (localSessionId) {
                    params.variables.sessionId = localSessionId;
                }
                params.variables.after = endCursor;
                retryCount = 0;
                continue;
            } else {
                return { sellersForYou: _.take(sellers, limit), lastEndCursor };
            }
        } catch (e) {
            if ((e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT' || e.code === 'ERR_BAD_RESPONSE' 
                || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 502 || e.response?.status === 503 || e.response?.status === 504 || e.response?.status === 500 
                || e.response?.status === 429 || e.response?.status === 407) && retryCount < 3) {
                if (retryCount % 2 === 1) {
                    // Need to try again with another proxy
                    httpsAgent = await utils.updateProxy(wnUserId, MARKETS.whatnot);
                } else {
                    await utils.waitInMilliSec(2000);
                }
                retryCount ++;
                continue;
            } else if ((e.response?.status === 401 || e.response?.data?.msg=='Invalid token' ) && retryCount < 3) {
                try {
                    const newToken = await this.refreshToken(wnUserId, sessionId)
                    accessToken = newToken.accessToken;
                    cookie = newToken.cookie;
                    headers['authorization'] = 'Bearer ' + accessToken;
                    headers['cookie'] = cookie;
                } catch (e) {
                    console.error(e.response?.data ?? e, { method: "getSellersForYou", wnUserId, targetWnUserId })
                    utils.writeLog('WN_' + wnUsername, JSON.stringify(e.response?.data ?? { message: e.message } + JSON.stringify({method: "getSellersForYou"})));
                    throw e;
                }
                retryCount ++;
                continue;
            }
            console.error(e.response?.data ?? e, { method: "getSellersForYou", wnUserId, targetWnUserId })
            utils.writeLog('WN_' + wnUsername, JSON.stringify(e.response?.data ?? { message: e.message } + JSON.stringify({method: "getSellersForYou"})));
            throw new Error(e.response?.data?.msg ?? e.message);
        }
    }
}

exports.getFollowing = async (payload, targetWnUserId) => {
    let { wnUserId, wnUsername, accessToken, tokenCreatedAt, cookie, timezone, isExpired, proxy } = payload;
    if (isExpired) {
        throw new Error(Strings.wnAccountExpired);
    }
    const sessionId = uuidv4();
    if ((tokenCreatedAt * 1000 + 300 * 1000) <= Date.now()) {
        // Refresh token
        try {
            const newToken = await this.refreshToken(wnUserId, sessionId)
            accessToken = newToken.accessToken;
            cookie = newToken.cookie;
        } catch (e) {
            throw e;
        }
    }
    
    const url = "https://api.whatnot.com/graphql/?operationName=GetFollowing";
    const headers = {
        'accept': 'multipart/mixed;deferSpec=20220824, application/graphql-response+json, application/json',
        'accept-encoding': 'gzip',
        'accept-language': 'en-US',
        'content-type': 'application/json',
        'cookie': cookie,
        'authorization': 'Bearer ' + accessToken,
        'user-agent': process.env.WHATNOT_USER_AGENT_ANDROID,
        'x-apollo-operation-name': 'GetFollowing',
        'x-client-timezone': timezone ?? 'America/New_York',
        'x-system-name': 'android',
        'x-system-version': process.env.WHATNOT_SYSTEM_VERSION_ANDROID,
        'x-whatnot-app': 'whatnot-android',
        'x-whatnot-app-build': process.env.WHATNOT_APP_BUILD_ANDROID,
        'x-whatnot-usgmt': process.env.WHATNOT_USGMT_ANDROID,
        'x-whatnot-app-version': process.env.WHATNOT_APP_VERSION_ANDROID,
        'x-whatnot-app-session-id': sessionId,
    };
    const params = {
        "operationName": "GetFollowing",
        "variables": {
            "userId": targetWnUserId,
            "first": 20
        },
        "query": "query GetFollowing($userId: ID!, $cursor: String, $first: Int!) @attribution(owner: \"community\") { userFollowing(userId: $userId, after: $cursor, first: $first) { __typename ...FollowsUsersPage } }  fragment PageInfoFragment on PageInfo @attribution(owner: \"app-platform\") { __typename startCursor endCursor hasNextPage hasPreviousPage }  fragment FollowUserFragment on PublicUserNode @attribution(owner: \"community\") { __typename id username profileImage { __typename id key bucket } isFollowing isFollower }  fragment FollowsUsersPage on PublicUserNodeConnection @attribution(owner: \"community\") { __typename pageInfo { __typename ...PageInfoFragment } edges { __typename cursor node { __typename ...FollowUserFragment } } }",
        "extensions": {
            "clientLibrary": {
                "name": "apollo-kotlin",
                "version": "4.3.3"
            }
        }
    };

    let httpsAgent;
    if (!proxy) {
        httpsAgent = await utils.getHttpsProxyAgent(wnUserId, MARKETS.whatnot);
    } else {
        httpsAgent = new HttpsProxyAgent(proxy, { timeout: 60000 });
    }

    let retryCount = 0;
    let following = [];
    while(true) {
        try {
            const resp = await axios.post(url, params, { headers, httpsAgent })
            const { data, errors } = resp.data;
            if (errors?.length > 0) {
                throw new Error(errors[0].message);
            }
            const {edges, pageInfo} = data.userFollowing;
            const tmpFollowing = _.map(edges, edge => {
                return {
                    userName: edge.node.username,
                    id: edge.node.id,
                    userId: edge.node.profileImage?.key?.split('/')?.[1],
                    profileImageKey: edge.node.profileImage?.key,
                    profileImageId: edge.node.profileImage?.id,
                    profileImageBucket: edge.node.profileImage?.bucket,
                    isFollowing: edge.node.isFollowing,
                    isFollower: edge.node.isFollower,
                };
            });

            following = [...following, ...tmpFollowing];
            following = _.uniqBy(following, 'userName');
            const { hasNextPage, endCursor } = pageInfo;

            if (hasNextPage && endCursor) {
                params.variables.cursor = endCursor;
                retryCount = 0;
                continue;
            } else {
                return following;
            }
        } catch (e) {
            if ((e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT' || e.code === 'ERR_BAD_RESPONSE' 
                || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 502 || e.response?.status === 503 || e.response?.status === 504 || e.response?.status === 500 
                || e.response?.status === 429 || e.response?.status === 407) && retryCount < 3) {
                if (retryCount % 2 === 1) {
                    // Need to try again with another proxy
                    httpsAgent = await utils.updateProxy(wnUserId, MARKETS.whatnot);
                } else {
                    await utils.waitInMilliSec(2000);
                }
                retryCount ++;
                continue;
            } else if ((e.response?.status === 401 || e.response?.data?.msg=='Invalid token' ) && retryCount < 3) {
                try {
                    const newToken = await this.refreshToken(wnUserId, sessionId)
                    accessToken = newToken.accessToken;
                    cookie = newToken.cookie;
                    headers['authorization'] = 'Bearer ' + accessToken;
                    headers['cookie'] = cookie;
                } catch (e) {
                    console.error(e.response?.data ?? e, { method: "getFollowing", wnUserId, targetWnUserId })
                    utils.writeLog('WN_' + wnUsername, JSON.stringify(e.response?.data ?? { message: e.message } + JSON.stringify({method: "getFollowing", targetWnUserId})));
                    throw e;
                }
                retryCount ++;
                continue;
            }
            console.error(e.response?.data ?? e, { method: "getFollowing", wnUserId, targetWnUserId })
            utils.writeLog('WN_' + wnUsername, JSON.stringify(e.response?.data ?? { message: e.message } + JSON.stringify({method: "getFollowing", targetWnUserId})));
            throw new Error(e.response?.data?.msg ?? e.message);
        }
    }
}

exports.getFollowers = async (payload, targetWnUserId) => {
    let { wnUserId, wnUsername, accessToken, tokenCreatedAt, cookie, timezone, isExpired, proxy } = payload;
    if (isExpired) {
        throw new Error(Strings.wnAccountExpired);
    }
    const sessionId = uuidv4();
    if ((tokenCreatedAt * 1000 + 300 * 1000) <= Date.now()) {
        // Refresh token
        try {
            const newToken = await this.refreshToken(wnUserId, sessionId)
            accessToken = newToken.accessToken;
            cookie = newToken.cookie;
        } catch (e) {
            throw e;
        }
    }
    
    const url = "https://api.whatnot.com/graphql/?operationName=GetFollowers";
    const headers = {
        'accept': 'multipart/mixed;deferSpec=20220824, application/graphql-response+json, application/json',
        'accept-encoding': 'gzip',
        'accept-language': 'en-US',
        'content-type': 'application/json',
        'cookie': cookie,
        'authorization': 'Bearer ' + accessToken,
        'user-agent': process.env.WHATNOT_USER_AGENT_ANDROID,
        'x-apollo-operation-name': 'GetFollowers',
        'x-client-timezone': timezone ?? 'America/New_York',
        'x-system-name': 'android',
        'x-system-version': process.env.WHATNOT_SYSTEM_VERSION_ANDROID,
        'x-whatnot-app': 'whatnot-android',
        'x-whatnot-app-build': process.env.WHATNOT_APP_BUILD_ANDROID,
        'x-whatnot-usgmt': process.env.WHATNOT_USGMT_ANDROID,
        'x-whatnot-app-version': process.env.WHATNOT_APP_VERSION_ANDROID,
        'x-whatnot-app-session-id': sessionId,
    };
    const params = {
        "operationName": "GetFollowers",
        "variables": {
            "userId": targetWnUserId,
            "first": 20
        },
        "query": "query GetFollowers($userId: ID!, $cursor: String, $first: Int!) @attribution(owner: \"community\") { userFollowers(userId: $userId, after: $cursor, first: $first) { __typename ...FollowsUsersPage } }  fragment PageInfoFragment on PageInfo @attribution(owner: \"app-platform\") { __typename startCursor endCursor hasNextPage hasPreviousPage }  fragment FollowUserFragment on PublicUserNode @attribution(owner: \"community\") { __typename id username profileImage { __typename id key bucket } isFollowing isFollower }  fragment FollowsUsersPage on PublicUserNodeConnection @attribution(owner: \"community\") { __typename pageInfo { __typename ...PageInfoFragment } edges { __typename cursor node { __typename ...FollowUserFragment } } }",
        "extensions": {
            "clientLibrary": {
                "name": "apollo-kotlin",
                "version": "4.3.3"
            }
        }
    };

    let httpsAgent;
    if (!proxy) {
        httpsAgent = await utils.getHttpsProxyAgent(wnUserId, MARKETS.whatnot);
    } else {
        httpsAgent = new HttpsProxyAgent(proxy, { timeout: 60000 });
    }

    let retryCount = 0;
    let followers = [];
    while(true) {
        try {
            const resp = await axios.post(url, params, { headers, httpsAgent })
            const { data, errors } = resp.data;
            if (errors?.length > 0) {
                throw new Error(errors[0].message);
            }
            const {edges, pageInfo} = data.userFollowers;
            const tmpFollowers = _.map(edges, edge => {
                return {
                    userName: edge.node.username,
                    userId: edge.node.profileImage?.key?.split('/')?.[1],
                    id: edge.node.id,
                    profileImageKey: edge.node.profileImage?.key,
                    profileImageId: edge.node.profileImage?.id,
                    profileImageBucket: edge.node.profileImage?.bucket,
                    isFollowing: edge.node.isFollowing,
                    isFollower: edge.node.isFollower,
                };
            });

            followers = [...followers, ...tmpFollowers];
            followers = _.uniqBy(followers, 'userName');
            const { hasNextPage, endCursor } = pageInfo;

            if (hasNextPage && endCursor) {
                params.variables.cursor = endCursor;
                retryCount = 0;
                continue;
            } else {
                return followers;
            }
        } catch (e) {
            if ((e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT' || e.code === 'ERR_BAD_RESPONSE' 
                || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 502 || e.response?.status === 503 || e.response?.status === 504 || e.response?.status === 500 
                || e.response?.status === 429 || e.response?.status === 407) && retryCount < 3) {
                if (retryCount % 2 === 1) {
                    // Need to try again with another proxy
                    httpsAgent = await utils.updateProxy(wnUserId, MARKETS.whatnot);
                } else {
                    await utils.waitInMilliSec(2000);
                }
                retryCount ++;
                continue;
            } else if ((e.response?.status === 401 || e.response?.data?.msg=='Invalid token' ) && retryCount < 3) {
                try {
                    const newToken = await this.refreshToken(wnUserId, sessionId)
                    accessToken = newToken.accessToken;
                    cookie = newToken.cookie;
                    headers['authorization'] = 'Bearer ' + accessToken;
                    headers['cookie'] = cookie;
                } catch (e) {
                    console.error(e.response?.data ?? e, { method: "getFollowers", wnUserId, targetWnUserId })
                    utils.writeLog('WN_' + wnUsername, JSON.stringify(e.response?.data ?? { message: e.message } + JSON.stringify({method: "getFollowers", targetWnUserId})));
                    throw e;
                }
                retryCount ++;
                continue;
            }
            console.error(e.response?.data ?? e, { method: "getFollowers", wnUserId, targetWnUserId })
            utils.writeLog('WN_' + wnUsername, JSON.stringify(e.response?.data ?? { message: e.message } + JSON.stringify({method: "getFollowers", targetWnUserId})));
            throw new Error(e.response?.data?.msg ?? e.message);
        }
    }
}

exports.toggleFollow = async (payload, user, follow = true) => {
    let { wnUserId, wnUsername, proxy, accessToken, tokenCreatedAt, cookie, timezone, isExpired } = payload;
    if (isExpired) {
        throw new Error(Strings.wnAccountExpired);
    }
    const sessionId = uuidv4();
    if ((tokenCreatedAt * 1000 + 300 * 1000) <= Date.now()) {
        // Refresh token
        try {
            const newToken = await this.refreshToken(wnUserId, sessionId)
            accessToken = newToken.accessToken;
            cookie = newToken.cookie;
        } catch (e) {
            throw e;
        }
    }
    const url = "https://api.whatnot.com/graphql/?operationName=ToggleFollow";
    const headers = {
        'accept': 'multipart/mixed;deferSpec=20220824, application/graphql-response+json, application/json',
        'accept-encoding': 'gzip',
        'accept-language': 'en-US',
        'content-type': 'application/json',
        'cookie': cookie,
        'authorization': 'Bearer ' + accessToken,
        'user-agent': process.env.WHATNOT_USER_AGENT_ANDROID,
        'x-apollo-operation-name': 'ToggleFollow',
        'x-client-timezone': timezone ?? 'America/New_York',
        'x-system-name': 'android',
        'x-system-version': process.env.WHATNOT_SYSTEM_VERSION_ANDROID,
        'x-whatnot-app': 'whatnot-android',
        'x-whatnot-app-build': process.env.WHATNOT_APP_BUILD_ANDROID,
        'x-whatnot-usgmt': process.env.WHATNOT_USGMT_ANDROID,
        'x-whatnot-app-version': process.env.WHATNOT_APP_VERSION_ANDROID,
        'x-whatnot-app-session-id': sessionId
    };
    const params = {
        "operationName": "ToggleFollow",
        "variables": {
            "userId": user.id, // please note here it's user.id, not user.userId
            "follow": follow
        },
        "query": "mutation ToggleFollow($userId: ID!, $follow: Boolean!) @attribution(owner: \"community\") { followUser(id: $userId, active: $follow) { __typename success user { __typename ...FollowUserFragment } } }  fragment FollowUserFragment on PublicUserNode @attribution(owner: \"community\") { __typename id username profileImage { __typename id key bucket } isFollowing isFollower }",
        "extensions": {
            "clientLibrary": {
            "name": "apollo-kotlin",
            "version": "4.3.3"
            }
        }
    };
    
    let httpsAgent;
    if (!proxy) {
        httpsAgent = await utils.getHttpsProxyAgent(wnUserId, MARKETS.whatnot);
    } else {
        httpsAgent = new HttpsProxyAgent(proxy, { timeout: 60000 });
    }

    let retryCount = 0;
    while(true) {
        try {
            const resp = await axios.post(url, params, { headers, httpsAgent })
            const { data, errors } = resp.data;
            if (errors?.length > 0) {
                return { success: false,  message: errors[0].message};
            }
            return { success: data?.followUser?.success, message: JSON.stringify(data) };
        } catch (e) {
            if ((e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT' || e.code === 'ERR_BAD_RESPONSE' 
                || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 502 || e.response?.status === 503 || e.response?.status === 504 || e.response?.status === 500 
                || e.response?.status === 429 || e.response?.status === 407) && retryCount < 3) {
                if (retryCount % 2 === 1) {
                    // Need to try again with another proxy
                    httpsAgent = await utils.updateProxy(wnUserId, MARKETS.whatnot);
                } else {
                    await utils.waitInMilliSec(2000);
                }
                retryCount ++;
                continue;
            } else if ((e.response?.status === 401 || e.response?.data?.msg=='Invalid token' ) && retryCount < 3) {
                try {
                    const newToken = await this.refreshToken(wnUserId, sessionId)
                    accessToken = newToken.accessToken;
                    cookie = newToken.cookie;
                    headers['authorization'] = 'Bearer ' + accessToken;
                    headers['cookie'] = cookie;
                } catch (e) {
                    console.error(e.response?.data ?? e, { method: "toggleFollow", wnUserId, user })
                    utils.writeLog('WN_' + wnUsername, JSON.stringify(e.response?.data ?? { message: e.message } + JSON.stringify({method: "toggleFollow", user})));
                    throw e;
                }
                retryCount ++;
                continue;
            }
            console.error(e.response?.data ?? e, { method: "toggleFollow", wnUserId, user })
            utils.writeLog('WN_' + wnUsername, JSON.stringify(e.response?.data ?? { message: e.message } + JSON.stringify({method: "toggleFollow", user})));
            throw new Error(e.response?.data?.msg ?? e.message);
        }
    }
}

exports.getUserFollowingCount = async (payload, targetWnUserId) => {
    let { wnUserId, wnUsername, accessToken, tokenCreatedAt, cookie, timezone, isExpired, proxy } = payload;
    if (isExpired) {
        throw new Error(Strings.wnAccountExpired);
    }
    const sessionId = uuidv4();
    if ((tokenCreatedAt * 1000 + 300 * 1000) <= Date.now()) {
        // Refresh token
        try {
            const newToken = await this.refreshToken(wnUserId, sessionId)
            accessToken = newToken.accessToken;
            cookie = newToken.cookie;
        } catch (e) {
            throw e;
        }
    }
    
    const url = "https://api.whatnot.com/graphql/?operationName=GetUserFollowingCount";
    const headers = {
        'accept': 'multipart/mixed;deferSpec=20220824, application/graphql-response+json, application/json',
        'accept-encoding': 'gzip',
        'accept-language': 'en-US',
        'content-type': 'application/json',
        'cookie': cookie,
        'authorization': 'Bearer ' + accessToken,
        'user-agent': process.env.WHATNOT_USER_AGENT_ANDROID,
        'x-apollo-operation-name': 'GetUserFollowingCount',
        'x-client-timezone': timezone ?? 'America/New_York',
        'x-system-name': 'android',
        'x-system-version': process.env.WHATNOT_SYSTEM_VERSION_ANDROID,
        'x-whatnot-app': 'whatnot-android',
        'x-whatnot-app-build': process.env.WHATNOT_APP_BUILD_ANDROID,
        'x-whatnot-usgmt': process.env.WHATNOT_USGMT_ANDROID,
        'x-whatnot-app-version': process.env.WHATNOT_APP_VERSION_ANDROID,
        'x-whatnot-app-session-id': sessionId,
    };
    const params = {
        "operationName": "GetUserFollowingCount",
        "variables": {
            "id": targetWnUserId
        },
        "query": "query GetUserFollowingCount($id: ID!) @attribution(owner: \"community\") { getUser(id: $id) { __typename id followingCount } }",
        "extensions": {
            "clientLibrary": {
            "name": "apollo-kotlin",
            "version": "4.3.3"
            }
        }
    };

    let httpsAgent;
    if (!proxy) {
        httpsAgent = await utils.getHttpsProxyAgent(wnUserId, MARKETS.whatnot);
    } else {
        httpsAgent = new HttpsProxyAgent(proxy, { timeout: 60000 });
    }

    let retryCount = 0;
    let following = [];
    while(true) {
        try {
            const resp = await axios.post(url, params, { headers, httpsAgent })
            const { data, errors } = resp.data;
            if (errors?.length > 0) {
                throw new Error(errors[0].message);
            }
            const {id, followingCount} = data.getUser;
            return followingCount;
        } catch (e) {
            if ((e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT' || e.code === 'ERR_BAD_RESPONSE' 
                || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 502 || e.response?.status === 503 || e.response?.status === 504 || e.response?.status === 500 
                || e.response?.status === 429 || e.response?.status === 407) && retryCount < 3) {
                if (retryCount % 2 === 1) {
                    // Need to try again with another proxy
                    httpsAgent = await utils.updateProxy(wnUserId, MARKETS.whatnot);
                } else {
                    await utils.waitInMilliSec(2000);
                }
                retryCount ++;
                continue;
            } else if ((e.response?.status === 401 || e.response?.data?.msg=='Invalid token' ) && retryCount < 3) {
                try {
                    const newToken = await this.refreshToken(wnUserId, sessionId)
                    accessToken = newToken.accessToken;
                    cookie = newToken.cookie;
                    headers['authorization'] = 'Bearer ' + accessToken;
                    headers['cookie'] = cookie;
                } catch (e) {
                    console.error(e.response?.data ?? e, { method: "getUserFollowingCount", wnUserId, targetWnUserId })
                    utils.writeLog('WN_' + wnUsername, JSON.stringify(e.response?.data ?? { message: e.message } + JSON.stringify({method: "getUserFollowingCount", targetWnUserId})));
                    throw e;
                }
                retryCount ++;
                continue;
            }
            console.error(e.response?.data ?? e, { method: "getUserFollowingCount", wnUserId, targetWnUserId })
            utils.writeLog('WN_' + wnUsername, JSON.stringify(e.response?.data ?? { message: e.message } + JSON.stringify({method: "getUserFollowingCount", targetWnUserId})));
            throw new Error(e.response?.data?.msg ?? e.message);
        }
    }
}

exports.getWhatnotTodayStats = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ['userId', 'wnUserId'])
    if (!validateResp.success) return res.status(400).json(validateResp);

    const { userId, wnUserId, needToUpdate } = req.query;
    try {
        if (!!needToUpdate) {
            await this.updateWhatnotDailyStats(wnUserId);
        }
        const userLocalDate = await utils.getUserLocalDate(userId);
        const sql = 'SELECT * FROM whatnot_daily_stats WHERE wnUserId=? AND userLocalDate=?'
        const [dailyStats] = await promisePool.query(sql, [wnUserId, userLocalDate]);
        if (dailyStats.length === 0) {
            return res.json({ 
                success: true, 
                data: {
                    numActiveListings: 0,
                    follow: 0,
                    followBack: 0,
                    unfollow: 0,
                    relists: 0,
                    totalFollowing: 0,
                }
            })
        }
        return res.json({ success: true, data: dailyStats[0] });
    } catch (e) {
        console.error(e, { method: "getWhatnotTodayStats", userId, wnUserId, needToUpdate });
        return res.status(400).json({ success: false, message: e.message });
    }
}

exports.getWhatnotYesterdayStats = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ['userId', 'wnUserId']);
    if (!validateResp.success) return res.status(400).json(validateResp);

    const { userId, wnUserId } = req.query;

    try {
        const userLocalDate = await utils.getUserLocalDate(userId);
        const yesterdayDate = moment(userLocalDate).subtract(1, 'days').format('YYYY-MM-DD');

        const sql = 'SELECT * FROM whatnot_daily_stats WHERE wnUserId=? AND userLocalDate=?';
        const [dailyStats] = await promisePool.query(sql, [wnUserId, yesterdayDate]);
        
        if (dailyStats.length === 0) {
            return res.json({
                success: true,
                data: {
                    follow: 0,
                    followBack: 0,
                    unfollow: 0,
                    relists: 0,
                    numActiveListings: 0,
                    numFollowing: 0,
                    date: yesterdayDate
                }
            });
        }

        return res.json({ success: true, data: { ...dailyStats[0], date: yesterdayDate } });
    } catch (e) {
        console.error(e, { method: "getWhatnotYesterdayStats", userId, wnUserId });
        return res.status(400).json({ success: false, message: e.message });
    }
}

exports.getWhatnotWeeklyStats = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ['wnUserId']);
    if (!validateResp.success) return res.status(400).json(validateResp);

    const { wnUserId } = req.query;
    const sql = `SELECT *, DATE_FORMAT(userLocalDate, '%m/%d') AS logTime FROM whatnot_daily_stats WHERE wnUserId=?`
    const [stats] = await promisePool.query(sql, [wnUserId]);
    return res.json({ success: true, data: stats });
}

exports.getWhatnotFollowLogs = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ['wnUserId']);
    if (!validateResp.success) return res.status(400).json(validateResp);

    const { wnUserId, fetchFailed } = req.query;
    let sql;
    if (fetchFailed == "true") {
        sql = 'SELECT *, followingUserName as title, TIMESTAMPDIFF(SECOND, createdAt, NOW()) diff FROM whatnot_follow_logs WHERE wnUserId=? AND error IS NOT NULL ORDER BY diff ASC'
    } else {
        sql = 'SELECT *, followingUserName as title, TIMESTAMPDIFF(SECOND, createdAt, NOW()) diff FROM whatnot_follow_logs WHERE wnUserId=? AND error IS NULL ORDER BY diff ASC'
    }

    const [logs] = await promisePool.query(sql, [wnUserId]);
    return res.json({ success: true, data: logs })
}

exports.getWhatnotRelistLogs = async (req, res) => {
    const validateResp = await utils.validateRequestBody(req.query, ['userId']);
    if (!validateResp.success) return res.status(400).json(validateResp);

    const { userId } = req.query;
    let sql = `SELECT id, title, picture as img, error, TIMESTAMPDIFF(SECOND, createdAt, NOW()) diff FROM relisting_logs WHERE userId=? AND market=? AND createdAt >= DATE_SUB(NOW(), INTERVAL 1 DAY) ORDER BY diff ASC;`;
    const [results] = await promisePool.query(sql, [userId, MARKETS.whatnot]);
    return res.json({
        success: true,
        data: results
    });
}

exports.updateWhatnotDailyStats = async (wnUserId) => {
    let sql = 'SELECT * FROM whatnot_accounts WHERE wnUserId=?'
    const [accounts] = await promisePool.query(sql, [wnUserId]);
    if (accounts.length === 0) {
        throw new Error(Strings.wnAccountNotFound);
    }
    let { userId, accessToken, tokenCreatedAt, cookie, timezone, isExpired } = accounts[0];
    if (isExpired) {
        throw new Error(Strings.wnAccountExpired);
    }

    const userLocalDate = await utils.getUserLocalDate(userId);
    const followingCount = await this.getUserFollowingCount(accounts[0], wnUserId);
    const { pageInfo, edges, totalCount } = await this.getWhatnotItems(wnUserId, null, null, uuidv4(), `${uuidv4()}_shop`);
    sql = 'INSERT INTO whatnot_daily_stats (userId, wnUserId, numActiveListings, totalFollowing, userLocalDate) VALUES (?, ?, ?, ?, ?) ' + 
            'ON DUPLICATE KEY UPDATE numActiveListings=?, totalFollowing=?'
    await promisePool.query(sql, [userId, wnUserId, totalCount, followingCount, userLocalDate, totalCount, followingCount]);
}

const hasAnyCommon = async (a, b) => {
  const setB = new Set(b);
  return a.some(x => setB.has(x));
}

exports.getSellersToUnfollowByCategories = async (payload, sellers, followCategories) => {
    try {
        let sellersToUnfollow = [];
        for (const seller of sellers) {
            try {
                if (!seller.id && !seller.userId) { continue; }
                const queryId = await this.getBuyerProfileShop(payload, seller);
                if (!queryId) { continue; }
                const sellingCategories = await this.getSellingCategories(payload, queryId, seller);
                const hasFollowingCategories = await hasAnyCommon(followCategories, sellingCategories);
                if (!hasFollowingCategories) {
                    // console.log("----- No common categories:", {seller: seller.userName, sellingCategories})
                    sellersToUnfollow.push(seller);
                }
            } catch (e) {
                console.error("===== Error in getSellingCategories:", {sellername: seller.userName, message: e.message});
                continue;
            }
        }
        return sellersToUnfollow;
    } catch (e) {
        throw e;
    }
}

exports.getBuyerProfileShop = async (payload, user) => {
    let { wnUserId, wnUsername, accessToken, tokenCreatedAt, cookie, timezone, isExpired, proxy } = payload;
    if (isExpired) {
        throw new Error(Strings.wnAccountExpired);
    }
    const sessionId = uuidv4();
    if ((tokenCreatedAt * 1000 + 300 * 1000) <= Date.now()) {
        // Refresh token
        try {
            const newToken = await this.refreshToken(wnUserId, sessionId)
            accessToken = newToken.accessToken;
            cookie = newToken.cookie;
        } catch (e) {
            throw e;
        }
    }

    const url = "https://api.whatnot.com/graphql/?operationName=BuyerProfileShop";
    const headers = {
        'accept': 'multipart/mixed;deferSpec=20220824, application/graphql-response+json, application/json',
        'accept-encoding': 'gzip',
        'accept-language': 'en-US',
        'content-type': 'application/json',
        'cookie': cookie,
        'authorization': 'Bearer ' + accessToken,
        'user-agent': process.env.WHATNOT_USER_AGENT_ANDROID,
        'x-apollo-operation-name': 'BuyerProfileShop',
        'x-client-timezone': timezone ?? 'America/New_York',
        'x-system-name': 'android',
        'x-system-version': process.env.WHATNOT_SYSTEM_VERSION_ANDROID,
        'x-whatnot-app': 'whatnot-android',
        'x-whatnot-app-build': process.env.WHATNOT_APP_BUILD_ANDROID,
        'x-whatnot-usgmt': process.env.WHATNOT_USGMT_ANDROID,
        'x-whatnot-app-version': process.env.WHATNOT_APP_VERSION_ANDROID,
        'x-whatnot-app-session-id': sessionId,
    };
    const params = {
        "operationName": "BuyerProfileShop",
        "variables": {
            "userId": user.id || user.userId,
        },
        "query": "query BuyerProfileShop($userId: ID!, $query: String, $filters: [FilterInput], $sort: SortInput, $sessionId: ID) @attribution(owner: \"selling\") { getUser(id: $userId) { __typename id searchShop(query: $query, filters: $filters, sort: $sort, sessionId: $sessionId) { __typename id sessionId objects { __typename totalCount } } } }",
        "extensions": {
            "clientLibrary": {
                "name": "apollo-kotlin",
                "version": "4.3.3"
            }
        }
    }

    let httpsAgent;
    if (!proxy) {
        httpsAgent = await utils.getHttpsProxyAgent(wnUserId, MARKETS.whatnot);
    } else {
        httpsAgent = new HttpsProxyAgent(proxy, { timeout: 60000 });
    }

    let retryCount = 0;
    while(true) {
        try {
            const resp = await axios.post(url, params, { headers, httpsAgent })
            const { data, errors } = resp.data;
            if (errors?.length > 0) {
                if (retryCount < 3) {
                    // Need to try again with another proxy
                    httpsAgent = await utils.updateProxy(wnUserId, MARKETS.whatnot);
                    await utils.waitInMilliSec(1000);
                    retryCount ++;
                    continue
                } else {
                    throw new Error(errors[0].message);
                }
            }
            if (!data.getUser) {
                console.error("===== getBuyerProfileShop resp:", data)
                return null
            }
            const {id, searchShop} = data.getUser;
            return searchShop?.id;
        } catch (e) {
            if ((e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT' || e.code === 'ERR_BAD_RESPONSE' 
                || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 502 || e.response?.status === 503 || e.response?.status === 504 || e.response?.status === 500 
                || e.response?.status === 429 || e.response?.status === 407) && retryCount < 3) {
                if (retryCount % 2 === 1) {
                    // Need to try again with another proxy
                    httpsAgent = await utils.updateProxy(wnUserId, MARKETS.whatnot);
                } else {
                    await utils.waitInMilliSec(2000);
                }
                retryCount ++;
                continue;
            } else if ((e.response?.status === 401 || e.response?.data?.msg=='Invalid token' ) && retryCount < 3) {
                try {
                    const newToken = await this.refreshToken(wnUserId, sessionId)
                    accessToken = newToken.accessToken;
                    cookie = newToken.cookie;
                    headers['authorization'] = 'Bearer ' + accessToken;
                    headers['cookie'] = cookie;
                } catch (e) {
                    console.error(e.response?.data ?? e, { method: "getBuyerProfileShop", wnUserId, target: user.userName })
                    utils.writeLog('WN_' + wnUsername, JSON.stringify(e.response?.data ?? { message: e.message } + JSON.stringify({method: "getBuyerProfileShop", target: user.userName})));
                    throw e;
                }
                retryCount ++;
                continue;
            }
            console.error(e.response?.data ?? e, { method: "getBuyerProfileShop", wnUserId, target: user.userName })
            utils.writeLog('WN_' + wnUsername, JSON.stringify(e.response?.data ?? { message: e.message } + JSON.stringify({method: "getBuyerProfileShop", target: user.userName})));
            throw new Error(e.response?.data?.msg ?? e.message);
        }
    }
}

exports.getSellingCategories = async (payload, queryId, seller) => {
    const categoriesInBIN = await this.getSellingCategoriesInBIN(payload, queryId, seller);
    const categoriesInShows = await this.getSellingCategoriesInShows(payload, seller);
    const topCategoriesInShow = await getTopLevelCategories(categoriesInShows);
    // console.log("===== categories in Show:", {categoriesInShows, topCategoriesInShow, seller: seller.userName})
    let sellingCategories = _.uniq([...categoriesInBIN, ...topCategoriesInShow]);
    return sellingCategories;
}

const getTopLevelCategories = async (categories) => {
    let sql, categoryLabelQuery;
    let topCategories = [];
    for (const category of categories) {
        categoryLabelQuery = category;
        sql = `SELECT * FROM whatnot_categories WHERE categoryLabel=?`
        const [results] = await promisePool.query(sql, [categoryLabelQuery]);
        if (results.length === 0) {continue;}
        if (!results[0].parentId || results[0].categoryLevel == 1) {
            topCategories.push(categoryLabelQuery);
            continue;
        }
        let parentIdQuery = results[0].parentId;
        const visitedIds = new Set();
        do {
            sql = `SELECT * FROM whatnot_categories WHERE categoryId=?`
            const [results] = await promisePool.query(sql, [parentIdQuery]);
            if (results.length === 0) { break; }
            const { categoryLabel, categoryLevel, parentId } = results[0];  
            if (!parentId || categoryLevel == 1) {
                topCategories.push(categoryLabel);
                break;
            }
            if (visitedIds.has(categoryLabel)) { break; }
            visitedIds.add(categoryLabel);
            parentIdQuery = parentId;
        } while(true)
    }
    topCategories = _.uniq(topCategories);
    return topCategories;
}

exports.getSellingCategoriesInBIN = async (payload, queryId, seller) => {
    let { userId, wnUserId, wnUsername, accessToken, tokenCreatedAt, cookie, timezone, isExpired, proxy } = payload;
    if (isExpired) {
        throw new Error(Strings.wnAccountExpired);
    }
    const sessionId = uuidv4();
    if ((tokenCreatedAt * 1000 + 300 * 1000) <= Date.now()) {
        // Refresh token
        try {
            const newToken = await this.refreshToken(wnUserId, sessionId)
            accessToken = newToken.accessToken;
            cookie = newToken.cookie;
        } catch (e) {
            throw e;
        }
    }

    const url = "https://api.whatnot.com/graphql/?operationName=GetFilterAndSortOptionsForFeeds";
    const headers = {
        'accept': 'multipart/mixed;deferSpec=20220824, application/graphql-response+json, application/json',
        'accept-encoding': 'gzip',
        'accept-language': 'en-US',
        'content-type': 'application/json',
        'cookie': cookie,
        'authorization': 'Bearer ' + accessToken,
        'user-agent': process.env.WHATNOT_USER_AGENT_ANDROID,
        'x-apollo-operation-name': 'GetFilterAndSortOptionsForFeeds',
        'x-client-timezone': timezone ?? 'America/New_York',
        'x-system-name': 'android',
        'x-system-version': process.env.WHATNOT_SYSTEM_VERSION_ANDROID,
        'x-whatnot-app': 'whatnot-android',
        'x-whatnot-app-build': process.env.WHATNOT_APP_BUILD_ANDROID,
        'x-whatnot-usgmt': process.env.WHATNOT_USGMT_ANDROID,
        'x-whatnot-app-version': process.env.WHATNOT_APP_VERSION_ANDROID,
        'x-whatnot-app-session-id': sessionId,
    };
    const params = {
        "operationName": "GetFilterAndSortOptionsForFeeds",
        "variables": {
            "id": queryId,
            // "sessionId": "51bb1d5e-07b7-41fe-adda-7ccdbce2a346"
        },
        "query": "query GetFilterAndSortOptionsForFeeds($id: ID!, $sessionId: ID, $fetchCounts: Boolean! = false ) @attribution(owner: \"disco\") { feed(id: $id, sessionId: $sessionId) { __typename id filterAndSortOptions { __typename ...FilterAndSortOptions } } }  fragment FilterValue on FilterValue @attribution(owner: \"app-platform\") { __typename displayValue displaySublabelValue value section numResults @include(if: $fetchCounts) isSelected directDescendantValues }  fragment FilterDisplay on FilterDisplay @attribution(owner: \"app-platform\") { __typename displayField field displayStyle selectionType options { __typename maxAllowedMultiselect allowedValues { __typename ...FilterValue } allowedRange { __typename minimum maximum selectedMinimum selectedMaximum } } }  fragment SortDisplay on SortDisplay @attribution(owner: \"app-platform\") { __typename displayField field direction isSelected }  fragment QuickAddRefinementDisplay on QuickAddRefinementDisplay @attribution(owner: \"app-platform\") { __typename flatFilterDisplay { __typename field option { __typename ...FilterValue } } flatSortDisplay { __typename displayField field direction } dropdownFilterDisplay { __typename ...FilterDisplay } dropdownSortDisplay { __typename ...SortDisplay } }  fragment FilterAndSortOptions on FilterAndSortOptions @attribution(owner: \"disco\") { __typename id filters { __typename ...FilterDisplay } sorts { __typename ...SortDisplay } defaultSort { __typename ...SortDisplay } quickAddRefinements { __typename ...QuickAddRefinementDisplay } }",
        "extensions": {
            "clientLibrary": {
                "name": "apollo-kotlin",
                "version": "4.3.3"
            }
        }
    }

    let httpsAgent;
    if (!proxy) {
        httpsAgent = await utils.getHttpsProxyAgent(wnUserId, MARKETS.whatnot);
    } else {
        httpsAgent = new HttpsProxyAgent(proxy, { timeout: 60000 });
    }

    let retryCount = 0;
    while(true) {
        try {
            const resp = await axios.post(url, params, { headers, httpsAgent })
            const { data, errors } = resp.data;
            if (errors?.length > 0) {
                if (retryCount < 3) {
                    // Need to try again with another proxy
                    httpsAgent = await utils.updateProxy(wnUserId, MARKETS.whatnot);
                    await utils.waitInMilliSec(1000);
                    retryCount ++;
                    continue
                } else {
                    throw new Error(errors[0].message);
                }
            }
            const {feed} = data;
            const filters = feed?.filterAndSortOptions?.filters;
            const categoryFilter = filters?.find(f => f.displayField == "Category");
            const sellingCategories = categoryFilter?.options?.allowedValues?.map(v => v.displayValue);
            // console.log("===== selling categories in BIN:", {sellername: seller.userName, sellingCategories})
            return sellingCategories ?? [];
        } catch (e) {
            if ((e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT' || e.code === 'ERR_BAD_RESPONSE' 
                || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 502 || e.response?.status === 503 || e.response?.status === 504 || e.response?.status === 500 
                || e.response?.status === 429 || e.response?.status === 407) && retryCount < 3) {
                if (retryCount % 2 === 1) {
                    // Need to try again with another proxy
                    httpsAgent = await utils.updateProxy(wnUserId, MARKETS.whatnot);
                } else {
                    await utils.waitInMilliSec(2000);
                }
                retryCount ++;
                continue;
            } else if ((e.response?.status === 401 || e.response?.data?.msg=='Invalid token' ) && retryCount < 3) {
                try {
                    const newToken = await this.refreshToken(wnUserId, sessionId)
                    accessToken = newToken.accessToken;
                    cookie = newToken.cookie;
                    headers['authorization'] = 'Bearer ' + accessToken;
                    headers['cookie'] = cookie;
                } catch (e) {
                    console.error(e.response?.data ?? e, { method: "getSellingCategoriesInBIN", wnUserId, userId })
                    utils.writeLog('WN_' + wnUsername, JSON.stringify(e.response?.data ?? { message: e.message } + JSON.stringify({method: "getSellingCategoriesInBIN", userId})));
                    throw e;
                }
                retryCount ++;
                continue;
            }
            console.error(e.response?.data ?? e, { method: "getSellingCategoriesInBIN", wnUserId, userId })
            utils.writeLog('WN_' + wnUsername, JSON.stringify(e.response?.data ?? { message: e.message } + JSON.stringify({method: "getSellingCategoriesInBIN", userId})));
            throw new Error(e.response?.data?.msg ?? e.message);
        }
    }
}

exports.getSellingCategoriesInShows = async (payload, seller) => {
    let { userId, wnUserId, wnUsername, accessToken, tokenCreatedAt, cookie, timezone, isExpired, proxy } = payload;
    if (isExpired) {
        throw new Error(Strings.wnAccountExpired);
    }
    const sessionId = uuidv4();
    if ((tokenCreatedAt * 1000 + 300 * 1000) <= Date.now()) {
        // Refresh token
        try {
            const newToken = await this.refreshToken(wnUserId, sessionId)
            accessToken = newToken.accessToken;
            cookie = newToken.cookie;
        } catch (e) {
            throw e;
        }
    }

    const url = "https://api.whatnot.com/graphql/?operationName=GetUserShows";
    const headers = {
        'accept': 'multipart/mixed;deferSpec=20220824, application/graphql-response+json, application/json',
        'accept-encoding': 'gzip',
        'accept-language': 'en-US',
        'content-type': 'application/json',
        'cookie': cookie,
        'authorization': 'Bearer ' + accessToken,
        'user-agent': process.env.WHATNOT_USER_AGENT_ANDROID,
        'x-apollo-operation-name': 'GetUserShows',
        'x-client-timezone': timezone ?? 'America/New_York',
        'x-system-name': 'android',
        'x-system-version': process.env.WHATNOT_SYSTEM_VERSION_ANDROID,
        'x-whatnot-app': 'whatnot-android',
        'x-whatnot-app-build': process.env.WHATNOT_APP_BUILD_ANDROID,
        'x-whatnot-usgmt': process.env.WHATNOT_USGMT_ANDROID,
        'x-whatnot-app-version': process.env.WHATNOT_APP_VERSION_ANDROID,
        'x-whatnot-app-session-id': sessionId,
    };
    const params = {
        "operationName": "GetUserShows",
        "variables": {
            "username": seller.userName,
            "first": 20,
            "cardWidthInPx": 474,
            "showCardHeightInPx": 735
        },
        "query": "query GetUserShows($username: String!, $first: Int, $after: String, $cardWidthInPx: Int!, $showCardHeightInPx: Int!) @attribution(owner: \"community\") { getUser(username: $username) { __typename id livestreams(first: $first, after: $after) { __typename pageInfo { __typename ...PageInfoFragment } edges { __typename node { __typename ...SectionContentShow } } } } }  fragment PageInfoFragment on PageInfo @attribution(owner: \"app-platform\") { __typename startCursor endCursor hasNextPage hasPreviousPage }  fragment ShowThumbnail on Image @attribution(owner: \"app-platform\") { __typename id showCardImageUrl: url(width: $cardWidthInPx, height: $showCardHeightInPx, format: WEBP, fit: COVER) }  fragment Money on Money @attribution(owner: \"app-platform\") { __typename amountSafe currency }  fragment SectionContentShow on LiveStream @attribution(owner: \"disco\") { __typename id userId livestreamCategories { __typename id label name } tags { __typename id label } title startTime activeViewers status isUserOnWatchlist explicitContent user { __typename id username profileImage { __typename id key bucket } sellerRating { __typename overall } isVerifiedSeller premierShopStatus { __typename isPremierShop } } thumbnail { __typename ...ShowThumbnail } totalWatchlistUsers buyerPaysMaxAmountForShipping { __typename ...Money } labels trailerUrl minEligibleLoyaltyTier isAutoplayEnabled }",
        "extensions": {
            "clientLibrary": {
                "name": "apollo-kotlin",
                "version": "4.3.3"
            }
        }
    }

    let httpsAgent;
    if (!proxy) {
        httpsAgent = await utils.getHttpsProxyAgent(wnUserId, MARKETS.whatnot);
    } else {
        httpsAgent = new HttpsProxyAgent(proxy, { timeout: 60000 });
    }

    let retryCount = 0;
    while(true) {
        try {
            const resp = await axios.post(url, params, { headers, httpsAgent })
            const { data, errors } = resp.data;
            if (errors?.length > 0) {
                if (retryCount < 3) {
                    // Need to try again with another proxy
                    httpsAgent = await utils.updateProxy(wnUserId, MARKETS.whatnot);
                    await utils.waitInMilliSec(1000);
                    retryCount ++;
                    continue
                } else {
                    throw new Error(errors[0].message);
                }
            }
            const edges = data?.getUser?.livestreams?.edges;
            let sellingCategories = edges?.map(edge => edge.node.livestreamCategories.map(v => v.label));
            sellingCategories = _.uniq(_.flatten(sellingCategories))
            // console.log("===== selling categories in Show:", {sellername: seller.userName, sellingCategories})
            return sellingCategories ?? [];
        } catch (e) {
            if ((e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT' || e.code === 'ERR_BAD_RESPONSE' 
                || e.response?.status === 561 || e.response?.status === 562 || e.response?.status === 565 || e.response?.status === 502 || e.response?.status === 503 || e.response?.status === 504 || e.response?.status === 500 
                || e.response?.status === 429 || e.response?.status === 407) && retryCount < 3) {
                if (retryCount % 2 === 1) {
                    // Need to try again with another proxy
                    httpsAgent = await utils.updateProxy(wnUserId, MARKETS.whatnot);
                } else {
                    await utils.waitInMilliSec(2000);
                }
                retryCount ++;
                continue;
            } else if ((e.response?.status === 401 || e.response?.data?.msg=='Invalid token' ) && retryCount < 3) {
                try {
                    const newToken = await this.refreshToken(wnUserId, sessionId)
                    accessToken = newToken.accessToken;
                    cookie = newToken.cookie;
                    headers['authorization'] = 'Bearer ' + accessToken;
                    headers['cookie'] = cookie;
                } catch (e) {
                    console.error(e.response?.data ?? e, { method: "getSellingCategoriesInShows", wnUserId, userId })
                    utils.writeLog('WN_' + wnUsername, JSON.stringify(e.response?.data ?? { message: e.message } + JSON.stringify({method: "getSellingCategoriesInShows", userId})));
                    throw e;
                }
                retryCount ++;
                continue;
            }
            console.error(e.response?.data ?? e, { method: "getSellingCategoriesInShows", wnUserId, userId })
            utils.writeLog('WN_' + wnUsername, JSON.stringify(e.response?.data ?? { message: e.message } + JSON.stringify({method: "getSellingCategoriesInShows", userId})));
            throw new Error(e.response?.data?.msg ?? e.message);
        }
    }
}