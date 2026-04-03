"use strict"
const _ = require('lodash');
const axios = require('axios');
const Cryptr = require('cryptr');
const setCookie = require('set-cookie-parser');
const utils = require('../utils');
const { pool, promisePool } = require('../db_connection');
const FormData = require('form-data');
const fs = require("fs-extra")
const { LISTING_STATUS, MARKETS_NOT_SUPPORT, UPLOAD_ASSETS_LIMIT, IMAGE_EXTENSIONS, PUBLISHING_TYPE } = require('../consts');
const https = require('https');
const {Strings} = require('../strings');
const Bluebird = require('bluebird');
const imageType = require('image-type');
const sharp = require('sharp');

axios.defaults.httpsAgent = new https.Agent({ rejectUnauthorized: false });
axios.defaults.maxContentLength = Infinity;

exports.loginKidizen_api = async (req, res) => {
  const validateRes = await utils.validateRequestBody(req.body, ['email', 'password', "userId"]);
  
  if (!validateRes.success) {
    return res.status(400).json(validateRes);
  }
  
  const { userId, email, password } = req.body;
  let sql = 'SELECT * FROM kidizen_accounts WHERE userId=? OR email=?; SELECT city FROM users WHERE id=?; SELECT id, kzUsername FROM observers WHERE userId=?';
  pool.query(sql, [userId, email, userId, userId], async (err, results) => {
    if (err) throw err;
    try { 
      if (results[0].length > 0) {
        return res.status(400).json({ success: false, message: `Your Kidizen account(${results[0][0].username}) is already linked to another user.` });
      }
      const { city } = results[1][0];
      const { username, fullName, kzUserId, img, code, id, proxy, message } = await this.loginKidizen(userId, city, email, password, results[2]?.[0]);
      if (code === 'ONE_TIME_CODE_REQUIRED' && id) {
        return res.status(400).json({ 
          success: false, 
          message: code,
          data: { 
            password,
            id, 
            proxy,
            message
          } 
        })
      }
      return res.json({ success: true, data: { username, email, fullName, kzUserId, img } });
    } catch (e) {
      console.log('Login Kidizen api: ', e, { method: 'loginKidizen_api', userId, email });
      return res.status(400).json({ success: false, message: e.message });
    }
  })
}

exports.loginKidizen = async (userId, city, email, password, observerResult, retryCount = 0) => {
  let proxy = await utils.getPremiumResidentialProxy(userId, 'US', MARKETS_NOT_SUPPORT.kidizen);
  while(true) {
    try {
      const params = {
        authentication: {
          email,
          password
        }
      }
      const headers = {
        'User-Agent': 'Kidizen/23.0 (com.itizen.itizen; build:5307; iOS 16.3.0) Alamofire/23.0',
      }
    
      const resp = await axios.post("https://api.kidizen.com/authentications", params, {
        headers,
        proxy,
      })      
    
      const { additional_auth_requirement } = resp.data;
      if(additional_auth_requirement){
        const {code, message, id} = additional_auth_requirement;
        console.log("==========Kidizen login:", message);
        return { code, id, message, proxy };
      }

      let cookie = setCookie.parse(resp.headers['set-cookie'], { decodeValues: true });
      cookie = _.join(_.map(cookie, c => `${c.name}=${c.value}`), '; ');
      
      const user = resp.data.user
      const kzUserId = user.id
      const fullName = user.name;
      const username = user.username;
      const img = user.profile_image_url;
      const token = user.auth_token;
    
      utils.writeLog('KD_' + username, 'Linked Kidizen account successfully.' + JSON.stringify({ username: fullName }));
      const cryptr = new Cryptr(process.env.PWD_SECRET_KEY);
      const encryptedPwd = cryptr.encrypt(password);

      let sql = 'INSERT INTO kidizen_accounts (userId, fullName, username, kzUserId, img, email, password, cookie, token, expiresAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
        ON DUPLICATE KEY UPDATE userId=?, fullName=?, username=?, img=?, email=?, password=?, cookie=?, token=?, expiresAt=?, isExpired=0; ' ;   
      sql += utils.getObserverQueryFromMarketId(observerResult?.id, userId, observerResult?.kzUsername, username, "us", "kzUsername", "kzObservedAt");
      
      pool.query(sql, [userId, fullName, username, kzUserId, img, email, encryptedPwd, cookie, token, utils.addDaysToDate(new Date(), 7),
                        userId, fullName, username, img, email, encryptedPwd, cookie, token, utils.addDaysToDate(new Date(), 7)], (err) => {
        if (err) throw err;
      })
      
      return { cookie, username, token, fullName, kzUserId, img };
    } catch (e) {
      if (e.response?.status === 403 || e.response?.status === 407 || e.response?.status === 503 || e.response?.status === 562 || e.response?.status === 565 || 
          e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') {
        if (retryCount >= 5) {
          utils.releaseProxyRack(proxy);
          throw e;
        }
        if (retryCount % 2 === 1) {
          if (retryCount >= 3) {
            await utils.releaseProxyRack(proxy);
          }
        } else {
          utils.waitInMilliSec(2000);
        }
        retryCount ++;
        continue;
      }
      throw e;
    }
  }
}

exports.sendKidizenVerifyCode = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'password','verificationCode', 'id', 'proxy']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { userId, password, verificationCode, id, proxy } = req.body;
  let sql = 'SELECT id, kzUsername FROM observers WHERE userId=?';
  const [results] = await promisePool.query(sql, [userId]);
  
  try {
    const params = {
      code: verificationCode,
      id: id
    }
    const headers = {
      'User-Agent': 'Kidizen/23.0 (com.itizen.itizen; build:5307; iOS 16.3.0) Alamofire/23.0',
    }
  
    const resp = await axios.put("https://api.kidizen.com/authentications/verify_one_time_login_code", params, {
      headers,
      proxy,
    })      
  
    let cookie = setCookie.parse(resp.headers['set-cookie'], { decodeValues: true });
    cookie = _.join(_.map(cookie, c => `${c.name}=${c.value}`), '; ');
    
    const user = resp.data.user
    const kzUserId = user.id
    const fullName = user.name;
    const username = user.username;
    const img = user.profile_image_url;
    const token = user.auth_token;
    const email = user.email;
  
    utils.writeLog('KD_' + username, 'Linked Kidizen account successfully.' + JSON.stringify({ username: fullName }));
    const cryptr = new Cryptr(process.env.PWD_SECRET_KEY);
    const encryptedPwd = cryptr.encrypt(password);

    let sql = 'INSERT INTO kidizen_accounts (userId, fullName, username, kzUserId, img, email, password, cookie, token, expiresAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
      ON DUPLICATE KEY UPDATE userId=?, fullName=?, username=?, img=?, email=?, password=?, cookie=?, token=?, expiresAt=?, isExpired=0; ' ;   
    sql += utils.getObserverQueryFromMarketId(results[0]?.id, userId, results[0]?.kzUsername, username, "us", "kzUsername", "kzObservedAt");
    
    pool.query(sql, [userId, fullName, username, kzUserId, img, email, encryptedPwd, cookie, token, utils.addDaysToDate(new Date(), 7),
                      userId, fullName, username, img, email, encryptedPwd, cookie, token, utils.addDaysToDate(new Date(), 7)], (err) => {
      if (err) throw err;
    })
    
    return res.json({ success: true, data: { username, email, fullName, kzUserId, img } });
  } catch (e) {
    console.log(e.response?.data ?? e, { method: 'sendKidizenVerifyCode', userId, proxy });
    let message = e.message;
    if (e.response?.data) {
      message = '[Kidizen] ' + e.response?.data.error_message;
    }
    return res.status(400).json({ success: false, message });
  }
}

exports.getKidizenClosets = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['kzUserId']);

  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { kzUserId, nextPage, sort, category, subCategory, size, gender, brand, condition, price, text } = req.query;
  let filterQuery = ""

  if(nextPage) {
    filterQuery += `&page=${nextPage}`
  }
  if(category) {
    filterQuery += `&category_ids[]=${category}`
  }
  if(subCategory) {
    filterQuery += `&subcategory_ids[]=${subCategory}`
  }
  if(brand) {
    filterQuery += `&brand_ids[]=${brand}`
  }
  if(size) {
    filterQuery += `&size_ids[]=${size}`
  }
  if(condition) {
    filterQuery += `&condition_ids[]=${condition}`
  }
  if(gender) {
    filterQuery += `&gender=${gender}`
  }
  if(price === 0 || price) {
    filterQuery += `&price_limit_cents=${price * 100}`
  }
  if(sort) {
    filterQuery += `&sort=${sort}`
  }
  if(text) {
    filterQuery += `&text=${text}`
  }
  try {
    const data = await this.getKidizenItemsInCloset(kzUserId, filterQuery, nextPage)
    return res.json({ success: true, data })
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}

exports.getKidizenItemsInCloset = async (kzUserId, filterQuery, curPage) => {
  const sql = 'SELECT token FROM kidizen_accounts WHERE kzUserId=?';
  const [results] = await promisePool.query(sql, [kzUserId]);
  if (results.length === 0) {
    throw new Error(Strings.kdAccountNotFound);
  }
  const { token } = results[0];
  let retryCount = 0;
  let httpsAgent = await utils.getHttpsProxyAgent(kzUserId, MARKETS_NOT_SUPPORT.kidizen);
  while (true) {
    try {
      const url = `https://api.kidizen.com/items?user_id=${kzUserId}&with_hidden=0&with_sold=0${filterQuery}`;
      const resp = await axios.get(url + filterQuery, { headers: { "X-Auth-Token": token }, httpsAgent });
      const items = resp.data.map((item => ({
        id: item.id, 
        title: item.title, 
        description: item.description, 
        price: item.amount_cents / 100, 
        imageUrl: item.thumbnail_url, 
        size: item.size,
        isSold: 
        item.is_sold, 
        createdAt: item.for_sale_at
      })))
      if(!resp.data || resp.data.length === 0) return { items: [], nextPage: null }
      return { items, nextPage: curPage ? parseInt(curPage) + 1 : 2 }
    } catch (e) {
      if (e.response?.status === 401) {
        throw new Error(Strings.kdAccountExpired);
      } else if ((e.response?.status === 403 || e.response?.status === 407 || e.response?.status === 404 || e.response?.status === 503 || e.response?.status === 562 || e.response?.status === 565 ||
        e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
        httpsAgent = await utils.updateProxy(kzUserId, MARKETS_NOT_SUPPORT.kidizen);
        retryCount ++;
        continue;
      }
      throw e;
    }
  }
}

exports.getAllKidizenClosets = async (kzUserId) => {
  let curPage = null;
  let results = [];
  // const KIDIZEN_SORT_ITEMS = [
  //   { label: "Popular", value: "popular" },
  //   { label: "Newest", value: "newest" },
  //   { label: "Price Low to High", value: "low_price" },
  //   { label: "Price High to Low", value: "high_price" }
  // ];
  while(true){
    try {
      let filterQuery = "";
      if(curPage) {
        filterQuery += `&page=${curPage}`
      }      
      filterQuery += `&sort=newest`
      const {items, nextPage} = await this.getKidizenItemsInCloset(kzUserId, filterQuery, curPage);
      results = [...results, ...items];
      curPage = nextPage;
      
      if (!nextPage){
        return results;
      }
    } catch(e) {
      throw new Error(e.message);
    }
  }
}

exports.getKidizenItemDetails_api = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['kzUserId', 'itemId']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { kzUserId, itemId } = req.query;
  try {
    const data = await this.getKidizenItemDetails(kzUserId, itemId);
    return res.json({
      success: true,
      data
    })
  } catch (e) {
    return res.status(400).json({ success: false, message: Strings.errRetry });
  }
}

exports.getKidizenItemDetails = async (kzUserId, itemId, returnAll = false) => {
  const sql = 'SELECT token FROM kidizen_accounts WHERE kzUserId=?'
  const [results] = await promisePool.query(sql, [kzUserId]);
  if (results.length === 0) throw new Error(Strings.kdAccountNotFound);
  const { token } = results[0];
  let retryCount = 0;
  let httpsAgent = await utils.getHttpsProxyAgent(kzUserId, MARKETS_NOT_SUPPORT.kidizen);
  while(true) {
    try {
      const url = `https://api.kidizen.com/items/${itemId}`
      const resp = await axios.get(url, { headers: { "x-auth-token": token }, httpsAgent });
      const { data } = resp;
      if (returnAll) {
        return data;
      }
      const KIDIZEN_CATEGORIES = await fs.readJSON('kidizen_apis/kidizen-categories.json');
      const subCategoryLabel = KIDIZEN_CATEGORIES?.find(category => category.id === data.category_id)?.subcategories?.find(subcategory => subcategory.id === data.subcategory_id)?.title;
      return {
        id: data.id,
        title: data.title, 
        photos: data.images.map(image => image.image_url), 
        description: data.description, 
        category: data.category_id,
        categoryLabel: data.category,
        subCategory: data.subcategory_id,
        subCategoryLabel,
        gender: data.gender_id, 
        genderLabel: data.gender, 
        size: data.size_id, 
        sizeLabel: data.size_name, 
        brand: data.brand_id, 
        brandProfileId: data.brand_profile_id, 
        brandLabel: data.brand_name, 
        condition: data.condition_id, 
        conditionLabel: data.condition, 
        price: data.amount_cents / 100, 
        shippingAmount: data.shipping_amount_cents / 100, 
        bundleOnly: !data.can_be_purchased_alone, 
        excludeFromDiscount: data.excluded_from_discount, 
        currency: data.amount_currency 
      }
    } catch (e) {
      if ((e.response?.status === 403 || e.response?.status === 407 || e.response?.status === 404 || e.response?.status === 503 || e.response?.status === 562 || e.response?.status === 565 ||
        e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
        httpsAgent = await utils.updateProxy(kzUserId, MARKETS_NOT_SUPPORT.kidizen);
        retryCount ++;
        continue;
      }
      throw e;
    }
  }
}

exports.getKidizenCategories_api = async (req, res) => {
  const KIDIZEN_CATEGORIES = await fs.readJSON('kidizen_apis/kidizen-categories.json');
  return res.json({ success: true, data: KIDIZEN_CATEGORIES });
}

exports.getKidizenCategories = async (httpsAgent, token) => {
  const url = `https://api.kidizen.com/categories`
  const resp = await axios.get(url, { headers: { "x-auth-token": token}, httpsAgent });
  return resp.data.categories
}

exports.getKidizenConditions = async (req, res) => {
  const conditions = [
    {value: 0, label: "New with tag"},
    {value: 1, label: "New without tag"},
    {value: 2, label: "Excellent used condition"},
    {value: 3, label: "Very good used condition"},
    {value: 4, label: "Good used condition"},
    {value: 5, label: "Play condition"}
  ]
  return res.json({ success: true, data: conditions })
}

exports.getKidizenEarnings_api = async (req,res) => {
  const validateResp = await utils.validateRequestBody(req.query, ['kzUserId', 'listingPrice', 'shippingAmount']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { kzUserId, listingPrice, shippingAmount, includeShipping } = req.query;

  const sql = 'SELECT token, username FROM kidizen_accounts WHERE kzUserId=?';
  pool.query(sql, [kzUserId], async (err, results) => {
    if (err) throw err;
    if (results.length === 0) return res.status(400).json({ success: false, message: Strings.kdAccountNotFound }); 
    const { token, username } = results[0];
    let retryCount = 0;
    let httpsAgent = await utils.getHttpsProxyAgent(kzUserId, MARKETS_NOT_SUPPORT.kidizen);
    while(true) {
      try {
        const data = await this.getKidizenEarnings(httpsAgent, token, listingPrice, shippingAmount, includeShipping);
        return res.json({ success: true, data });
      } catch (e) {
        if ((e.response?.status === 403 || e.response?.status === 407 || e.response?.status === 404 || e.response?.status === 503 || e.response?.status === 562 || e.response?.status === 565 ||
          e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
          httpsAgent = await utils.updateProxy(kzUserId, MARKETS_NOT_SUPPORT.kidizen);
          retryCount ++;
          continue;
        }
        utils.writeLog('KD_' + username, utils.safeJsonStringify(e.response?.data ?? { message: e.message }) + JSON.stringify({ method: 'getKidizenEarnings_api', listingPrice, shippingAmount, proxy: httpsAgent.proxy }));
        return res.status(400).json({success: false, message: Strings.errRetry})
      }
    }
    
  })
}

exports.getKidizenEarnings = async(httpsAgent, token, listingPrice, shippingAmount, includeShipping) => {
  const url = `https://api.kidizen.com/estimated_earnings?amount_cents=${listingPrice}&shipping_amount_cents=${includeShipping == "true" ? 0 : shippingAmount}&seller_shipping_amount_cents=${includeShipping == "true" ? shippingAmount : 0}`
  const resp =  await axios.get(url, { headers: { "X-Auth-Token": token}, httpsAgent });
  const {data} = resp
  return data.earnings_amount_cents / 100
}

exports.publishOnKidizen = async (params) => {
  let { userId, assets, kzUserId, inventoryId, postPayload, area, publishType } = params;
  assets = _.filter(assets, asset => {
    const fileExt = _.last(_.split(asset, '.'));
    return IMAGE_EXTENSIONS.includes(_.toLower(fileExt));
  });
  assets = _.take(assets, UPLOAD_ASSETS_LIMIT.KIDIZEN.IMAGE);
  
  const listingMarket = `${MARKETS_NOT_SUPPORT.kidizen}_${area}`
  const isAvailableToPublish = await utils.isAvailableToCrosslist(userId, inventoryId);
  if (!isAvailableToPublish) {
    throw new Error(Strings.outOfCredits);
  }
  postPayload.title = utils.removeInvisibleSpace(postPayload.title).trim();
  postPayload.description = utils.removeInvisibleSpace(postPayload.description).trim();
  
  let sql = 'SELECT cookie, token, username FROM kidizen_accounts WHERE kzUserId=?; ' + 
            'SELECT listedMarkets, incompleteMarkets FROM inventory WHERE id=?; SELECT listedId FROM kidizen_inventory WHERE inventoryId=? AND area=?';
  
  const [results] = await promisePool.query(sql, [kzUserId, inventoryId, inventoryId, area])
  if (results[0]?.length === 0) {
    throw new Error(Strings.kdAccountNotFound);
  }
  if (results[1]?.length === 0 ){
    throw new Error(Strings.inventoryDataNotFound);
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
  const { cookie, token, username } = results[0][0]
  const invenDirPath = 'public/assets/inventory/' + inventoryId;
  if (!(await fs.exists(invenDirPath))) {
    throw new Error(Strings.errMediaNotFound);
  }
  let retryCount = 0;
  let httpsAgent = await utils.getHttpsProxyAgent(kzUserId, MARKETS_NOT_SUPPORT.kidizen);
  while(true) {
    try {
      let formData = new FormData();
      const headers = { 
        Cookie: cookie,
        "x-auth-token": token,
        "User-Agent": "Kidizen/23.0 (com.itizen.itizen; build:5307; iOS 16.3.0) Alamofire/23.0",
        ...formData.getHeaders()
      }
      
      assets.forEach((asset, i) => {
        const fileName = _.last(_.split(asset, '/'));
        const filePath = invenDirPath + '/' + fileName;

        formData.append(`item[images_attributes][${i}][image]`, fs.createReadStream(filePath))
        formData.append(`item[images_attributes][${i}][position]`, i + 1)
      })
      
      formData.append('item[title]', postPayload.title);
      formData.append('item[category_id]', postPayload.category);
      formData.append('item[subcategory_id]', postPayload.subCategory);
      formData.append('item[gender]', postPayload.gender);
      formData.append(`item[size_id]`, postPayload.size);
      if(postPayload.brand) { formData.append('item[brand_id]', postPayload.brand); }
      formData.append('item[condition]', postPayload.condition);
      formData.append('item[description]', postPayload.description);
      formData.append('item[estimated_weight_oz]', postPayload.estimedWeight ?? "0");
      formData.append('item[amount_cents]', postPayload.listingPrice);
      formData.append('item[can_be_purchased_alone]', parseInt(postPayload.bundleOnly) ? "0" : "1");
      formData.append('item[excluded_from_discount]', postPayload.excludeFromDiscount);
      formData.append('item[shipping_amount_cents]', postPayload.includeShipping ? "0" : (postPayload.shippingAmount ?? "0"));
      formData.append('item[seller_shipping_amount_cents]', "0");

      formData.append('commit', 'Submit');

      let url = 'https://api.kidizen.com/items';
      if (publishType === PUBLISHING_TYPE.edit){
        url= url + "/" + listedId;
      }
      let resp;
      if (publishType === PUBLISHING_TYPE.edit){
        resp = await axios.put(url, formData, {headers, httpsAgent});
      } else {
        resp = await axios.post(url, formData, {headers, httpsAgent});
      }
      const postId = resp.data.item.id;
      
      if (publishType === PUBLISHING_TYPE.edit) {
        utils.writeLog('KD_' + username, 'Updated On Kidizen: ' + JSON.stringify({inventoryId, editedId: listedId}));
        break;
      } else {
        let queryArr = [];
        let queryParams = [];
        const [invenData] = await promisePool.query('SELECT listedMarkets, incompleteMarkets FROM inventory WHERE id=?', [inventoryId])
        if (invenData.length === 0) {
          throw new Error(Strings.inventoryDataNotFound);
        }
        const { listedMarkets, incompleteMarkets } = invenData[0];
        
        let arrListedMarkets = listedMarkets ? JSON.parse(listedMarkets) : [];
        let arrIncompleteMarkets = incompleteMarkets ? JSON.parse(incompleteMarkets) : [];
        arrListedMarkets.push(listingMarket);
        arrIncompleteMarkets = arrIncompleteMarkets.filter( value => value !== listingMarket);  
        let strStatus = LISTING_STATUS.active;
        queryArr.push('UPDATE inventory SET status=?, listedMarkets=?, incompleteMarkets=? WHERE id=?');
        queryParams = [strStatus, JSON.stringify(arrListedMarkets), JSON.stringify(arrIncompleteMarkets), inventoryId];
        
        queryArr.push('UPDATE kidizen_inventory SET listedId=?, existing=1, delistStatus=NULL WHERE inventoryId=? AND area=?');
        queryParams = [...queryParams, postId, inventoryId, area];
        
        await promisePool.query(_.join(queryArr, ';'), queryParams);
        utils.writeLog('KD_' + username, 'Published On Kidizen: ' + JSON.stringify({ inventoryId, postId }));
        break;
      }
    } catch (e) {
      if ((e.response?.status === 403 || e.response?.status === 407 || e.response?.status === 404 || e.response?.status === 503 || e.response?.status === 562 || e.response?.status === 565 ||
          e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
        httpsAgent = await utils.updateProxy(kzUserId, MARKETS_NOT_SUPPORT.kidizen);
        retryCount ++;
        continue;
      }
      utils.writeLog('KD_' + username, utils.safeJsonStringify(e.response?.data ?? { message: e.message }) + JSON.stringify({ method: 'publishOnKidizen', inventoryId, proxy: httpsAgent.proxy }));
      throw e;
    }
  }
}

exports.publishOnKidizen_api = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['userId', 'kzUserId', 'inventoryId', 'postPayload', 'assets', 'area']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  let { inventoryId, area, publishType } = req.body;
  if (!publishType){
    publishType = PUBLISHING_TYPE.add;
  } 
  const listingMarket = `${MARKETS_NOT_SUPPORT.kidizen}_${area}`;
  try {
    await this.publishOnKidizen(req.body);
    if (publishType === PUBLISHING_TYPE.add)
      utils.updatePublishLog(inventoryId, listingMarket, null);
    return res.json({ success: true, data: Strings.publishSuccess });
  } catch (e) {
    const message = e.response?.data?.error_messages?.[0] ?? e.message;
    if (publishType === PUBLISHING_TYPE.add)
      utils.updatePublishLog(inventoryId, null, { reason: message, market: listingMarket });
    return res.status(400).json({ success: false, message});
  }
}

exports.delistOnKidizen = async (req, res) => {
  const validateResp = await utils.validateRequestBody(req.body, ['inventoryId', 'area']);
  if (!validateResp.success) {
    return res.status(400).json(validateResp);
  }
  const { inventoryId, area } = req.body;
  try {
    const status = await this.delistItemOnKidizenWithInvenId(inventoryId, area);
    return res.json({ success: true, data: { inventoryId, status } });
  } catch(e) {
    return res.status(400).json({ success: false, message: e.message });
  }
}


exports.delistItemOnKidizenWithInvenId = async (inventoryId, area, mode='delist') => {
  let sql = 'SELECT inventory.listedMarkets, inventory.incompleteMarkets, kidizen_accounts.kzUserId ' + 
            'FROM inventory LEFT JOIN kidizen_accounts ON (inventory.userId=kidizen_accounts.userId) WHERE inventory.id=?;';
  sql += 'SELECT listedId FROM kidizen_inventory WHERE inventoryId=? AND area=?;'

  const [results] = await promisePool.query(sql, [inventoryId, inventoryId, area]);
  if (results[0].length === 0 || results[1].length === 0){
    throw new Error(Strings.invItemNotFound);
  }
  
  let { kzUserId, listedMarkets, incompleteMarkets } = results[0][0];
  const { listedId } = results[1][0];
  let arrListedMarkets = listedMarkets ? JSON.parse(listedMarkets) : [];
  let arrIncompleteMarkets = incompleteMarkets ? JSON.parse(incompleteMarkets) : [];
  const delistMarket = `${MARKETS_NOT_SUPPORT.kidizen}_${area}`
  arrListedMarkets = arrListedMarkets.filter(item => item !== delistMarket);
  arrIncompleteMarkets.push(delistMarket);

  const strStatus = arrListedMarkets.length > 0 ? LISTING_STATUS.active : LISTING_STATUS.draft;
  if (!listedId) {
    sql = 'UPDATE inventory SET status=?, listedMarkets=?, incompleteMarkets=? WHERE id=?;';
    pool.query(sql, [strStatus, JSON.stringify(arrListedMarkets), JSON.stringify(arrIncompleteMarkets), inventoryId]);
    return strStatus;
  }
  try {
    await this.delistItemOnKidizen(kzUserId, listedId);
    sql = 'UPDATE kidizen_inventory SET listedId=NULL, existing=0, delistStatus=? WHERE inventoryId=? AND area=?';
    pool.query(sql, [`delisted: ${listedId}`, inventoryId, area]);

    if(mode === 'delist'){
      sql = 'UPDATE inventory SET status=?, listedMarkets=?, incompleteMarkets=? WHERE id=?;';
      pool.query(sql, [strStatus, JSON.stringify(arrListedMarkets), JSON.stringify(arrIncompleteMarkets), inventoryId]);
    }
    return strStatus;
  } catch (e) {
    throw e;
  }
}

exports.delistItemOnKidizen = async (kzUserId, listedId) => {
  const sql = 'SELECT username, token FROM kidizen_accounts WHERE kzUserId=?'
  const [results] = await promisePool.query(sql, [kzUserId]);
  if (results.length === 0) throw new Error(Strings.kdAccountNotFound);
  const { username, token } = results[0];
  let retryCount = 0;
  let httpsAgent = await utils.getHttpsProxyAgent(kzUserId, MARKETS_NOT_SUPPORT.kidizen);
  while(true) {
    try {
      const url = `https://api.kidizen.com/items/${listedId}`
      await axios.delete(url, { headers: { "X-Auth-Token": token}, httpsAgent });
      utils.writeLog('KD_' + username, 'Delist Item on Kidizen: ' + JSON.stringify({ listedId }));
      break;
    } catch (e) {
      if ((e.response?.status === 403 || e.response?.status === 407 || e.response?.status === 404 || e.response?.status === 503 || e.response?.status === 562 || e.response?.status === 565 ||
          e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
        httpsAgent = await utils.updateProxy(kzUserId, MARKETS_NOT_SUPPORT.kidizen);
        retryCount ++;
        continue;
      }
      utils.writeLog('KD_' + username, utils.safeJsonStringify(e.response?.data ?? { message: e.message }) + JSON.stringify({ method: 'delistItemOnKidizen', listedId, proxy: httpsAgent.proxy }));
      throw e;
    }
  }
}

exports.getKidizenSaledItems = async (username) => {
  let sql = 'SELECT userId, kzUserId, token FROM kidizen_accounts WHERE username=?';
  const [results] = await promisePool.query(sql, [username])
  if (results.length === 0) {
    utils.writeLog('KD_' + username, Strings.kdAccountNotFound + JSON.stringify({ method: 'getKidizenSaledItems' }));
    return [];
  }
  const { userId, kzUserId, token } = results[0];
  let retryCount = 0;
  let httpsAgent = await utils.getHttpsProxyAgent(kzUserId, MARKETS_NOT_SUPPORT.kidizen);
  while(true) {
    try {
      const url = `https://api.kidizen.com/orders/sold?page=1`
      const resp = await axios.get(url, { headers: { "X-Auth-Token": token}, httpsAgent });
      if (!resp.data || resp.data.length === 0) {
        utils.writeLog("KD_" + username, "Kidizen Saled Items: " + JSON.stringify([]));
        return [];
      }
      const saledItemIds = resp.data.map((bundle) => bundle.first_item.id);
      utils.writeLog("KD_" + username, "Kidizen Saled Items: " + JSON.stringify(saledItemIds));
      return saledItemIds;
    } catch (e) {
      if (e.response?.status === 401) {
        const title = `${Strings.kdRelinkAccountRequired}`;
        const body = Strings.kdAccountExpired;
        utils.sendFCM(userId, title, body, "kidizen_expired", true);
        sql = 'UPDATE kidizen_accounts SET isExpired=? WHERE username=?'
        pool.query(sql, [true, username]);
      } else if ((e.response?.status === 403 || e.response?.status === 407 || e.response?.status === 404 || e.response?.status === 503 || e.response?.status === 562 || e.response?.status === 565 ||
          e.code === 'ERR_SOCKET_CLOSED' || e.code === 'ECONNRESET' || e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') && retryCount < 3) {
        httpsAgent = await utils.updateProxy(kzUserId, MARKETS_NOT_SUPPORT.kidizen);
        retryCount ++;
        continue;
      }
      utils.writeLog("KD_" + username, utils.safeJsonStringify(e.response?.data ?? { message: e.message }) + JSON.stringify({ method: 'getKidizenSaledItems', username, proxy: httpsAgent.proxy }));
      return []
    }
  }
}

exports.getSoldItem = async (inventoryId, area) => {
  let sql = 'SELECT ki.data, ki.listedId, ka.kzUserId, ka.token FROM kidizen_inventory ki LEFT JOIN kidizen_accounts ka ' + 
              'ON (ki.userId=ka.userId) WHERE ki.inventoryId = ? AND ki.area = ?';
  const [results] = await promisePool.query(sql, [inventoryId, area]);
  if (results.length === 0) return null;
  let { data, listedId, kzUserId } = results[0];
  try {
    const itemDetails = await this.getKidizenItemDetails(kzUserId, listedId);
    return itemDetails;
  } catch(e) {
    console.log(e, { method: 'getSoldItem in Kidizen', inventoryId });
    const objData = data ? JSON.parse(data) : null;
    if (objData === null) 
      return null;
    else
      return objData;
  }
}

exports.isInvalidListingId = async (itemId, area, retryCount = 0) => {
  let httpsAgent = await utils.getRandomProxyAgent(area);
  while(true) {
    try {
      const url = 'https://api.kidizen.com/items/' + itemId;
      await axios.get(url, { httpsAgent })
      return { isInvalid: false, itemId, market: MARKETS_NOT_SUPPORT.kidizen };
    } catch (e) {
      if (e.response?.status === 404 && e.response?.data === '') {
        return { isInvalid: true, itemId, market: MARKETS_NOT_SUPPORT.kidizen };
      } else if (e.response?.status === 403 || e.response?.status === 407 || (e.response?.status === 404 && e.response?.data !== '') || 
                e.response?.status === 503 || e.response?.status === 562 || e.response?.status === 565 ||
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

exports.getOldEnoughKidizenItem = async (kzUserId, kzUsername, maxAge) => {
  try {
    const relistFile = utils.getKidizenFutureRelistFile(kzUserId);
    const blockedFile = utils.getKidizenBlockedFile(kzUserId);
    const [relistData, blockedData] = await Promise.all([
      utils.readJsonFromFile(relistFile, 'KD_' + kzUsername, 'getOldEnoughKidizenItems'),
      utils.readJsonFromFile(blockedFile, 'KD_' + kzUsername, 'getOldEnoughKidizenItems')
    ])

    if (blockedData && utils.dateDiffInDays(new Date(blockedData.updatedAt), new Date()) >= 7) {
      utils.writeJsonToFile(blockedFile, { items: [], updatedAt: new Date() }, 'KD_' + kzUsername, 'getOldEnoughKidizenItem');
    }

    if (relistData && (relistData.items?.length > 0 || utils.dateDiffInHours(new Date(relistData.updatedAt), new Date()) < 1)) {
      return relistData.items?.[0];
    }

    let page = 1;
    let availableItems = [];

    while(true) {
      let resp = await this.getKidizenItemsInCloset(kzUserId, `&page=${page}`, page);
      if (!resp) {
        return null;
      }
      const { items, nextPage } = resp

      const oldItems = items.filter(item => !item.isSold && !blockedData?.items.includes(item.id) && utils.dateDiffInDays(new Date(item.createdAt), new Date()) >= maxAge);
      if (oldItems.length === 0 && nextPage) {
        page = nextPage;
        continue;
      }
      availableItems = _.clone(oldItems);
      break;
    }
    availableItems = _.shuffle(availableItems);
    if (availableItems.length === 0) {
      utils.writeLog("KD_" + kzUsername, "No old kidizen item to relist: " + JSON.stringify({ maxAge }));
    }
    utils.writeJsonToFile(relistFile, { items: availableItems, updatedAt: new Date() }, 'KD_' + kzUsername, 'getOldEnoughKidizenItem');

    return availableItems[0];
  } catch(e) {
    throw e;
  }
}

exports.runKidizenRelist = async (kzUserId, kzUsername, maxAge) => {
  const relistFile = utils.getKidizenFutureRelistFile(kzUserId);
  let oldItem;
  try {
    oldItem = await this.getOldEnoughKidizenItem(kzUserId, kzUsername, maxAge);
    if (oldItem) {
      const { id: oldItemId } = oldItem
      if (await fs.exists(relistFile)) {
        const data = await utils.readJsonFromFile(relistFile, 'KD_' + kzUsername, 'runKidizenRelist');
        if (data && data.items.length > 0) {
          utils.writeJsonToFile(relistFile, { updatedAt: data.updatedAt, items: data.items.filter(i => i.id !== oldItemId) });
        }
      }
      const { id: newItemId, title, picture } = await this.relistKidizenItem(kzUserId, oldItemId);
      try {
        await this.delistItemOnKidizen(kzUserId, oldItemId)
        return { success: true, data: { oldItemId, newItemId, title, picture } };
      } catch (e) {}
      try {
        await this.delistItemOnKidizen(kzUserId, newItemId)
        return { success: true }
      } catch (e) {}
      utils.writeLog("KD_" + kzUsername, "Duplicated relisting: " + JSON.stringify({ oldItemId, newItemId }));
      const duplicatedIdFile = utils.getKidizenDuplicatedIdFile();
      let data = [{ oldId: oldItemId, newId: newItemId, kzUserId }];
      if (await fs.exists(duplicatedIdFile)) {
        const oldData = await utils.readJsonFromFile(duplicatedIdFile, 'KD_' + kzUsername, 'delistItemOnKidizenWithInvenId');
        data = [...data, ...oldData];
      }
      utils.writeJsonToFile(duplicatedIdFile, data, 'KD_' + kzUsername, 'delistItemOnKidizenWithInvenId');
      return { success: false, message: 'Duplicated relisting', data: { oldItem, newItemId } }
    } else {
      return { success: true };
    }
  } catch (e) {
    if (await fs.exists(relistFile)) {
      const data = await utils.readJsonFromFile(relistFile, 'KD_' + kzUsername, 'runKidizenRelist');
      if (data && data.items.length > 0) {
        utils.writeJsonToFile(relistFile, { updatedAt: data.updatedAt, items: _.drop(data.items) });
      }
    }
    return { success: false, message: e.response?.data?.errors?.message ?? e.message, data: oldItem };
  }
}

exports.relistKidizenItem = async (kzUserId, itemId) => {
  let itemDetails, formData;
  const downloadDir = 'public/relists/kidizen/' + kzUserId + '/' + itemId;
  await fs.ensureDir(downloadDir);
  try {
    const sql = 'SELECT username AS kzUsername, token FROM kidizen_accounts WHERE kzUserId=?'
    const [results] = await promisePool.query(sql, [kzUserId]);
    if (results.length === 0) throw new Error(Strings.kdAccountNotFound);
    const { kzUsername, token } = results[0];
    if (!itemDetails) {
      itemDetails = await this.getKidizenItemDetails(kzUserId, itemId, true);
      if (!itemDetails) {
        throw new Error("Cannot get the kidizen item details");
      }
    }

    if (!formData) {
      formData = new FormData();
      const filePaths = await Bluebird.map(itemDetails.images, async image => {
        const { image_url } = image;
        let fileName = utils.makeId(8);
        const fileExt = _.last(_.split(_.last(_.split(image_url, '/')), '.'));
        await utils.downloadFile(image_url, downloadDir, fileName + '.' + fileExt)
        let filePath = downloadDir + '/' + fileName + '.' + fileExt;
        let filePathImproved = downloadDir + '/' + fileName + '_improved.' + fileExt;
        await sharp(filePath).median(4).sharpen().toFile(filePathImproved);
        if (imageType(await fs.readFile(filePathImproved))) {
          return filePathImproved;
        } else {
          throw new Error(Strings.invalidImageType)
        }
      })
      
      filePaths.forEach((filePath, i) => {
        formData.append(`item[images_attributes][${i}][image]`, fs.createReadStream(filePath))
        formData.append(`item[images_attributes][${i}][position]`, i + 1)
      })

      formData.append('item[title]', itemDetails.title);
      formData.append('item[category_id]', itemDetails.category_id);
      formData.append('item[subcategory_id]', itemDetails.subcategory_id);
      formData.append('item[gender]', itemDetails.gender_id);
      formData.append(`item[size_id]`, itemDetails.size_id);
      if(itemDetails.brand_id) { formData.append('item[brand_id]', itemDetails.brand_id); }
      formData.append('item[condition]', itemDetails.condition_id);
      formData.append('item[description]', itemDetails.description);
      formData.append('item[estimated_weight_oz]', itemDetails.estimated_weight_oz ?? "0");
      formData.append('item[amount_cents]', itemDetails.amount_cents);
      formData.append('item[can_be_purchased_alone]', itemDetails.can_be_purchased_alone ? "1" : "0");
      formData.append('item[excluded_from_discount]', itemDetails.excluded_from_discount ? "1" : "0");
      formData.append('item[shipping_amount_cents]', itemDetails.shipping_amount_cents ?? "0");
      formData.append('item[seller_shipping_amount_cents]', itemDetails.seller_shipping_amount_cents ?? "0");

      formData.append('commit', 'Submit');
    }

    const headers = { 
      "upload-draft-interop-version": 3,
      "accept": "application/vnd.kidizen.v38,application/json",
      "x-apple-device-id": "iPhone14,7",
      "accept-encoding": "gzip;q=1.0, compress;q=1.0",
      "accept-language": "en-US;q=1.0",
      "x-auth-token": token,
      "user-agent": "Kidizen/24.5 (com.itizen.itizen; build:5377; iOS 17.1.2) Alamofire/4.9.1",
      ...formData.getHeaders()
    }
    
    const httpsAgent = await utils.getHttpsProxyAgent(kzUserId, MARKETS_NOT_SUPPORT.kidizen);
    const resp = await axios.post('https://api.kidizen.com/items', formData, { headers, httpsAgent });
    const newItemId = resp.data.item.id
    utils.writeLog('KD_' + kzUsername, 'Published On Kidizen: ' + JSON.stringify({ itemId: newItemId }));
    return { id: newItemId, title: itemDetails.title, picture: itemDetails.images[0].image_url }
  } catch(e) {
    if (e.response?.status === 401) {
      console.log(e.response?.data, { method: "relistKidizenItem" });
      throw new Error(Strings.kdAccountExpired);
    } else {
      throw e;
    }
  } finally {
    fs.rm(downloadDir, { recursive: true, force: true });
  }
}