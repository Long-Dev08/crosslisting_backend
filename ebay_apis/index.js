"use strict"
const { default: axios } = require('axios');
const EbayAuthToken = require('ebay-oauth-nodejs-client');
const { pool, promisePool } = require('../db_connection');
const utils = require('../utils');
const fs = require('fs-extra');
const qs = require('querystring');
const _ = require('lodash');
const { compile } = require('html-to-text');
const zipCodes = require('zipcodes');
const { parse: parsePostalCode } = require('postcode');
const { LISTING_STATUS, EBAY_SITE_ID, MARKETS, IMAGE_EXTENSIONS, VIDEO_EXTENSIONS, SUBSCRIBE_TYPES, UPLOAD_ASSETS_LIMIT, PUBLISHING_TYPE, FUTURE_RELISTING_IN_DAYS, OTL_METHODS, OFFER_PULSE } = require('../consts');
const FormData = require('form-data');
const ffmpeg = require('fluent-ffmpeg');
const { Strings } = require('../strings');
const { v4: uuidv4 } = require('uuid');
const moment = require('moment-timezone');
const { GoogleGenAI, createUserContent } = require('@google/genai');
const Bluebird = require('bluebird');
const { convert: convertToPlainText } = require('html-to-text');

axios.defaults.maxContentLength = Infinity;

const ebayAuthToken = new EbayAuthToken({
  "clientId": process.env.EBAY_CLIENT_ID,
  "clientSecret": process.env.EBAY_CLIENT_SECRET,
  "devid": process.env.EBAY_DEV_ID,
  "redirectUri": "https://auth.crosslisting.com/ebayAccepted",
  "baseUrl": "api.ebay.com"
})

const scopes = [
  'https://api.ebay.com/oauth/api_scope',
  'https://api.ebay.com/oauth/api_scope/sell.inventory.readonly',
  'https://api.ebay.com/oauth/api_scope/sell.inventory',
  'https://api.ebay.com/oauth/api_scope/sell.account',
  'https://api.ebay.com/oauth/api_scope/sell.account.readonly',
  'https://api.ebay.com/oauth/api_scope/commerce.identity.readonly',
  'https://api.ebay.com/oauth/api_scope/sell.fulfillment',
  'https://api.ebay.com/oauth/api_scope/sell.fulfillment.readonly',
  'https://api.ebay.com/oauth/api_scope/sell.marketing',
  'https://api.ebay.com/oauth/api_scope/sell.marketing.readonly'
];

const convert = compile({ 
  wordwrap: false, 
  selectors: [
    { selector: 'img', format: 'skip' },
    { selector: 'a', format: 'skip' }
  ] });

const fetchEbayProfilePhoto = async (username) => {
  try {
    if (!username) {
      return null;
    }

    const cleanUsername = username.replace(/^@/, "");
    
    const userUrl = `https://www.ebay.com/usr/${cleanUsername}`;
    
    const response = await axios.get(userUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 14_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/14.0 Mobile/15E148 Safari/604.1',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
      timeout: 10000,
      validateStatus: (status) => status < 500,
      maxRedirects: 5,
    });

    if (response.status === 404 || response.status === 410 || response.status !== 200) {
      return null;
    }

    const finalUrl = response.request?.responseURL || response.config?.url || userUrl;
    const isStorePage = finalUrl.includes('/str/');
    const htmlContent = response.data;

    if (isStorePage) {
      let logoMatch = htmlContent.match(/<img[^>]+class="[^"]*str-header__logo--img[^"]*"[^>]+src="([^"]+)"/i);
      if (logoMatch && logoMatch[1]) {
        console.log("[eBay] Found store logo:", logoMatch[1]);
        return logoMatch[1];
      }
      
      logoMatch = htmlContent.match(/<a[^>]+class="[^"]*str-header__logo[^"]*"[^>]*>[\s\S]*?<img[^>]+src="([^"]+)"/i);
      if (logoMatch && logoMatch[1]) {
        console.log("[eBay] Found store logo (alt):", logoMatch[1]);
        return logoMatch[1];
      }
    }

    const userImgMatch = htmlContent.match(/<img[^>]+class="[^"]*mem-image[^"]*"[^>]+src="([^"]+)"/i);
    if (userImgMatch && userImgMatch[1]) {
      console.log("[eBay] Found user profile image:", userImgMatch[1]);
      return userImgMatch[1];
    }

    const ebayImgMatch = htmlContent.match(/https:\/\/i\.ebayimg\.com\/images\/[^"'\s]+/i);
    if (ebayImgMatch && ebayImgMatch[0]) {
      console.log("[eBay] Found eBay image:", ebayImgMatch[0]);
      return ebayImgMatch[0];
    }

    return null;
  } catch (error) {
    console.error("[eBay] fetchEbayProfilePhoto: Error:", error?.message);
    return null;
  }
}

exports.getEbayLoginUrl = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId', 'area']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { userId, area } = req.query;
  const sql = 'SELECT * FROM ebay_accounts WHERE userId=? AND siteId=?; SELECT email FROM users WHERE id=?'
  const [results] = await promisePool.query(sql, [userId, areaToSiteId(area), userId]);
  if (results[0].length > 0) {
    return res.status(400).json({ success: false, message: `Your eBay account(${results[0][0].ebayUsername}) is already linked to another user.` })
  }
  if (results[1].length === 0) {
    return res.status(400).json({ success: false, message: Strings.userNotFound });
  }
  const { email } = results[1][0];
  const authorizationUrl = ebayAuthToken.generateUserAuthorizationUrl(process.env.EBAY_ENV, scopes, { state: JSON.stringify({ userId, email, siteId: areaToSiteId(area) }), prompt: 'login' })
  return res.json({ success: true, data: { authorizationUrl } });
}

exports.ebayAccepted = async (req, res) => {
  const { state, code } = req.query;
  const jsonString = decodeURI(state).replace(/(\w+):/g, '"$1":');
  const jsonState = JSON.parse(jsonString);
  const userId = jsonState.userId;
  let siteId = jsonState.siteId;
  let sql = 'SELECT * FROM users WHERE id=?; SELECT id, ebayUserId FROM observers WHERE userId=?'
  const [results] = await promisePool.query(sql, [userId, userId]);
  if (results[0].length === 0) return res.send(Strings.userNotFound);
  try {
    let data = await ebayAuthToken.exchangeCodeForAccessToken(process.env.EBAY_ENV, decodeURI(code))
    if (!data) return res.send("");
    data = JSON.parse(data);
    const { access_token, refresh_token, expires_in } = data;
    const userDetails = await this.getEbayUserDetails(access_token);

    utils.writeLog('ebay_info', `Query: ${JSON.stringify(req.query)}, UserDetails: ${JSON.stringify(userDetails)}`);
    
    let country = 'us';
    if (siteId == "0") {
      siteId = 0;
      country = 'us';
    } else if (siteId == "2") {
      siteId = 2;
      country = 'ca';
    } else if (siteId == "3") {
      siteId = 3;
      country = 'gb'
    }

    // if (utils.getEbayMarketplaceId(siteId) !== userDetails.registrationMarketplaceId) {
    //   return res.send(Strings.ebAccountSiteMismatch);
    // }

    const expireAt = Math.floor((Date.now() + 1000 * expires_in) / 1000);
    
    // Fetch profile photo from public profile page
    let profilePhotoUrl = null;
    try {
      profilePhotoUrl = await fetchEbayProfilePhoto(userDetails.username);
    } catch (e) {
      console.error('[eBay] Failed to fetch profile photo in ebayAccepted:', e.message);
    }
    
    sql = 'INSERT INTO ebay_accounts (userId, ebayUserId, ebayUsername, accountType, siteId, country, expireAt, accessToken, refreshToken, img) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' + 
          'ON DUPLICATE KEY UPDATE userId=?, ebayUsername=?, accountType=?, siteId=?, country=?, expireAt=?, accessToken=?, refreshToken=?, img=?, isExpired=0, expiredReason=NULL; ' + 
          utils.getObserverQueryFromMarketId(results[1]?.[0]?.id, userId, results[1]?.[0]?.ebayUserId, userDetails.userId, country, "ebayUserId", "ebayObservedAt") 
    await promisePool.query(sql, [userId, userDetails.userId, userDetails.username, userDetails.accountType, siteId, country, expireAt, access_token, refresh_token, profilePhotoUrl,
                    userId, userDetails.username, userDetails.accountType, siteId, country, expireAt, access_token, refresh_token, profilePhotoUrl]);
    return res.send(Strings.ebUserLinked);
  } catch(e) {
    const message = e.response?.data?.errors[0]?.message ?? e.message;
    console.log(message, { method: 'ebayAccepted', userId });
    return res.send(message);
  }
}

exports.ebayDeclined = (req, res) => {
  return res.send(Strings.ebUserDeclined);
}

exports.getEbayUserDetails = async (accessToken) => {
  try {
    const url = process.env.EBAY_IDENTITY_BASE_URL + '/commerce/identity/v1/user/'
    const headers = {
      'Authorization': 'Bearer ' + accessToken
    }
    const resp = await axios.get(url, { headers });
    return resp.data;
  } catch(e) {
    throw e;
  }
}

exports.getEbayAccountStoreUrl = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['ebayUserId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  let { ebayUserId } = req.query;
  const sql = 'SELECT siteId, accessToken, expireAt, ebayUsername FROM ebay_accounts WHERE ebayUserId=?'
  const [results] = await promisePool.query(sql, [ebayUserId]);
  try {
    if (results.length === 0) return res.status(400).json({ success: false, message: Strings.ebAccountNotFound });
    let { accessToken, ebayUsername, siteId, expireAt } = results[0];
    if (expireAt * 1000 <= Date.now()) {
      accessToken = await this.generateEbayAccessToken(ebayUserId);
    }
  
    const url = process.env.EBAY_XML_BASE_URL;
    const payload = {
      "GetUserRequest": {
        "_attributes": {
          "xmlns": "urn:ebay:apis:eBLBaseComponents"
        },
        "RequesterCredentials": {
          "eBayAuthToken": accessToken
        },
        "UserId": ebayUsername
      }
    }
    const headers = {
      "Content-Type": "text/xml",
      "X-EBAY-API-SITEID": siteId,
      "X-EBAY-API-CALL-NAME": "GetUser",
      "X-EBAY-API-COMPATIBILITY-LEVEL": process.env.EBAY_API_LEVEL
    }
    const resp = await axios.post(url, utils.json2xml(payload), { headers });
    const userData = utils.xml2json(resp.data);
    let storeUrl = userData?.GetUserResponse?.User?.SellerInfo?.StoreURL;
    if (!storeUrl) {
      storeUrl = `https://www.ebay.com/usr/${ebayUsername}`;  
    }
    return res.json({ success: true, data: storeUrl  });
  } catch(e) {
    console.error('getEbayAccountStoreUrl error:', { ebayUserId, message: e.message, responseStatus: e.response?.status, responseData: e.response?.data });
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getEbayAccountDetails = async (req, res) => {
  try {
    const validateResp = await utils.validateRequestBody(req.query, ['userId', 'area']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { userId, area } = req.query;
    let siteId = 0;
    if (area === 'ca') {
      siteId = 2;
    } else if (area === 'gb') {
      siteId = 3;
    }
    const sql = 'SELECT id, ebayUserId, ebayUsername FROM ebay_accounts WHERE userId=? AND siteId=?'
    const [results] = await promisePool.query(sql, [userId, siteId]);
    if (results.length === 0) return res.status(400).json({ success: false, message: Strings.ebAccountNotFound });
    const { id, ebayUserId, ebayUsername } = results[0];
    return res.json({ success: true, data: { id, ebayUserId, ebayUsername, siteId } });
  } catch(e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getEbayClosets = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['ebayUserId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  let { ebayUserId, page, startTimeFrom, startTimeTo, query, offset, limit, hideExisting, sort } = req.query;
  let retryCount = 0;
  while (true) {
    try {
      if(!query){
        const sellerList = await this.getEbaySellerList(ebayUserId, page, startTimeFrom, startTimeTo);
        if (sellerList?.GetSellerListResponse?.Errors) {
          return res.status(400).json({ success: false, message: sellerList?.GetSellerListResponse?.Errors?.LongMessage });
        }
        let items = sellerList?.GetSellerListResponse?.ItemArray?.Item; 
        if (!items) {
          return res.json({ success: true, data: { items: [], hasMore: false } });
        }
        items = _.flatten([items]).filter(item => new Date(item.ListingDetails.EndTime) > new Date());
        const HasMoreItems = sellerList?.GetSellerListResponse?.HasMoreItems === 'true';
        if (items?.length > 0) {
          items = items.map(item => {
            if (item.PictureDetails?.PictureURL) {
              return { id: item.ItemID, title: item.Title, pictureDetails: item.PictureDetails, sellingStatus: { ...item.SellingStatus, Currency: item.Currency } }
            } else {
              return null;
            }
          });
          items = _.compact(items);
          return res.json({ success: true, data: { items, hasMore: HasMoreItems } });
        } else {
          return res.json({ success: true, data: { items: [], hasMore: false } });
        }
      } else {
        if (!sort) {
          sort = "newlyListed"
        }

        if (hideExisting == 'true') {
          // get already imported items
          let sql = 'SELECT country as area, userId FROM ebay_accounts WHERE ebayUserId=?'
          const [ebAccounts] = await promisePool.query(sql, [ebayUserId]);
          if (ebAccounts.length === 0) throw new Error(Strings.ebAccountNotFound);
          let { userId, area } = ebAccounts[0];              
          sql = `SELECT listedId FROM ebay_inventory WHERE area=? AND userId=? AND listedId IS NOT NULL AND listedId != ''`;
          let [existingIds] = await promisePool.query(sql, [area, userId]);
          existingIds =  _.compact(_.map(existingIds, result => result.listedId));

          const items = await this.getAllEbayClosets(ebayUserId, query);
          const filtered = items.filter((item) => {
            return !existingIds.includes(item.id.toString());
          })
          return res.json({ success: true, data: { items: filtered, hasMore: false } });
        } else {
          const searchList = await this.getEbaySearchList(ebayUserId, query, offset, limit, sort);
          let items = searchList?.itemSummaries;
          const total = searchList?.total;
          if (!items) {
            return res.json({ success: true, data: { items: [], hasMore: false } });
          }
          if (items?.length > 0) {
            items = items.map(item => {
              if (item.image?.imageUrl) {
                return { id: item.legacyItemId, title: item.title, pictureDetails: {PictureURL: item.image.imageUrl}, sellingStatus: { ConvertedCurrentPrice: item.price.value, Currency: item.price.currency } }
              } else {
                return null;
              }
            });
            items = _.compact(items);
            return res.json({ success: true, data: { items, hasMore: total > (parseInt(offset) + parseInt(limit)) } });
          } else {
            return res.json({ success: true, data: { items: [], hasMore: false } });
          }
        }
      }
    } catch(e) {
      if (e.response?.status === 503 || e.code === 'ECONNRESET') {
        if (retryCount < 3) {  
          await utils.waitInMilliSec(2000);
          retryCount ++;
          continue;
        }
      }
      console.log(e.response?.data ?? e, { method: 'getEbayClosets', ebayUserId });
      return res.status(400).json({ success: false, message: e.message });
    }
  }
}

exports.getAllEbayClosets = async (ebayUserId, query = ' ') => {
  const limit = 200; //Max 200, default: 50
  let offset = 0;
  let results = [];

  while(true){
    try {
      const {itemSummaries, total} = await this.getEbaySearchList(ebayUserId, query, offset, limit);
      let items = itemSummaries?.map(item => {
        if (item.image?.imageUrl) {
          return { id: item.legacyItemId, title: item.title, description: item.description, pictureDetails: {PictureURL: item.image.imageUrl}, sellingStatus: { ConvertedCurrentPrice: item.price.value, Currency: item.price.currency } }
        } else {
          return null;
        }
      });
      items = _.compact(items);
      results = [...results, ...items];
      offset = offset + limit;

      if (total <= offset){
        return results;
      }
    } catch(e) {
      throw new Error(e.message);
    }
  }
}

exports.getEbaySearchList = async (ebayUserId, query, offset, limit, sort = "newlyListed") => {
  const sql = 'SELECT ebayUsername, siteId, accessToken, expireAt FROM ebay_accounts WHERE ebayUserId=?'
  const [ebAccounts] = await promisePool.query(sql, [ebayUserId]);
  if (ebAccounts.length === 0) throw new Error(Strings.ebAccountNotFound);
  let { ebayUsername, siteId, accessToken, expireAt } = ebAccounts[0];
  if (expireAt * 1000 <= Date.now()) {
    accessToken = await this.generateEbayAccessToken(ebayUserId);
  }
  let retryCount = 0
  while (true) {
    try {
      const url = process.env.EBAY_BASE_URL + "/buy/browse/v1/item_summary/search";
      const headers = {
        "Authorization": "Bearer " + accessToken,
        "X-EBAY-C-MARKETPLACE-ID": utils.getEbayMarketplaceId(siteId)
      }
      const params = {
        q: query,
        filter: `sellers:{${ebayUsername}}`,
        offset,
        limit,
        sort
      }
      if (query === ' '){
        delete params.q;
        params.epid = 0;
      } else {
        params.auto_correct = 'KEYWORD';
      }
      const resp = await axios.get(url, { headers, params });
      return resp.data;
    } catch(e) {
      if (e.response?.status === 503 || e.code === 'ECONNRESET') {
        if (retryCount < 3) {  
          await utils.waitInMilliSec(2000);
          retryCount ++;
          continue;
        }
      }
      throw e;
    }
  }
}

exports.getEbaySellerList = async (ebayUserId, pageNumber, timeFrom, timeTo, withEndDate = false) => {
  const sql = 'SELECT siteId, accessToken, expireAt FROM ebay_accounts WHERE ebayUserId=?'
  const [ebAccounts] = await promisePool.query(sql, [ebayUserId]);
  if (ebAccounts.length === 0) throw new Error(Strings.ebAccountNotFound);
  let { siteId, accessToken, expireAt } = ebAccounts[0];
  if (expireAt * 1000 <= Date.now()) {
    accessToken = await this.generateEbayAccessToken(ebayUserId);
  }
  let retryCount = 0;
  while (true) {
    try {
      const url = process.env.EBAY_XML_BASE_URL;
      const payload = {
        "GetSellerListRequest": {
          "_attributes": {
            "xmlns": "urn:ebay:apis:eBLBaseComponents"
          },
          "RequesterCredentials": {
            "eBayAuthToken": accessToken
          },
          "StartTimeFrom": timeFrom, // moment().format("YYYY-MM-DDTHH:mm:ss.000z"),
          "StartTimeTo": timeTo,
          "Pagination": {
            "EntriesPerPage": 50,
            "PageNumber": pageNumber
          },
          "GranularityLevel": "Coarse",
          "Sort": 1,
        }
      }
      if(withEndDate){
        delete payload.GetSellerListRequest.StartTimeFrom;
        delete payload.GetSellerListRequest.StartTimeTo;
        payload.GetSellerListRequest.EndTimeFrom = timeFrom;
        payload.GetSellerListRequest.EndTimeTo = timeTo;
        payload.GetSellerListRequest.Sort = 2;
      }
      const headers = {
        "Content-Type": "text/xml",
        "X-EBAY-API-SITEID": siteId,
        "X-EBAY-API-CALL-NAME": "GetSellerList",
        "X-EBAY-API-COMPATIBILITY-LEVEL": process.env.EBAY_API_LEVEL
      }
      const resp = await axios.post(url, utils.json2xml(payload), { headers });
      const sellerList = utils.xml2json(resp.data);
      return sellerList;
    } catch(e) {
      if (e.response?.status === 503 || e.code === 'ECONNRESET') {
        if (retryCount < 3) {  
          await utils.waitInMilliSec(2000);
          retryCount ++;
          continue;
        }
      }
      throw e;
    }
  }
}

exports.generateEbayAccessToken = async (ebayUserId) => {
  let sql = 'SELECT ebayUsername, userId, refreshToken, siteId, expiredReason FROM ebay_accounts WHERE ebayUserId=?'
  const [results] = await promisePool.query(sql, [ebayUserId]);
  if (results.length === 0) throw new Error(Strings.ebAccountNotFound);
  const { userId, refreshToken, siteId, ebayUsername, expiredReason } = results[0];
  let retryCount = 0;
  while (true) {
    try {
      if (expiredReason === "invalid_grant") {
        throw new Error(Strings.ebAccountExpired);
      }
      const config = await fs.readJSON("ebay_apis/ebay_config.json");
      const { clientId, clientSecret } = config[process.env.EBAY_ENV];
      const base64Encoded = Buffer.from(clientId + ':' + clientSecret).toString('base64');
      const url = process.env.EBAY_BASE_URL + '/identity/v1/oauth2/token';
      const headers = {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Authorization': 'Basic ' + base64Encoded  
      }
      const params = {
        'grant_type': 'refresh_token',
        'refresh_token': refreshToken,
        scope: _.join(scopes, ' ')
      }
      const resp = await axios.post(url, qs.stringify(params), { headers });
      const { access_token, expires_in } = resp.data;
      const expireAt = Math.floor((Date.now() + 1000 * expires_in) / 1000);
      sql = 'UPDATE ebay_accounts SET accessToken=?, expireAt=?, isExpired=0, expiredReason=NULL WHERE ebayUserId=?';
      pool.query(sql, [access_token, expireAt, ebayUserId]);
      return access_token;
    } catch(e) {
      if (e.response?.data?.error === 'invalid_grant' || e.response?.data?.error === 'invalid_scope') {
        // Need to re login eBay
        sql = 'UPDATE ebay_accounts SET isExpired=1, expiredReason=? WHERE ebayUserId=?'
        pool.query(sql, ['invalid_grant', ebayUserId]);
        const title = `${Strings.ebRelinkAccountRequired}`;
        const body = Strings.ebAccountExpired;
        utils.sendFCM(userId, title, body, "ebay_expired", true);
        throw new Error(Strings.ebAccountExpired);
      } else if (e.response?.status === 503 || e.code === 'ECONNRESET') {
        if (retryCount < 3) {  
          await utils.waitInMilliSec(2000);
          retryCount ++;
          continue;
        }
      } 
      throw new Error(e.response?.data?.error ?? e.message);
    }
  }
}

exports.getEbayItemDetails = async (ebayUserId, itemId, isJSON = true) => {
  const sql = 'SELECT ebayUsername, siteId, expireAt, accessToken FROM ebay_accounts WHERE ebayUserId=?'
  const [results] = await promisePool.query(sql, [ebayUserId]);
  if (results.length === 0) throw new Error(Strings.ebAccountNotFound);
  let { ebayUsername, siteId, expireAt, accessToken } = results[0];
  let retryCount = 0;
  while (true) {
    try {
      if (expireAt * 1000 <= Date.now()) {
        accessToken = await this.generateEbayAccessToken(ebayUserId);
      }
      const url = process.env.EBAY_XML_BASE_URL;
      const payload = {
        "GetItemRequest": {
          "_attributes": {
            "xmlns": "urn:ebay:apis:eBLBaseComponents"
          },
          "RequesterCredentials": {
            "eBayAuthToken": accessToken
          },
          "ItemID": itemId,
          "DetailLevel": "ItemReturnDescription",
          "IncludeItemSpecifics": true,
          "IncludeWatchCount": true
        }
      }
      const headers = {
        "Content-Type": "text/xml",
        "X-EBAY-API-SITEID": siteId,
        "X-EBAY-API-CALL-NAME": "GetItem",
        "X-EBAY-API-COMPATIBILITY-LEVEL": process.env.EBAY_API_LEVEL
      }
      const resp = await axios.post(url, utils.json2xml(payload), { headers });
      if (isJSON) {
        const jsonData = utils.xml2json(resp.data);
        const itemData = jsonData?.GetItemResponse?.Item;
        const videoId = itemData.VideoDetails?.VideoID;
        if (videoId) {
          try{
            const playUrl = await this.getEbayVideoUrl(accessToken, videoId);
            itemData['videoURL'] = playUrl;
          } catch (e) {
            console.log("Failed to get video URL from VideoID", { method: 'getEbayItemDetails', ebayUsername });      
          }
        }

        return itemData;
      }
      return resp.data;
    } catch(e) {
      if (e.response?.status === 503 || e.code === 'ECONNRESET') {
        if (retryCount < 3) {  
          await utils.waitInMilliSec(2000);
          retryCount ++;
          continue;
        }
      }
      console.log(e.response?.data ?? e, { method: 'getEbayItemDetails', ebayUsername });
      utils.writeLog('EB_' + ebayUsername, JSON.stringify(e.response?.data ?? { message: e.message }));
      throw e;
    }
  }
}

exports.getEbayItemDetails_api = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['ebayUserId', 'itemId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { ebayUserId, itemId } = req.query;
  try {
    const itemData = await this.getEbayItemDetails(ebayUserId, itemId);
    const compactedData = { 
      description: _.trim(convert(itemData.Description.replace('<![CDATA[', '').replace(']]>', ''))), 
      id: itemData.ItemID, 
      sellingStatus: itemData.SellingStatus, 
      shippingPackageDetails: itemData.ShippingPackageDetails,
      title: itemData.Title,
      postalCode: itemData.PostalCode,
      pictureURLs: _.map(_.flatten([itemData.PictureDetails.PictureURL]), p => p.includes("$_1.JPG") ? _.replace(p, '$_1.JPG', '$_32.JPG') : _.replace(p, '$_12.JPG', '$_32.JPG')),
      itemSpecifics: itemData.ItemSpecifics?.NameValueList ?? [],
      conditionDescriptors: itemData.ConditionDescriptors?.ConditionDescriptor,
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
    
    return res.json({ success: true, data: compactedData });
  } catch (e) {
    return res.status(400).json({ success: false, message: e.response?.data?.message ?? e.message });
  }
}

exports.getEbayCategories = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['ebayUserId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { ebayUserId, parentId } = req.query;
  let sql = 'SELECT siteId, expireAt, accessToken FROM ebay_accounts WHERE ebayUserId=?';
  const [ebAccounts] = await promisePool.query(sql, [ebayUserId]);
  if (ebAccounts.length === 0) return res.status(400).json({ success: false, message: Strings.ebAccountNotFound });
  let { siteId, expireAt, accessToken } = ebAccounts[0];

  try {
    if (expireAt * 1000 <= Date.now()) {
      accessToken = await this.generateEbayAccessToken(ebayUserId);
    }
    if (!parentId) {
      // Means get top level categories
      let tableName = utils.getEbayCategoryTableName(siteId);
      sql = `SELECT * FROM ${tableName} WHERE categoryParentId=0 ORDER BY categoryName`
      const [data] = await promisePool.query(sql)
      return res.json({ success: true, data });
    } else {
      let tableName = utils.getEbayCategoryTableName(siteId);
      sql = `SELECT * FROM ${tableName} WHERE categoryParentId=? AND categoryId != categoryParentId`
      const [data] = await promisePool.query(sql, [parentId]);
      return res.json({ success: true, data });
    }
  } catch (e) {
    return res.status(400).json({ success: false, message: e.response?.data?.message ?? e.message });
  }
}

exports.updateGeminiEbayCategory = async (area) => {
  const maxCategoryLvl = 2;
  const sql = `SELECT * FROM ebay_categories_${area} WHERE categoryLevel <= ?`
  const [results] = await promisePool.query(sql, [maxCategoryLvl]); 
  if (results.length > 0) {
    const lvl1Categories = results.filter(c => c.categoryLevel === 1);
    const categories = lvl1Categories.map(lvl1Category => {
        const lvl2Categories = results.filter(c => c.categoryParentId === lvl1Category.categoryId);
        return (
        `- ${lvl1Category.categoryName}${lvl2Categories.map(lvl2Category => {
            return (
            `\n - ${lvl2Category.categoryName}`
            )
        }).join('')}`
        )
    }).join('\n');
    fs.writeFile(`gemini_apis/ebay-category-${area}.txt`, categories);
  }
}

exports.getEbayCategoryName = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['categoryId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { siteId, categoryId } = req.query;
  let tableName = utils.getEbayCategoryTableName(siteId);
  const sql = `SELECT categoryName FROM ${tableName} WHERE categoryId=?`;
  const [results] = await promisePool.query(sql, [categoryId]);
  return res.json({ success: true, data: { categoryName: results[0]?.categoryName } });
}

exports.getEbayCategorySuggestion = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['ebayUserId', 'keyword']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { ebayUserId, keyword } = req.query;
  let sql = 'SELECT siteId, expireAt, accessToken FROM ebay_accounts WHERE ebayUserId=?';
  const [ebAccounts] = await promisePool.query(sql, [ebayUserId]);
  if (ebAccounts.length === 0) return res.status(400).json({ success: false, message: Strings.ebAccountNotFound });
  let { accessToken } = ebAccounts[0];
  try {
    const url = process.env.EBAY_TAXONOMY_BASE_URL + "/category_tree/0/get_category_suggestions";
    const headers = {
      Authorization: "Bearer " + accessToken,
      "Accept": "application/json",
      "Accept-Language": "en-US"
    }
    const params = {
      q: keyword
    }
    const resp = await axios.get(url, { headers, params });
    return res.json({ success: true, data: resp.data });
  } catch (e) {
    return res.status(400).json({ success: false, message: e.response?.data?.message ?? e.message });
  }
}

exports.getEbayDetails = async (siteId, detailName) => {
  const sql = "SELECT ebayUserId, expireAt, accessToken FROM ebay_accounts WHERE siteId=? ORDER BY createdAt DESC LIMIT 1"
  const [results] = await promisePool.query(sql, [siteId]);
  if (results.length === 0) throw new Error(Strings.ebAccountNotFound);
  let { ebayUserId, expireAt, accessToken } = results[0];
  let retryCount = 0;
  while(true) {
    try {
      if (expireAt * 1000 <= Date.now()) {
        accessToken = await this.generateEbayAccessToken(ebayUserId);
      }
      const url = process.env.EBAY_XML_BASE_URL;
      const headers = {
        "Content-Type": "text/xml",
        "X-EBAY-API-SITEID": siteId,
        "X-EBAY-API-CALL-NAME": "GeteBayDetails",
        "X-EBAY-API-COMPATIBILITY-LEVEL": process.env.EBAY_API_LEVEL
      }
      
      const params = {
        "GeteBayDetailsRequest": {
          "_attributes": {
            "xmlns": "urn:ebay:apis:eBLBaseComponents"
          },
          "RequesterCredentials": {
            "eBayAuthToken": accessToken
          },
          "DetailName": detailName
        }
      }
      const resp = await axios.post(url, utils.json2xml(params), { headers });
      const jsonData = utils.xml2json(resp.data);
      return jsonData['GeteBayDetailsResponse'];
    } catch (e) {
      if (e.response?.status === 503 || e.code === 'ECONNRESET') {
        if (retryCount < 3) {  
          await utils.waitInMilliSec(2000);
          retryCount ++;
          continue;
        }
      }
      throw e;
    }
  }
  
}

exports.getNewEbayCategories = async (accessToken, siteId = 0) => {
  try {
    const url = process.env.EBAY_XML_BASE_URL;
    const headers = {
      "Content-Type": "text/xml",
      "X-EBAY-API-SITEID": siteId,
      "X-EBAY-API-CALL-NAME": "GetCategories",
      "X-EBAY-API-COMPATIBILITY-LEVEL": process.env.EBAY_API_LEVEL
    }

    const params = {
      "GetCategoriesRequest": {
        "_attributes": {
          "xmlns": "urn:ebay:apis:eBLBaseComponents"
        },
        "RequesterCredentials": {
          "eBayAuthToken": accessToken
        },
        "DetailLevel": "ReturnAll"
      }
    }
    const resp = await axios.post(url, utils.json2xml(params), { headers });
    const jsonData = utils.xml2json(resp.data);
    return jsonData['GetCategoriesResponse']?.CategoryArray?.Category;
  } catch(e) {
    console.log(e);
    throw e;
  }
}

exports.replaceEbayCategoriesInLocal = async (categories, siteId) => {
  let tableName = utils.getEbayCategoryTableName(siteId);
  let sql = `TRUNCATE table ${tableName}`
  await promisePool.query(sql);
  if (!categories?.length) {
    return false;
  }
  await Bluebird.map(categories, category => {
    return promisePool.query(`INSERT INTO ${tableName} (categoryId, categoryParentId, categoryName, categoryLevel, leafCategory) VALUES (?, ?, ?, ?, ?)`,
      [parseInt(category.categoryId), parseInt(category.categoryParentId), category.categoryName, parseInt(category.categoryLevel), category.leafCategory])
  }, { concurrency: 10 });

  this.updateGeminiEbayCategory(getAreaFromSiteId(siteId));
  return true;
}

exports.getEbayDefaultCategoryTreeId = async (accessToken, marketPlaceId = "EBAY_US") => {
  try {
    const url = process.env.EBAY_TAXONOMY_BASE_URL + "/get_default_category_tree_id"
    const headers = {
      Authorization: "Bearer " + accessToken,
      "Accept-Language": "en-US"
    }
    const params = {
      marketplace_id: marketPlaceId
    }
    const resp = await axios.get(url, { headers, params });
    return resp.data;
  } catch (e) {
    throw e;
  }
}

exports.getItemAspectsForCategory_api = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['ebayUserId', 'categoryId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { ebayUserId, categoryId } = req.query;
  try {
    const data = await this.getItemAspectsForCategory(ebayUserId, categoryId);
    return res.json({ success: true, data });
  } catch (e) {
    console.log(e.response?.data ?? e, { method: "getItemAspectsForCategory", categoryId });
    const message = e.response?.data?.errors?.[0]?.message ?? e.message;
    return res.status(400).json({ success: false, message });
  }
}

exports.getItemAspectsForCategory = async (ebayUserId, categoryId) => {
  try {
    let sql = 'SELECT siteId, accessToken, expireAt FROM ebay_accounts WHERE ebayUserId=?';
    const [results] = await promisePool.query(sql, [ebayUserId]);
    if (results.length === 0) throw new Error(Strings.ebAccountNotFound);
    let { siteId, accessToken, expireAt } = results[0];
    
    let treeId = siteId;
    const aspects = await this.getSavedCategoryAspects(treeId, categoryId);
    if (aspects) {
      return { aspects };
    }
    
    if (expireAt * 1000 <= Date.now()) {
      accessToken = await this.generateEbayAccessToken(ebayUserId);
    }
    const headers = {
      'Authorization': 'Bearer ' + accessToken,
      'Accept-Encoding': 'application/gzip'
    }
    const params = {
      category_id: categoryId
    }
    const url = process.env.EBAY_TAXONOMY_BASE_URL + '/category_tree/' + treeId + '/get_item_aspects_for_category';
    const resp = await axios.get(url, { params, headers });
    if (resp.data?.aspects) {
      await this.writeEbayCategoryAspects(treeId, categoryId, resp.data?.aspects);
      return resp.data;
    } else {
      return { aspects: [] }
    }
  } catch (e) {
    console.log(e);
    throw e;
  }
}

exports.writeEbayCategoryAspects = async (treeId, categoryId, aspects) => {
  try {
    const folderPath = __dirname + "/" + treeId + "/item_aspects";
    if (!(await fs.exists(folderPath))) {
      await fs.mkdir(folderPath, { recursive: true });
    }
    const categoryPath = folderPath + "/" + categoryId + ".json";
    if (await fs.exists(categoryPath)) {
      await fs.rm(categoryPath);
    }
    fs.writeFile(categoryPath, JSON.stringify(aspects));
  } catch (e) {
    console.log(e, { method: "writeEbayCategoryAspects", categoryId });
  }
}

exports.getSavedCategoryAspects = async (treeId, categoryId) => {
  try {
    const folderPath = __dirname + "/" + treeId + "/item_aspects/" + categoryId + ".json";
    if (!(await fs.exists(folderPath))) {
      return null;
    }
    const jsonData = await fs.readJSON(folderPath);
    return jsonData;
  } catch(e) {
    console.log(e, { method: "getSavedCategoryAspects", categoryId });
    return null;
  }
}

exports.getEbayCategoryConditions_api = async (req, res) => {
  try {
    const validateResp = await utils.validateRequestBody(req.query, ['categoryId']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    let { siteId, categoryId, ebayUserId } = req.query;
    let sql = 'SELECT siteId, expireAt, accessToken FROM ebay_accounts WHERE ebayUserId=?';
    const [ebAccounts] = await promisePool.query(sql, [ebayUserId]);
    if (ebAccounts.length === 0) return res.status(400).json({ success: false, message: Strings.ebAccountNotFound });
    let { expireAt, accessToken } = ebAccounts[0];

    if (expireAt * 1000 <= Date.now()) {
      accessToken = await this.generateEbayAccessToken(ebayUserId);
    }

    // get conditionEnabled status from GetCategorFeatures Trading API
    const { conditionEnabled } = await this.getEbayCategoryConditions(siteId, categoryId);

    // get condition values from MetadataAPI
    const data = await this.getEbayCategoryConditionsWithMetadataAPI(accessToken, utils.getEbayMarketplaceId(siteId), [categoryId]);
    let itemConditions = data.itemConditionPolicies[0].itemConditions;
    const tradingCardCategories = [183050, 183454, 261328];
    if (tradingCardCategories.includes(parseInt(categoryId))){
      itemConditions = itemConditions.filter(it => it.conditionDescription != "Used");
    }
    itemConditions.map(it => {
      it.ID = it.conditionId;
      it.DisplayName = it.conditionDescription + (it.conditionHelpText ? (": " + it.conditionHelpText) : "");
    });
    return res.json({ success: true, data: {conditionEnabled, values: itemConditions} });
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getEbayCategoryConditions = async (siteId, categoryId) => {
  const conditionTableName = utils.getEbayCategoryConditionsTableName(siteId);
  const categoryTableName = utils.getEbayCategoryTableName(siteId);
  let conditionEnabled, conditionValues;
  while(true) {
    let sql = `SELECT * FROM ${conditionTableName} WHERE categoryId=?; SELECT * FROM ${categoryTableName} WHERE categoryId=?`
    const [results] = await promisePool.query(sql, [categoryId, categoryId]);
    if (results[0].length > 0) {
      if (!conditionEnabled) {
        conditionEnabled = results[0][0]?.conditionEnabled;
      }
      conditionValues = results[0][0]?.conditionValues;
      if (conditionValues && conditionValues !== "[null]") {
        break;
      }
    }
    if (categoryId === results[1][0]?.categoryParentId) {
      break;
    }
    categoryId = results[1][0]?.categoryParentId;
  }
  if (conditionEnabled === 'Disabled') {
    return { conditionEnabled, values: [] }
  }
  
  conditionValues = conditionValues ? JSON.parse(conditionValues) : [];
  return { conditionEnabled, values: conditionValues };
}

exports.getEbayShippingPolicies = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['ebayUserId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { ebayUserId } = req.query;
  const sql = 'SELECT siteId, expireAt, accessToken FROM ebay_accounts WHERE ebayUserId=?'
  const [results] = await promisePool.query(sql, [ebayUserId]);
  if (results.length === 0) return res.status(400).json({ success: false, message: Strings.ebAccountNotFound });
  let retryCount = 0;
  while (true) {
    try {
      let { siteId, expireAt, accessToken } = results[0];
      if (expireAt * 1000 <= Date.now()) {
        accessToken = await this.generateEbayAccessToken(ebayUserId);
      }
      const url = process.env.EBAY_ACCOUNT_BASE_URL + "/fulfillment_policy";

      const headers = {
        "Authorization": "Bearer " + accessToken
      }
      const params = {
        marketplace_id: utils.getEbayMarketplaceId(siteId)
      }
      const resp = await axios.get(url, { headers, params, timeout: 15 * 1000 });
      return res.json({ success: true, data: resp.data });
    } catch(e) {
      let message = e.message; 
      if (e.response?.status === 503 || e.code === 'ECONNRESET' || e.code === 'ECONNABORTED') {
        if (retryCount < 6) {  
          await utils.waitInMilliSec(2000);
          retryCount ++;
          continue;
        }
      }
      if (e.response?.data?.errors?.length > 0) {
        message = e.response?.data?.errors[0].longMessage;
        if (message.includes("Invalid access token")) {
          if (retryCount < 3) {
            accessToken = await this.generateEbayAccessToken(ebayUserId);
            retryCount ++;
            continue;
          }
        }
      }
      console.error(e.response?.data ?? e, { method: "===== getEbayShippingPolicies", ebayUserId });
      utils.writeLog("_EB_Shipping_err", "getEbayShippingPolicies: " + utils.safeJsonStringify(e.response?.data ?? {message}) + JSON.stringify({ebayUserId}));
      return res.status(400).json({ success: false, message });
    }
  }
}

exports.getEbayPaymentPolicies = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['ebayUserId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { ebayUserId } = req.query;
  const sql = 'SELECT siteId, expireAt, accessToken FROM ebay_accounts WHERE ebayUserId=?'
  const [results] = await promisePool.query(sql, [ebayUserId]);
  if (results.length === 0) return res.status(400).json({ success: false, message: Strings.ebAccountNotFound });
  let { siteId, expireAt, accessToken } = results[0];
  let retryCount = 0;
  while (true) {
    try {
      if (expireAt * 1000 <= Date.now()) {
        accessToken = await this.generateEbayAccessToken(ebayUserId);
      }
      const url = process.env.EBAY_ACCOUNT_BASE_URL + "/payment_policy";
      const headers = {
        "Authorization": "Bearer " + accessToken
      }
      const params = {
        marketplace_id: utils.getEbayMarketplaceId(siteId)
      }
      const resp = await axios.get(url, { headers, params, timeout: 15 * 1000 });
      return res.json({ success: true, data: resp.data });
    } catch(e) {
      let message = e.message;
      if (e.response?.status === 503 || e.code === 'ECONNRESET' || e.code === 'ECONNABORTED') {
        if (retryCount < 6) {  
          await utils.waitInMilliSec(2000);
          retryCount ++;
          continue;
        }
      }
      if (e.response?.data?.errors?.length > 0) {
        message = e.response?.data?.errors[0].longMessage;
        if (message.includes("Invalid access token")) {
          if (retryCount < 3) {
            accessToken = await this.generateEbayAccessToken(ebayUserId);
            retryCount ++;
            continue;
          }
        }
      }
      console.error(e.response?.data ?? e, { method: '===== getEbayPaymentPolicies', ebayUserId });
      utils.writeLog("_EB_Shipping_err", "getEbayPaymentPolicies: " + utils.safeJsonStringify(e.response?.data ?? {message}) + JSON.stringify({ebayUserId}));
      return res.status(400).json({ success: false, message });
    }
  }
}

exports.getEbayReturnPolicies = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['ebayUserId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { ebayUserId } = req.query;
  const sql = 'SELECT siteId, expireAt, accessToken FROM ebay_accounts WHERE ebayUserId=?'
  const [results] = await promisePool.query(sql, [ebayUserId]);
  if (results.length === 0) return res.status(400).json({ success: false, message: Strings.ebAccountNotFound });
  let { siteId, expireAt, accessToken } = results[0];
  let retryCount = 0;
  while (true) {
    try {
      if (expireAt * 1000 <= Date.now()) {
        accessToken = await this.generateEbayAccessToken(ebayUserId);
      }
      const url = process.env.EBAY_ACCOUNT_BASE_URL + "/return_policy";
      const headers = {
        "Authorization": "Bearer " + accessToken
      }
      const params = {
        marketplace_id: utils.getEbayMarketplaceId(siteId)
      }
      const resp = await axios.get(url, { headers, params, timeout: 15 * 1000 });
      return res.json({ success: true, data: resp.data });
    } catch(e) {
      let message = e.message;
      if (e.response?.status === 503 || e.code === 'ECONNRESET' || e.code === 'ECONNABORTED') {
        if (retryCount < 6) {  
          await utils.waitInMilliSec(2000);
          retryCount ++;
          continue;
        }
      }
      if (e.response?.data?.errors?.length > 0) {
        message = e.response?.data?.errors[0].longMessage;
        if (message.includes("Invalid access token")) {
          if (retryCount < 3) {
            accessToken = await this.generateEbayAccessToken(ebayUserId);
            retryCount ++;
            continue;
          }
        }
      }
      console.error(e.response?.data ?? e, { method: '=====getEbayReturnPolicies', ebayUserId });
      utils.writeLog("_EB_Shipping_err", "getEbayReturnPolicies: " + utils.safeJsonStringify(e.response?.data ?? {message}) + JSON.stringify({ebayUserId}));
      return res.status(400).json({ success: false, message });
    }
  }
}

exports.getEbayInventoryLocations = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['ebayUserId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { ebayUserId } = req.query;
  const sql = 'SELECT siteId, expireAt, accessToken FROM ebay_accounts WHERE ebayUserId=?'
  const [results] = await promisePool.query(sql, [ebayUserId]);
  if (results.length === 0) return res.status(400).json({ success: false, message: Strings.ebAccountNotFound });
  let { siteId, expireAt, accessToken } = results[0];
  let retryCount = 0;
  while (true) {
    try {
      if (expireAt * 1000 <= Date.now()) {
        accessToken = await this.generateEbayAccessToken(ebayUserId);
      }
      const url = process.env.EBAY_BASE_URL + "/sell/inventory/v1/location";
      const headers = {
        "Authorization": "Bearer " + accessToken,
        "X-EBAY-C-MARKETPLACE-ID": utils.getEbayMarketplaceId(siteId)
      }
      const resp = await axios.get(url, { headers });
      return res.json({ success: true, data: resp.data });
    } catch (e) {
      if (e.response?.status === 503 || e.code === 'ECONNRESET') {
        if (retryCount < 3) {  
          await utils.waitInMilliSec(2000);
          retryCount ++;
          continue;
        }
      }
      console.log(e.response?.data ?? e, { method: 'getEbayInventoryLocations', ebayUserId });
      return res.status(400).json({ success: false, message: e.response?.data?.message ?? e.message });
    }
  }
}

exports.getEbayShippingServiceDetails = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['shippingServiceCode']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { siteId, shippingServiceCode } = req.query;
  let filePath = __dirname + "/us_shipping_services.json";
  if (siteId == EBAY_SITE_ID.CA) {
    filePath = __dirname + "/ca_shipping_services.json";
  } else if (siteId == EBAY_SITE_ID.UK) {
    filePath = __dirname + "/uk_shipping_services.json";
  }
  if (!(await fs.exists(filePath))) {
    const shippingServices = await this.getEbayDetails(siteId, "ShippingServiceDetails")
    if (shippingServices.ShippingServiceDetails?.length > 0) {
      await fs.writeFile(filePath, JSON.stringify(shippingServices.ShippingServiceDetails))
    }
  }
  const shippingServices = await fs.readJSON(filePath);
  const shippingServiceDetails = shippingServices?.find(service => service.ShippingService === shippingServiceCode);
  return res.json({ success: true, data: shippingServiceDetails });
}


exports.getAllEbayCategoryFeatures = async (siteId, accessToken, featureIds) => {
  try {
    const url = process.env.EBAY_XML_BASE_URL;
    const headers = {
      "Content-Type": "text/xml",
      "X-EBAY-API-SITEID": siteId,
      "X-EBAY-API-CALL-NAME": "GetCategoryFeatures",
      "X-EBAY-API-COMPATIBILITY-LEVEL": process.env.EBAY_API_LEVEL
    }
  
    const params = {
      "GetCategoryFeaturesRequest": {
        "_attributes": {
          "xmlns": "urn:ebay:apis:eBLBaseComponents"
        },
        "RequesterCredentials": {
          "eBayAuthToken": accessToken
        },
        "DetailLevel": "ReturnAll",
        "FeatureID": featureIds,
        "ViewAllNodes": true
      }
    }
    const resp = await axios.post(url, utils.json2xml(params), { headers });
    const jsonData = utils.xml2json(resp.data);
    const errors = jsonData?.GetCategoryFeaturesResponse?.Errors;
    if ( !!errors?.LongMessage ) {
      throw new Error(errors.LongMessage);
    }
    const { Category, CategoryVersion } = jsonData["GetCategoryFeaturesResponse"];
    return { categories: Category, categoryVersion: CategoryVersion };
  } catch (e) {
    throw e;
  }
}

exports.buildCategoryArrayFromJson = async (root) => {
  const categories = [];
  const stack = [root];
  while (stack.length) {
    const node = stack.pop();
    if (!node) continue;
    categories.push({
      categoryId: node.category.categoryId,
      categoryName: node.category.categoryName,
      categoryParentId: node.parentCategoryTreeNodeHref?.split("=")?.[1] ?? -1, // -1: root
      categoryLevel: node.categoryTreeNodeLevel,
      leafCategory: !!node.leafCategoryTreeNode
    })
    
    if (Array.isArray(node.childCategoryTreeNodes)) {
      for (let i = 0; i < node.childCategoryTreeNodes.length; i++) 
        stack.push(node.childCategoryTreeNodes[i]);
    }
  }
  return categories;
}

exports.fetchAndWriteEbayCategories = async (siteId) => {
  try {
    const updatedCategories = await this.getEbayCategoriesWithTaxonomyAPI(siteId);
    const categoryTreeId = updatedCategories?.categoryTreeId;
    const categoryTreeVersion = updatedCategories?.categoryTreeVersion;
    const arrCategories = await this.buildCategoryArrayFromJson(updatedCategories?.rootCategoryNode);
    const replaceSuccess = await this.replaceEbayCategoriesInLocal(arrCategories, siteId);
    
    let sql = 'INSERT INTO ebay_category_version (version, treeId, siteId) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE version=?, treeId=?'
    pool.query(sql, [parseInt(categoryTreeVersion), categoryTreeId, siteId, parseInt(categoryTreeVersion), categoryTreeId]);
    
    return replaceSuccess;
  } catch (err) {
    // more informative logging
    console.error('Failed to fetch or write eBay categories:', err?.response?.data ?? err);
    return false;
  }
}

exports.getEbayCategoriesWithTaxonomyAPI = async (siteId = 0) => {
  const sql = "SELECT ebayUserId, expireAt, accessToken FROM ebay_accounts WHERE siteId=? ORDER BY createdAt DESC LIMIT 1"
  const [results] = await promisePool.query(sql, [siteId]);
  if (results.length === 0) throw new Error(Strings.ebAccountNotFound);
  let { ebayUserId, expireAt, accessToken } = results[0];
  let retryCount = 0;
  while (true) {
    try {
      if (expireAt * 1000 <= Date.now()) {
        accessToken = await this.generateEbayAccessToken(ebayUserId);
      }
      const url = process.env.EBAY_TAXONOMY_BASE_URL + "/category_tree/" + siteId
      const headers = {
        Authorization: "Bearer " + accessToken,
        "Accept": "application/json",
        "Accept-Encoding": "gzip"
      }
      const resp = await axios.get(url, { headers });
      return resp.data;
    } catch (e) {
      if (e.response?.status === 503 || e.code === 'ECONNRESET') {
        if (retryCount < 3) {  
          await utils.waitInMilliSec(2000);
          retryCount ++;
          continue;
        }
      }
      console.error('Failed to getEbayCategoriesWithTaxonomyAPI:', err?.response?.data ?? err);
      throw e;
    }
  }
}

exports.getEbayCategoryConditionsWithMetadataAPI = async (accessToken, marketplace_id, categoryIds = null) => {
  while (true) {
    try {
      let url = "https://api.ebay.com/sell/metadata/v1/" + `marketplace/${marketplace_id}/get_item_condition_policies`;
      let params = null;
      if (!!categoryIds) {
        const filter = categoryIds.join("|")
        params = {
          filter: `categoryIds:{${filter}}`
        }
      }
      const headers = {
        Authorization: "Bearer " + accessToken,
        "Accept": "application/json",
        "Accept-Encoding": "gzip"
      }
      const resp = await axios.get(url, { headers, params });
      return resp.data;
    } catch (e) {
      if (e.response?.status === 503 || e.code === 'ECONNRESET') {
        if (retryCount < 3) {  
          await utils.waitInMilliSec(2000);
          retryCount ++;
          continue;
        }
      }
      throw e;
    }
  }
}

exports.getCategoryFeatures = async (siteId, accessToken, categoryId, featureIds) => {
  try {
    const url = process.env.EBAY_XML_BASE_URL;
    const headers = {
      "Content-Type": "text/xml",
      "X-EBAY-API-SITEID": siteId,
      "X-EBAY-API-CALL-NAME": "GetCategoryFeatures",
      "X-EBAY-API-COMPATIBILITY-LEVEL": process.env.EBAY_API_LEVEL
    }
  
    const params = {
      "GetCategoryFeaturesRequest": {
        "_attributes": {
          "xmlns": "urn:ebay:apis:eBLBaseComponents"
        },
        "RequesterCredentials": {
          "eBayAuthToken": accessToken
        },
        "DetailLevel": "ReturnAll",
        "CategoryID": categoryId,
        "FeatureID": featureIds
      }
    }
    const resp = await axios.post(url, utils.json2xml(params), { headers });
    const jsonData = utils.xml2json(resp.data);
    const errors = jsonData?.GetCategoryFeaturesResponse?.Errors;
    if ( !!errors?.LongMessage ) {
      throw new Error(errors.LongMessage);
    }
    const { Category, CategoryVersion } = jsonData["GetCategoryFeaturesResponse"];
    return { conditionData: Category, categoryVersion: CategoryVersion };
  } catch (e) {
    throw e;
  }
}

exports.getEbayOffers = async (ebayUserId, sku) => {
  const sql = "SELECT siteId, expireAt, accessToken FROM ebay_accounts WHERE ebayUserId=?";
  const [results] = await promisePool.query(sql, [ebayUserId]);
  if (results.length === 0) {
    throw new Error(Strings.ebAccountNotFound);
  }
  let { siteId, expireAt, accessToken } = results[0];
  try {
    if (expireAt * 1000 <= Date.now()) {
      accessToken = await this.generateEbayAccessToken(ebayUserId);
    }
    const url = process.env.EBAY_BASE_URL + "/sell/inventory/v1/offer";
    const headers = {
      "Authorization": "Bearer " + accessToken,
      "X-EBAY-C-MARKETPLACE-ID": utils.getEbayMarketplaceId(siteId)
    }
    const params = {
      sku,
    }
    const resp = await axios.get(url, { headers, params });
    return resp.data?.offers;
  } catch (e) {
    throw e;
  }
}

exports.publishOnEbay = async (params) => {
  const { 
    userId, 
    ebayUserId,
    inventoryId,
    assets, 
    condition, 
    conditionDescription, 
    packageWeightAndSize, 
    shippingLocation, 
    product,
    categoryId,
    listingPolicies,
    format,
    listingDuration,
    pricingSummary,
    area,
  } = params;
  product['title'] = utils.removeInvisibleSpace(product['title']).trim();
  product['description'] = utils.removeInvisibleSpace(product['description']).trim();
  product['title'] = _.replace(product['title'], /\n/g, ' \n');
  product['description'] = _.replace(product['description'], /\n/g, '<br>');
  const listingMarket = `${MARKETS.ebay}_${area}`
  if (assets.length === 0) {
    return { success: false, message: Strings.photoRequired };
  }
  
  const isAvailableToPublish = await utils.isAvailableToCrosslist(userId, inventoryId);
  if (!isAvailableToPublish) {
    return { success: false, message: Strings.outOfCredits };
  }
  let sql = 'SELECT siteId, expireAt, accessToken, ebayUsername FROM ebay_accounts WHERE ebayUserId=?; ' + 
            'SELECT listedMarkets, incompleteMarkets FROM inventory WHERE id=?; SELECT listedId FROM ebay_inventory WHERE inventoryId=? AND area=?';
  const [results] = await promisePool.query(sql, [ebayUserId, inventoryId, inventoryId, area]);
  if (results[0]?.length === 0) return { success: false, message: Strings.ebAccountNotFound };
  if (results[1]?.length === 0 ){
    return { success: false, message: Strings.inventoryDataNotFound };
  }
  const { listedMarkets: strListed } = results[1][0];
  const listedId = results[2]?.[0]?.listedId;
  let arrListed = strListed ? JSON.parse(strListed) : [];
  if (arrListed.includes(listingMarket) && !!listedId) {
    let arrIncompleteMarkets = results[1][0].incompleteMarkets ? JSON.parse(results[1][0].incompleteMarkets) : [];
    arrIncompleteMarkets = arrIncompleteMarkets.filter(value => value !== listingMarket);
    sql = 'UPDATE inventory SET status=?, incompleteMarkets=? WHERE id=?'
    pool.query(sql, [LISTING_STATUS.active, JSON.stringify(arrIncompleteMarkets), inventoryId]);
    return { success: true, data: { id: listedId } };
  }

  let { siteId, expireAt, accessToken, ebayUsername } = results[0][0];
  const sku = _.snakeCase(product.sku ?? utils.makeId(5));

  try {
    let offerParams = {};
    if (product.sku) {
      try {
        const offers = await this.getEbayOffers(ebayUserId, sku);
        if (offers && offers[0].status === "PUBLISHED") {
          return { success: false, message: Strings.ebSkuNotValid + ` sku: ${sku}` };
        } else if (offers && offers[0].status === "UNPUBLISHED") {
          if (offers[0].listing) {
            return { success: false, message: Strings.ebSkuNotValid2 + ` sku: ${sku}` };
          }
          offerParams = offers[0];
        }
      } catch(err){
        if (err.response?.data?.errors?.length > 0) {
          if (err.response?.data?.errors[0].errorId === 25713) {
            // console.log("**** getoffers:", err.response?.data?.errors);
          } else {
            throw err;
          }
        }
      }
    }
    
    if (expireAt * 1000 <= Date.now()) {
      accessToken = await this.generateEbayAccessToken(ebayUserId);
    }
    
    const createInventoryUrl = process.env.EBAY_BASE_URL + '/sell/inventory/v1/inventory_item/' + sku;
    let headers = {
      'Authorization': 'Bearer ' + accessToken,
      "Content-Language": utils.getEbayContentLanguage(siteId),
      "X-EBAY-C-MARKETPLACE-ID": utils.getEbayMarketplaceId(siteId)
    }
    let imageAssets = [];
    let videoAssets = [];
    assets.forEach(asset => {
      const fileExt = _.last(_.split(asset, '.'));
      if (IMAGE_EXTENSIONS.includes(_.toLower(fileExt))) {
        imageAssets.push(asset);
      } else if (VIDEO_EXTENSIONS.includes(_.toLower(fileExt))) {
        videoAssets.push(asset);
      }
    })
    if (!(await fs.exists('public/assets/inventory/' + inventoryId))) {
      throw new Error(Strings.errMediaNotFound);
    }
    if (videoAssets.length > 0 && !product['videoIds']) {
      videoAssets = _.take(videoAssets, UPLOAD_ASSETS_LIMIT.EBAY.VIDEO);
      product['videoIds'] = await this.uploadVideoOnEbay(ebayUserId, inventoryId, videoAssets[0], product['title']);
    }
    if (!product['imageUrls']) {
      imageAssets = _.take(imageAssets, UPLOAD_ASSETS_LIMIT.EBAY.IMAGE);
      product['imageUrls'] = await this.uploadImagesOnEbay(ebayUserId, inventoryId, imageAssets);
    }
    
    // fs.rm('public/assets/inventory/' + inventoryId, { recursive: true, force: true });
    const inventoryParams = {}
    if (condition) {
      inventoryParams['condition'] = condition;
    }
    if (conditionDescription) {
      inventoryParams['conditionDescription'] = conditionDescription;
    }
    if (packageWeightAndSize) {
      inventoryParams['packageWeightAndSize'] = packageWeightAndSize;
    }
    if (product) {
      inventoryParams['product'] = product;
    }
    const inventoryLocationUrl = process.env.EBAY_BASE_URL + "/sell/inventory/v1/location";
    let resp = await axios.get(inventoryLocationUrl, { headers });
    const { locations } = resp.data;
    let merchantLocationKey;
    if (locations.length > 0) {
      merchantLocationKey = locations.find(location => location.location.address.postalCode === shippingLocation)?.merchantLocationKey;
    }
    if (!merchantLocationKey) {
      // Create inventory location
      let location;
      if (siteId == 0 || siteId == 2) {
        const address = zipCodes.lookup(shippingLocation);
        if (!address) {
          return { success: false, message: Strings.ebShippingLocationInvalid };
        }
        let country = address.country;
        if (country === 'Canada') {
          country = 'CA';
        }
        let city = address.city;
        if (`${city}, ${address.state}, ${country}`.length > 45) {
          city = _.split(city, ' ')[0];
        }

        location = {
          address: {
            city,
            stateOrProvince: address.state,
            country,
            postalCode: shippingLocation
          },
        }
      } else if (siteId === 3) {
        const parseResult = parsePostalCode(shippingLocation);
        if (!parseResult.valid) {
          return { success: false, message: Strings.ebShippingLocationInvalid };
        }
        
        location = {
          address: {
            country: 'GB',
            postalCode: shippingLocation
          },
        }
      }
      merchantLocationKey = utils.makeId(24);
      
      const createLocationUrl = inventoryLocationUrl + '/' + merchantLocationKey;
      const params = {
        location,
        locationTypes: ['WAREHOUSE'],
        name: merchantLocationKey
      };
      const headers = {
        "Accept": "application/json",
        "Content-Language": utils.getEbayContentLanguage(siteId),
        "Content-Type": "application/json",
        "Authorization": 'Bearer ' + accessToken,
        "X-EBAY-C-MARKETPLACE-ID": utils.getEbayMarketplaceId(siteId)
      }
      await axios.post(createLocationUrl, params, { headers });
    }
    const availability = {
      shipToLocationAvailability: {
        quantity: 1,
      }
    }
    inventoryParams['availability'] = availability;
    resp = await axios.put(createInventoryUrl, inventoryParams, { headers });

    // Create offer
    offerParams = {
      ...offerParams,
      categoryId,
      pricingSummary,
      marketplaceId: utils.getEbayMarketplaceId(siteId),
      merchantLocationKey,
      listingPolicies,
      format,
      listingDuration,
      sku
    };
    if (format === "FIXED_PRICE") {
      offerParams['availableQuantity'] = 1;
    }
    let offerId;
    if (offerParams.offerId) {
      const updateOfferUrl =  process.env.EBAY_BASE_URL + "/sell/inventory/v1/offer/" + offerParams.offerId;
      resp = await axios.put(updateOfferUrl, offerParams, { headers });
      offerId = offerParams.offerId;
    } else {
      const createOfferUrl = process.env.EBAY_BASE_URL + "/sell/inventory/v1/offer";
      resp = await axios.post(createOfferUrl, offerParams, { headers });
      offerId = resp.data.offerId;
    }

    // Publish offer
    const publishOfferUrl = process.env.EBAY_BASE_URL + "/sell/inventory/v1/offer/" + offerId + "/publish/"
    headers = {
      ...headers,
      'Content-Type': 'application/json'
    }
    resp = await axios.post(publishOfferUrl, null, { headers });
    utils.writeLog("EB_" + ebayUsername, "Published eBay offer: " + JSON.stringify({ offerId }));
    const { listingId } = resp.data;
    let sql;
    let queryParams;

    const [invenData] = await promisePool.query('SELECT listedMarkets, incompleteMarkets FROM inventory WHERE id=?', [inventoryId])
    const { listedMarkets, incompleteMarkets } = invenData[0];

    let arrListedMarkets = listedMarkets ? JSON.parse(listedMarkets) : [];
    let arrIncompleteMarkets = incompleteMarkets ? JSON.parse(incompleteMarkets) : [];
    arrListedMarkets.push(listingMarket);
    arrIncompleteMarkets = arrIncompleteMarkets.filter( value => value !== listingMarket);

    let strStatus = LISTING_STATUS.active;
    const [ebayInvenData] = await promisePool.query('SELECT data FROM ebay_inventory WHERE inventoryId=?', [inventoryId]);
    let { data } = ebayInvenData[0];
    let objData = JSON.parse(data);
    objData.productDetails.sku = sku;

    sql = 'UPDATE inventory SET status=?, listedMarkets=?, incompleteMarkets=? WHERE id=?;'
    queryParams = [strStatus, JSON.stringify(arrListedMarkets), JSON.stringify(arrIncompleteMarkets), inventoryId]
    
    sql += 'UPDATE ebay_inventory SET data=?, listedId=?, existing=1, delistStatus=NULL WHERE inventoryId=? AND area=?;';
    queryParams = [...queryParams, JSON.stringify(objData), listingId, inventoryId, area];
    
    pool.query(sql, queryParams);
    return { success: true, data: resp.data };
  } catch (e) {
    console.log(e.response?.data ?? e, { method: 'publishOnEbay', userId, inventoryId });
    utils.writeLog("EB_" + ebayUsername, utils.safeJsonStringify(e.response?.data ?? { message: e.message }) + JSON.stringify({ method: 'publishOnEbay', inventoryId }));
    let message = e.message;
    if (e.response?.data?.errors?.length > 0) {
      message = e.response?.data?.errors[0].message;
      if (e.response?.data?.errors[0].errorId === 25713) {
        message = message + Strings.ebSkuConflicted;
      }
    }
    return { success: false, message, data: { sku, videoIds: product['videoIds'], imageUrls: product['imageUrls'] } };
  }
}

exports.publishOnEbayTraditional = async (params) => {
  try {
    const { 
      userId, 
      ebayUserId,
      inventoryId,
      assets, 
      conditionValue, 
      conditionDescription, 
      conditionDescriptors, 
      packageWeightAndSize, 
      shippingLocation, 
      product,
      categoryId,
      listingPolicies,
      format,
      listingDuration,
      pricingSummary,
      area,
      publishType
    } = params;
    let title = utils.removeInvisibleSpace(product['title']).trim();
    let description = utils.removeInvisibleSpace(product['description']).trim();
    title = _.replace(title, /\n/g, ' \n');
    description = _.replace(description, /\n/g, '<br>');

    const listingMarket = `${MARKETS.ebay}_${area}`
    if (assets.length === 0) {
      return { success: false, message: Strings.photoRequired };
    }
    
    const isAvailableToPublish = await utils.isAvailableToCrosslist(userId, inventoryId);
    if (!isAvailableToPublish) {
      return { success: false, message: Strings.outOfCredits };
    }
    let sql = 'SELECT siteId, expireAt, accessToken, ebayUsername FROM ebay_accounts WHERE ebayUserId=?; ' + 
              'SELECT listedMarkets, incompleteMarkets FROM inventory WHERE id=?; SELECT listedId FROM ebay_inventory WHERE inventoryId=? AND area=?';
    const [results] = await promisePool.query(sql, [ebayUserId, inventoryId, inventoryId, area]);
    if (results[0]?.length === 0) return { success: false, message: Strings.ebAccountNotFound };
    if (results[1]?.length === 0 ){
      return { success: false, message: Strings.inventoryDataNotFound };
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
        return { success: true, data: { id: listedId } };
      }
    }
    let { siteId, expireAt, accessToken, ebayUsername } = results[0][0];
    if (expireAt * 1000 <= Date.now()) {
      accessToken = await this.generateEbayAccessToken(ebayUserId);
    }
 
    let imageAssets = [];
    let videoAssets = [];
    let imageUrls = [];
    let videoIds = [];
    assets.forEach(asset => {
      const fileExt = _.last(_.split(asset, '.'));
      if (IMAGE_EXTENSIONS.includes(_.toLower(fileExt))) {
        imageAssets.push(asset);
      } else if (VIDEO_EXTENSIONS.includes(_.toLower(fileExt))) {
        videoAssets.push(asset);
      }
    })
    if (!(await fs.exists('public/assets/inventory/' + inventoryId))) {
      throw new Error(Strings.errMediaNotFound);
    }
    let assetsRetry = 0;
    while(true) {
      try {
        if (videoAssets.length > 0 && videoIds.length === 0) {
          videoAssets = _.take(videoAssets, UPLOAD_ASSETS_LIMIT.EBAY.VIDEO);
          videoIds = await this.uploadVideoOnEbay(ebayUserId, inventoryId, videoAssets[0], product['title']);
        }
        imageAssets = _.take(imageAssets, UPLOAD_ASSETS_LIMIT.EBAY.IMAGE);
        imageUrls = await this.uploadImagesOnEbay(ebayUserId, inventoryId, imageAssets);
        break;
      } catch (e) {
        if (e.message.includes('Invalid IAF token') && assetsRetry < 3) {
          accessToken = await this.generateEbayAccessToken(ebayUserId);
          assetsRetry ++;
          continue;
        }
        throw e;
      }
    }
    
    const url = process.env.EBAY_XML_BASE_URL;
    let API_NAME = format === "FIXED_PRICE" ? "AddFixedPriceItem" : "AddItem";
    let API_REQUEST = format === "FIXED_PRICE" ? "AddFixedPriceItemRequest" : "AddItemRequest";
    if (publishType === PUBLISHING_TYPE.edit) {
      API_NAME = API_NAME.replace("Add", "Revise");
      API_REQUEST = API_REQUEST.replace("Add", "Revise");
    }
    const listingType = format === "FIXED_PRICE" ? "FixedPriceItem" : "Chinese";

    let location, country;
    if (siteId == 0 || siteId == 2) {
      const address = zipCodes.lookup(shippingLocation);
      if (!address) {
        return { success: false, message: Strings.ebShippingLocationInvalid };
      }
      country = address.country;
      if (country === 'Canada') {
        country = 'CA';
      }
      let city = address.city;
      if (`${city}, ${address.state}, ${country}`.length > 45) {
        city = _.split(city, ' ')[0];
      }

      location = {
        address: {
          city,
          stateOrProvince: address.state,
          country,
          postalCode: shippingLocation
        },
      }
    } else if (siteId === 3) {
      const parseResult = parsePostalCode(shippingLocation);
      if (!parseResult.valid) {
        return { success: false, message: Strings.ebShippingLocationInvalid };
      }
      
      country = 'GB';
      location = {
        address: {
          country: 'GB',
          postalCode: shippingLocation
        },
      }
    }

    // Create inventory location if not exists=====
    //
    const inventoryLocationUrl = process.env.EBAY_BASE_URL + "/sell/inventory/v1/location";
    let headers = {
      'Authorization': 'Bearer ' + accessToken,
      "Content-Language": utils.getEbayContentLanguage(siteId),
      "X-EBAY-C-MARKETPLACE-ID": utils.getEbayMarketplaceId(siteId)
    }
    let respLoc;
    let retryCount = 0;
    
    while (true) {
      try {
        respLoc = await axios.get(inventoryLocationUrl, { headers });
        break;
      } catch (e) {
        if (e.response?.status === 503 || e.code === 'ECONNRESET') {
          if (retryCount < 3) {  
            await utils.waitInMilliSec(2000);
            retryCount ++;
            continue;
          }
        }
        throw e
      }
    }

    const { locations } = respLoc.data;
    let merchantLocationKey;
    if (locations.length > 0) {
      merchantLocationKey = locations.find(location => location.location.address.postalCode === shippingLocation)?.merchantLocationKey;
    }
    if (!merchantLocationKey) {
      // Create inventory location
      merchantLocationKey = utils.makeId(24);
      
      const createLocationUrl = inventoryLocationUrl + '/' + merchantLocationKey;
      const params = {
        location,
        locationTypes: ['WAREHOUSE'],
        name: merchantLocationKey
      };
      headers = {
        "Accept": "application/json",
        "Content-Language": utils.getEbayContentLanguage(siteId),
        "Content-Type": "application/json",
        "Authorization": 'Bearer ' + accessToken,
        "X-EBAY-C-MARKETPLACE-ID": utils.getEbayMarketplaceId(siteId)
      }
      await axios.post(createLocationUrl, params, { headers });
    }
    //
    //======================================

    headers = {
      "Content-Type": "text/xml",
      "X-EBAY-API-SITEID": siteId,
      "X-EBAY-API-CALL-NAME": API_NAME,
      "X-EBAY-API-COMPATIBILITY-LEVEL": process.env.EBAY_API_LEVEL
    }
  
    const itemSpecifics = []
    for (const key in product['aspects']) {
      itemSpecifics.push({"Name":key, "Value":_.flattenDeep(product['aspects'][key])});
    }
    const payload = {};
    payload[API_REQUEST] = {
      "_attributes": {
        "xmlns": "urn:ebay:apis:eBLBaseComponents"
      },
      "RequesterCredentials": {
        "eBayAuthToken": accessToken
      },
      "ErrorLanguage" : "en_US",
      "Item": {
        "Title": title,
        "Description": description,
        "PrimaryCategory": {
          "CategoryID": categoryId
        },
        "CategoryMappingAllowed": true,
        "ListingType": listingType,
        "ListingDuration": format === "FIXED_PRICE" ? "GTC" : _.upperFirst(_.toLower(listingDuration)),
        "StartPrice": pricingSummary.price.value,
        "Country": country,//area.toUpperCase(),
        "Currency": utils.getCurrencyCodeFromArea(area),
        "PictureDetails": {
          "PictureURL": imageUrls 
        },
        "PostalCode": shippingLocation,
        "Quantity": 1,
        "ItemSpecifics": {   
          "NameValueList": itemSpecifics
        },
        "SellerProfiles": {
          "SellerReturnProfile": {
            "ReturnProfileID": listingPolicies.returnPolicyId,
          },
          "SellerShippingProfile": {
            "ShippingProfileID": listingPolicies.fulfillmentPolicyId
          },
          "SellerPaymentProfile": {
            "PaymentProfileID": listingPolicies.paymentPolicyId
          },  
        },
      }
    }
    if( location.address?.city ) {
      payload[API_REQUEST]["Item"]["Location"] = location.address.city;
    }
    if( conditionValue ) {
      payload[API_REQUEST]["Item"]["ConditionID"] = parseInt(conditionValue);
    }
    if( conditionDescription ) {
      payload[API_REQUEST]["Item"]["ConditionDescription"] = conditionDescription;
    }
    if( conditionDescriptors ) {
      payload[API_REQUEST]["Item"]["ConditionDescriptors"] = {"ConditionDescriptor":conditionDescriptors};
    }
    if (videoAssets.length > 0) {
      payload[API_REQUEST]["Item"]["VideoDetails"] = {};
      payload[API_REQUEST]["Item"]["VideoDetails"]["VideoID"] = videoIds[0];
    }
    if (format !== "FIXED_PRICE"){
      payload[API_REQUEST]["Item"]["BuyItNowPrice"] = pricingSummary.price.value;
      payload[API_REQUEST]["Item"]["StartPrice"] = pricingSummary.auctionStartPrice.value;
      if (pricingSummary.auctionReservePrice?.value){
        payload[API_REQUEST]["Item"]["ReservePrice"] = pricingSummary.auctionReservePrice.value;
      }
    }
    if (listingPolicies.bestOfferTerms?.bestOfferEnabled) {
      payload[API_REQUEST]["Item"]["BestOfferDetails"] = {};
      payload[API_REQUEST]["Item"]["BestOfferDetails"]["BestOfferEnabled"] = listingPolicies.bestOfferTerms.bestOfferEnabled;

      payload[API_REQUEST]["Item"]["ListingDetails"] = {};
      if (listingPolicies.bestOfferTerms.autoAcceptPrice?.value){
        payload[API_REQUEST]["Item"]["ListingDetails"]["BestOfferAutoAcceptPrice"] = listingPolicies.bestOfferTerms.autoAcceptPrice?.value;
      }
      if (listingPolicies.bestOfferTerms.autoDeclinePrice?.value) {
        payload[API_REQUEST]["Item"]["ListingDetails"]["MinimumBestOfferPrice"] = listingPolicies.bestOfferTerms.autoDeclinePrice?.value;
      }
    }
    if (!!packageWeightAndSize) {
      payload[API_REQUEST]["Item"]["ShippingPackageDetails"] = {};
      // payload[API_REQUEST]["Item"]["ShippingPackageDetails"]["MeasurementUnit"] = (country == "US") ? "English" : "Metric";
      if (packageWeightAndSize.dimensions){
        payload[API_REQUEST]["Item"]["ShippingPackageDetails"]["PackageDepth"] = packageWeightAndSize.dimensions.height;
        payload[API_REQUEST]["Item"]["ShippingPackageDetails"]["PackageLength"] = packageWeightAndSize.dimensions.length;
        payload[API_REQUEST]["Item"]["ShippingPackageDetails"]["PackageWidth"] = packageWeightAndSize.dimensions.width;

      }
      if (packageWeightAndSize.weight) {
        payload[API_REQUEST]["Item"]["ShippingPackageDetails"]["WeightMajor"] = parseInt(packageWeightAndSize.weight.majorValue);
        payload[API_REQUEST]["Item"]["ShippingPackageDetails"]["WeightMinor"] = parseInt(packageWeightAndSize.weight.minorValue);
      }
      //   <ShippingPackage> ShippingPackageCodeType </ShippingPackage>
    }
    if (product.sku){
      payload[API_REQUEST]["Item"]["SKU"] = product.sku;
    }
    if (product.upc){
      payload[API_REQUEST]["Item"]["ProductListingDetails"] = {};
      payload[API_REQUEST]["Item"]["ProductListingDetails"]["UPC"] = product.upc[0];
    }

    // add itemId for edit
    if (publishType === PUBLISHING_TYPE.edit){
      payload[API_REQUEST]["Item"]["ItemID"] = listedId;
    }

    retryCount = 0
    let resp;
    while (true) {
      try {
        const convertedXML = utils.json2xml(payload);
        resp = await axios.post(url, convertedXML, { headers, timeout: 30 * 1000 });
        break;
      } catch (e) {
        if (e.response?.status === 503 || e.code === 'ECONNRESET' || e.code === 'ECONNABORTED') {
          if (retryCount < 3) {  
            await utils.waitInMilliSec(2000);
            retryCount ++;
            continue;
          }
        }
        utils.writeLog("_EB_Publishing_err", "Publishing failed with: " + e.message + JSON.stringify({ebayUserId, ebayUsername}));
        throw e
      }
    }

    const jsonData = utils.xml2json(resp.data);
    if (jsonData[API_REQUEST.replace("Request", "Response")].Ack === 'Failure') {
      if (Array.isArray(jsonData[API_REQUEST.replace("Request", "Response")].Errors)) {
        let errors = _.flatten(jsonData[API_REQUEST.replace("Request", "Response")].Errors);
        console.log("ebay publishing errors:", errors);
        // {
        //   ShortMessage: 'Listing violates the Duplicate Listing policy.',
        //   LongMessage: "It looks like this listing is for an item you already have on eBay: Men's Adidas Black tiro jersey T-Shirt Size S (326478056948). We don't allow listings for identical items from the same seller to appear on eBay at the same time. If you'd like to list more than one of the same item, create a multi-quantity fixed price listing.",
        //   ErrorCode: '21919067',
        //   SeverityCode: 'Error',
        //   ErrorParameters: [ [Object], [Object], [Object] ],
        //   ErrorClassification: 'RequestError'
        // }
        // errors = errors.filter(e => e.SeverityCode === 'Error' && e.ErrorCode !== '196' && e.ErrorCode !== '21919067');
        errors = errors.filter(e => e.SeverityCode === 'Error');
        if (errors.length > 0) {
          let message = jsonData[API_REQUEST.replace("Request", "Response")].Message;
          const plainText = message ? errors[0].ShortMessage + '\n' + convertToPlainText(message) : errors[0].LongMessage;
          throw new Error(plainText);
        }
      } else {
        let errors = jsonData[API_REQUEST.replace("Request", "Response")].Errors;
        let message = jsonData[API_REQUEST.replace("Request", "Response")].Message;
        const plainText = message ? errors.ShortMessage + '\n' + convertToPlainText(message) : errors.LongMessage;
        console.log("ebay publishing errors:", errors);
        throw new Error(plainText);
      }
    }
    const listingId = jsonData[API_REQUEST.replace("Request", "Response")].ItemID;
    
    if (publishType === PUBLISHING_TYPE.edit) {
      return { success: true, data: listingId };
    } else {
      let queryParams;
      const [invenData] = await promisePool.query('SELECT listedMarkets, incompleteMarkets FROM inventory WHERE id=?', [inventoryId])
      const { listedMarkets, incompleteMarkets } = invenData[0];

      let arrListedMarkets = listedMarkets ? JSON.parse(listedMarkets) : [];
      let arrIncompleteMarkets = incompleteMarkets ? JSON.parse(incompleteMarkets) : [];
      arrListedMarkets.push(listingMarket);
      arrIncompleteMarkets = arrIncompleteMarkets.filter( value => value !== listingMarket);

      sql = 'UPDATE inventory SET status=?, listedMarkets=?, incompleteMarkets=? WHERE id=?;'
      queryParams = [LISTING_STATUS.active, JSON.stringify(arrListedMarkets), JSON.stringify(arrIncompleteMarkets), inventoryId]
      
      sql += 'UPDATE ebay_inventory SET listedId=?, existing=1, delistStatus=NULL, updatedAt=NOW(), updatedBy="user" WHERE inventoryId=? AND area=?;';
      queryParams = [...queryParams, listingId, inventoryId, area];
      
      pool.query(sql, queryParams);
      utils.writeLog("EB_" + ebayUsername, `Publish on eBay done: ${JSON.stringify({ listingId })}`);
      return { success: true, data: resp.data };
    }
  } catch (e) {
    console.error("=========== ebay publishing err: ", e)
    throw e;
  }
}

exports.publishOnEbay_api = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'ebayUserId', 'inventoryId', 'area']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  let { area, inventoryId, publishType } = req.body;
  if (!publishType){
    publishType = PUBLISHING_TYPE.add;
  } 
  const listingMarket = `${MARKETS.ebay}_${area}`
  try {
    const { success, message, data } = await this.publishOnEbayTraditional(req.body);
    if (success) {
      if (publishType === PUBLISHING_TYPE.add){
        utils.updatePublishLog(inventoryId, listingMarket, null);
      }
      return res.json({ success: true, data });
    } else {
      if (publishType === PUBLISHING_TYPE.add){
        utils.updatePublishLog(inventoryId, null, { reason: message, market: listingMarket });
      }
      return res.status(400).json({ success: false, message, data });
    }
  } catch (e) {
    utils.updatePublishLog(inventoryId, null, { reason: e.message, market: listingMarket });
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getEbayVideoUrl = async (accessToken, videoId) => {
  try {
    const url = process.env.EBAY_VIDEO_BASE_URL + '/' + videoId;
    const headers = {
      'Authorization': 'Bearer ' + accessToken
    }
    const resp = await axios.get(url, { headers });
    const { playLists } = resp.data;
    const playUrl = playLists.find(pL => pL.protocol === 'HLS')?.playUrl;
    return playUrl;
  } catch (e) {
    throw e;
  }
}

exports.uploadVideoOnEbay = async (ebayUserId, invenId, s3Key, title) => {
  let retryCount = 0;
  while(true) {
    try {
      const sql = 'SELECT ebayUsername, siteId, expireAt, accessToken FROM ebay_accounts WHERE ebayUserId=?'
      const [results] = await promisePool.query(sql, [ebayUserId])
      if (results.length === 0) {
        throw new Error(Strings.ebAccountNotFound);
      }
      let { ebayUsername, siteId, expireAt, accessToken } = results[0];
      if (expireAt * 1000 <= Date.now()) {
        accessToken = await this.generateEbayAccessToken(ebayUserId);
      }
      const invenDir = 'public/assets/inventory/' + invenId; 
      const fileName = _.last(_.split(s3Key, '/'));
      const filePath = await new Promise(async (res, rej) => {
        try {
          const fileExt = _.last(_.split(fileName, '.'));
          ffmpeg(invenDir + '/' + fileName).ffprobe((err, data) => {
            if (err) {
              rej(err);
            } else {
              const videoWidth = data.streams[0]?.width;
              const videoHeight = data.streams[0]?.height;
              const videoSize = data.format?.size;
              if (videoSize > 157286400) {
                rej(new Error(Strings.ebVideoSizeLimit));
              } else if (fileExt === 'mp4' && (videoWidth <= 1080 || videoHeight <= 1080)) {
                res(invenDir + '/' + fileName);
              } else {
                const filePath = invenDir + '/' + _.head(_.split(fileName, '.')) + '_converted.mp4';
                ffmpeg(invenDir + '/' + fileName).toFormat('mp4').size('1920x1080').keepDAR().saveToFile(filePath).on("error", (err, stdout, stderr) => {
                  console.log("Converting video to mp4 failed: ", err);
                  rej(new Error(Strings.ebVideoConvertFailed));
                }).on("end", () => {
                  res(filePath);
                });
              }
            }
          });
        } catch (e) {
          rej(e);
        }
      });
      const fileStats = await fs.stat(filePath);
      const fileSize = fileStats.size;
      if (fileSize > 157286400) {
        throw new Error(Strings.ebVideoSizeLimit);
      }
      // Create video
      let headers = {
        "Accept": "application/json",
        "Content-Language": utils.getEbayContentLanguage(siteId),
        "Content-Type": "application/json",
        "Authorization": 'Bearer ' + accessToken,
        "X-EBAY-C-MARKETPLACE-ID": utils.getEbayMarketplaceId(siteId)
      }
      const cleanedTitle = title.replace(/[^a-zA-Z]/g, '');
      const createVideoPayload = {
        classification: ["ITEM"],
        size: fileSize,
        title: cleanedTitle
      }
      let url = 'https://apim.ebay.com/commerce/media/v1_beta/video';
      let resp = await axios.post(url, createVideoPayload, { headers });
      const videoId = _.last(_.split(resp.headers['location'], '/'));
      // Upload video
      headers = {
        ...headers,
        'Content-Type': 'application/octet-stream'
      }
      url = process.env.EBAY_VIDEO_BASE_URL + '/' + videoId + '/upload'
      resp = await axios.post(url, fs.createReadStream(filePath), { headers });
      return [videoId];
    } catch (e) {
      if (e.response?.status === 503 || e.code === 'ECONNRESET') {
        if (retryCount < 3) {  
          await utils.waitInMilliSec(2000);
          retryCount ++;
          continue;
        }
      }
      console.log('uploadVideoOnEbay exception', e.response?.data);
      throw e;
    }
  }
}

exports.uploadImagesOnEbay = async (ebayUserId, invenId, s3Keys) => {
  const sql = "SELECT siteId, expireAt, accessToken FROM ebay_accounts WHERE ebayUserId=?"
  const [results] = await promisePool.query(sql, [ebayUserId])
  if (results.length === 0) {
    throw new Error(Strings.ebAccountNotFound);
  }

  try {
    let { siteId, expireAt, accessToken } = results[0];
    if (expireAt * 1000 <= Date.now()) {
      accessToken = await this.generateEbayAccessToken(ebayUserId);
    }
    const invenDir = 'public/assets/inventory/' + invenId;  
    if (s3Keys.length === 0) {
      throw new Error(Strings.errMediaNotFound);
    }

    let fileNames = s3Keys;
    const pictureUrls = await Bluebird.map(fileNames, async (fileName) => {
      let retryCount = 0;
      while(true) {
        const filePath = invenDir + '/' + fileName;
        try {
          const url = process.env.EBAY_XML_BASE_URL;
          let formData = new FormData();
          const params = {
            "UploadSiteHostedPicturesRequest": {
              "_attributes": {
                "xmlns": "urn:ebay:apis:eBLBaseComponents"
              },
              "RequesterCredentials": {
                "eBayAuthToken": accessToken
              },
              "PictureName": fileName,
              "PictureSet": "Standard",
            }
          }
          
          formData.append("XML_Request", utils.json2xml(params));
          formData.append("File_Request", fs.createReadStream(filePath));
          
          const headers = {
            "X-EBAY-API-CALL-NAME": "UploadSiteHostedPictures",
            "X-EBAY-API-SITEID": siteId,
            "X-EBAY-API-COMPATIBILITY-LEVEL": process.env.EBAY_API_LEVEL,
            "X-EBAY-API-DETAIL-LEVEL": 0,
            ...formData.getHeaders()
          }
          const resp = await axios.post(url, formData, { headers, timeout: 30 * 1000 });
          const jsonData = utils.xml2json(resp.data);
          if (jsonData.UploadSiteHostedPicturesResponse.SiteHostedPictureDetails?.FullURL) {
            return jsonData.UploadSiteHostedPicturesResponse.SiteHostedPictureDetails?.FullURL;
          } else if (jsonData.UploadSiteHostedPicturesResponse.Errors) {
            throw new Error(jsonData.UploadSiteHostedPicturesResponse.Errors?.ShortMessage);
          } else {
            return null;
          }
        } catch (e) {
          if (e.response?.status === 503 || e.code === 'ECONNRESET') {
            if (retryCount < 3) {  
              await utils.waitInMilliSec(2000);
              retryCount ++;
              continue;
            }
          } else if (e.message.includes('Invalid IAF token') && retryCount < 3) {
            accessToken = await this.generateEbayAccessToken(ebayUserId);
            retryCount ++;
            continue;
          } else if (e.code === 'ECONNABORTED') {
            try {
              const imageUrl = await uploadImageOnEbayWithRestAPI(filePath, accessToken);
              return imageUrl;
            } catch (e) {
              retryCount++;
              continue;
            }
          }
          throw e;
        }
      }
    }, { concurrency: 3 })
    return _.compact(pictureUrls);
  } catch (e) {
    throw e;
  }
}

async function uploadImageOnEbayWithRestAPI(filePath, accessToken) {
  try {
    const form = new FormData();
    form.append("image", fs.createReadStream(filePath));

    const res = await axios.post("https://apim.ebay.com/commerce/media/v1_beta/image/create_image_from_file",
      form,
      {
        headers: {
          ...form.getHeaders(),
          'Content-Type': 'multipart/form-data',
          'Authorization': `Bearer ${accessToken}`,
        },
        timeout: 20 * 1000
      }
    );

    // console.log("===== ✅ Uploaded image:", res.data);
    return res.data.imageUrl;
  } catch (e) {
    console.error("===== Exception in uploadImageOnEbayWithRestAPI:", e.response ?? e);
    throw e;
  }
}

exports.delistOnEbay_api = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['inventoryId', 'area']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  try {
    const { inventoryId, area } = req.body;
    const resp = await this.delistItemOnEbayWithInvenId(inventoryId, area);
    return res.json({ success: true, data: { inventoryId, status: resp.strStatus } });
  } catch (e) {
    let message = e.message;
    if (e.response?.data) {
      message = '[Ebay] ' + e.response?.data?.message;
    }
    return res.status(400).json({ success: false, message });
  }
}

exports.delistItemOnEbayWithInvenId = async (inventoryId, area, mode='delist') => {
  let sql = 'SELECT inventory.listedMarkets, inventory.incompleteMarkets, inventory.delistFailedMarkets, ebay_accounts.ebayUserId, ebay_accounts.ebayUsername ' + 
            'FROM inventory LEFT JOIN ebay_accounts ON (inventory.userId=ebay_accounts.userId) WHERE inventory.id=? AND siteId=?;';
  sql += 'SELECT listedId FROM ebay_inventory WHERE inventoryId=? AND area=?;'
  
  const [results] = await promisePool.query(sql, [inventoryId, areaToSiteId(area), inventoryId, area])
  if (results[0].length === 0 || results[1].length === 0){
    throw new Error(Strings.invItemNotFound);
  }
  let { ebayUserId, listedMarkets, incompleteMarkets, delistFailedMarkets, ebayUsername } = results[0][0];
  const {listedId} = results[1][0];
  let arrListedMarkets = listedMarkets ? JSON.parse(listedMarkets) : [];
  let arrIncompleteMarkets = incompleteMarkets ? JSON.parse(incompleteMarkets) : [];
  let arrDelistFailedMarkets = delistFailedMarkets ? JSON.parse(delistFailedMarkets) : [];
  const delistMarket = `${MARKETS.ebay}_${area}`
  arrListedMarkets = arrListedMarkets.filter(item=> item !== delistMarket);
  arrIncompleteMarkets.push(delistMarket);
  const strStatus = arrListedMarkets.length > 0 ? LISTING_STATUS.active : LISTING_STATUS.draft;
  if (!listedId) {
    sql = 'UPDATE inventory SET status=?, listedMarkets=?, incompleteMarkets=? WHERE id=?;';
    pool.query(sql, [strStatus, JSON.stringify(arrListedMarkets), JSON.stringify(arrIncompleteMarkets), inventoryId])
    return { strStatus };
  }
  try {
    const ret = await this.delistItemOnEbay(ebayUserId, listedId);
  
    sql = 'UPDATE ebay_inventory SET listedId=NULL, existing=0, delistStatus=? WHERE inventoryId=? AND area=?'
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
    if( ret.EndItemResponse?.Ack !== 'Success') {
      // if( ret.EndItemRequest?.Errors?.ErrorCode !== '1047')//'The auction has already been closed.'
      if ((mode === 'sold')) {
        const delistFailedFile = utils.getEbayDelistFailedFile();
        let data = [{ date: moment().tz('America/New_York').format('YYYY-MM-DD HH:mm:ss'), ebayUserId, inventoryId, area, itemId:listedId, failedReason: ret.EndItemResponse?.Errors?.LongMessage }];
        if (await fs.exists(delistFailedFile)) {
          const oldData = await utils.readJsonFromFile(delistFailedFile, 'EB_' + ebayUsername, 'delistItemOnEbayWithInvenId');
          data = [...data, ...oldData];
        }
        await utils.writeJsonToFile(delistFailedFile, data, 'EB_' + ebayUsername, 'delistItemOnEbayWithInvenId');
      }
      return {strStatus, message: ret.EndItemResponse?.Errors?.LongMessage };
    }
    return { strStatus };
  } catch(e) {
    console.log(e, { method: 'delistItemOnEbayWithInvenId' });
    if ((mode === 'sold') && (e.message !== '')) {
      const delistFailedFile = utils.getEbayDelistFailedFile();
      let data = [{ date: moment().tz('America/New_York').format('YYYY-MM-DD HH:mm:ss'), ebayUserId, inventoryId, area, itemId:listedId, failedReason: e.message }];
      if (await fs.exists(delistFailedFile)) {
        const oldData = await utils.readJsonFromFile(delistFailedFile, 'EB_' + ebayUsername, 'delistItemOnEbayWithInvenId');
        data = [...data, ...oldData];
      }
      await utils.writeJsonToFile(delistFailedFile, data, 'EB_' + ebayUsername, 'delistItemOnEbayWithInvenId');
    }
    throw e;
  }
}

exports.delistItemOnEbay = async (ebayUserId, itemId) => {
  const sql = 'SELECT siteId, accessToken, expireAt FROM ebay_accounts WHERE ebayUserId=?'
  const [results] = await promisePool.query(sql, [ebayUserId]);
  if (results.length === 0) throw new Error(Strings.ebAccountNotFound)
  let { siteId, accessToken, expireAt } = results[0];
  let retryCount = 0;
  while (true) {
    try {
      if (expireAt * 1000 <= Date.now()) {
        accessToken = await this.generateEbayAccessToken(ebayUserId);
      }

      const url = process.env.EBAY_XML_BASE_URL;
      const payload = {
        "EndItemRequest": {
          "_attributes": {
            "xmlns": "urn:ebay:apis:eBLBaseComponents"
          },
          "RequesterCredentials": {
            "eBayAuthToken": accessToken
          },
          "ItemID": itemId,
          "EndingReason": "NotAvailable",
        }
      }
      const headers = {
        "Content-Type": "text/xml",
        "X-EBAY-API-SITEID": siteId,
        "X-EBAY-API-CALL-NAME": "EndItem",
        "X-EBAY-API-COMPATIBILITY-LEVEL": process.env.EBAY_API_LEVEL
      }
      const resp = await axios.post(url, utils.json2xml(payload), { headers });
      const ret = utils.xml2json(resp.data);
      return ret;
    } catch(e) {
      if (e.response?.status === 503 || e.code === 'ECONNRESET') {
        if (retryCount < 3) {  
          await utils.waitInMilliSec(2000);
          retryCount ++;
          continue;
        }
      }
      throw e;
    }
  }
}

exports.getEbaySaledItems = async (userId, ebayUserId, inDays = 1) => {
  let sql = 'SELECT ebayUsername, siteId, expireAt, accessToken, expiredReason FROM ebay_accounts WHERE ebayUserId=?';
  const [results] = await promisePool.query(sql, [ebayUserId]);
  if (results.length === 0) {
    return [];
  }
  let { ebayUsername, siteId, expireAt, accessToken, expiredReason } = results[0];
  let retryCount = 0;
  while (true) {
    try {
      if (expiredReason === "invalid_grant") {
        return [];
      }
      if (expireAt * 1000 <= Date.now()) {
        accessToken = await this.generateEbayAccessToken(ebayUserId);
      }
      // Need to use GetMyeBaySelling - https://developer.ebay.com/devzone/xml/docs/reference/ebay/getmyebayselling.html
      const url = process.env.EBAY_XML_BASE_URL;
      const payload = {
        "GetMyeBaySellingRequest": {
          "_attributes": {
            "xmlns": "urn:ebay:apis:eBLBaseComponents"
          },
          "RequesterCredentials": {
            "eBayAuthToken": accessToken
          },
          "SoldList": {
            "DurationInDays": inDays,
            "Include": true,
            "Pagination": {
              "EntriesPerPage": 10,
              "PageNumber": 1
            }
          }
        }
      }
      const headers = {
        "Content-Type": "text/xml",
        "X-EBAY-API-SITEID": siteId,
        "X-EBAY-API-CALL-NAME": "GetMyeBaySelling",
        "X-EBAY-API-COMPATIBILITY-LEVEL": process.env.EBAY_API_LEVEL
      }
      const resp = await axios.post(url, utils.json2xml(payload), { headers });
      const soldItemList = utils.xml2json(resp.data);
      let orderTransactions = soldItemList['GetMyeBaySellingResponse']?.SoldList?.OrderTransactionArray?.OrderTransaction || soldItemList['GetMyeBaySellingResponse']?.SoldList?.OrderTransaction;
      if (Array.isArray(orderTransactions)) {
        if (orderTransactions?.length > 0) {
          const orderIDs = orderTransactions.map(oT => {
            let transactions = oT?.Order?.TransactionArray?.Transaction || oT?.Transaction;
            if (Array.isArray(transactions)) {
              const itemIDs = transactions.map(t => {
                return t.Item?.ItemID;
              })
              return itemIDs;
            } else {
              return transactions?.Item?.ItemID;
            }
          })
          utils.writeLog("EB_" + ebayUsername, "Ebay Saled Items: " + JSON.stringify(_.compact(_.flatten(orderIDs))));
          return _.compact(_.flatten(orderIDs));
        } else {
          utils.writeLog("EB_" + ebayUsername, "Ebay Saled Items: []");
          return [];
        }
      } else {
        let transactions = orderTransactions?.Order?.TransactionArray?.Transaction || orderTransactions?.Transaction;
        if (Array.isArray(transactions)) {
          const itemIDs = transactions.map(t => {
            return t.Item?.ItemID;
          })
          utils.writeLog("EB_" + ebayUsername, "Ebay Saled Items: " + JSON.stringify(_.compact(_.flatten(itemIDs))));
          return _.compact(_.flatten(itemIDs));
        } else {
          const orderId = transactions?.Item?.ItemID;
          if (orderId) {
            utils.writeLog("EB_" + ebayUsername, "Ebay Saled Items: " + JSON.stringify([orderId]));
            return [orderId]
          } else {
            utils.writeLog("EB_" + ebayUsername, "Ebay Saled Items: []");
            return [];
          }
        }
      }
    } catch (e) {
      if (e.response?.data?.error === 'invalid_grant') {
        // Need to relogin eBay account

        const title = `${Strings.ebRelinkAccountRequired}`;
        const body = Strings.ebAccountExpired;
        utils.sendFCM(userId, title, body, "ebay_expired", true);
        sql = 'UPDATE ebay_accounts SET isExpired=1, expiredReason=? WHERE ebayUserId=?'
        await promisePool.query(sql, ['invalid_grant', ebayUserId]);
      } else if (e.response?.status === 503 || e.code === 'ECONNRESET') {
        if (retryCount < 3) {  
          await utils.waitInMilliSec(2000);
          retryCount ++;
          continue;
        }
      }
      console.log(e.response?.data ?? e, { method: "getEbaySaledItems", userId, ebayUsername });
      utils.writeLog("EB_" + ebayUsername, utils.safeJsonStringify(e.response?.data ?? { message: e.message }) + JSON.stringify({ method: "getEbaySaledItems" }))
      return [];
    }
  }
}

const getAreaFromSiteId = (siteId) => {
  switch(siteId){
    case 0:
      return "us";
    case 2:
      return 'ca';
    case 3:
      return 'gb';
    default:
      return 'us'; 
  };
}

const areaToSiteId = (area) => {
  switch(area) {
    case "us": return 0;
    case "ca": return 2;
    case "gb": return 3;
  }
}

exports.getSoldItem = async (inventoryId, area) => {
  let sql = 'SELECT ei.listedId, ei.data, ea.ebayUserId, ea.ebayUsername, ea.siteId, ea.expireAt, ea.accessToken, ea.expiredReason ' + 
            'FROM ebay_inventory ei LEFT JOIN ebay_accounts ea ON (ei.userId=ea.userId) WHERE ei.inventoryId = ? AND ei.area = ? AND ea.siteId=?';
    
  const [results] = await promisePool.query(sql, [inventoryId, area, areaToSiteId(area)]);
  if (results.length === 0) {
    return null;
  }
  let { listedId, data, ebayUserId, ebayUsername, siteId, expireAt, accessToken, expiredReason } = results[0];
  const objData = data ? JSON.parse(data) : null;
  const listedPrice = objData?.pricingInfo?.pricingSummary?.price?.value;
  let retryCount = 0;
  while (true) {
    try {
      if (expiredReason === "invalid_grant") {
        return listedPrice;
      }
      if (expireAt * 1000 <= Date.now()) {
        accessToken = await this.generateEbayAccessToken(ebayUserId);
      }
      // Need to use GetMyeBaySelling - https://developer.ebay.com/devzone/xml/docs/reference/ebay/getmyebayselling.html
      const url = process.env.EBAY_XML_BASE_URL;
      const payload = {
        "GetMyeBaySellingRequest": {
          "_attributes": {
            "xmlns": "urn:ebay:apis:eBLBaseComponents"
          },
          "RequesterCredentials": {
            "eBayAuthToken": accessToken
          },
          "SoldList": {
            "Include": true,
            "Pagination": {
              "EntriesPerPage": 10,
              "PageNumber": 1
            }
          }
        }
      }
      const headers = {
        "Content-Type": "text/xml",
        "X-EBAY-API-SITEID": siteId,
        "X-EBAY-API-CALL-NAME": "GetMyeBaySelling",
        "X-EBAY-API-COMPATIBILITY-LEVEL": process.env.EBAY_API_LEVEL
      }
      const resp = await axios.post(url, utils.json2xml(payload), { headers });
      const soldItemList = utils.xml2json(resp.data);
      let orderTransactions = soldItemList['GetMyeBaySellingResponse']?.SoldList?.OrderTransactionArray?.OrderTransaction;
      if (Array.isArray(orderTransactions)) {
        const soldTransaction = orderTransactions.find(oT => oT.Transaction?.Item?.ItemID == listedId);
        const soldPrice = soldTransaction?.Transaction?.TotalTransactionPrice ?? listedPrice;
        return soldPrice;
      } else {
        const soldPrice = orderTransactions?.Transaction?.Item?.ItemID == listedId ? orderTransactions?.Transaction?.TotalTransactionPrice : listedPrice;
        return soldPrice;
      }
    } catch (e) {
      if (e.response?.data?.error === 'invalid_grant') {
        // Need to relogin eBay account
        const title = `${Strings.ebRelinkAccountRequired}`;
        const body = Strings.ebAccountExpired;
        utils.sendFCM(userId, title, body, "ebay_expired", true);
        sql = 'UPDATE ebay_accounts SET isExpired=1, expiredReason=? WHERE ebayUserId=?'
        await promisePool.query(sql, ['invalid_grant', ebayUserId]);
      } else if (e.response?.status === 503 || e.code === 'ECONNRESET') {
        if (retryCount < 3) {  
          await utils.waitInMilliSec(2000);
          retryCount ++;
          continue;
        }
      }
      console.log(e.response?.data ?? e, { method: "getEbaySoldItem", userId, ebayUsername });
      utils.writeLog("EB_" + ebayUsername, utils.safeJsonStringify(e.response?.data ?? { message: e.message }) + JSON.stringify({ method: "getEbaySaledItems" }))
      return listedPrice;
    }
  }
}

exports.isInvalidListingId = async (accessToken, itemId, siteId, inventoryId, area, userId) => {
  try {
    const url = process.env.EBAY_XML_BASE_URL;
    const payload = {
      "GetItemRequest": {
        "_attributes": {
          "xmlns": "urn:ebay:apis:eBLBaseComponents"
        },
        "RequesterCredentials": {
          "eBayAuthToken": accessToken
        },
        "ItemID": itemId,
        "DetailLevel": "ItemReturnDescription",
        "IncludeItemSpecifics": true,
        "IncludeWatchCount": true
      }
    }
    const headers = {
      "Content-Type": "text/xml",
      "X-EBAY-API-SITEID": siteId,
      "X-EBAY-API-CALL-NAME": "GetItem",
      "X-EBAY-API-COMPATIBILITY-LEVEL": process.env.EBAY_API_LEVEL
    }
    const resp = await axios.post(url, utils.json2xml(payload), { headers });
    const jsonData = utils.xml2json(resp.data);
    const errors = jsonData?.GetItemResponse?.Errors;
    if (errors?.LongMessage === 'This item cannot be accessed because the listing has been deleted or you are not the seller.') {
      return { isInvalid: true, itemId, market: MARKETS.ebay, status: 'DeletedOrNotAccessible' }
    }
    const itemDetails = jsonData?.GetItemResponse?.Item;
    if (itemDetails && itemDetails.WatchCount !== null && itemDetails.WatchCount !== undefined ) {
      const watchCount = parseInt(itemDetails.WatchCount);
      const sql = 'UPDATE ebay_inventory SET likeCount=? WHERE listedId=?'
      pool.query(sql, [watchCount, itemId], (err) => {
        if (err) throw err;
      })
    }
    if (!itemDetails || !itemDetails.SellingStatus) {
      return { isInvalid: false, itemId, market: MARKETS.ebay };
    }
    const isInvalid = itemDetails.SellingStatus.ListingStatus !== 'Active';
    const quantitySold = Number.parseInt(itemDetails.SellingStatus?.QuantitySold, 10) || 0;
    const endingReason = String(itemDetails.ListingDetails?.EndingReason ?? '').trim();
    let status = null;
    if (isInvalid) {
      status = endingReason === 'NotAvailable' ? 'Ended' : (quantitySold >= 1 ? 'Sold' : (itemDetails.SellingStatus.ListingStatus || 'Invalid'));
    }
    let soldPrice;
    if (status === 'Sold') {
      const raw = itemDetails.SellingStatus?.CurrentPrice ?? itemDetails.SellingStatus?.ConvertedCurrentPrice;
      const priceVal = typeof raw === 'object' && raw !== null ? (raw._value ?? raw.value) : raw;
      soldPrice = priceVal != null && priceVal !== '' ? Number(priceVal) : undefined;
    }
    if (isInvalid && status === 'Sold' && inventoryId != null && area) {
      try {
        utils.writeLog('__EB_InvalidItems_markassold', JSON.stringify({ userId, inventoryId, listedId: itemId }), 'date').catch(() => {});
        const restAPIs = require('../rest_apis');
        const soldPriceStr = soldPrice != null ? String(soldPrice) : '';
        restAPIs.markAsSold(inventoryId, `${MARKETS.ebay}_${area}`, soldPriceStr, itemId).catch(() => {});
      } catch (e) {}
    }
    return { isInvalid, itemId, market: MARKETS.ebay, status, soldPrice };
  } catch(e) {
    return { isInvalid: false }
  }
  
}

exports.replaceRelistedIdInOTLSetting = async (ebayUserId, oldId, newId) => {
  try {
    let sql = 'SELECT individualOfferSetting, individualPulseOfferSetting FROM ebay_otl_settings WHERE ebayUserId=?';
    const [results] = await promisePool.query(sql, [ebayUserId]);
    if (results.length == 0) return false;
    let { individualOfferSetting, individualPulseOfferSetting } = results[0];
    if (!individualOfferSetting && !individualPulseOfferSetting) {
      return true;
    }
    individualOfferSetting = JSON.parse(individualOfferSetting);
    individualPulseOfferSetting = JSON.parse(individualPulseOfferSetting);
    if (!individualOfferSetting?.individuals && !individualPulseOfferSetting?.individuals) {
      return true;
    }
    let index = individualOfferSetting?.individuals?.findIndex((ind) => ind.item.id === oldId);
    const queries = [];
    const queryParams = [];
    queries.push('UPDATE ebay_otl_items SET listedId=? WHERE listedId=?')
    queryParams.push([newId, oldId]);
    queries.push('UPDATE ebay_otl_logs SET listedId=? WHERE listedId=?')
    queryParams.push([newId, oldId]);
    if (index !== -1 && index !== undefined) {
      individualOfferSetting.individuals[index].item.id = newId;
      queries.push('UPDATE ebay_otl_settings SET individualOfferSetting=? WHERE ebayUserId=?');
      queryParams.push([JSON.stringify(individualOfferSetting), ebayUserId]);
    }
    
    index = individualPulseOfferSetting?.individuals?.findIndex((ind) => ind.item.id === oldId);
    if (index !== -1 && index !== undefined) {
      individualPulseOfferSetting.individuals[index].item.id = newId;
      queries.push('UPDATE ebay_otl_settings SET individualPulseOfferSetting=? WHERE ebayUserId=?')
      queryParams.push([JSON.stringify(individualPulseOfferSetting), ebayUserId]);
    }
    await promisePool.query(_.join(queries, ';'), _.flatten(queryParams));
    return true;
  } catch (e) {
    console.log("======= err replacing relisted id in eBay OTL setting:", { ebayUserId, oldId, newId, message: e.message });
  }
};

exports.getOldEnoughEbayItem = async (ebayUserId, ebayUsername, maxAge) => {
  try {
    const relistFile = utils.getEbayRelistFile(ebayUserId);
    const blockedFile = utils.getEbayBlockedFile(ebayUserId);
    const [relistData, blockedData] = await Promise.all([
      utils.readJsonFromFile(relistFile, 'EB_' + ebayUsername, 'getOldEnoughEbayItem'),
      utils.readJsonFromFile(blockedFile, 'EB_' + ebayUsername, 'getOldEnoughEbayItem')
    ]);

    if (blockedData && utils.dateDiffInDays(new Date(blockedData.updatedAt), new Date()) >= 2) {
      await utils.writeJsonToFile(blockedFile, { items: [], updatedAt: new Date() }, 'EB_' + ebayUsername, 'getOldEnoughEbayItem');
    }
    
    if (relistData && (relistData.items?.length > 0 || utils.dateDiffInHours(new Date(relistData.updatedAt), new Date()) < 1)) {
      return relistData.items?.[0]
    }

    let page = 1;
    const startMaxAge = moment().add(-1 * maxAge, 'd');
    let startFrom = moment();
    while(true) {
      const startTo = startFrom.clone().add(120, 'd');
      const sellerList = await this.getEbaySellerList(ebayUserId, page, startFrom.format("YYYY-MM-DDTHH:mm:ss.000Z"), startTo.format("YYYY-MM-DDTHH:mm:ss.000Z"), true);
      if (sellerList?.GetSellerListResponse?.Errors) {
        throw new Error(sellerList?.GetSellerListResponse?.Errors?.LongMessage);
      }
      let items = sellerList?.GetSellerListResponse?.ItemArray?.Item;
      items = _.compact(_.flatten([items]));
      items = items?.filter(item => !blockedData?.items.includes(item.ItemID) 
        && new Date(item.ListingDetails.EndTime) > new Date() 
        && new Date(item.ListingDetails.StartTime) < startMaxAge.toDate());
      let oldItems = items.map(item => {
        if (item.SellingStatus.ListingStatus === 'Active' && parseInt(item.Quantity) > parseInt(item.SellingStatus.QuantitySold) && item.PictureDetails?.PictureURL) {
          return { 
            id: item.ItemID, 
            title: item.Title, 
            picture: typeof(item.PictureDetails?.PictureURL) === 'string' ? item.PictureDetails?.PictureURL : item.PictureDetails?.PictureURL[0], 
            createdAt: item.ListingDetails.StartTime 
          }
        }
        return null;
      });
      oldItems = _.compact(oldItems);
      if (oldItems.length === 0) {
        if (sellerList?.GetSellerListResponse?.HasMoreItems == 'true') {
          page ++;
          continue;
        } else if (startFrom.isBefore(moment().add(1, 'y'))) {
          page = 1;
          startFrom = startFrom.add(120, 'd');
          continue;
        }
      }

      //remove relists blacklist items
      let sql = `SELECT itemId as id  FROM relisting_blacklist WHERE marketUserId=? AND market=?`;
      const [results] = await promisePool.query(sql, [`${ebayUserId}`, MARKETS.ebay]);
      oldItems = _.differenceBy(oldItems, results, 'id');
      if (oldItems.length === 0) {
        utils.writeLog("EB_" + ebayUsername, "No old item to relist: " + JSON.stringify({ maxAge }));
      }
      await utils.writeJsonToFile(relistFile, { items: oldItems, updatedAt: new Date() }, 'EB_' + ebayUsername, 'getOldEnoughEbayItem');
      return oldItems[0];
    }
  } catch(e) {
    console.log(e, { method: 'getOldEnoughEbayItem', ebayUserId });
    return null;
  }
}

exports.runEbayRelist = async (ebayUserId, maxAge, relistType, skipItemsWithLikes) => {
  let sql = 'SELECT siteId, ebayUsername, accessToken, expireAt, userId FROM ebay_accounts WHERE ebayUserId=?'
  const [ebAccounts] = await promisePool.query(sql, [ebayUserId]);
  if (ebAccounts.length === 0) throw new Error(Strings.ebAccountNotFound)
  let { siteId, ebayUsername, accessToken, expireAt, userId } = ebAccounts[0];
  if (expireAt * 1000 <= Date.now()) {
    accessToken = await this.generateEbayAccessToken(ebayUserId);
  }
  const relistFile = utils.getEbayRelistFile(ebayUserId);
  let oldItem;
  try {
    oldItem = await this.getOldEnoughEbayItem(ebayUserId, ebayUsername, maxAge);
    if (oldItem?.id) {
      if (await fs.exists(relistFile)) {
        const data = await utils.readJsonFromFile(relistFile, 'EB_' + ebayUsername, 'runEbayRelist');
        if (data && data.items.length > 0) {
          await utils.writeJsonToFile(relistFile, { updatedAt: data.updatedAt, items: data.items.filter(item => item.id !== oldItem.id) })
        }
      }
      // Check if this item has an active offer
      sql = 'SELECT lastOfferSentAt FROM ebay_otl_items WHERE ebayUserId=? AND listedId=?'
      const [lastOfferData] = await promisePool.query(sql, [ebayUserId, oldItem.id]);
      const lastOfferSentAt = lastOfferData[0]?.lastOfferSentAt;
      if (!!lastOfferSentAt) {
        const daysSinceLastOffer = utils.dateDiffInDays(new Date(lastOfferSentAt * 1000), new Date());
        if (daysSinceLastOffer <= 4) {
          return { success: false, message: `Offer sent ${daysSinceLastOffer} days ago and still active.`, data: oldItem }
        }
      }

      let newItemId, failedMessage;
      if(relistType === "similar") {
        const { id, message } = await this.relistEbayItemSellSimilar(oldItem?.id, ebayUserId, accessToken, siteId, userId, skipItemsWithLikes);
        newItemId = id;
        failedMessage = message;
      } else {
        const { id, message } = await this.relistEbayItem(oldItem?.id, ebayUserId, accessToken, siteId, skipItemsWithLikes);
        newItemId = id;
        failedMessage = message;
      }
      if (newItemId) {
        this.replaceRelistedIdInOTLSetting(ebayUserId, oldItem?.id, newItemId)
        return { success: true, data: { oldItemId: oldItem.id, newItemId, title: oldItem.title, picture: oldItem.picture } }
      } else {
        return { success: false, message: failedMessage };
      }
    } else {
      return { success: true };
    }
  } catch (e) {
    console.log(e.response?.data ?? e, { method: 'runEbayRelist', ebayUserId, ebayUsername });
    return { success: false, message: e.message, data: oldItem };
  }
}

exports.relistEbayItem = async (itemId, ebayUserId, accessToken, siteId, skipItemsWithLikes) => {
  try {
    const itemDetails = await this.getEbayItemDetails(ebayUserId, itemId);

    // check the item likes
    const watchCount = parseInt(itemDetails.WatchCount ?? "0");
    if (skipItemsWithLikes && watchCount) {
      return { id: null, message: Strings.skipRelistingForLikes };
    }
    if (itemDetails?.SellingStatus?.PromotionalSaleDetails?.OriginalPrice) {
      let sql = 'SELECT skipItemsOnSale FROM relisting_settings WHERE market = ? AND country = ?';
      const [result] = await promisePool.query(sql, [MARKETS.ebay, getAreaFromSiteId(siteId)]);
      if( result[0]?.skipItemsOnSale ) {
        console.log("===== Skip relisting as the item has a promotional price on sale:", {itemId});
        return { id: null, message: "Skip relisting as the item has a promotional price on sale" };
      }
    }
    const verifyData = await this.verifyRelistItem(siteId, itemId, accessToken);
    if (verifyData.VerifyRelistItemResponse.Ack === 'Failure') {
      let errors = _.flatten([verifyData.VerifyRelistItemResponse.Errors]);
      errors = errors.filter(e => e.SeverityCode === 'Error' && e.ErrorCode !== '196' && e.ErrorCode !== '21919067');
      if (errors.length > 0) {
        throw new Error(errors[0].LongMessage);
      }
    }
    const delistData = await this.delistItemOnEbay(ebayUserId, itemId);
    if (delistData.EndItemResponse.Ack === 'Failure') {
      console.log("[EB] Delist failed: ", { itemId, ebayUserId });
      return { id: null };
    }
    if (itemDetails.ListingType === 'FixedPriceItem') {
      const relistData = await this.relistFixedPriceItem(siteId, ebayUserId, itemId, accessToken);
      if (relistData.RelistFixedPriceItemResponse.Ack !== 'Failure') {
        // Relist success
        const newItemId = relistData.RelistFixedPriceItemResponse.ItemID;
        return { id: newItemId };
      }
    } else if (itemDetails.ListingType === 'Auction' || itemDetails.ListingType === 'Chinese') {
      const relistData = await this.relistAuctionItem(siteId, ebayUserId, itemId, accessToken);
      if (relistData.RelistItemResponse.Ack !== 'Failure') {
        // Relist success
        const newItemId = relistData.RelistItemResponse.ItemID;
        return { id: newItemId };
      }
    }
    return { id: null };
  } catch (e) {
    console.log('relistEbayItem: ', e, { itemId, ebayUserId });
    throw e;
  }
}

exports.relistSoldItem = async (inventoryId, area) => {
  try {
    let sql = 'SELECT ei.listedId, ea.ebayUserId, ea.siteId, ea.accessToken, ea.expireAt, ea.userId FROM ebay_inventory ei LEFT JOIN ebay_accounts ea ON (ei.userId=ea.userId AND ei.area=ea.country) WHERE ei.inventoryId = ? AND ei.area = ?';
    const [results] = await promisePool.query(sql, [inventoryId, area]);
    if (results.length === 0) throw new Error(Strings.ebAccountNotFound);
    let { listedId, ebayUserId, siteId, accessToken, expireAt, userId } = results[0];

    if (expireAt * 1000 <= Date.now()) {
      accessToken = await this.generateEbayAccessToken(ebayUserId);
    }
    const { id, message } = await this.relistEbayItemSellSimilar(listedId, ebayUserId, accessToken, siteId, userId, 0, false);
    if (!id){
      throw new Error(message);
    }
    return id;
  } catch (e) {
    console.log('relistSoldItem: ', e, { inventoryId });
    throw e;
  }
}

exports.verifyRelistItem = async (siteId, itemId, accessToken) => {
  let retryCount = 0;
  while (true) {
    try {
      const url = process.env.EBAY_XML_BASE_URL;
      const headers = {
        "Content-Type": "text/xml",
        "X-EBAY-API-SITEID": siteId,
        "X-EBAY-API-CALL-NAME": "VerifyRelistItem",
        "X-EBAY-API-COMPATIBILITY-LEVEL": process.env.EBAY_API_LEVEL
      }
      const params = {
        "VerifyRelistItemRequest": {
          "_attributes": {
            "xmlns": "urn:ebay:apis:eBLBaseComponents"
          },
          "RequesterCredentials": {
            "eBayAuthToken": accessToken
          },
          "Item": {
            "ItemID": itemId
          }
        }
      }
      const resp = await axios.post(url, utils.json2xml(params), { headers });
      const jsonData = utils.xml2json(resp.data);
      return jsonData;
    } catch (e) {
      if (e.response?.status === 503 || e.code === 'ECONNRESET') {
        if (retryCount < 3) {  
          await utils.waitInMilliSec(2000);
          retryCount ++;
          continue;
        }
      }
      throw e;
    }
  }
}

exports.verifyAddItem = async (payload, siteId, accessToken, fixedItem, uuid) => {
  let retryCount = 0;
  while (true) {
    try {
      const url = process.env.EBAY_XML_BASE_URL;
      const headers = {
        "Content-Type": "text/xml",
        "X-EBAY-API-SITEID": siteId,
        "X-EBAY-API-CALL-NAME": fixedItem ? "VerifyAddFixedPriceItem" : "VerifyAddItem",
        "X-EBAY-API-COMPATIBILITY-LEVEL": process.env.EBAY_API_LEVEL
      }
        
      const itemType = fixedItem ? 'VerifyAddFixedPriceItem' : "VerifyAddItem"
      payload = this.processGetItemResponseForSellSimilar(payload, itemType, accessToken, uuid)
      const resp = await axios.post(url, payload, { headers });
      const jsonData = utils.xml2json(resp.data);
      return jsonData;
    } catch (e) {
      if (e.response?.status === 503 || e.code === 'ECONNRESET') {
        if (retryCount < 3) {  
          await utils.waitInMilliSec(2000);
          retryCount ++;
          continue;
        }
      }
      throw e;
    }
  }
}

exports.processGetItemResponseForSellSimilar = (payload, itemType, accessToken, uuid) => {
  const jsonPayload = utils.xml2json(payload);
  const jsonItemData = jsonPayload.GetItemResponse.Item;
  payload = payload.replace(/GetItemResponse/g, itemType)
  const credentialsMatch = `">`
  const credentialsIndex = payload.indexOf(credentialsMatch)
  const credentialsSlice = credentialsIndex + credentialsMatch.length
  payload = payload.slice(0, credentialsSlice) + `<RequesterCredentials><eBayAuthToken>${accessToken}</eBayAuthToken></RequesterCredentials>` + payload.slice(credentialsSlice)
  
  if(payload.includes(`<BrandMPN>`) && !payload.includes(`<MPN>`)) {
    const brandMatch = `</Brand>`
    const brandIndex = payload.indexOf(brandMatch)
    const brandSlice = brandIndex + brandMatch.length
    payload = payload.slice(0, brandSlice) + `<MPN>Not applicable</MPN>` + payload.slice(brandSlice)
  }

  if(payload.includes(`<UUID>`)) {
    const uuidStartMatch = `<UUID>`
    const uuidEndMatch = `</UUID>`
    const uuidStartIndex = payload.indexOf(uuidStartMatch)
    const uuidEndIndex = payload.indexOf(uuidEndMatch)
    payload = payload.slice(0, uuidStartIndex + uuidStartMatch.length) + uuid + payload.slice(uuidEndIndex)
  }

  const removeUnnecessaryField = (fieldName) => {
    const fields = fieldName.split(" > ");
    if (fields.length === 1) {
      if(payload.includes(`<${fieldName}>`)) {
        const fieldStartIndex = payload.indexOf(`<${fieldName}>`)
        const fieldEndMatch = `</${fieldName}>`
        const fieldEndIndex = payload.indexOf(fieldEndMatch)
        payload = payload.slice(0, fieldStartIndex) + payload.slice(fieldEndIndex + fieldEndMatch.length)
      }
    } else if (fields.length === 2) {
      if (payload.includes(`<${fields[0]}>`)) {
        const parentFieldStartId = payload.indexOf(`<${fields[0]}>`);
        const parentFieldEndMatch = `</${fields[0]}>`;
        const parentFieldEndIndex = payload.indexOf(parentFieldEndMatch);
        let parentField = payload.slice(parentFieldStartId, parentFieldEndIndex + parentFieldEndMatch.length);
        if (parentField.includes(`<${fields[1]}`)) {
          const childFieldStartId = parentField.indexOf(`<${fields[1]}`);
          const childFieldEndMatch = `</${fields[1]}>`
          const childFieldEndIndex = parentField.indexOf(childFieldEndMatch);
          parentField = parentField.slice(0, childFieldStartId) + parentField.slice(childFieldEndIndex + childFieldEndMatch.length);
        }
        payload = payload.slice(0, parentFieldStartId) + parentField + payload.slice(parentFieldEndIndex + parentFieldEndMatch.length);
      }
    }
  }
  removeUnnecessaryField("ListingDesigner")
  removeUnnecessaryField("Timestamp")
  removeUnnecessaryField("Ack")
  removeUnnecessaryField("Version")
  removeUnnecessaryField("Build")
  removeUnnecessaryField("HardExpirationWarning")
  if (jsonItemData.ShippingDetails.ShippingType === 'Flat' && jsonItemData.ShippingPackageDetails.ShippingPackage === 'None') {
    removeUnnecessaryField("ShippingPackage");
  }
  if (jsonItemData.ShippingDetails.CalculatedShippingRate?.WeightMajor) {
    removeUnnecessaryField("CalculatedShippingRate > WeightMajor");
  }
  if (jsonItemData.ShippingDetails.CalculatedShippingRate?.WeightMinor) {
    removeUnnecessaryField("CalculatedShippingRate > WeightMinor");
  }
  return payload
}

exports.relistEbayItemSellSimilar = async (itemId, ebayUserId, accessToken, siteId, userId, skipItemsWithLikes, bExecuteDelist = true) => {
  try {
    let itemDetails = await this.getEbayItemDetails(ebayUserId, itemId, false);
    const jsonDetails = utils.xml2json(itemDetails)?.GetItemResponse?.Item;
    const isFixedPrice = jsonDetails?.ListingType === 'FixedPriceItem';
    const watchCount = parseInt(jsonDetails?.WatchCount ?? "0");
    // check the item likes
    if (skipItemsWithLikes && watchCount) {
      console.log("===== Skip relisting as item has likes:", {itemId, userId, watchCount: watchCount});
      return { id: null, message: Strings.skipRelistingForLikes };
    }

    // if the item is on sale and have discounted price, skip relisting
    if (itemDetails.includes(`PromotionalSaleDetails`) && itemDetails.includes(`OriginalPrice`)) {
      let sql = 'SELECT skipItemsOnSale FROM relisting_settings WHERE market=? AND country=? AND userId=?';
      const [result] = await promisePool.query(sql, [MARKETS.ebay, getAreaFromSiteId(siteId), userId]);
      if (result[0]?.skipItemsOnSale) {
        console.log("===== Skip relisting as user enabled skip relisting for items on sale:", {itemId, userId});
        return { id: null, message: "Skip relisting as the item has a promotional price on sale" };
      }
      const originalPrice  = jsonDetails?.SellingStatus?.PromotionalSaleDetails?.OriginalPrice;
      console.log("===== Relist eBay item on sale with discounted price:", {itemId, userId});
      let startMatch, endMatch, startSample;
      if (isFixedPrice) {
        startSample = `<StartPrice currencyID="USD">`;
        startMatch = `<StartPrice currencyID=`;
        endMatch = `</StartPrice>`;
      } else {
        startSample = `<BuyItNowPrice currencyID="USD">`
        startMatch = `<BuyItNowPrice currencyID=`;
        endMatch = `</BuyItNowPrice>`;
      }
      const startIndex = itemDetails.indexOf(startMatch)
      const endIndex = itemDetails.indexOf(endMatch)
      itemDetails = itemDetails.slice(0, startIndex + startSample.length) + originalPrice + itemDetails.slice(endIndex)
    }

    const uuid = uuidv4().replace(/\-/g, "").toUpperCase()
    const verifyData = await this.verifyAddItem(itemDetails, siteId, accessToken, isFixedPrice, uuid);
    if (verifyData[isFixedPrice ? "VerifyAddFixedPriceItemResponse" : "VerifyAddItemResponse"].Ack === 'Failure') {
      let errors = _.flatten([verifyData[isFixedPrice ? "VerifyAddFixedPriceItemResponse" : "VerifyAddItemResponse"].Errors]);
      errors = errors.filter(e => e.SeverityCode === 'Error' && e.ErrorCode !== '196' && e.ErrorCode !== '21919067');
      if (errors.length > 0) {
        throw new Error(errors[0].LongMessage);
      }
    }
    if (bExecuteDelist) {
      const delistData = await this.delistItemOnEbay(ebayUserId, itemId);
      if (delistData.EndItemResponse.Ack === 'Failure') {
        console.log("[EB] Delist failed: ", { itemId, ebayUserId });
        return { id: null };
      }
    }
    const publishData = await this.addEbayItem(itemDetails, accessToken, siteId, isFixedPrice, uuid)
    if(publishData.success){
      return { id: publishData.itemId };
    } else { 
      return { id: null, message: publishData.message  };
    }
  } catch (e) {
    console.log('relistEbayItemSellSimilar: ', e, { itemId, ebayUserId });
    throw e;
  }
}

exports.addEbayItem = async (payload, accessToken, siteId, fixedItem, uuid) => {
  let retryCount = 0;
  while (true) {
    try {
      const url = process.env.EBAY_XML_BASE_URL;
      const itemType = fixedItem ? "AddFixedPriceItemRequest" : "AddItemRequest"
      payload = this.processGetItemResponseForSellSimilar(payload, itemType, accessToken, uuid)
      const headers = {
        "Content-Type": "text/xml",
        "X-EBAY-API-SITEID": siteId,
        "X-EBAY-API-CALL-NAME": itemType.replace("Request", ""),
        "X-EBAY-API-COMPATIBILITY-LEVEL": process.env.EBAY_API_LEVEL
      }
      const resp = await axios.post(url, payload, { headers });
      const jsonData = utils.xml2json(resp.data);
      const itemId = jsonData?.[itemType.replace("Request", "Response")]?.ItemID;
      if(itemId) return {success: true,  itemId};
      else {
        let errors = _.flatten([jsonData?.[itemType.replace("Request", "Response")]?.Errors]);
        errors = errors.filter(e => e.SeverityCode === 'Error' && e.ErrorCode !== '196');
        return {success: false, message: errors[0]?.LongMessage}
      }
    } catch (e) {
      if (e.response?.status === 503 || e.code === 'ECONNRESET') {
        if (retryCount < 3) {  
          await utils.waitInMilliSec(2000);
          retryCount ++;
          continue;
        }
      }
      throw e;
    }
  }
}

exports.relistFixedPriceItem = async (siteId, ebayUserId, itemId, accessToken) => {
  let retryCount = 0;
  while (true) {
    try {
      const url = process.env.EBAY_XML_BASE_URL;
      const headers = {
        "Content-Type": "text/xml",
        "X-EBAY-API-SITEID": siteId,
        "X-EBAY-API-CALL-NAME": "RelistFixedPriceItem",
        "X-EBAY-API-COMPATIBILITY-LEVEL": process.env.EBAY_API_LEVEL
      }
      const params = {
        "RelistFixedPriceItemRequest": {
          "_attributes": {
            "xmlns": "urn:ebay:apis:eBLBaseComponents"
          },
          "RequesterCredentials": {
            "eBayAuthToken": accessToken
          },
          "Item": {
            "ItemID": itemId
          }
        }
      }
      const resp = await axios.post(url, utils.json2xml(params), { headers });
      const jsonData = utils.xml2json(resp.data);
      return jsonData;
    } catch (e) {
      if (e.response?.status === 503 || e.code === 'ECONNRESET') {
        if (retryCount < 3) {  
          await utils.waitInMilliSec(2000);
          retryCount ++;
          continue;
        }
      }
      console.log("[EB] Relist fixed price item err: ", e.response?.data ?? e, { itemId, ebayUserId });
      throw e;
    }
  }
}

exports.relistAuctionItem = async (siteId, ebayUserId, itemId, accessToken) => {
  let retryCount = 0;
  while (true) {
    try {
      const url = process.env.EBAY_XML_BASE_URL;
      const headers = {
        "Content-Type": "text/xml",
        "X-EBAY-API-SITEID": siteId,
        "X-EBAY-API-CALL-NAME": "RelistItem",
        "X-EBAY-API-COMPATIBILITY-LEVEL": process.env.EBAY_API_LEVEL
      }
      const params = {
        "RelistItemRequest": {
          "_attributes": {
            "xmlns": "urn:ebay:apis:eBLBaseComponents"
          },
          "RequesterCredentials": {
            "eBayAuthToken": accessToken
          },
          "Item": {
            "ItemID": itemId
          }
        }
      }
      const resp = await axios.post(url, utils.json2xml(params), { headers });
      const jsonData = utils.xml2json(resp.data);
      return jsonData;
    } catch (e) {
      if (e.response?.status === 503 || e.code === 'ECONNRESET') {
        if (retryCount < 3) {  
          await utils.waitInMilliSec(2000);
          retryCount ++;
          continue;
        }
      }
      console.log("[EB] Relist auction item err: ", e.response?.data ?? e, { itemId, ebayUserId });
      throw e;
    }
  }
}

exports.updateEbayCategories = async (area) => {
  const sql = `SELECT * FROM ebay_categories_${area}`;
  const [results] = await promisePool.query(sql);
  const queryArr = [];
  const queryParams = [];
  const lvl1Categories = results.filter(result => result.categoryLevel === 1);
  lvl1Categories.forEach(lv1Category => {
    if (lv1Category.leafCategory) {
      queryArr.push(`INSERT INTO ebay_category_embedding_${area} (category) VALUES (?)`);
      queryParams.push([`${lv1Category.categoryName}`]);
    } else {
      const lv2Categories = results.filter(r => r.categoryParentId === lv1Category.categoryId && r.categoryLevel === 2);
      lv2Categories.forEach(lv2Category => {
        if (lv2Category.leafCategory) {
          queryArr.push(`INSERT INTO ebay_category_embedding_${area} (category) VALUES (?)`);
          queryParams.push([`${lv1Category.categoryName} > ${lv2Category.categoryName}`]);
        } else {
          const lv3Categories = results.filter(r => r.categoryParentId === lv2Category.categoryId && r.categoryLevel === 3);
          lv3Categories.forEach(lv3Category => {
            if (lv3Category.leafCategory) {
              queryArr.push(`INSERT INTO ebay_category_embedding_${area} (category) VALUES (?)`);
              queryParams.push([`${lv1Category.categoryName} > ${lv2Category.categoryName} > ${lv3Category.categoryName}`]);
            } else {
              const lv4Categories = results.filter(r => r.categoryParentId === lv3Category.categoryId && r.categoryLevel === 4);
              lv4Categories.forEach(lv4Category => {
                if (lv4Category.leafCategory) {
                  queryArr.push(`INSERT INTO ebay_category_embedding_${area} (category) VALUES (?)`);
                  queryParams.push([`${lv1Category.categoryName} > ${lv2Category.categoryName} > ${lv3Category.categoryName} > ${lv4Category.categoryName}`]);
                } else {
                  const lv5Categories = results.filter(r => r.categoryParentId === lv4Category.categoryId && r.categoryLevel === 5);
                  lv5Categories.forEach(lv5Category => {
                    if (lv5Category.leafCategory) {
                      queryArr.push(`INSERT INTO ebay_category_embedding_${area} (category) VALUES (?)`);
                      queryParams.push([`${lv1Category.categoryName} > ${lv2Category.categoryName} > ${lv3Category.categoryName} > ${lv4Category.categoryName} > ${lv5Category.categoryName}`]);
                    } else {
                      const lv6Categories = results.filter(r => r.categoryParentId === lv5Category.categoryId && r.categoryLevel === 6);
                      lv6Categories.forEach(lv6Category => {
                        if (lv6Category.leafCategory) {
                          queryArr.push(`INSERT INTO ebay_category_embedding_${area} (category) VALUES (?)`);
                          queryParams.push([`${lv1Category.categoryName} > ${lv2Category.categoryName} > ${lv3Category.categoryName} > ${lv4Category.categoryName} > ${lv5Category.categoryName} > ${lv6Category.categoryName}`]);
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
  console.log("Updating ebay categories done");
}

exports.getFutureRelistings = async (userId) => {
  let sql = 'SELECT enabled, maxAge, relistedCount FROM relisting_settings WHERE userId=? AND market=?; ' +
            'SELECT ebayUserId, ebayUsername, country, isExpired FROM ebay_accounts WHERE userId=?;' + 
            'SELECT oldItemId FROM relisting_logs WHERE userId=? AND market=? LIMIT 20; ' +
            'SELECT itemId FROM relisting_blacklist WHERE userId=? AND market=?; ' +
            'SELECT relistingCount FROM users WHERE id=?'
  const [[settings, ebAccounts, relistingLogs, blackLists, users]] = await promisePool.query(sql, [userId, MARKETS.ebay, userId, userId, MARKETS.ebay, userId, MARKETS.ebay, userId]);
  const futureRelistingKeys = Object.keys(FUTURE_RELISTING_IN_DAYS);
  const emptyRelistings = _.zipObject(futureRelistingKeys, [[], [], []]);
  if (settings.length === 0 || ebAccounts.length === 0 || users.length === 0) {
    return emptyRelistings;
  }
  const { enabled, maxAge, relistedCount } = settings[0];
  if (!enabled) {
    return emptyRelistings;
  }
  const { ebayUserId, ebayUsername, country, isExpired } = ebAccounts[0];
  if (isExpired) {
    return emptyRelistings;
  }
  const { relistingCount: maxRelistingCount } = users[0];
  const blackItemIds = blackLists.map(b => b.itemId);
  const futureRelistsFile = utils.getEbayFutureRelistFile(ebayUserId);
  const futureRelistData = await utils.readJsonFromFile(futureRelistsFile, 'EB_' + ebayUsername, 'getFutureRelistings');
  if (!futureRelistData || !moment().isSame(moment(futureRelistData.updatedAt), 'day')) {
    // Get future relistings
    const blockedData = await utils.readJsonFromFile(utils.getEbayBlockedFile(ebayUserId), 'EB_' + ebayUsername, 'getFutureRelistings');
    let page = 1;
    const startMaxAge = moment().add(-1 * maxAge, 'd');
    let startFrom = moment();
    let availableItems = [];
    const maxCountIn7Days = relistedCount >= maxRelistingCount ? 6 * maxRelistingCount : 7 * maxRelistingCount;
    while(true) {
      const startTo = startFrom.clone().add(120, 'd');
      const sellerList = await this.getEbaySellerList(ebayUserId, page, startFrom.format("YYYY-MM-DDTHH:mm:ss.000Z"), startTo.format("YYYY-MM-DDTHH:mm:ss.000Z"), true);
      if (sellerList?.GetSellerListResponse?.Errors) {
        throw new Error(sellerList?.GetSellerListResponse?.Errors?.LongMessage);
      }
      let items = sellerList?.GetSellerListResponse?.ItemArray?.Item;
      items = _.compact(_.flatten([items]));
      const oldItems = items.map(item => {
        if (blockedData?.items.includes(item.ItemID) ||
            blackItemIds?.includes(item.ItemID) || 
            new Date(item.ListingDetails.EndTime) <= new Date() ||
            new Date(item.ListingDetails.StartTime) >= startMaxAge.toDate() ||
            item.SellingStatus.ListingStatus !== 'Active' ||
            parseInt(item.Quantity) <= parseInt(item.SellingStatus.QuantitySold) ||
            !item.PictureDetails?.PictureURL) {
          return null;
        }
        return {
          id: item.ItemID, 
          title: item.Title, 
          picture: typeof(item.PictureDetails?.PictureURL) === 'string' ? item.PictureDetails?.PictureURL : item.PictureDetails?.PictureURL[0], 
          createdAt: item.ListingDetails.StartTime,
          price: item.SellingStatus.ConvertedCurrentPrice,
          currency: item.Currency,
          market: MARKETS.ebay,
          country
        }
      });
      availableItems.push(..._.compact(oldItems));
      if (availableItems.length >= maxCountIn7Days) {
        availableItems = _.take(availableItems, maxCountIn7Days);
        break;
      }
      if (sellerList?.GetSellerListResponse?.HasMoreItems == 'false') {
        if (startFrom.isBefore(moment().add(1, 'y'))) {
          page = 1;
          startFrom = startFrom.add(120, 'd');
          continue;
        }
        break;
      }
      page ++;
    }
    sql = 'SELECT relistedCount FROM relisting_settings WHERE userId=? AND market=?'
    const [relistingSettings] = await promisePool.query(sql, [userId, MARKETS.ebay]);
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
    await utils.writeJsonToFile(futureRelistsFile, futureRelistings, "EB_" + ebayUsername, 'getFutureRelistings')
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
    await utils.writeJsonToFile(futureRelistsFile, futureRelistings, "EB_" + ebayUsername, 'getFutureRelistings')
    return futureRelistings;
  }
}

exports.getValidEbayItemLink = async (req, res) => {
  try {
    const validateResp = await  utils.validateRequestBody(req.query, ['itemURL']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { itemURL } = req.query;
    const headers = {
      'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
      'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36'
    }
    await axios.get(itemURL, { maxRedirects: 0, headers });
    return res.json({ success: true });
  } catch (e) {
    const redirectUrl = e.response.headers['location'];
    if (redirectUrl) {
      return res.json({ success: true, data: { url: redirectUrl.split("?")[0] } });
    }
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getEbayLinkedAccounts = async (req, res) => {
  try {
    const validateResp = await utils.validateRequestBody(req.query, ['userId']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { userId } = req.query;
    const sql = 'SELECT id, ebayUserId, ebayUsername, siteId, refreshToken, isExpired FROM ebay_accounts WHERE userId=?'
    const [accounts] = await promisePool.query(sql, [userId]);
    return res.json({ success: true, data: accounts })
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.updateSelectedEbay = async (req, res) => {
  try {
    const validateResp = await utils.validateRequestBody(req.body, ['userId', 'ebayUserId']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { userId, ebayUserId } = req.body;
    let sql = 'UPDATE ebay_accounts SET selected=0 WHERE userId=? AND selected=1'
    await promisePool.query(sql, [userId]);

    sql = 'UPDATE ebay_accounts SET selected=1 WHERE userId=? AND ebayUserId=?'
    await promisePool.query(sql, [userId, ebayUserId]);
    return res.json({ success: true })
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getEbayOTLSettings = async (req, res) => {
  try {
    const validateResp = await utils.validateRequestBody(req.query, ['ebayUserId']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { ebayUserId } = req.query;
    let sql = `SELECT ebayUsername, userId FROM ebay_accounts WHERE ebayUserId=?`;

    const [accounts] = await promisePool.query(sql, [ebayUserId]);
    if (accounts.length === 0) {
      return res.status(400).json({ success: false, message: "Cannot find the eBay account." });
    }
    
    const { ebayUsername, userId } = accounts[0];
    
    const isEnabled = await utils.getStatusAutomation(userId, MARKETS.ebay, ebayUsername);

    if (!isEnabled) {
      return res.json({ success: true, data:  {} })
    }

    sql = 'SELECT * FROM ebay_otl_settings WHERE ebayUserId=?';
    const [results] = await promisePool.query(sql, [ebayUserId]);
    
    return res.json({ success: true, data: results[0] ?? {} })
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.updateEbayOTLSettings = async (req, res) => {
  try {
    const validateResp = await utils.validateRequestBody(req.body, [
      'userId', 
      'ebayUserId', 
      'enabled', 
      'isOfferPulse',
      'isSendOffersDuringSales',
      'discountPercentage', 
      'maxDiscountAllowedPercentage', 
      'highPulseMinPercent',
      'highPulseMaxPercent',
      'mediumPulseMinPercent',
      'mediumPulseMaxPercent',
      'lowPulseMinPercent',
      'lowPulseMaxPercent',
      'sendOfferInterval', 
      'minLikersForOffer'
    ]);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { 
      userId, 
      ebayUserId, 
      enabled, 
      isOfferPulse,
      isSendOffersDuringSales,
      discountPercentage, 
      maxDiscountAllowedPercentage, 
      highPulseMinPercent,
      highPulseMaxPercent,
      mediumPulseMinPercent,
      mediumPulseMaxPercent,
      lowPulseMinPercent,
      lowPulseMaxPercent,
      sendOfferInterval, 
      minLikersForOffer 
    } = req.body;

    let sql = `SELECT ebayUsername FROM ebay_accounts WHERE ebayUserId=?`;

    const [accounts] = await promisePool.query(sql, [ebayUserId]);
    if (accounts.length === 0) {
      return res.status(400).json({ success: false, message: "Cannot find the eBay account." });
    }
    const { ebayUsername } = accounts[0];

    const isEnabled = await utils.getStatusAutomation(userId, MARKETS.ebay, ebayUsername);

    if (!isEnabled) {
      return res.status(400).json({ success: false, message: "Please enable eBay automation to use OTL feature." });
    }

    sql = 'INSERT INTO ebay_otl_settings (userId, ebayUserId, enabled, isOfferPulse, isSendOffersDuringSales, discountPercentage, maxDiscountAllowedPercentage, ' + 
              'highPulseMinPercent, highPulseMaxPercent, mediumPulseMinPercent, mediumPulseMaxPercent, lowPulseMinPercent, lowPulseMaxPercent, ' + 
              'sendOfferInterval, minLikersForOffer) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' + 
              'ON DUPLICATE KEY UPDATE enabled=?, isOfferPulse=?, isSendOffersDuringSales=?, discountPercentage=?, maxDiscountAllowedPercentage=?, highPulseMinPercent=?, ' + 
              'highPulseMaxPercent=?, mediumPulseMinPercent=?, mediumPulseMaxPercent=?, lowPulseMinPercent=?, lowPulseMaxPercent=?, ' + 
              'sendOfferInterval=?, minLikersForOffer=?';
    let queryParams = [
      userId, 
      ebayUserId, 
      enabled, 
      isOfferPulse,
      isSendOffersDuringSales,
      discountPercentage, 
      maxDiscountAllowedPercentage, 
      highPulseMinPercent,
      highPulseMaxPercent,
      mediumPulseMinPercent,
      mediumPulseMaxPercent,
      lowPulseMinPercent,
      lowPulseMaxPercent,
      sendOfferInterval, 
      minLikersForOffer, 
      enabled, 
      isOfferPulse,
      isSendOffersDuringSales,
      discountPercentage, 
      maxDiscountAllowedPercentage, 
      highPulseMinPercent,
      highPulseMaxPercent,
      mediumPulseMinPercent,
      mediumPulseMaxPercent,
      lowPulseMinPercent,
      lowPulseMaxPercent,
      sendOfferInterval, 
      minLikersForOffer
    ];
    await promisePool.query(sql, queryParams);
    return res.json({ success: true });
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getEbayIndividualOTL_api = async (req, res) => {
  try {
    const validateResp = await utils.validateRequestBody(req.query, ['ebayUserId']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    let { ebayUserId, isOfferPulse } = req.query;
    isOfferPulse = isOfferPulse === "1";
    const individualOTLs = await this.getEbayIndividualOTL(ebayUserId, isOfferPulse, true);
    return res.json({ success: true, data: individualOTLs })
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getEbayIndividualOTL = async (ebayUserId, isOfferPulse, bUpdateImg = false) => {
  const sql = "SELECT individualOfferSetting, individualPulseOfferSetting FROM ebay_otl_settings WHERE ebayUserId=?";
  const [results] = await promisePool.query(sql, [ebayUserId]);
  if (results.length == 0) return [];
  let { individualOfferSetting, individualPulseOfferSetting } = results[0];
  let offerSetting = isOfferPulse ? individualPulseOfferSetting : individualOfferSetting;
  
  offerSetting = offerSetting ? JSON.parse(offerSetting) : {};
  if (!offerSetting?.individuals) return [];

  const individuals = await Bluebird.map(offerSetting?.individuals, async (it) => {
    const { id: itemId } = it.item
    try {
      if (bUpdateImg) {
        const itemDetails = await this.getEbayItemDetails(ebayUserId, itemId, true)
        const pictureUrls = _.map(_.flatten([itemDetails.PictureDetails.PictureURL]), p => p.includes("$_1.JPG") ? _.replace(p, '$_1.JPG', '$_32.JPG') : _.replace(p, '$_12.JPG', '$_32.JPG'))
        // return the item but change the img from the item.item to the image from the response
        return {
          ...it,
          item: {
            ...it.item,
            img: pictureUrls?.[0]
          }
        }
      } else {
        return it;
      }
    } catch (error) {
      return it;
    }
  }, { concurrency: 10 });
  return individuals;
}

exports.deleteEbayIndividualOTL = async (req, res) => {
  try {
    const validateResp = await utils.validateRequestBody(req.body, ['ebayUserId', 'itemId'])
    if (!validateResp.success) return res.status(400).json(validateResp);
    const { ebayUserId, isOfferPulse, itemId } = req.body;
    let sql = 'SELECT * FROM ebay_otl_settings WHERE ebayUserId=?'
    const [results] = await promisePool.query(sql, [ebayUserId]);
    if (results.length === 0) return res.status(400).json({ success: false, message: "Cannot find the eBay OTL settings." });

    const { individualOfferSetting, individualPulseOfferSetting } = results[0];
    let offerSetting = isOfferPulse ? individualPulseOfferSetting : individualOfferSetting;
    if (!offerSetting) {
      return res.status(400).json({
        success: false,
        message: "Cannot find the individual OTL with this item",
      });
    }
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
    if (isOfferPulse) {
      sql = 'UPDATE ebay_otl_settings SET individualPulseOfferSetting=? WHERE ebayUserId=?';
    } else {
      sql = 'UPDATE ebay_otl_settings SET individualOfferSetting=? WHERE ebayUserId=?';
    }
    
    await promisePool.query(sql, [JSON.stringify(offerSetting), ebayUserId]);
    return res.json({ success: true });
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.saveEbayIndividualOTL = async (req, res) => {
  try {
    const validateResp = await utils.validateRequestBody(req.body, ['ebayUserId', 'items', 'offerSetting']);
    if (!validateResp.success) {
      return res.status(400).json(validateResp);
    }
    const { ebayUserId, items, offerSetting, isOfferPulse } = req.body;

    let sql = 'SELECT * FROM ebay_otl_settings WHERE ebayUserId=?';
    const [results] = await promisePool.query(sql, [ebayUserId]);
    if (results.length === 0) return res.status(400).json({ success: false, message: "Cannot find the eBay OTL settings." });
    const { individualOfferSetting, individualPulseOfferSetting } = results[0];
    let curOfferSetting = isOfferPulse ? individualPulseOfferSetting : individualOfferSetting;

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

    if (curOfferSetting) {
      curOfferSetting = { ...curOfferSetting, individuals: individualOTLs };
    } else {
      curOfferSetting = {
        exceptions: [],
        individuals: individualOTLs,
      };
    }

    if (isOfferPulse) {
      sql = "UPDATE ebay_otl_settings SET enabled=?, individualPulseOfferSetting=? WHERE ebayUserId=?";
    } else {
      sql = "UPDATE ebay_otl_settings SET enabled=?, individualOfferSetting=? WHERE ebayUserId=?";
    }
    
    await promisePool.query(sql, [1, JSON.stringify(curOfferSetting), ebayUserId]);
    return res.status(200).json({ success: true });
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.updateEbayOTLItems_api = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['ebayUserId']);
  if (!validateResp.success) return res.status(400).json(validateResp);
  const { ebayUserId } = req.body;
  try {
    if (await utils.redis.get(`ebay_update_items:${ebayUserId}`) === "1") {
      return res.json({ success: true })
    }

    await utils.redis.setex(`ebay_update_items:${ebayUserId}`, 60 * 2, "1")
    await this.updateEbayOTLItems(ebayUserId);
    return res.json({ success: true });
  } catch (e) {
    await utils.redis.del([`ebay_update_items:${ebayUserId}`])
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.updateEbayOTLItems = async (ebayUserId) => {
  let sql = 'SELECT userId, expireAt, accessToken, isExpired FROM ebay_accounts WHERE ebayUserId=?'
  const [ebAccounts] = await promisePool.query(sql, [ebayUserId]);
  if (ebAccounts.length === 0) throw new Error(Strings.ebAccountNotFound);
  let { userId, expireAt, accessToken, isExpired } = ebAccounts[0];
  if (isExpired) throw new Error(Strings.ebAccountExpired);
  if (expireAt * 1000 <= Date.now()) {
    accessToken = await this.generateEbayAccessToken(ebayUserId);
  }
  let page = 1;
  let resItems = [];
  let startFrom = moment();
  while(true) {
    const startTo = startFrom.clone().add(120, 'd');
    const sellerList = await this.getEbaySellerList(ebayUserId, page, startFrom.format("YYYY-MM-DDTHH:mm:ss.000Z"), startTo.format("YYYY-MM-DDTHH:mm:ss.000Z"), true);
    if (sellerList?.GetSellerListResponse?.Errors) {
      throw new Error(sellerList?.GetSellerListResponse?.Errors?.LongMessage);
    }
    let items = sellerList?.GetSellerListResponse?.ItemArray?.Item;
    if (items?.length > 0) {
      items = _.flatten([items]).map(item => {
        if (item.PictureDetails?.PictureURL && 
            item.SellingStatus.ListingStatus === 'Active' && 
            parseInt(item.Quantity) > parseInt(item.SellingStatus.QuantitySold) && 
            new Date(item.ListingDetails.EndTime) > new Date()) {
          return { 
            id: item.ItemID, 
            title: item.Title, 
            img: typeof(item.PictureDetails?.PictureURL) === 'string' ? item.PictureDetails?.PictureURL : item.PictureDetails?.PictureURL[0] 
          }
        } else {
          return null;
        }
      })
      items = _.compact(items);
      resItems = _.concat(resItems, items)
    }
    
    const hasMore = sellerList?.GetSellerListResponse?.HasMoreItems === 'true';
    if (page === 1 && !hasMore) break;

    if (hasMore) {
      page ++;
      continue;
    } else if (startFrom.isBefore(moment().add(1, 'y'))) {
      page = 1;
      startFrom = startFrom.add(120, 'd')
      continue;
    }
  }
  if (resItems.length > 0) {
    await Bluebird.map(resItems, (item) => {
      const sql = 'INSERT INTO ebay_otl_items (userId, ebayUserId, listedId, title, img) VALUES (?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE title=?, img=?'
      const params = [userId, ebayUserId, item.id, item.title, item.img, item.title, item.img]
      return promisePool.query(sql, params)
    }, { concurrency: 10 })
  }
}

exports.runEbayOTL = async (ebayUserId) => {
  let sql = 'SELECT * FROM ebay_otl_settings WHERE ebayUserId=?; SELECT ebayUsername, expireAt, accessToken, siteId, isExpired FROM ebay_accounts WHERE ebayUserId=?';
  const [[otlSettings, ebAccounts]] = await promisePool.query(sql, [ebayUserId, ebayUserId]);
  if (otlSettings.length === 0) throw new Error(Strings.ebOTLSettingNotFound);
  if (ebAccounts.length === 0) throw new Error(Strings.ebAccountNotFound);
  let { ebayUsername, expireAt, accessToken, siteId, isExpired } = ebAccounts[0];
  if (isExpired) {
    throw new Error(Strings.ebAccountExpired);
  }
  let { 
    userId, 
    maxDiscountAllowedPercentage,
    minLikersForOffer, 
    highPulseMinPercent, 
    highPulseMaxPercent, 
    mediumPulseMinPercent, 
    mediumPulseMaxPercent, 
    lowPulseMinPercent, 
    lowPulseMaxPercent, 
    isOfferPulse,
    isSendOffersDuringSales,
    discountPercentage
  } = otlSettings[0];
  let offerableItems, promotionItems, individuals;
  try {
    const results = await Promise.all([
      this.getOfferableEbayItems(ebayUserId),
      this.getEbayIndividualOTL(ebayUserId, isOfferPulse, false)
    ]);
    offerableItems = results[0];
    individuals = results[1];
    if (offerableItems.length > 0 && !isSendOffersDuringSales) {
      promotionItems = await this.getEbayPromotionItems(ebayUserId);
    }
  } catch (e) {
    utils.writeLog("EB_" + ebayUsername, e.message);
    throw e;
  }

  utils.writeLog("EB_" + ebayUsername, `Offerable Items: ${JSON.stringify(offerableItems)}`)

  const individualSettings = individuals.filter(i => !!i.offerSetting?.sendOTL)
  const blackList = individuals?.filter(i => !i.offerSetting?.sendOTL).map(b => b.item?.id)
  let offeredItems = await Bluebird.map(offerableItems, async (offerableItem) => {
    let itemTitle, itemImgUrl;
    try {
      const itemDetails = await this.getEbayItemDetails(ebayUserId, offerableItem.listingId);
      itemTitle = itemDetails.Title;
      itemImgUrl = typeof(itemDetails.PictureDetails?.PictureURL) === 'string' ? itemDetails.PictureDetails?.PictureURL : itemDetails.PictureDetails?.PictureURL[0];

      if (blackList.includes(offerableItem.listingId)) {
        utils.writeLog(
          "EB_" + ebayUsername,
          `[OTL Failed] Offers to Likers are turned off for this item.: ListingId: ${offerableItem.listingId}`
        )
        return {
          listingId: offerableItem.listingId,
          title: itemTitle,
          img: itemImgUrl,
          error: 'Offers to Likers are turned off for this item.'
        };
      }

      const promoItem = promotionItems?.find(p => p.listingId === offerableItem.listingId);
      if (promoItem) {
        utils.writeLog(
          "EB_" + ebayUsername,
          `[OTL Failed] On Sale: ${promoItem.promoType} - ${promoItem.promoName} (Code: ${promoItem.couponCode}) ListingId: ${offerableItem.listingId}`
        );
        return {
          listingId: offerableItem.listingId,
          title: itemTitle,
          img: itemImgUrl,
          error: `On Sale: ${promoItem.promoType} - ${_.truncate(promoItem.promoName, { length: 24 })} ${promoItem.couponCode ? '(Code: ' + promoItem.couponCode + ')' : ''}`
        };
      }

      // Check if the price is reverted back after promotion as there can be upto 2 hours delay in reverting the price
      const startPrice = parseFloat(itemDetails.StartPrice);
      const currentPrice = parseFloat(itemDetails.SellingStatus.CurrentPrice);
      if (((startPrice !== currentPrice) || itemDetails?.SellingStatus?.PromotionalSaleDetails?.OriginalPrice) && !isSendOffersDuringSales) {
        utils.writeLog(
          "EB_" + ebayUsername,
          `[OTL Failed] Price is not reverted back yet after promotion: ListingId: ${offerableItem.listingId}`
        );
        return {
          listingId: offerableItem.listingId,
          title: itemTitle,
          img: itemImgUrl,
          error: `Price is not reverted back yet after promotion`
        };
      }

      const individualSetting = individualSettings.find(i => i.item.id === offerableItem.listingId);
      
      if (individualSetting) {
        const isEnableOfferFilters = individualSetting.offerSetting?.offerFilters;
        if (isEnableOfferFilters) {
          if (individualSetting.offerSetting?.likes) {
            minLikersForOffer = individualSetting.offerSetting;
          }
          if (individualSetting.offerSetting?.days) {
            const createdAt = itemDetails.ListingDetails.StartTime;
            if (utils.dateDiffInDays(new Date(createdAt), new Date()) < individualSetting.offerSetting?.days) {
              utils.writeLog(
                "EB_" + ebayUsername, 
                `[OTL Failed] This item is too new to send offers — please try again later: Created: ${createdAt} Allowed: ${individualSetting.offerSetting?.days} ListingId: ${offerableItem.listingId}`
              );
              return {
                listingId: offerableItem.listingId,
                title: itemTitle,
                img: itemImgUrl,
                error: "This item is too new to send offers — please try again later."
              };
            }
          }
        }
        const individualMaxDiscountPercent = individualSetting.offerSetting?.maxDiscountAllowedPercentage;
        if (!!individualMaxDiscountPercent) {
          maxDiscountAllowedPercentage = individualMaxDiscountPercent;
        }
      }
      const watchCount = parseInt(itemDetails.WatchCount ?? "0");
      if (watchCount > 0 && watchCount < minLikersForOffer) {
        // Not pretty sure but some eBay items eligible to send offer even the watch count is 0.
        // Discussion link: https://discord.com/channels/906704950908821504/1244659585168445520/1397041174233092227
        utils.writeLog(
          "EB_" + ebayUsername, 
          `[OTL Failed] This item needs more watchers before offers can be sent: WatchCount: ${watchCount} minLikers: ${minLikersForOffer} ListingId: ${offerableItem.listingId}`
        )
        return {
          listingId: offerableItem.listingId,
          title: itemTitle,
          img: itemImgUrl,
          error: "This item needs more watchers before offers can be sent."
        };
      }
      const sql = 'SELECT lastOfferPrice FROM ebay_otl_items WHERE listedId=?'
      const [lastOfferDetails] = await promisePool.query(sql, [offerableItem.listingId]);
      let lastOfferPrice = lastOfferDetails[0]?.lastOfferPrice;
      
      const originalPriceInCents = Math.floor(parseFloat(itemDetails.StartPrice) * 100);
      if (!lastOfferPrice) {
        lastOfferPrice = originalPriceInCents; // Calc in cents
      } else {
        lastOfferPrice = Math.floor(lastOfferPrice * 100) // Calc in cents
      }
      // Add minimum price between lastOfferPrice and current price
      lastOfferPrice = Math.min(lastOfferPrice, originalPriceInCents);

      const maxAllowedDiscountPrice = originalPriceInCents * (100 - maxDiscountAllowedPercentage) / 100; 
      let customMessage;
      if (isOfferPulse) {
        const pulseScore = await this.getOfferPulseScore(userId, ebayUserId, itemDetails);
        
        let minPercent, maxPercent;
        if (pulseScore === OFFER_PULSE.high) {
          minPercent = highPulseMinPercent;
          maxPercent = highPulseMaxPercent;
          if (individualSetting) {
            minPercent = individualSetting.offerSetting.highPulseMinPercent;
            maxPercent = individualSetting.offerSetting.highPulseMaxPercent;
          }
        } else if (pulseScore === OFFER_PULSE.medium) {
          minPercent = mediumPulseMinPercent;
          maxPercent = mediumPulseMaxPercent;
          if (individualSetting) {
            minPercent = individualSetting.offerSetting.mediumPulseMinPercent;
            maxPercent = individualSetting.offerSetting.mediumPulseMaxPercent;
          }
        } else if (pulseScore === OFFER_PULSE.low) {
          minPercent = lowPulseMinPercent;
          maxPercent = lowPulseMaxPercent;
          if (individualSetting)  {
            minPercent = individualSetting.offerSetting.lowPulseMinPercent;
            maxPercent = individualSetting.offerSetting.lowPulseMaxPercent;
          }
        }
        if (minPercent >= maxPercent) {
          discountPercentage = minPercent;
        } else {
          discountPercentage = Math.floor(Math.random() * (maxPercent - minPercent + 1)) + minPercent;
        }
        customMessage = await this.generateOfferCustomMessage(pulseScore)
      } else {
        customMessage = await this.generateOfferCustomMessage(null)
      }
      let discountedPriceInCents = lastOfferPrice * (100 - discountPercentage) / 100;
      if (discountedPriceInCents < maxAllowedDiscountPrice) {
        discountedPriceInCents = maxAllowedDiscountPrice;
      }
      
      const createOfferPayload = {
        allowCounterOffer: false,
        message: customMessage,
        offeredItems: [
          {
            listingId: offerableItem.listingId,
            price: {
              currency: itemDetails.Currency,
              value: (discountedPriceInCents / 100).toFixed(2)
            },
            quantity: 1
          }
        ]
      }
      if (expireAt * 1000 < Date.now()) {
        accessToken = await this.generateEbayAccessToken(ebayUserId);
      }
      const url = process.env.EBAY_NEGOTIATION_BASE_URL + '/send_offer_to_interested_buyers';
      const headers = {
        'Content-Type': 'application/json',
        'X-EBAY-C-MARKETPLACE-ID': utils.getEbayMarketplaceId(siteId),
        'Authorization': 'Bearer ' + accessToken
      }
      await axios.post(url, createOfferPayload, { headers });
      utils.writeLog("EB_" + ebayUsername, `[OTL Success] ListingId: ${offerableItem.listingId} Details: ${JSON.stringify(createOfferPayload.offeredItems[0].price)}`)
      return {
        listingId: offerableItem.listingId,
        title: itemTitle,
        img: itemImgUrl,
        numOfLikers: watchCount,
        listingPrice: itemDetails.StartPrice,
        offerPrice: (discountedPriceInCents / 100).toFixed(2),
        discountPercentage: 100 - Math.floor((discountedPriceInCents / originalPriceInCents) * 100)
      }
    } catch (e) {
      utils.writeLog("EB_" + ebayUsername, `[OTL Failed] Reason: ${e.response?.data?.errors[0]?.message ?? e.message} ListingId: ${offerableItem.listingId}`)
      if (!itemTitle || !itemImgUrl) return;
      return {
        listingId: offerableItem.listingId,
        title: itemTitle,
        img: itemImgUrl,
        error: e.response?.data?.errors[0]?.message ?? e.message
      }
    }
  }, { concurrency: 5 });
  
  offeredItems = _.compact(offeredItems);

  return offeredItems;
}

exports.generateOfferCustomMessage = async (pulseScore) => {
    try {
      let prompt;
      if (pulseScore) {
        prompt = `
        You're a creative e-commerce copywriter helping sellers craft persuasive messages to send to buyers on eBay as part of a discounted offer.

        Given a Pulse Score (High, Medium, or Low), generate a short, persuasive message that matches the tone of the score and creates urgency or excitement. Make sure each message is a little different, even for the same input — vary the tone, wording, or structure naturally.

        Guidelines:
        - Pulse Score:
          - High: confident, limited-time appeal
          - Medium: friendly, opportunity-focused
          - Low: value-driven and urgency-based
        - Keep it short (1-2 sentences max)
        - Make each result unique (don't repeat the same phrasing each time)
        - Avoid sounding robotic or overly templated

        Pulse Score: ${pulseScore}

        Give me 10 different short buyer-facing messages that match this score's tone, so I can randomly choose one.
        Only output the messages without numbering or labels.
        `
      } else {
        prompt = `
        You're a persuasive e-commerce copywriter helping online sellers create short, effective offer messages to send to potential buyers on eBay.

        Please generate a buyer-facing message that will be included when sending a discount offer. The goal is to make the message feel personal, timely, and encourage the buyer to accept the offer.

        Guidelines:
        - Keep the message to 1-2 short, natural-sounding sentences
        - Use a friendly, confident, and persuasive tone
        - Suggest limited-time availability or buyer exclusivity
        - Vary your language and sentence structure for each generation
        - Avoid sounding robotic or overly templated
        - The message should feel like it's coming from a real seller offering a real deal

        Give me 10 different short buyer-facing messages, so I can randomly choose one.
        Only output the messages without numbering or labels.`
      }

      const keys = [process.env.GEMINI_API_KEY1, process.env.GEMINI_API_KEY3];
      const aiClient = new GoogleGenAI({ apiKey: keys[Math.floor(Math.random() * keys.length)] });
      const result = await aiClient.models.generateContent({
        model: "gemini-2.5-flash-lite",
        contents: [createUserContent([prompt])],
        config: {
          temperature: 0,
          safetySettings: [
              {
                  category: "HARM_CATEGORY_SEXUALLY_EXPLICIT",
                  threshold: "BLOCK_NONE"
              },
              {
                  category: "HARM_CATEGORY_HATE_SPEECH",
                  threshold: "BLOCK_NONE"
              },
              {
                  category: "HARM_CATEGORY_DANGEROUS_CONTENT",
                  threshold: "BLOCK_NONE"
              },
              {
                  category: "HARM_CATEGORY_HARASSMENT",
                  threshold: "BLOCK_NONE"
              }
          ]
        }
      });

      const resultTxt = result.text();
      const messages = JSON.parse(resultTxt)
      return messages[Math.floor(Math.random() * messages.length)]
    } catch(e) {
      // Return backup message
      return "You've shown interest, so here's a special discount just for you. Don't miss out!"
    }
}

exports.getOfferPulseScore = async (userId, ebayUserId, itemDetails) => {
  // Calculate the Pulse Score
  // Calc sold item count in 14 days
  const soldItemsIn14Days = await this.getEbaySaledItems(userId, ebayUserId, 14);
  const soldItemCountIn14Days = soldItemsIn14Days.length;
  
  // Calc listing age
  const createdAt = itemDetails.ListingDetails.StartTime;
  const listingAge = utils.dateDiffInDays(new Date(createdAt), new Date());

  // Calc days since last offer sent
  const sql = 'SELECT lastOfferSentAt FROM ebay_otl_items WHERE ebayUserId=? AND listedId=?'
  const [otlItems] = await promisePool.query(sql, [ebayUserId, itemDetails.ItemID]);
  const lastOfferSentAt = otlItems[0]?.lastOfferSentAt;
  let daysSinceLastOffer = lastOfferSentAt ? utils.dateDiffInDays(new Date(lastOfferSentAt * 1000), new Date()) : 0;
  const hasSentPreviousOffer = !!lastOfferSentAt;
  const recentlyPriceDropped = daysSinceLastOffer > 0 && daysSinceLastOffer < 7;
  let score = 0;
  if (soldItemCountIn14Days >= 5) {
    score += 3;
  } else if (soldItemCountIn14Days >= 2) {
    score += 2;
  } else if (soldItemCountIn14Days >= 1) {
    score += 1;
  }

  if (listingAge <= 7) {
    score += 2;
  } else if (listingAge <= 30) {
    score += 1;
  }

  if (daysSinceLastOffer >= 14) {
    score += 2;
  } else if (daysSinceLastOffer >= 7) {
    score += 1;
  }

  if (!hasSentPreviousOffer) {
    score += 2;
  }

  if (recentlyPriceDropped) {
    score += 1;
  }

  let pulse;
  if (score >= 6) {
    pulse = OFFER_PULSE.high;
  } else if (score >= 3) {
    pulse = OFFER_PULSE.medium;
  } else {
    pulse = OFFER_PULSE.low;
  }
  
  return pulse;
}

exports.getOfferableEbayItems = async (ebayUserId) => {
  // https://developer.ebay.com/api-docs/sell/negotiation/resources/offer/methods/findEligibleItems
  const sql = 'SELECT siteId, expireAt, accessToken, isExpired FROM ebay_accounts WHERE ebayUserId=?'
  const [ebAccounts] = await promisePool.query(sql, [ebayUserId]);
  if (ebAccounts.length === 0) throw new Error(Strings.ebAccountNotFound);
  let { siteId, expireAt, accessToken, isExpired } = ebAccounts[0];
  if (isExpired) throw new Error(Strings.ebAccountExpired);
  if (expireAt * 1000 <= Date.now()) {
    accessToken = await this.generateEbayAccessToken(ebayUserId);
  }
  const headers = {
    "Authorization": "Bearer " + accessToken,
    "X-EBAY-C-MARKETPLACE-ID": utils.getEbayMarketplaceId(siteId)
  }
  
  let offset = 0;
  const limit = 20;
  const url = process.env.EBAY_NEGOTIATION_BASE_URL + "/find_eligible_items"
  let offerableItems = [];
  while(true) {
    const params = {
      offset,
      limit
    }
    const resp = await axios.get(url, { params, headers })
    const { eligibleItems, next } = resp.data;
    offerableItems = _.concat(offerableItems, eligibleItems);
    if (!next) {
      break;
    }
    offset += limit;
  }
  return _.compact(offerableItems);
} 

exports.getEbayPromotionItems = async (ebayUserId) => {
  try {
    const sql = 'SELECT siteId, expireAt, accessToken, isExpired FROM ebay_accounts WHERE ebayUserId=?'
    const [ebAccounts] = await promisePool.query(sql, [ebayUserId]);
    if (ebAccounts.length === 0) throw new Error(Strings.ebAccountNotFound);
    let { siteId, expireAt, accessToken, isExpired } = ebAccounts[0];
    if (isExpired) throw new Error(Strings.ebAccountExpired);
    if (expireAt * 1000 <= Date.now()) {
      accessToken = await this.generateEbayAccessToken(ebayUserId);
    }

    // Get all ebay promotions
    let offset = 0;
    let promotions = []
    let retryCount = 0;
    while(true) {
      const params = {
        promotion_status: "RUNNING",
        marketplace_id: utils.getEbayMarketplaceId(siteId),
        offset
      }
      const headers = {
        "Authorization": "Bearer " + accessToken,
      }

      const getPromotionsUrl = process.env.EBAY_MARKETING_BASE_URL + "/promotion"
      let resp;
      try {
        resp = await axios.get(getPromotionsUrl, { headers, params })
      } catch (e) {
        if (e.response?.status === 401 && retryCount < 3) {
          accessToken = await this.generateEbayAccessToken(ebayUserId);
          retryCount++;
          continue
        } else if (e.response?.status === 503 || e.code === 'ECONNRESET') {
          if (retryCount < 3) {  
            await utils.waitInMilliSec(2000);
            retryCount ++;
            continue;
          }
        }
      }
      const { limit, next } = resp.data;
      if (!resp.data.promotions) break;
      promotions = _.concat(
        promotions, 
        resp.data.promotions.map(p => ({ promoId: p.promotionId, promoType: p.promotionType, couponCode: p.couponCode, promoName: p.name }))
      );
      if (!!next) {
        offset += limit;
        continue;
      }
      break;
    }
    if (promotions.length === 0) return [];

    // Get all item ids that assigned to any promotion campaign
    let promotionListings = await Bluebird.map(promotions, async ({ promoId, promoType, couponCode, promoName }) => {
      const getListingUrl = process.env.EBAY_MARKETING_BASE_URL + "/promotion/" + promoId + "/get_listing_set"
      let offset = 0;
      let listings = [];
      while(true) {
        const headers = {
          "Authorization": "Bearer " + accessToken,
        }
        const params = {
          offset
        }
        let resp;
        retryCount = 0;
        try {
          resp = await axios.get(getListingUrl, { headers, params })
        } catch (e) {
          if (e.response?.status === 401 && retryCount < 3) {
            accessToken = await this.generateEbayAccessToken(ebayUserId);
            retryCount++;
            continue
          } else if (e.response?.status === 503 || e.code === 'ECONNRESET') {
            if (retryCount < 3) {  
              await utils.waitInMilliSec(2000);
              retryCount ++;
              continue;
            }
          }
        }
        const { next, limit } = resp?.data;
        if (!resp?.data?.listings) break;
        listings = _.concat(listings, resp.data.listings.map(l => ({ listingId: l.listingId, promoType, couponCode, promoName })))
        if (!!next) {
          offset += limit;
          continue;
        }
        break;
      }
      return listings;
    }, { concurrency: 10 });
    promotionListings = _.flatten(promotionListings);
    return promotionListings; 
  } catch (e) {
    throw e;
  }
}

exports.updateEbayDailyStats = async (ebayUserId) => {
  let sql = 'SELECT userId, siteId, accessToken, expireAt FROM ebay_accounts WHERE ebayUserId=? AND isExpired=0'
  const [ebAccounts] = await promisePool.query(sql, [ebayUserId]);
  if (ebAccounts.length === 0) return;
  let { userId, siteId, accessToken, expireAt } = ebAccounts[0];
  if (expireAt * 1000 < Date.now()) {
    accessToken = await this.generateEbayAccessToken(ebayUserId);
  }

  const url = process.env.EBAY_XML_BASE_URL;
  const payload = {
    "GetMyeBaySellingRequest": {
      "_attributes": {
        "xmlns": "urn:ebay:apis:eBLBaseComponents"
      },
      "RequesterCredentials": {
        "eBayAuthToken": accessToken
      },
      "SoldList": {
        "DurationInDays": 1,
        "Include": true,
        "Pagination": {
          "EntriesPerPage": 25,
          "PageNumber": 1
        }
      },
      "ActiveList": {
        "Pagination": {
          "EntriesPerPage": 1,
          "PageNumber": 1
        }
      },
      "SellingSummary": {
        "Include": true
      }
    }
  }
  const headers = {
    "Content-Type": "text/xml",
    "X-EBAY-API-SITEID": siteId,
    "X-EBAY-API-CALL-NAME": "GetMyeBaySelling",
    "X-EBAY-API-COMPATIBILITY-LEVEL": process.env.EBAY_API_LEVEL
  }

  const resp = await axios.post(url, utils.json2xml(payload), { headers });
  const jsonResp = utils.xml2json(resp.data);
  const soldList = jsonResp['GetMyeBaySellingResponse']?.SoldList
  const activeList = jsonResp['GetMyeBaySellingResponse']?.ActiveList;
  const sellingSummary = jsonResp['GetMyeBaySellingResponse']?.Summary;
  let last24hSold = 0;
  let last24hRevenue = 0
  if (soldList) {
    const orderTransactions = soldList?.OrderTransactionArray?.OrderTransaction;
    if (Array.isArray(orderTransactions)) {
      last24hSold = orderTransactions.length;
      last24hRevenue = orderTransactions.reduce((prev, cur) => {
        return prev + Math.floor(parseFloat(cur.Transaction?.ConvertedTransactionPrice ?? cur.Transaction?.TransactionPrice ?? "0.0") * parseInt(cur.Transaction?.QuantityPurchased ?? "0") * 100) // Calc in cents
      }, 0)
    } else {
      last24hSold = 1;
      last24hRevenue = parseFloat(orderTransactions.Transaction?.ConvertedTransactionPrice ?? "0.0") * parseInt(orderTransactions.Transaction?.QuantityPurchased ?? "0")
    }
  }
  
  const activeItemCount = parseInt(activeList?.PaginationResult?.TotalNumberOfEntries ?? "0")
  const totalRevenue = Math.floor(parseFloat(sellingSummary?.TotalSoldValue ?? "0") * 100);
  const userLocalDate = await utils.getUserLocalDate(userId);
  sql = 'INSERT INTO ebay_daily_stats (userId, ebayUserId, last24hSales, last24hRevenue, totalRevenue, numActiveListings, userLocalDate) VALUES (?, ?, ?, ?, ?, ?, ?) ' + 
        'ON DUPLICATE KEY UPDATE last24hSales=?, last24hRevenue=?, totalRevenue=?, numActiveListings=?'
  await promisePool.query(sql, [userId, ebayUserId, last24hSold, last24hRevenue, totalRevenue, activeItemCount, userLocalDate, last24hSold, last24hRevenue, totalRevenue, activeItemCount]);
}

exports.getEbayTodayStats = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId', 'ebayUserId'])
  if (!validateResp.success) return res.status(400).json(validateResp);

  const { userId, ebayUserId, needToUpdate } = req.query;
  try {
    if (!!needToUpdate) {
      await this.updateEbayDailyStats(ebayUserId);
    }
    const userLocalDate = await utils.getUserLocalDate(userId);
    const sql = 'SELECT * FROM ebay_daily_stats WHERE ebayUserId=? AND userLocalDate=?'
    const [dailyStats] = await promisePool.query(sql, [ebayUserId, userLocalDate]);
    if (dailyStats.length === 0) {
      return res.json({ 
        success: true, 
        data: {
          offers: 0,
          relists: 0,
          last24hSales: 0,
          last24Revenue: 0,
          totalRevenue: 0,
          numActiveListings: 0
        }
      })
    }
    return res.json({ success: true, data: dailyStats[0] });
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getEbayYesterdayStats = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId', 'ebayUserId']);
  if (!validateResp.success) return res.status(400).json(validateResp);

  const { userId, ebayUserId } = req.query;

  try {
    const userLocalDate = await utils.getUserLocalDate(userId);
    const yesterdayDate = moment(userLocalDate).subtract(1, 'days').format('YYYY-MM-DD');

    const sql = 'SELECT * FROM ebay_daily_stats WHERE ebayUserId=? AND userLocalDate=?';
    const [dailyStats] = await promisePool.query(sql, [ebayUserId, yesterdayDate]);
    
    if (dailyStats.length === 0) {
      return res.json({
        success: true,
        data: {
          offers: 0,
          relists: 0,
          last24hSales: 0,
          last24hRevenue: 0,
          totalRevenue: 0,
          numActiveListings: 0,
          date: yesterdayDate
        }
      });
    }

    return res.json({ success: true, data: { ...dailyStats[0], date: yesterdayDate } });
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getEbayWeeklyStats = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['ebayUserId']);
  if (!validateResp.success) return res.status(400).json(validateResp);

  const { ebayUserId } = req.query;
  const sql = `SELECT *, DATE_FORMAT(userLocalDate, '%m/%d') AS logTime FROM ebay_daily_stats WHERE ebayUserId=?`
  const [stats] = await promisePool.query(sql, [ebayUserId]);
  return res.json({ success: true, data: stats });
}

exports.getEbayOTLLogs = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['ebayUserId']);
  if (!validateResp.success) return res.status(400).json(validateResp);

  const { ebayUserId, fetchFailed } = req.query;
  let sql;
  if (fetchFailed == "true") {
    sql = 'SELECT *, TIMESTAMPDIFF(SECOND, createdAt, NOW()) diff FROM ebay_otl_logs WHERE ebayUserId=? AND error IS NOT NULL ORDER BY diff ASC'
  } else {
    sql = 'SELECT *, TIMESTAMPDIFF(SECOND, createdAt, NOW()) diff FROM ebay_otl_logs WHERE ebayUserId=? AND error IS NULL ORDER BY diff ASC'
  }
  
  const [logs] = await promisePool.query(sql, [ebayUserId]);
  return res.json({ success: true, data: logs })
}

exports.getEbayRelistLogs = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['userId']);
  if (!validateResp.success) return res.status(400).json(validateResp);

  const { userId } = req.query;
  let sql = `SELECT id, title, picture as img, error, TIMESTAMPDIFF(SECOND, createdAt, NOW()) diff FROM relisting_logs WHERE userId=? AND market=? AND createdAt >= DATE_SUB(NOW(), INTERVAL 1 DAY) ORDER BY diff ASC;`;
  const [results] = await promisePool.query(sql, [userId, MARKETS.ebay]);
  return res.json({
    success: true,
    data: results
  });
}


const validatEbayAccount = async (ebayUserId, userId, country) => {
  let sql = 'SELECT userId, isExpired FROM ebay_accounts WHERE ebayUserId=?';
  const [results] = await promisePool.query(sql, [ebayUserId]);
  if (results.length > 0) {
    const existingAccount = results[0];
    if (existingAccount.userId === userId) {
      if (!existingAccount.isExpired) {
        throw new Error(`This eBay account is already linked.`);
      }
      throw new Error(`This eBay account is already linked to another user.`);
    }
  }

  //validate that user has no ebay account connected from the same country
  sql = 'SELECT ebayUserId FROM ebay_accounts WHERE userId=? AND country=?';
  const [userEbayAccounts] = await promisePool.query(sql, [userId, country]);
  if (userEbayAccounts.length > 0) {
    throw new Error(`You have already connected an eBay account from ${country}. Please disconnect it first before importing this account.`);
  }

  return true;
}

exports.importEbayFromPauseAccount = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'ebayUserId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  let { userId, ebayUserId } = req.body;

  userId = Number(userId);

  try {
    const allPauseAccounts = await utils.getAllPausedAccounts(userId, MARKETS.ebay);
    let targetPauseAccount = allPauseAccounts.find(acc => acc.ebayUserId === ebayUserId);
    if (!targetPauseAccount) {
      return res.status(400).json({ success: false, message: Strings.ebAccountNotFound });
    }
  
    let { id, ebayUsername, siteId, refreshToken, isExpired, country }  = targetPauseAccount;
    //remove id of targetPauseAccount to avoid duplicate key error
    await validatEbayAccount(ebayUserId, userId, country)
    delete targetPauseAccount.id;

    //insert ebay account
    let sql = `INSERT INTO ebay_accounts (userId, ebayUserId, ebayUsername, accountType, shipFrom, siteId, country, expireAt, accessToken, refreshToken, isExpired, proxy, selected, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NOW())`;
    
    const params = [
      userId,
      ebayUserId,
      ebayUsername,
      targetPauseAccount.accountType,
      targetPauseAccount.shipFrom,
      siteId,
      country,
      targetPauseAccount.expireAt,
      targetPauseAccount.accessToken,
      refreshToken,
      isExpired,
      targetPauseAccount.proxy,
      targetPauseAccount.selected
    ];

    await promisePool.query(sql, params);

    sql = 'SELECT id, ebayUserId FROM observers WHERE userId=?'
    const [observerResults] = await promisePool.query(sql, [userId]);

    sql = utils.getObserverQueryFromMarketId(observerResults?.[0]?.id, userId, observerResults?.[0]?.ebayUserId, userId, country, "ebayUserId", "ebayObservedAt");

    pool.query(sql, [], (err, result) => {
      if (err) throw err;
    });
    await utils.deletePausedAccount(targetPauseAccount, MARKETS.ebay)
    return res.status(200).json({ success: true, data: { id, ebayUserId, ebayUsername, siteId, refreshToken, isExpired } });
  } catch (e) {
    console.error("===== error in importMercariFromPauseAccount:", e);
    let message = e.message;  
    if (e?.response?.data?.message) {
      message = e.response.data.message;
    }
    return res.status(400).json({ success: false, message: e.message });
  }
}